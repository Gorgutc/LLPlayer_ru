import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, resolve, win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { omissionDetection, omissionsReadTool, readOwnedOmissions } from './asr-omissions.mjs';

const recognitionOperation = 'recognition.start';
const terminalFailure = new Set(['failed', 'cancelled']);
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const digest = /^[a-f0-9]{64}$/i;
const operations = new Map([
  ['llplayer_media_probe', 'media.probe'],
  ['llplayer_recognition_start', recognitionOperation],
  [omissionsReadTool, 'recognition.omissions.read'],
  ['llplayer_translation_document_read', 'translation.document.read'],
  ['llplayer_translation_document_apply', 'translation.document.apply'],
  ['llplayer_translation_document_commit', 'translation.document.commit'],
  ['llplayer_subtitles_document_read', 'subtitles.document.read'],
  ['llplayer_export_subtitles', 'export.subtitles'],
]);
const documentOperations = new Set([...operations.keys()].filter(name =>
  name.includes('_document_') || name === 'llplayer_export_subtitles'));

function fail(code, message, details = {}) {
  throw Object.assign(new Error(message), { code, ...details });
}

const isWindowsPath = value => typeof value === 'string' && /^[a-z]:[\\/]/i.test(value);
const isLocalPath = value => typeof value === 'string' && (isWindowsPath(value) || isAbsolute(value)) &&
  !/^[\\/]{2}|[\x00-\x1f]/.test(value);
const key = value => isWindowsPath(value) ? win32.normalize(value).toLowerCase()
  : isLocalPath(value) ? resolve(value) : null;
const samePath = (a, b) => key(a) !== null && key(a) === key(b);
const sameId = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const sameDigest = (a, b) => typeof a === 'string' && typeof b === 'string' && digest.test(a) &&
  digest.test(b) && a.toLowerCase() === b.toLowerCase();

function sibling(mediaPath) {
  const windows = isWindowsPath(mediaPath);
  const { dir, name } = (windows ? win32.parse : parse)(mediaPath);
  return (windows ? win32.join : join)(dir, name + '.ru.srt');
}

async function physicalFile(path) {
  if (!isLocalPath(path)) return false;
  const base = await lstat(path);
  return base.isFile() && !base.isSymbolicLink() && samePath(path, await realpath(path));
}

async function checkPhysicalMedia(file) {
  if (!await physicalFile(file.mediaPath)) {
    fail('source_not_physical', 'The selected CPU media source is not a physical local file.');
  }
}

function hasExplicitCpu(args) {
  if (typeof args !== 'string' || /["'\x00-\x08\x0a-\x1f\x7f]/.test(args)) return false;
  const tokens = args.trim().split(/[ \t]+/);
  let devices = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const equals = token.indexOf('=');
    const name = equals < 0 ? token : token.slice(0, equals);
    if (name === '--') return false;
    if (name === '--device') {
      const value = equals < 0 ? tokens[++i] : token.slice(equals + 1);
      if (value !== 'cpu' || ++devices !== 1) return false;
    } else if (name.startsWith('--') && '--device'.startsWith(name.toLowerCase())) {
      return false;
    }
  }
  return devices === 1;
}

function isExistingProcess(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

function launchCpuWorker(executable, args, options) {
  return new Promise((done, failLaunch) => {
    const worker = spawn(executable, args, { ...options, detached: true, windowsHide: true, stdio: 'ignore' });
    worker.once('error', failLaunch);
    worker.once('spawn', () => {
      worker.unref();
      done();
    });
  });
}

async function matchesExecutable(path, expected) {
  try {
    if (!await physicalFile(path)) return false;
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return sameDigest(hash.digest('hex'), expected);
  } catch {
    return false;
  }
}

async function isPhysicalDirectory(path) {
  try {
    const stat = await lstat(path);
    return stat.isDirectory() && !stat.isSymbolicLink() && samePath(path, await realpath(path));
  } catch {
    return false;
  }
}

export function createOrdinaryConnection({ discoveryFile, configDirectory, stateDirectory, hostExecutable,
  hostExecutableSha256, workerStateRoot, fetchImpl = globalThis.fetch, timeoutMs = 15_000, startupTimeoutMs = 30_000,
  launchHost = launchCpuWorker, isProcessRunning = isExistingProcess } = {}) {
  if (![discoveryFile, configDirectory, stateDirectory].every(isLocalPath)) {
    fail('cpu_profile_unavailable', 'Explicit local ordinary profile directories and discovery file are required.');
  }
  const paths = isWindowsPath(stateDirectory) ? win32 : { dirname, join, parse };
  const bootEnabled = hostExecutable !== undefined || hostExecutableSha256 !== undefined || workerStateRoot !== undefined;
  if (bootEnabled && (!isLocalPath(workerStateRoot) || !isLocalPath(hostExecutable) || !digest.test(hostExecutableSha256 ?? '') ||
      !/^LLPlayer\.ControlHost(?:\.exe)?$/i.test(paths.parse(hostExecutable).base) ||
      samePath(configDirectory, workerStateRoot) || !samePath(stateDirectory, paths.join(workerStateRoot, 'BrokerWorkerState')) ||
      !samePath(discoveryFile, paths.join(stateDirectory, 'BrokerControl', 'host.json')))) {
    fail('cpu_profile_unavailable', 'CPU startup requires an attested package and an isolated worker discovery path.');
  }
  const identity = createHash('sha256').update(JSON.stringify([key(configDirectory), key(stateDirectory)])).digest('hex');

  async function connectExisting(context = {}) {
    let metadata;
    try {
      metadata = await lstat(discoveryFile);
    } catch (error) {
      fail('cpu_profile_unavailable', 'The ordinary CPU ControlHost has no trusted discovery file.',
        { discoveryMissing: error.code === 'ENOENT' });
    }
    let binding;
    try {
      if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 16_384 ||
          !samePath(discoveryFile, await realpath(discoveryFile))) throw new Error();
      binding = JSON.parse((await readFile(discoveryFile, 'utf8')).replace(/^\uFEFF/, ''));
    } catch {
      fail('cpu_profile_unavailable', 'The ordinary CPU ControlHost has no trusted discovery file.');
    }
    if (binding?.apiVersion !== 1 || binding.profileId !== 'default' || !samePath(binding.configDirectory, configDirectory) ||
        typeof binding.instanceId !== 'string' || !uuidPattern.test(binding.instanceId) ||
        !Number.isSafeInteger(binding.processId) || binding.processId <= 0 ||
        typeof binding.address !== 'string' || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(binding.address) ||
        Number(binding.address.split(':').at(-1)) < 1 || Number(binding.address.split(':').at(-1)) > 65_535 ||
        typeof binding.credential !== 'string' || !digest.test(binding.credential)) {
      fail('cpu_profile_unavailable', 'The ordinary ControlHost discovery does not match the configured CPU profile.');
    }

    async function request(path, body, kind = 'read') {
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = context.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
      let response;
      try {
        response = await fetchImpl(binding.address + path, { method: body === undefined ? 'GET' : 'POST',
          headers: { authorization: 'Bearer ' + binding.credential, 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error', signal });
      } catch {
        fail('cpu_host_unavailable', 'The bound CPU ControlHost did not answer.', { transportUnavailable: true });
      }
      if (kind === 'job' && response.status === 404) {
        return { jobId: null, revision: null, value: null,
          error: { code: 'job_not_found', message: 'The ordinary profile does not confirm the recorded job.', retryable: false } };
      }
      if (!response.ok && !(kind === 'operation' && response.status === 409)) {
        fail('cpu_host_unavailable', 'The bound CPU ControlHost refused a request.');
      }
      try {
        return await response.json();
      } catch {
        fail('cpu_host_unavailable', 'The bound CPU ControlHost returned an unreadable response.');
      }
    }

    let live;
    try {
      live = await request('/v1/identity');
    } catch (error) {
      if (error.transportUnavailable) error.discoveryProcessId = binding.processId;
      throw error;
    }
    if (live?.apiVersion !== 1 || !sameId(live.instanceId, binding.instanceId) || live.processId !== binding.processId ||
        !samePath(live.stateDirectory, stateDirectory)) {
      fail('cpu_profile_unavailable', 'The live ordinary ControlHost does not own the configured CPU profile.');
    }

    const invoke = (operationId, args, requestId = randomUUID(), expectedRevision = null) =>
      request('/v1/operations', { requestId, operationId, scope: { profileId: 'default' }, expectedRevision, arguments: args }, 'operation');
    async function attestCpu() {
      const settings = await invoke('settings.read', { family: 'recognition' });
      const cpu = fields => typeof fields?.asrEngine === 'string' && fields.asrEngine.toLowerCase() === 'fasterwhisper' &&
        hasExplicitCpu(fields['fasterWhisper.extraArguments']);
      if (settings?.error !== null || settings.value?.family !== 'recognition' || settings.value.warning != null ||
          !cpu(settings.value.requested) || !cpu(settings.value.effective)) {
        fail('cpu_profile_unavailable', 'The ordinary ControlHost recognition settings must confirm explicit CPU FasterWhisper.');
      }
    }

    await attestCpu();
    const capabilities = await request('/v1/capabilities?profileId=default');
    const findCapability = id => capabilities?.operations?.find(item => item?.operation?.id === id);
    const physicalSource = new Map(['media.probe', recognitionOperation].map(id => {
      const capability = findCapability(id);
      if (!capability?.available || !capability.supported || !capability.inputSchema?.properties) {
        fail('cpu_profile_unavailable', 'The ordinary ControlHost did not publish the expected recognition schema.');
      }
      return [id, Object.hasOwn(capability.inputSchema.properties, 'requirePhysicalSource')];
    }));
    const omissionCapability = findCapability('recognition.omissions.read');
    const omissionsSupported = omissionCapability?.available === true && omissionCapability.supported === true &&
      Object.hasOwn(findCapability(recognitionOperation).inputSchema.properties, 'detectAsrOmissions');
    return { identity, instanceId: live.instanceId, omissionsSupported, call: async (name, args) => {
      if (name === 'llplayer_job_get' && uuidPattern.test(args.jobId ?? '') && args.sessionId == null) {
        const result = await request('/v1/jobs/' + args.jobId + '?profileId=default', undefined, 'job');
        return result?.jobId === null && result.error?.code === 'job_not_found' ? result
          : { jobId: null, revision: null, value: result, error: null };
      }
      const operation = operations.get(name);
      if (!operation || args.sessionId != null || !args.input) {
        fail('cpu_scope_mismatch', 'The request is outside the ordinary subtitle ControlHost route.');
      }
      if ((name === omissionsReadTool || operation === recognitionOperation && Object.hasOwn(args.input, 'detectAsrOmissions')) &&
          !omissionsSupported) fail('omissions_unsupported', 'The ordinary CPU ControlHost does not support omission checks.');
      if (operation === recognitionOperation) await attestCpu();
      const input = { ...args.input };
      if (physicalSource.get(operation) === false) delete input.requirePhysicalSource;
      return invoke(operation, input, args.requestId, args.expectedRevision);
    } };
  }

  let startup;
  const cold = error => error.discoveryMissing ||
    error.discoveryProcessId !== undefined && !isProcessRunning(error.discoveryProcessId);
  const canWaitForIdentity = error => error.discoveryMissing || error.discoveryProcessId !== undefined;

  async function bootstrap() {
    try {
      await connectExisting();
      return;
    } catch (error) {
      if (!cold(error)) throw error;
    }
    if (!await isPhysicalDirectory(workerStateRoot) || !await isPhysicalDirectory(configDirectory)) {
      fail('cpu_profile_unavailable', 'The CPU worker requires existing physical config and state directories.');
    }
    if (!await matchesExecutable(hostExecutable, hostExecutableSha256)) {
      fail('cpu_host_unavailable', 'The pinned CPU ControlHost executable failed its digest check.');
    }
    // An explicitly CPU-only worker must not inherit the GPU speech separator.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      !/^LLPLAYER_(CONFIG_DIR|HTDEMUCS_(PYTHON|CHECKPOINT|FFMPEG))$/i.test(name)));
    try {
      await launchHost(hostExecutable, ['--broker-serve', '--config-dir', configDirectory, '--state-dir', workerStateRoot],
        { cwd: paths.dirname(hostExecutable), env });
    } catch {
      fail('cpu_host_unavailable', 'The pinned CPU ControlHost worker could not be launched.');
    }
    const deadline = Date.now() + startupTimeoutMs;
    while (Date.now() < deadline) {
      try {
        await connectExisting({ signal: AbortSignal.timeout(Math.max(deadline - Date.now(), 1)) });
        return;
      } catch (error) {
        if (!canWaitForIdentity(error)) throw error;
      }
      await delay(100);
    }
    fail('cpu_host_unavailable', 'The pinned CPU ControlHost worker did not publish a live identity.');
  }

  return async function connect(context = {}) {
    try {
      return await connectExisting(context);
    } catch (error) {
      if (!bootEnabled || context.signal?.aborted || !cold(error)) throw error;
    }
    startup ??= bootstrap().finally(() => { startup = undefined; });
    await startup;
    return connectExisting(context);
  };
}

const sourceRecord = file => ({ mediaPath: file.mediaPath, sourceRevision: file.sourceRevision,
  ...(file.streamIndex === undefined ? {} : { streamIndex: file.streamIndex }),
  ...(file.sourceLanguage === undefined ? {} : { sourceLanguage: file.sourceLanguage }),
  ...(file.sourceLanguageTagged === undefined ? {} : { sourceLanguageTagged: file.sourceLanguageTagged }) });
// Only a source without a track tag lets Whisper detect its language; an older journal keeps its profile language.
const requestLanguage = source => source.sourceLanguageTagged === false ? undefined : source.sourceLanguage;

export function createCpuRoute({ connect, createClient, checkMedia = checkPhysicalMedia,
  uuid = randomUUID, pageSize = 32 } = {}) {
  if (typeof connect !== 'function' || typeof createClient !== 'function') {
    throw new TypeError('The CPU route requires an ordinary host connection and the shared LLPlayer client factory.');
  }

  async function attach(workflow, context) {
    if (workflow.compute !== 'cpu' || workflow.targetLanguage !== 'ru' || !Array.isArray(workflow.files) ||
        workflow.files.length === 0) fail('invalid_cpu_request', 'Choose the CPU recognition route and provide source files.');
    const binding = await connect(context);
    if (typeof binding?.identity !== 'string' || !binding.identity || typeof binding.call !== 'function') {
      fail('cpu_profile_unavailable', 'The ordinary CPU ControlHost did not attest its profile.');
    }
    const { detectAsrOmissions } = workflow;
    if (detectAsrOmissions !== undefined && typeof detectAsrOmissions !== 'boolean') {
      fail('invalid_arguments', 'detectAsrOmissions must be a boolean.');
    }
    const state = workflow.routeState?.profileIdentity === undefined ? { profileIdentity: binding.identity,
      ...(detectAsrOmissions === undefined ? {} : { detectAsrOmissions }),
      entries: workflow.files.map(file => ({ source: sourceRecord(file), request: null, jobId: null, outcome: null })) }
      : structuredClone(workflow.routeState);
    if (state.profileIdentity !== binding.identity || state.detectAsrOmissions !== detectAsrOmissions || !Array.isArray(state.entries) ||
        !isDeepStrictEqual(state.entries.map(entry => entry.source), workflow.files.map(sourceRecord))) {
      fail('cpu_scope_mismatch', 'The saved ordinary CPU profile or source list differs.');
    }
    return { binding, state };
  }

  async function recognize(workflow, save, context = {}) {
    let checkedFirstAdmission = workflow.routeState?.profileIdentity === undefined;
    if (context.reconcileOnly && checkedFirstAdmission) fail('cpu_scope_mismatch', 'Resume requires a saved CPU profile.');
    if (checkedFirstAdmission) await context.verifyRequestedModel();
    const { binding, state } = await attach(workflow, context);
    const { detectAsrOmissions } = state;
    if (detectAsrOmissions !== undefined && !binding.omissionsSupported) {
      fail('omissions_unsupported', 'The ordinary CPU ControlHost does not support omission checks.');
    }
    const client = createClient({ call: (name, args) => binding.call(name,
      name === 'llplayer_recognition_start' && detectAsrOmissions !== undefined
        ? { ...args, input: { ...args.input, detectAsrOmissions } } : args) });
    const outcomes = () => state.entries.flatMap(entry => entry.outcome ? [entry.outcome] : []);
    const pending = status => ({ pending: true, state: status, files: outcomes() });
    async function persist(completed) { await save(structuredClone(state), completed); }

    for (const entry of state.entries) {
      if (entry.outcome) continue;
      const source = entry.source;
      // Only a later ordinary poll can reach the next untouched course item, after all earlier jobs settled.
      const untouched = entry.request === null && entry.jobId === null && state.entries[0].outcome != null;
      if (context.reconcileOnly && untouched && !context.allowUntouched) return { pending: true,
        error: { code: 'next_source_pending', message: 'Poll status to continue with the next untouched course item.' } };
      const lost = entry.request && entry.jobId === null;
      const replay = lost && uuidPattern.test(entry.requestInstanceId ?? '') &&
        sameId(entry.requestInstanceId, binding.instanceId);
      if ((lost && !replay) || (context.reconcileOnly && !untouched && !replay &&
          (!entry.request || !uuidPattern.test(entry.jobId ?? '')))) {
        return { blocked: true, error: { code: 'recognition_unconfirmed',
          message: 'No acknowledged CPU job or matching original ControlHost instance. Do not start a second job.' } };
      }
      if (replay) {
        const input = entry.request.input;
        if (!samePath(input?.mediaPath, source.mediaPath) || !sameDigest(input?.sourceRevision,source.sourceRevision) ||
          (source.streamIndex !== undefined && source.streamIndex !== input.streamIndex))
          fail('cpu_scope_mismatch', 'The CPU request refers to a different physical source.');
        const expected = client.recognitionRequest({mediaPath:input.mediaPath, sourceRevision:input.sourceRevision,
          streamIndex:input.streamIndex}, {requestId:entry.request.requestId,
          sourceLanguage:requestLanguage(source), targetLanguage:workflow.targetLanguage});
        if (!uuidPattern.test(entry.request.requestId) || !isDeepStrictEqual(expected, entry.request))
          fail('cpu_scope_mismatch', 'The saved CPU request differs from the verified source or stream.');
      }
      if (entry.jobId === null) {
        if (!checkedFirstAdmission) await context.verifyRequestedModel();
        checkedFirstAdmission = false;
        await checkMedia(source);
      }
      if (!entry.request) {
        const selected = await client.probe(source);
        if (!samePath(selected.mediaPath, source.mediaPath) || !sameDigest(selected.sourceRevision, source.sourceRevision)) {
          fail('stale_media', 'The ordinary ControlHost probed a different source or revision.');
        }
        entry.request = client.recognitionRequest(selected, { requestId: uuid(),
          sourceLanguage:requestLanguage(source), targetLanguage: workflow.targetLanguage });
        entry.requestInstanceId = binding.instanceId;
        await persist();
      }
      let job;
      try {
        job = await client.attachRecognition({ request: entry.request, jobId: entry.jobId }, async event => {
          if (!isDeepStrictEqual(entry.request, event.request) ||
            (event.jobId !== null && !uuidPattern.test(event.jobId)) ||
            (entry.jobId !== null && !sameId(entry.jobId,event.jobId)))
            fail('cpu_scope_mismatch', 'The CPU recognition acknowledgement differs from the saved request.');
          entry.jobId = event.jobId;
          await persist();
        });
        if (!sameId(job?.jobId,entry.jobId)) fail('cpu_scope_mismatch', 'The CPU job returned a different identity.');
      } catch (error) {
        if (error.uncertain || error.retryable || entry.jobId && error.code === 'job_not_found') {
          return pending('recognition_unconfirmed');
        }
        throw error;
      }
      if (terminalFailure.has(job.status)) {
        entry.outcome = { mediaPath: source.mediaPath, error: {
          code: job.error?.code ?? job.status, message: job.error?.message ?? 'Ordinary CPU recognition did not finish.' } };
      } else if (job.status === 'awaitingTranslation') {
        const summary = job.value;
        if (!summary || !digest.test(summary.revision ?? '') || summary.targetLanguage !== 'ru' ||
            !Number.isSafeInteger(summary.totalCount) || summary.totalCount < 1) {
          return pending('draft_unconfirmed');
        }
        let draft;
        try {
          draft = await client.readDraft({ jobId: job.jobId, revision: summary.revision, limit: pageSize });
        } catch (error) {
          if (error.uncertain || error.retryable) return pending('draft_unconfirmed');
          throw error;
        }
        if (!sameId(draft.documentId, summary.documentId) || draft.revision !== summary.revision ||
            draft.totalCount !== summary.totalCount || draft.targetLanguage !== 'ru' ||
            !Array.isArray(draft.cues) || draft.cues.length !== summary.totalCount) {
          return pending('draft_unconfirmed');
        }
        // The document is the receipt of the language Whisper detected from speech without a track tag.
        const detected = source.sourceLanguageTagged === false && /^[a-z]{2}$/.test(draft.sourceLanguage ?? '');
        entry.outcome = { mediaPath: source.mediaPath, ...(detected ? { detectedSourceLanguage: draft.sourceLanguage } : {}),
          draft: { jobId: job.jobId, documentId: draft.documentId,
          revision: draft.revision, totalCount: draft.totalCount, mediaPath: source.mediaPath,
          targetLanguage: draft.targetLanguage, sourceCues: draft.cues.map(({ cueId, start, end, text }) =>
            ({ cueId, start, end, text })) }, ...(detectAsrOmissions === undefined ? {} : {
              omissionDetection: omissionDetection(summary.omissionDetection, detectAsrOmissions),
            }) };
      } else {
        return pending(job.status === 'completed' ? 'external_draft_unconfirmed' : job.status);
      }
      await persist(entry.outcome);
    }
    return { files: outcomes() };
  }

  async function ownDraft(file, workflow, context) {
    const { binding, state } = await attach(workflow, context);
    const draft = file.draft ?? file;
    const entry = state.entries.find(item => samePath(item.source.mediaPath, file.mediaPath ?? draft.mediaPath));
    const accepted = entry?.outcome?.draft;
    if (!accepted || !sameId(draft.jobId, accepted.jobId) || !sameId(draft.documentId, accepted.documentId) ||
        draft.revision !== accepted.revision) fail('cpu_scope_mismatch', 'The file does not identify the owned CPU draft.');
    return { binding, state, entry, accepted };
  }

  async function readOmissions(file, workflow, context = {}, options) {
    const { binding, state, accepted } = await ownDraft(file, workflow, context);
    return readOwnedOmissions(binding.call, accepted.jobId, state.detectAsrOmissions, options);
  }

  async function clientFor(file, workflow, context = {}) {
    const { binding, entry, accepted } = await ownDraft(file, workflow, context);
    const exportPath = sibling(entry.source.mediaPath);
    return createClient({ call: async (name, args) => {
      if (documentOperations.has(name) && !sameId(args.input?.jobId, accepted.jobId)) {
        fail('cpu_scope_mismatch', 'The ordinary client was called with a different document job.');
      }
      if (name === 'llplayer_export_subtitles') {
        if (args.input.path !== undefined && !samePath(args.input.path, exportPath)) {
          fail('cpu_scope_mismatch', 'The ordinary export path differs from the owned SRT sibling.');
        }
        return binding.call(name, { ...args, input: { ...args.input, path: exportPath } });
      }
      return binding.call(name, args);
    } });
  }

  return { recognize, clientFor, readOmissions };
}
