import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createBridgeController } from './controller.mjs';
import { createOrdinaryConnection, createCpuRoute } from './cpu-route.mjs';
import { createGpuRoute, createGpuDraftConnector } from './gpu-route.mjs';
import { createGpuProvision } from './gpu-provision.mjs';
import { createWorkflowStore } from './journal.mjs';
import { publishTranslation } from './publish.mjs';

const execute = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const nativeOrigin = 'http://127.0.0.1:1236';
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const languageAliases = { eng:'en', rus:'ru', zho:'zh', chi:'zh', jpn:'ja', kor:'ko',
  deu:'de', ger:'de', fra:'fr', fre:'fr', spa:'es', ita:'it', por:'pt', ukr:'uk', pol:'pl', hin:'hi' };

function requireValue(condition, message) {
  if (!condition) throw Error(message);
}

function samePath(left, right) {
  return relative(resolve(left), resolve(right)) === '';
}

async function json(path) {
  return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
}

async function fileHash(path, signal) {
  const hash = createHash('sha256');
  const input = createReadStream(path, { signal });
  for await (const chunk of input) hash.update(chunk);
  return hash.digest('hex');
}

function within(root, candidate) {
  const tail = relative(root, candidate);
  return tail !== '' && !isAbsolute(tail) && tail !== '..' && !tail.startsWith('..' + sep);
}

export function createMediaAccess({ roots, testRoots = [], ffprobe, defaultSourceLanguage, runProbe = execute }) {
  function validatePurpose(physical, purpose) {
    const testMedia = testRoots.some(root => within(root, physical));
    if ((purpose === 'final' && testMedia) || (purpose === 'test' && !testMedia)) {
      const message = testMedia ? 'Media under a configured test root requires test publication'
        : 'Test publication requires media under a configured test root';
      throw Object.assign(Error(message), { code: 'media_purpose_mismatch' });
    }
  }

  return {
    async inspectMedia(path, context, purpose = 'final') {
      const { signal } = context;
      const physical = await realpath(path);
      requireValue(roots.some(root => within(root, physical)) && (await stat(physical)).isFile(),
        'The video or audio file is outside the configured local media roots');
      validatePurpose(physical, purpose);
      if (purpose === 'final' && !samePath(path, physical)) {
        throw Object.assign(Error('Final publication requires the exact original media path'), { code: 'media_path_alias' });
      }
      const { stdout } = await runProbe(ffprobe, ['-v', 'error', '-protocol_whitelist', 'file',
        '-select_streams', 'a', '-show_entries',
        'stream=index:stream_tags=language:stream_disposition=default:format=duration', '-of', 'json', physical],
      { timeout: 20_000, maxBuffer: 131_072, windowsHide: true, signal });
      const { streams, format } = JSON.parse(stdout);
      requireValue(Array.isArray(streams) && streams.length > 0 &&
        streams.every(stream => Number.isSafeInteger(stream.index) && stream.index >= 0),
      'The media file has no usable audio stream');
      const stream = streams.find(item => item.disposition?.default === 1) ?? streams[0];
      const tag = String(stream.tags?.language ?? '').toLowerCase();
      const sourceLanguage = /^[a-z]{2}$/.test(tag) ? tag : (languageAliases[tag] ?? defaultSourceLanguage);
      const durationMs = Math.round(Number(format?.duration) * 1000);
      return { mediaPath: physical, sourceRevision: await fileHash(physical, signal),
        streamIndex: stream.index, sourceLanguage,
        ...(Number.isSafeInteger(durationMs) && durationMs > 0 ? { durationMs } : {}) };
    },

    async verifySource(file, purpose) {
      const path = await realpath(file.mediaPath);
      validatePurpose(path, purpose);
      requireValue(samePath(file.mediaPath, path) && roots.some(root => within(root, path)) &&
        (await stat(path)).isFile() && (await fileHash(path)) === file.sourceRevision,
      'The physical media source or its SHA-256 changed');
    },
  };
}

export function createBrokerStatus({ keyPath, whisperRoutes, fetchImpl = fetch }) {
  return async ({ batchId, sessionId, provider, model, expectedPlanDigest, signal }) => {
    const route = whisperRoutes[provider];
    requireValue(route?.model === model, 'Unknown native broker recovery route');
    const key = (await readFile(keyPath, 'utf8')).trim();
    requireValue(key.length > 16 && !/[\r\n]/.test(key), 'Local broker credential unavailable');
    const identity = new URLSearchParams({ jobId: batchId, ownerSessionId: sessionId });
    const timeout = AbortSignal.timeout(12_000);
    const response = await fetchImpl(nativeOrigin + '/admin/external-gpu/whisper-status?' + identity, {
      headers: { authorization: 'Bearer ' + key }, redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (response.status === 404) {
      throw Object.assign(Error('The broker did not find the original GPU admission. Verify its saved receipt and check the same workflow status again.'), {
        code: 'gpu_admission_unconfirmed', retryable: true,
      });
    }
    requireValue(response.ok, 'Broker status read failed with HTTP ' + response.status);
    const { externalGpu: state } = await response.json();
    requireValue(state?.mode === 'llplayer-whisper-v1' && state.jobId === batchId &&
      state.ownerSessionId === sessionId && state.expectedModelKey === model &&
      state.canonicalRole === route.role && state.planDigest === expectedPlanDigest,
    'The broker recovery receipt is outside the original admission');
    if (state.phase !== 'COMPLETE') return null;
    return { batchId, sessionId, status: state.result?.status, files: state.result?.files,
      submitOutcome: state.submitOutcome, cancelRequested: state.cancelRequested,
      leaseId: state.leaseId, cleanup: state.cleanupProof, restore: state.restoreProof };
  };
}

async function checkMissingOutput(path) {
  try { await stat(path); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  throw Object.assign(Error('The destination SRT already exists'), { code: 'output_exists' });
}

export async function loadRuntime(nativeProjectDirectory) {
  const project = await realpath(join(here, '..', '..'));
  requireValue(samePath(project, await realpath(nativeProjectDirectory)), 'The native OpenCode project does not own this bridge');
  const settings = await json(join(here, 'runtime-settings.json'));
  const { testMediaRoots = [], gpuWorker } = settings;
  const fixedPaths = [settings.stateDirectory, settings.ffprobe, settings.brokerSettingsFile,
    settings.brokerKeyPath, settings.desktopPointer, settings.cpu?.discoveryFile,
    settings.cpu?.configDirectory, settings.cpu?.stateDirectory];
  requireValue(fixedPaths.every(path => typeof path === 'string' && isAbsolute(path)) &&
    Array.isArray(settings.mediaRoots) && settings.mediaRoots.length > 0 &&
    settings.mediaRoots.every(path => typeof path === 'string' && isAbsolute(path)) &&
    Array.isArray(testMediaRoots) && testMediaRoots.every(path => typeof path === 'string' && isAbsolute(path)) &&
    /^[a-z]{2}$/.test(settings.defaultSourceLanguage), 'The local bridge policy is invalid');
  requireValue(gpuWorker === undefined || (typeof gpuWorker?.registryDirectory === 'string' &&
    isAbsolute(gpuWorker.registryDirectory) && !samePath(gpuWorker.registryDirectory, settings.stateDirectory) &&
    typeof gpuWorker?.receipt?.path === 'string' && isAbsolute(gpuWorker.receipt.path) &&
    /^[a-f0-9]{64}$/i.test(gpuWorker.receipt.sha256) && (gpuWorker.previousBrokerSettingsFile === undefined ||
      (typeof gpuWorker.previousBrokerSettingsFile === 'string' && isAbsolute(gpuWorker.previousBrokerSettingsFile)))),
  'The dedicated GPU worker policy is invalid');
  const roots = await Promise.all(settings.mediaRoots.map(path => realpath(path)));
  const testRoots = await Promise.all(testMediaRoots.map(async path => {
    const root = await realpath(path);
    requireValue((await stat(root)).isDirectory(), 'Each test media root must be a physical directory');
    return root;
  }));
  requireValue(testRoots.every(testRoot => roots.some(root => samePath(root, testRoot) || within(root, testRoot))),
    'The test media roots must be inside the configured local media roots');
  const store = createWorkflowStore(settings.stateDirectory);
  const gpuStore = gpuWorker ? createWorkflowStore(gpuWorker.registryDirectory) : store;
  const media = createMediaAccess({ roots, testRoots, ffprobe: settings.ffprobe,
    defaultSourceLanguage: settings.defaultSourceLanguage });
  const installed = (folder, file) => import(pathToFileURL(join(here, '..', folder, file)).href);
  const [{ createLlplayerMcp }, { verifyExportReceipt }, { createWhisperBatchClient, whisperRoutes }] = await Promise.all([
    installed('llplayer-mcp', 'client/llplayer-mcp.mjs'), installed('llplayer-mcp', 'adapter/index.mjs'),
    installed('managed-whisper', 'whisper-batch-client.mjs'),
  ]);
  const provision = createGpuProvision({
    settingsFile: settings.brokerSettingsFile, desktopPointer: settings.desktopPointer,
    registryDir: gpuWorker?.registryDirectory ?? settings.stateDirectory, workerReceipt: gpuWorker?.receipt,
    async withLock(key, callback) {
      const locked = await gpuStore.withLock(key, callback);
      requireValue(!locked?.busy, 'The dedicated GPU host is being provisioned');
      return locked;
    },
  });
  const previousSettingsFile = gpuWorker?.previousBrokerSettingsFile;
  const previousProvision = previousSettingsFile && createGpuProvision({
    settingsFile: previousSettingsFile, desktopPointer: settings.desktopPointer,
    registryDir: settings.stateDirectory, withLock: store.withLock,
  });
  async function readJournal(broker, batchId) {
    requireValue(isAbsolute(broker.stateDirectory), 'Invalid local broker journal directory');
    return json(join(broker.stateDirectory, batchId + '.json'));
  }
  const mainBroker = createWhisperBatchClient({ keyPath: settings.brokerKeyPath });
  const cpu = createCpuRoute({ connect: createOrdinaryConnection(settings.cpu), createClient: createLlplayerMcp,
    checkMedia: media.verifySource });
  const gpu = createGpuRoute({
    resolveLocalRoute: context => context.nativeRoute,
    provision: provision.prepare, broker: { run: mainBroker.run, status: createBrokerStatus({
      keyPath: settings.brokerKeyPath, whisperRoutes,
    }) },
    async readBrokerJournal({ batchId }) {
      requireValue(uuid.test(batchId), 'Invalid local broker journal ID');
      const broker = await json(settings.brokerSettingsFile);
      try { return await readJournal(broker, batchId); }
      catch (error) {
        if (!previousSettingsFile || error.code !== 'ENOENT') throw error;
        return readJournal(await json(previousSettingsFile), batchId);
      }
    },
    connectDraft: createGpuDraftConnector({ createClient: createLlplayerMcp,
      async connect(binding, signal) {
        if (previousProvision && typeof binding?.stateDirectory === 'string') {
          const current = await json(settings.brokerSettingsFile);
          if (!samePath(binding.stateDirectory, current.controlStateDirectory)) {
            const previous = await json(previousSettingsFile);
            if (samePath(binding.stateDirectory, previous.controlStateDirectory))
              return previousProvision.connect(binding, signal);
          }
        }
        return provision.connect(binding, signal);
      },
    }),
  });
  const controller = createBridgeController({ store, routes: { cpu, gpu }, ...media, publish: publishTranslation,
    verifyExportReceipt, checkMissingOutput });
  // Startup cleanup of media claims left by a previous boot or a dead process.
  await controller.recoverClaims().catch(() => {});
  return controller;
}
