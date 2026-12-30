import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const script = fileURLToPath(import.meta.url);
const installedSettings = join(dirname(script), '..', '..', 'bridge-controller', 'runtime-settings.json');
const options = { shell: false, windowsHide: true, maxBuffer: 2 * 1024 * 1024 };
const numeric = /^\d+(?:\.\d+)?$/;
const cpuFlags = new Map([
  ['--device', value => value === 'cpu'],
  ['--compute_type', value => ['float32', 'int8', 'int8_float32'].includes(value)],
  ['--threads', value => /^\d+$/.test(value) && Number(value) >= 1],
  ['--hallucination_silence_threshold', value => numeric.test(value) && Number.isFinite(Number(value))],
]);
const antiHallucination = [
  '--condition_on_previous_text', 'False', '--no_speech_threshold', '0.4', '--vad_threshold', '0.35',
];

function requireValue(condition, message) {
  if (!condition) throw Error(message);
}

function within(root, candidate) {
  const tail = relative(root, candidate);
  return tail !== '' && !isAbsolute(tail) && tail !== '..' && !tail.startsWith('..' + sep);
}

function parseWindow([media, from, to, language, stream, ...extra]) {
  requireValue(typeof media === 'string' && isAbsolute(media) && numeric.test(from) && numeric.test(to) &&
    /^(?:auto|[a-z]{2})$/.test(language) && (stream === undefined || /^\d+$/.test(stream)) && !extra.length,
  'Usage: node recheck-window.mjs <absolute media> <startSeconds> <endSeconds> <language|auto> [audioStreamIndex] [--test]');
  const start = Number(from);
  const end = Number(to);
  const streamIndex = stream === undefined ? undefined : Number(stream);
  requireValue(Number.isFinite(start) && Number.isFinite(end) && end > start && end - start <= 120 &&
    (streamIndex === undefined || Number.isSafeInteger(streamIndex)), 'Invalid window or stream index (maximum 120 seconds)');
  return { media, start, end, language, streamIndex };
}

function parseJson(raw) {
  return JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
}

function sha(raw) {
  return createHash('sha256').update(raw).digest('hex');
}

async function fileHash(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function physical(path, type) {
  requireValue(typeof path === 'string' && isAbsolute(path), 'An absolute local path is required');
  const result = await realpath(path);
  const info = await stat(result);
  requireValue(type === 'directory' ? info.isDirectory() : info.isFile(), 'Unexpected file or directory type');
  return result;
}

function profileArguments(profile, language) {
  const { FasterWhisper: config, Whisper: whisper } = profile;
  requireValue(profile.ASREngine === 'FasterWhisper' && config?.UseManualEngine === true &&
    config.UseManualModel === true && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(config.Model) &&
    typeof config.AntiHallucination === 'boolean' && typeof config.ExtraArguments === 'string' &&
    whisper?.Translate === false && typeof whisper.LanguageDetection === 'boolean' &&
    (whisper.LanguageDetection || language === whisper.Language),
  'The local CPU recognition profile is unsupported for this isolated pass');
  const tokens = config.ExtraArguments.trim().split(/\s+/);
  const seen = new Set();
  for (let index = 0; index < tokens.length; index += 2) {
    const [flag, value] = tokens.slice(index, index + 2);
    requireValue(value !== undefined && cpuFlags.get(flag)?.(value) && !seen.has(flag),
      'The local CPU profile contains unsupported or duplicate ExtraArguments');
    seen.add(flag);
  }
  requireValue(seen.has('--device'), 'The local CPU profile must explicitly select CPU');
  return [...(config.AntiHallucination ? antiHallucination : []), ...tokens];
}

function selectStream(probe, requested, end) {
  const duration = Number(probe.format?.duration);
  requireValue(Number.isFinite(duration) && end <= duration + 0.001,
    'The requested window extends beyond the source duration or duration is unknown');
  const streams = probe.streams;
  requireValue(Array.isArray(streams) && streams.length > 0 &&
    streams.every(stream => Number.isSafeInteger(stream.index) && stream.index >= 0),
  'The original media has no usable audio track');
  const selected = requested === undefined
    ? streams.find(stream => stream.disposition?.default === 1) ?? streams[0]
    : streams.find(stream => stream.index === requested);
  requireValue(selected, 'The requested global stream index is not an audio stream');
  return selected.index;
}

function absoluteSegments(raw, start, end) {
  requireValue(Array.isArray(raw.segments), 'Native recognizer did not produce JSON segments');
  const seconds = value => Math.round(value * 1000) / 1000;
  return raw.segments.flatMap(segment => {
    requireValue(Number.isFinite(segment.start) && Number.isFinite(segment.end) && segment.start >= 0 &&
      segment.end >= segment.start && segment.end <= end - start + 0.25 && typeof segment.text === 'string',
    'Native recognizer returned an invalid segment');
    const startSeconds = seconds(start + segment.start);
    const endSeconds = seconds(Math.min(end, start + segment.end));
    const text = segment.text.trim();
    return text && endSeconds > startSeconds ? [{ startSeconds, endSeconds, text }] : [];
  });
}

async function whisperProfile(settings, language, expectedProfileSha256) {
  const cpuDirectory = await physical(settings.cpu?.configDirectory, 'directory');
  const profileRaw = await readFile(join(cpuDirectory, 'LLPlayer.Recognition.json'));
  if (expectedProfileSha256!==undefined && sha(profileRaw)!==expectedProfileSha256)
    throw Object.assign(Error('The accepted CPU Whisper profile changed'),{code:'witness_profile_changed'});
  const profile = parseJson(profileRaw);
  const nativeArgs = profileArguments(profile, language);
  const config = profile.FasterWhisper;
  const engine = await physical(config.ManualEnginePath, 'file');
  requireValue(basename(engine).toLowerCase() === 'faster-whisper-xxl.exe', 'The local XXL engine is required');
  const modelRoot = await physical(config.ManualModelDir, 'directory');
  const modelDir = await physical(join(modelRoot, 'faster-whisper-' + config.Model), 'directory');
  for (const name of ['config.json', 'model.bin', 'preprocessor_config.json', 'tokenizer.json', 'vocabulary.json']) {
    const local = await physical(join(modelDir, name), 'file');
    requireValue(within(modelRoot, local) && (await stat(local)).size > 0, 'The local model is incomplete');
  }
  return {profileRaw,config,nativeArgs,engine,modelRoot};
}

export async function recheckWindow(argv, { settingsPath = installedSettings, run = execute,
  witness, capturePcm = false, expectedSourceSha256, expectedProfileSha256, signal } = {}) {
  const test = argv.at(-1) === '--test';
  const requested = parseWindow(test ? argv.slice(0,-1) : argv);
  const settings = parseJson(await readFile(settingsPath));
  requireValue(Array.isArray(settings.mediaRoots) && settings.mediaRoots.length > 0 &&
    Array.isArray(settings.testMediaRoots ?? []), 'Invalid local bridge media policy');
  const roots = await Promise.all(settings.mediaRoots.map(path => physical(path, 'directory')));
  const testRoots = await Promise.all((settings.testMediaRoots ?? []).map(path => physical(path, 'directory')));
  const mediaPath = await physical(requested.media, 'file');
  requireValue(relative(resolve(requested.media), mediaPath) === '' &&
    roots.some(root => within(root, mediaPath)) && testRoots.some(root => within(root, mediaPath)) === test,
  'Use the exact original under a configured media root. Use --test only with a configured test clip.');

  const whisper = witness ? null : await whisperProfile(settings,requested.language,expectedProfileSha256)
    .catch(error=>{
      if (capturePcm && error.code==='ENOENT') error.code='witness_missing';
      throw error;
    });
  const ffprobe = await physical(settings.ffprobe, 'file');
  const ffmpeg = await physical(join(dirname(ffprobe), 'ffmpeg.exe'), 'file');
  const { stdout } = await run(ffprobe, ['-v', 'error', '-protocol_whitelist', 'file', '-select_streams', 'a',
    '-show_entries', 'format=duration:stream=index:stream_disposition=default', '-of', 'json', mediaPath],
  { ...options, signal, timeout: 20_000 });
  const streamIndex = selectStream(JSON.parse(stdout), requested.streamIndex, requested.end);

  const state = await physical(settings.stateDirectory, 'directory');
  const rechecks = join(state, 'asr-recheck');
  await mkdir(rechecks, { recursive: true });
  requireValue(relative(rechecks, await realpath(rechecks)) === '', 'The recheck directory must be physical');
  const receiptId = randomUUID();
  const outputDirectory = join(rechecks, receiptId);
  await mkdir(outputDirectory);
  const windowPath = join(outputDirectory, 'window.wav');
  const rawJsonPath = join(outputDirectory, 'window.json');
  const receiptPath = join(outputDirectory, 'receipt.json');
  const sourceInfo = await stat(mediaPath, { bigint: true });
  const sourceSha256 = await fileHash(mediaPath);
  requireValue(expectedSourceSha256===undefined || sourceSha256===expectedSourceSha256,
    'The selected source revision changed');
  await run(ffmpeg, ['-nostdin', '-v', 'error', '-n', '-protocol_whitelist', 'file',
    '-ss', String(requested.start), '-i', mediaPath, '-t', String(requested.end - requested.start),
    '-map', '0:' + streamIndex, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', windowPath],
  { ...options, signal, timeout: 60_000, cwd: outputDirectory });
  const after = await stat(mediaPath, { bigint: true });
  requireValue(sourceInfo.size === after.size && sourceInfo.mtimeNs === after.mtimeNs &&
    sourceInfo.ctimeNs === after.ctimeNs, 'The original media changed during extraction');

  const source = {kind:'recognition-candidate',receiptId,purpose:test ? 'test' : 'final',mediaPath,sourceSha256,
    streamIndex,windowStartSeconds:requested.start,windowEndSeconds:requested.end,language:requested.language,
    outputDirectory,rawJsonPath,receiptPath};
  const save = async result => {
    const body = `${JSON.stringify(result,null,2)}\n`;
    await writeFile(receiptPath,body,{flag:'wx'});
    return witness || capturePcm ? {...result,receiptSha256:sha(body)} : result;
  };
  if (witness || capturePcm) {
    const inSource = settingsPath !== installedSettings &&
      import.meta.url.endsWith('/bridge-controller/project/.opencode/skills/llplayer-subtitles/recheck-window.mjs');
    const {pcmFor,runWitness} = inSource ? await import('../../../../witness-window.mjs') :
      await import('../../bridge-controller/witness-window.mjs');
    const pcm = await pcmFor(windowPath);
    requireValue(Math.abs(pcm.length/2-(requested.end-requested.start)*16000)<=16,'Incomplete CPU audio window');
    if (witness) return save(await runWitness({settings,witness,source,pcm,run,signal}));
    Object.assign(source,{pcmSha256:sha(pcm),samples:pcm.length/2});
  }
  const {profileRaw,config,nativeArgs,engine,modelRoot} = whisper;
  const args = [windowPath, '--output_dir', outputDirectory, '--output_format', 'json', '--verbose', 'False',
    '--word_timestamps', 'True', '--beep_off', '--model', config.Model, '--model_dir', modelRoot,
    ...nativeArgs, '--initial_prompt', 'None'];
  if (requested.language !== 'auto') args.push('--language', requested.language);
  await run(engine, args, { ...options, signal, timeout: 480_000, cwd: outputDirectory, env: {
    ...process.env, CUDA_VISIBLE_DEVICES:'-1', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', PYTHONIOENCODING: 'utf-8',
  } });
  const rawJson = await readFile(rawJsonPath);
  const raw = parseJson(rawJson);
  return save({
    ...source, language: raw.language ?? null,
    profileSha256: sha(profileRaw), nativeArgs: args, rawJsonSha256: sha(rawJson),
    segments: absoluteSegments(raw, requested.start, requested.end),
  });
}

if (process.argv[1] && relative(resolve(process.argv[1]), script) === '') {
  try {
    const result = await recheckWindow(process.argv.slice(2));
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
