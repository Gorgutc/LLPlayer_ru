import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import test from 'node:test';
import { recheckWindow } from './project/.opencode/skills/llplayer-subtitles/recheck-window.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'llplayer-recheck-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mediaRoot = join(root, 'originals');
  const testRoot = join(mediaRoot, 'probes');
  const modelRoot = join(root, 'models');
  const cpu = join(root, 'cpu');
  const stateDirectory = join(root, 'state');
  const model = join(modelRoot, 'faster-whisper-large-v3');
  for (const path of [testRoot, model, cpu, stateDirectory]) await mkdir(path, { recursive: true });
  const input = join(mediaRoot, 'lesson.wav');
  const testInput = join(testRoot, 'probe.wav');
  const unrelated = join(root, 'unrelated.wav');
  const ffprobe = join(root, 'ffprobe.exe');
  const ffmpeg = join(root, 'ffmpeg.exe');
  const engine = join(root, 'faster-whisper-xxl.exe');
  for (const path of [input, testInput, unrelated, ffmpeg, ffprobe, engine,
    ...['config.json', 'model.bin', 'preprocessor_config.json', 'tokenizer.json', 'vocabulary.json']
      .map(name => join(model, name))]) await writeFile(path, 'fixture');
  const settingsPath = join(root, 'runtime-settings.json');
  await writeFile(settingsPath, JSON.stringify({
    stateDirectory, mediaRoots: [mediaRoot], testMediaRoots: [testRoot], ffprobe, cpu: { configDirectory: cpu },
  }));
  const profilePath = join(cpu, 'LLPlayer.Recognition.json');
  const profile = {
    ASREngine: 'FasterWhisper',
    Whisper: { Translate: false, LanguageDetection: true },
    FasterWhisper: {
      UseManualEngine: true, ManualEnginePath: engine, UseManualModel: true, ManualModelDir: modelRoot,
      Model: 'large-v3', AntiHallucination: true, Prompt: '',
      ExtraArguments: '--device cpu --compute_type float32 --threads 16 --hallucination_silence_threshold 3',
    },
  };
  await writeFile(profilePath, JSON.stringify(profile));
  const calls = [];
  const run = async (file, args, options) => {
    calls.push({ file, args, options });
    if (relative(file, ffprobe) === '') return { stdout: JSON.stringify({
      format: { duration: '45.5' }, streams: [{ index: 3 }, { index: 8, disposition: { default: 1 } }],
    }) };
    if (relative(file, ffmpeg) === '') {
      await writeFile(args.at(-1), 'derived PCM');
      return { stdout: '' };
    }
    assert.equal(relative(file, engine), '');
    const outputDir = args[args.indexOf('--output_dir') + 1];
    await writeFile(join(outputDir, 'window.json'), JSON.stringify({
      language: 'en', segments: [{ start: 1.25, end: 2.5, text: ' recovered words ' }],
    }));
    return { stdout: '' };
  };
  const options = { settingsPath, run };
  return { input, testInput, unrelated, calls, options, profilePath, profile, stateDirectory };
}

test('isolates the CPU prompt override and reports only absolute-time candidates', async t => {
  const f = await fixture(t);
  const before = await readFile(f.profilePath);
  const result = await recheckWindow([f.input, '7.25', '20', 'en', '3'], f.options);
  const [, extract, native] = f.calls;
  assert.deepEqual(extract.args.slice(extract.args.indexOf('-map'), extract.args.indexOf('-map') + 2), ['-map', '0:3']);
  assert.deepEqual(native.args.slice(native.args.indexOf('--initial_prompt'), native.args.indexOf('--initial_prompt') + 2),
    ['--initial_prompt', 'None']);
  assert.equal(native.args.filter(arg => arg === '--initial_prompt').length, 1);
  for (const [flag, value] of [['--device', 'cpu'], ['--threads', '16'],
    ['--no_speech_threshold', '0.4'], ['--hallucination_silence_threshold', '3']]) {
    assert.equal(native.args[native.args.indexOf(flag) + 1], value);
  }
  assert.equal(native.options.env.HF_HUB_OFFLINE, '1');
  assert.equal(native.options.env.TRANSFORMERS_OFFLINE, '1');
  assert.equal(native.options.shell, false);
  assert.equal(result.kind, 'recognition-candidate');
  assert.equal(result.streamIndex, 3);
  assert.deepEqual(result.segments, [{ startSeconds: 8.5, endSeconds: 9.75, text: 'recovered words' }]);
  assert.equal(basename(dirname(result.receiptPath)), basename(result.outputDirectory));
  assert.deepEqual((await readdir(result.outputDirectory)).sort(), ['receipt.json', 'window.json', 'window.wav']);
  assert.deepEqual(await readFile(f.profilePath), before);
  assert.equal(await readFile(f.input, 'utf8'), 'fixture');
});

test('uses the default track, omits explicit language for auto, and does not publish', async t => {
  const f = await fixture(t);
  const result = await recheckWindow([f.input, '0', '10', 'auto'], f.options);
  assert.equal(result.streamIndex, 8);
  assert.ok(!f.calls.at(-1).args.includes('--language'));
  assert.equal(f.calls.at(-1).args[f.calls.at(-1).args.indexOf('--output_format') + 1], 'json');
});

test('rejects out-of-policy input before processing', async t => {
  const f = await fixture(t);
  for (const argv of [
    [f.input, '0', '121', 'en'], [f.input, '5', '5', 'en'], [f.input, '0', '5', 'English'],
    [f.input, '0', '50', 'en'], [f.input, '0', '5', 'en', '6'], [f.input, '-1', '5', 'en'],
    [f.unrelated, '0', '5', 'en'], [f.testInput, '0', '5', 'en'],
  ]) await assert.rejects(recheckWindow(argv, f.options));
  assert.ok(f.calls.every(call => basename(call.file) === 'ffprobe.exe'));
  assert.deepEqual(await readdir(f.stateDirectory), []);
});

test('rejects unfamiliar CPU profile flags without launching native commands', async t => {
  const f = await fixture(t);
  f.profile.FasterWhisper.ExtraArguments += ' --output_dir unexpected';
  await writeFile(f.profilePath, JSON.stringify(f.profile));
  await assert.rejects(recheckWindow([f.input, '0', '5', 'en'], f.options), /profile/i);
  assert.deepEqual(f.calls, []);
});
