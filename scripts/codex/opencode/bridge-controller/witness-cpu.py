"""One offline CPU window. The bridge pins the interpreter, this file and each model directory."""
import contextlib
import ctypes
import hashlib
import json
import os
import sys
import time
import wave


def offline(event, args):
    if event in ("socket.connect", "socket.getaddrinfo", "socket.sendto", "http.client.connect"):
        raise PermissionError("Network access is disabled for CPU witnesses")


def peak_bytes():
    if os.name != "nt":
        import resource
        return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * (1 if sys.platform == "darwin" else 1024)
    class Counters(ctypes.Structure):
        _fields_ = [("size", ctypes.c_ulong), ("page_faults", ctypes.c_ulong),
                    ("peak", ctypes.c_size_t), ("rest", ctypes.c_size_t * 7)]
    counters = Counters()
    size = counters.size = ctypes.sizeof(counters)
    if not ctypes.windll.psapi.GetProcessMemoryInfo(ctypes.c_void_p(-1), ctypes.byref(counters), size):
        raise ctypes.WinError()
    return counters.peak


def cohere(root):
    from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor
    processor = AutoProcessor.from_pretrained(root, local_files_only=True)
    model = AutoModelForSpeechSeq2Seq.from_pretrained(root, dtype=torch.float32, local_files_only=True).to("cpu").eval()

    def recognize(audio, language):
        inputs = processor.apply_transcription_request(audio, language=language, transcript_mode="clean")
        inputs = inputs.to("cpu", torch.float32)
        out = model.generate(**inputs, return_alignment_logits=True)
        index = inputs["audio_chunk_index"]
        text = processor.decode(out.sequences, skip_special_tokens=True, audio_chunk_index=index)[0]
        complete = all(model.generation_config.eos_token_id in row for row in out.sequences.tolist())
        times = processor.align_word_timestamps([text], out.alignment_logits, inputs["attention_mask"],
                                                language=language, audio_chunk_index=index)[0] if text.strip() else {}
        words = [dict(text=w["text"], start=w["timestamp"][0], end=w["timestamp"][1])
                 for w in times.get("chunks", [])]
        return dict(text=text, words=words, language=None, complete=complete,
                    aligned=not (times.get("unaligned_words") or times.get("alignment_error")))
    return recognize


def gigaam(root):
    from transformers import AutoModel
    model = AutoModel.from_pretrained(root, local_files_only=True, trust_remote_code=True,
                                      device="cpu", language="auto").eval()

    def recognize(audio, language):
        # Both GigaAM paths otherwise spawn ffmpeg by name. Supply the exact decoded tensor in this process.
        module = sys.modules[type(model).__module__]
        if not callable(getattr(module, "load_audio", None)):
            raise RuntimeError("Unsupported GigaAM loader")
        module.load_audio = lambda path: torch.from_numpy(audio)
        if len(audio) <= 30 * 16000:
            parts = [model.transcribe("window.wav", word_timestamps=True, language=language)["e2e"]]
        else:
            parts = model.transcribe_longform("window.wav", word_timestamps=True, language=language)["e2e"].segments
        words = [dict(text=w.text, start=w.start, end=w.end) for part in parts for w in (part.words or [])]
        return dict(text=" ".join(part.text for part in parts), words=words, language=None, complete=True, aligned=True)
    return recognize


def qwen(root, aligner):
    from qwen_asr import Qwen3ASRModel
    options = dict(dtype=torch.float32, device_map="cpu", local_files_only=True)
    model = Qwen3ASRModel.from_pretrained(root, **options, forced_aligner=aligner, forced_aligner_kwargs=options,
                                         max_inference_batch_size=1, max_new_tokens=1024)
    # The high-level result omits the stop reason. Refuse a token-limit cutoff before forced alignment.
    generate = model.model.generate
    def checked_generate(**kwargs):
        output = generate(**kwargs)
        eos = model.model.generation_config.eos_token_id
        if not isinstance(eos, list):
            eos = [eos]
        if any(row[-1] not in eos for row in output.sequences.tolist()):
            raise ValueError("Incomplete ASR generation")
        return output
    model.model.generate = checked_generate

    def recognize(audio, language):
        if language != "en" or len(audio) > 11 * 16000:
            raise ValueError("Expected a short English CPU window")
        result, = model.transcribe(audio=(audio, 16000), language="English", return_time_stamps=True)
        words = [dict(text=w.text, start=w.start_time, end=w.end_time) for w in (result.time_stamps or [])]
        return dict(text=result.text, words=words, language=None, complete=True, aligned=True)
    return recognize


def main():
    global torch
    start = time.perf_counter()
    sys.addaudithook(offline)
    import numpy as np
    import torch
    if torch.version.cuda is not None or torch.version.hip is not None:
        raise RuntimeError("A CPU-only PyTorch build is required")
    torch.set_num_threads(min(8, os.cpu_count() or 1))
    family, language, *roots = sys.argv[1:]
    with wave.open("window.wav", "rb") as stream:
        if (stream.getframerate(), stream.getnchannels(), stream.getsampwidth()) != (16000, 1, 2):
            raise ValueError("Expected mono PCM16 at 16 kHz")
        pcm = stream.readframes(120 * 16000 + 1)
    if not pcm or len(pcm) > 120 * 32000:
        raise ValueError("Invalid window length")
    audio = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768
    recognize = {"cohere": cohere, "gigaam": gigaam, "qwen": qwen}[family](*roots)
    ready = time.perf_counter()
    with torch.inference_mode():
        result = recognize(audio, language)
    return dict(**result, device="cpu", torchVersion=torch.__version__, samples=len(audio),
                pcmSha256=hashlib.sha256(pcm).hexdigest(), peakBytes=peak_bytes(),
                loadMs=round(1000*(ready-start)), computeMs=round(1000*(time.perf_counter()-ready)))


if __name__ == "__main__":
    with contextlib.redirect_stdout(sys.stderr):
        output = main()
    print(json.dumps(output, allow_nan=False))
