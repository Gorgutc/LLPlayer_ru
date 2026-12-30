import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, lstat, mkdir, open, readFile, realpath, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { validGpuChoice } from './witness-policy.mjs';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const shaPattern = /^[a-f0-9]{64}$/i;
const desktopOwner = 'LLPlayer.Avalonia.DesktopTest';
const workerExecutable = 'LLPlayer.ControlHost.exe';
const execute = promisify(execFile);
const operations = new Set(['translation.document.read', 'translation.document.apply',
  'translation.document.commit', 'subtitles.document.read', 'recognition.omissions.read', 'export.subtitles']);
const sha = value => createHash('sha256').update(value).digest('hex');
const absoluteLocal = path => typeof path === 'string' && isAbsolute(path) && !/^[/\\]{2}/.test(path) && !/[\0\r\n]/.test(path);
const pathKey = path => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
const samePath = (left, right) => absoluteLocal(left) && absoluteLocal(right) && pathKey(left) === pathKey(right);
// The dedicated worker is idle when every stored job reached a terminal state. A parked
// resource wait or cleanup is not idle: the host cannot admit a new batch until it clears.
const terminalJobs = new Set(['awaitingTranslation', 'completed', 'failed', 'cancelled', 'interrupted']);
const stalledJobs = new Set(['waitingForResource', 'awaitingCleanup']);
const activeJobs = new Set(['accepted', 'running', 'cancelling']);

function need(condition, message) {
  if (!condition) throw new Error(message);
}

const unready = (message, restartable = true) =>
  Object.assign(Error(message), { code: 'gpu_control_host_unready', retryable: true, restartable });
const identityConflict = message => Object.assign(Error(message), { code: 'gpu_identity_conflict' });

function terminateProcess(pid) {
  try { process.kill(pid); return true; }
  catch (error) { return error.code === 'ESRCH'; }
}

async function metadata(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function readBytes(path, limit, missing = false) {
  const info = await metadata(path);
  if (!info && missing) return null;
  need(info?.isFile() && !info.isSymbolicLink() && info.size <= limit, 'Expected a bounded local GPU configuration file');
  const bytes = await readFile(path);
  need(bytes.length <= limit, 'Local GPU configuration exceeded its size limit');
  return bytes;
}

async function readJson(path, limit = 65536, missing = false) {
  const bytes = await readBytes(path, limit, missing);
  return bytes && JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
}

async function fileSha(path, signal) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path, { signal })) hash.update(bytes);
  return hash.digest('hex');
}

async function assertDirectory(path, missing = false) {
  need(absoluteLocal(path), 'The GPU profile requires absolute local directories');
  const info = await metadata(path);
  if (!info && missing) return assertDirectory(dirname(path));
  need(info?.isDirectory() && !info.isSymbolicLink() && samePath(await realpath(path), path),
    'The configured GPU directory is unavailable or has changed');
}

async function stageFile(path, bytes, install) {
  const candidate = path + '.' + randomUUID() + '.tmp';
  const file = await open(candidate, 'wx', 0o600);
  try {
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    await install(candidate, path);
  } finally {
    await unlink(candidate).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function publishPlan(path, bytes) {
  const old = await readBytes(path, 32768, true);
  if (old) {
    need(old.equals(bytes), 'The immutable Whisper plan differs from this request');
    return;
  }
  try { await stageFile(path, bytes, link); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    need((await readBytes(path, 32768)).equals(bytes), 'The immutable Whisper plan differs from this request');
  }
}

async function checkPlan(path, bytes) {
  const old = await readBytes(path, 32768, true);
  if (old) need(old.equals(bytes), 'The immutable Whisper plan differs from this request');
}

async function loadSettings(settingsFile) {
  const settings = await readJson(settingsFile);
  const { controlConfigDirectory: configDirectory, controlStateDirectory: stateDirectory, discoveryFile,
    planDirectory, stateDirectory: batchDirectory } = settings;
  need(absoluteLocal(stateDirectory) && basename(stateDirectory) === 'BrokerWorkerState' &&
    samePath(discoveryFile, join(stateDirectory, 'BrokerControl', 'host.json')),
  'The broker is not configured for a dedicated LLPlayer ControlHost');
  const directories = [configDirectory, stateDirectory, planDirectory, batchDirectory];
  need(directories.every(absoluteLocal) && new Set(directories.map(pathKey)).size === directories.length,
    'The broker requires separate configuration, host, plan, and journal directories');
  await Promise.all([assertDirectory(configDirectory), assertDirectory(stateDirectory, true),
    assertDirectory(planDirectory), assertDirectory(batchDirectory)]);
  return { configDirectory, stateDirectory, discoveryFile, planDirectory };
}

async function validateCudaProfile(configDirectory) {
  const profile = await readJson(join(configDirectory, 'LLPlayer.Recognition.json'));
  const args = profile.FasterWhisper?.ExtraArguments;
  const devices = typeof args === 'string' ? [...args.matchAll(/(?:^|\s)--device(?:=|\s+)([^\s]+)/gi)] : [];
  const indices = typeof args === 'string' ? [...args.matchAll(/(?:^|\s)--device_index(?:=|\s+)([^\s]+)/gi)] : [];
  need(profile.ASREngine === 'FasterWhisper' && devices.length === 1 && devices[0][1].toLowerCase() === 'cuda' &&
    indices.length <= 1 && indices.every(match => match[1] === '0'),
  'The dedicated LLPlayer profile must explicitly select Faster Whisper CUDA');
  return sha(JSON.stringify(profile));
}

async function verifyDesktop(desktopPointer, signal) {
  const pointer = await readJson(desktopPointer);
  const { buildId, sourceCommit } = pointer;
  need(pointer.schema === 2 && pointer.owner === desktopOwner && /^[\w-]{1,100}$/.test(buildId ?? '') &&
    /^[a-f0-9]{40}$/.test(sourceCommit ?? '') && shaPattern.test(pointer.receiptSha256 ?? ''),
  'The Desktop build pointer does not have a trusted owner and receipt');
  const build = join(dirname(desktopPointer), 'builds', buildId);
  const receiptPath = join(build, 'receipt.json');
  const payload = join(build, 'payload');
  need(samePath(pointer.receiptPath, receiptPath) && samePath(pointer.workingDirectory, payload),
    'The Desktop build pointer escaped its managed payload');
  const receiptBytes = await readBytes(receiptPath, 1024 * 1024);
  need(sha(receiptBytes) === pointer.receiptSha256.toLowerCase(), 'The Desktop build receipt changed');
  const receipt = JSON.parse(receiptBytes.toString('utf8').replace(/^\uFEFF/, ''));
  need(receipt.buildId === buildId && receipt.sourceCommit === sourceCommit && samePath(receipt.payloadPath, payload),
  'The Desktop build receipt does not describe the selected payload');
  return verifyPayload(payload, receipt, 'Desktop build', signal);
}

async function verifyPinnedWorker(pin, signal) {
  need(basename(pin.path) === 'source-receipt.json' &&
    samePath(await realpath(pin.path), pin.path), 'Invalid dedicated ControlHost receipt path');
  const receiptBytes = await readBytes(pin.path, 1024 * 1024);
  need(sha(receiptBytes) === pin.sha256.toLowerCase(), 'The dedicated ControlHost receipt changed');
  const receipt = JSON.parse(receiptBytes.toString('utf8').replace(/^\uFEFF/, ''));
  need(receipt.buildId === basename(dirname(pin.path)) && /^[a-f0-9]{40}$/.test(receipt.sourceCommit),
    'The dedicated ControlHost receipt does not describe the selected build');
  // The source receipt retains the publish path. The installed payload is its physical sibling.
  return verifyPayload(join(dirname(pin.path), 'payload'), receipt, 'dedicated ControlHost', signal);
}

async function verifyPayload(payload, receipt, label, signal) {
  await assertDirectory(payload);
  need(receipt.schema === 2 && receipt.owner === desktopOwner &&
    Array.isArray(receipt.files) && receipt.files.length > 0 && receipt.files.length <= 4096,
  `The ${label} receipt does not describe a verified payload`);
  const entries = new Map();
  for (const entry of receipt.files) {
    const relative = entry?.path?.replaceAll('\\', '/');
    need(typeof relative === 'string' && relative.split('/').every(part => part && !['.', '..'].includes(part)) &&
      !/[:\0\r\n]/.test(relative) && !entries.has(relative.toLowerCase()) && Number.isSafeInteger(entry.bytes) &&
      entry.bytes >= 0 && shaPattern.test(entry.sha256 ?? ''), `The ${label} receipt contains an invalid payload entry`);
    entries.set(relative.toLowerCase(), entry);
    const path = join(payload, relative);
    const info = await metadata(path);
    need(info?.isFile() && !info.isSymbolicLink() && info.size === entry.bytes &&
      samePath(await realpath(path), path) && await fileSha(path, signal) === entry.sha256.toLowerCase(),
    `The ${label} payload does not match its verified receipt`);
  }
  const worker = entries.get(workerExecutable.toLowerCase());
  need(worker && entries.has('llplayer.controlhost.dll'), `The ${label} payload does not contain the dedicated ControlHost`);
  const ffmpeg = join(payload, 'FFmpeg');
  await assertDirectory(ffmpeg);
  return { executable: join(payload, workerExecutable), cwd: payload, ffmpeg, binarySha256: worker.sha256.toLowerCase() };
}

async function detachedLaunch({ executable, cwd, ffmpeg, args, registryDir, launchId }) {
  const stdout = await open(join(registryDir, launchId + '.stdout.log'), 'wx', 0o600);
  try {
    const stderr = await open(join(registryDir, launchId + '.stderr.log'), 'wx', 0o600);
    try {
      const child = spawn(executable, args, { cwd, detached: true, windowsHide: true, stdio: ['ignore', stdout.fd, stderr.fd],
        env: { ...process.env, LLPLAYER_FFMPEG_DIR: ffmpeg } });
      const pid = await new Promise((done, fail) => { child.once('spawn', () => done(child.pid)); child.once('error', fail); });
      child.unref();
      return pid;
    } finally { await stderr.close(); }
  } finally { await stdout.close(); }
}

function observeProcess(pid) {
  try { process.kill(pid, 0); return 'active'; }
  catch (error) { return error.code === 'ESRCH' ? 'ended' : 'unknown'; }
}

async function observeProcessImage(pid, signal) {
  return readWindowsEvidence(`(Get-Process -Id ${pid} -ErrorAction Stop).Path`, signal);
}

async function observeProcessStart(pid, signal) {
  // Freshness evidence for an adopted host; unknown on non-Windows or a raced exit.
  const output = await readWindowsEvidence(
    `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffffffZ')`,
    signal);
  return typeof output === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z$/.test(output) &&
    Number.isFinite(Date.parse(output)) ? output : undefined;
}

async function observeBoot(signal) {
  // Match the broker's independent Windows boot counter and UTC boot-time evidence.
  const output = await readWindowsEvidence(String.raw`
$os = Get-CimInstance Win32_OperatingSystem -OperationTimeoutSec 3 -ErrorAction Stop
$id = (Get-ItemProperty -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Memory Management\PrefetchParameters' -Name BootId -ErrorAction Stop).BootId
@{ bootId = [uint32]$id; bootTimeUtc = $os.LastBootUpTime.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffffffZ') } | ConvertTo-Json -Compress
`, signal);
  try { return JSON.parse(output); }
  catch { return undefined; }
}

async function readWindowsEvidence(command, signal) {
  if (process.platform !== 'win32' || !absoluteLocal(process.env.SystemRoot)) return undefined;
  const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    const { stdout } = await execute(shell, ['-NoProfile', '-NonInteractive', '-Command', command],
      { windowsHide: true, timeout: 5000, maxBuffer: 8192, signal });
    return stdout.trim();
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}

function validBoot(boot) {
  return Number.isInteger(boot?.bootId) && boot.bootId >= 0 && boot.bootId <= 0xffffffff &&
    typeof boot.bootTimeUtc === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z$/.test(boot.bootTimeUtc) &&
    Number.isFinite(Date.parse(boot.bootTimeUtc));
}

async function responseJson(response, limit = 524288) {
  need(response.ok && response.body, 'A local GPU service did not return an accepted response');
  const reader = response.body.getReader();
  let size = 0;
  const chunks = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      need(size <= limit, 'A local GPU response exceeded its size limit');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function requestAllowed(path, body) {
  if (body === undefined)
    return path === '/v1/identity' || path === '/v1/state?profileId=default' ||
      path === '/v1/capabilities?profileId=default' ||
      /^\/v1\/jobs\/[0-9a-f-]{36}\?profileId=default$/i.test(path);
  return path === '/v1/operations' && operations.has(body?.operationId) &&
    body.scope?.profileId === 'default' && body.scope.sessionId == null;
}

function hostRequest(fetchImpl, discovery) {
  return async (path, body, signal) => {
    need(requestAllowed(path, body), 'The request is outside the dedicated translation bridge');
    const timeout = AbortSignal.timeout(8000);
    return responseJson(await fetchImpl(discovery.address + path, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error',
      headers: { authorization: 'Bearer ' + discovery.credential, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    }));
  };
}

function validPid(pid) { return Number.isSafeInteger(pid) && pid > 0; }

async function validateFiles(files, signal) {
  need(Array.isArray(files) && files.length > 0 && files.length <= 16, 'A CUDA batch requires one to sixteen files');
  const paths = new Set();
  const requests = new Set();
  const validated = [];
  for (const file of files) {
    const { mediaPath, streamIndex, sourceLanguage, sourceLanguageTagged, sourceRevision, requestId } = file ?? {};
    // Only a source without a track tag goes to the plan without a language, so Whisper detects it from speech.
    const tagged = sourceLanguageTagged !== false;
    need(absoluteLocal(mediaPath) && mediaPath.length <= 1400 && Number.isSafeInteger(streamIndex) &&
      streamIndex >= 0 && (!tagged || /^[a-z]{2}$/.test(sourceLanguage ?? '')) && shaPattern.test(sourceRevision ?? '') &&
      uuid.test(requestId ?? '') && !paths.has(pathKey(mediaPath)) && !requests.has(requestId),
    'The CUDA batch input is not unique or has not been verified');
    const info = await metadata(mediaPath);
    need(info?.isFile() && !info.isSymbolicLink() && samePath(await realpath(mediaPath), mediaPath) &&
      await fileSha(mediaPath, signal) === sourceRevision.toLowerCase(), 'The approved CUDA source has changed');
    paths.add(pathKey(mediaPath));
    requests.add(requestId);
    const {witnesses}=file;
    need(witnesses===undefined || tagged && validGpuChoice(witnesses),'Invalid approved GPU witness');
    validated.push({ mediaPath, streamIndex, ...(tagged ? { sourceLanguage } : {}), sourceRevision, requestId,
      ...(witnesses && {witnesses}) });
  }
  return validated;
}

export function createGpuProvision({
  settingsFile,
  desktopPointer = join(homedir(), 'Applications', 'LLPlayer-Avalonia-TestBuild', 'current.json'),
  workerReceipt, registryDir, withLock, fetchImpl = fetch, launch = detachedLaunch, readProcess = observeProcess,
  readProcessImage = observeProcessImage, readProcessStart = observeProcessStart, readBoot = observeBoot,
  stopProcess = terminateProcess,
  startupAttempts = 100, startupTickMs = 250, startupDeadlineMs = 35000, wait = delay,
  readinessAttempts = 2, readinessTickMs = 250, stopAttempts = 40, stopTickMs = 250,
} = {}) {
  need(absoluteLocal(settingsFile) && absoluteLocal(desktopPointer) && absoluteLocal(registryDir) &&
    typeof withLock === 'function', 'Dedicated GPU provisioning requires trusted local paths and an exclusive lock');
  need(workerReceipt === undefined || (absoluteLocal(workerReceipt?.path) && shaPattern.test(workerReceipt.sha256 ?? '')),
    'Invalid dedicated ControlHost receipt pin');
  const registryPath = join(registryDir, 'dedicated-gpu-worker.json');
  const save = worker => stageFile(registryPath, JSON.stringify(worker) + '\n', rename);

  function matchesLiveDiscovery(discovery, settings) {
    return discovery.apiVersion === 1 && discovery.profileId === 'default' && uuid.test(discovery.instanceId ?? '') &&
      validPid(discovery.processId) && samePath(discovery.configDirectory, settings.configDirectory) &&
      /^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(discovery.address ?? '') && /^[a-f0-9]{64}$/i.test(discovery.credential ?? '');
  }

  function matchesDiscovery(discovery, settings, worker) {
    return matchesLiveDiscovery(discovery, settings) && discovery.processId === worker.processId &&
      (!worker.instanceId || discovery.instanceId === worker.instanceId);
  }

  async function authenticate(settings, worker, signal) {
    const discovery = await readJson(settings.discoveryFile, 16384);
    need(matchesDiscovery(discovery, settings, worker) &&
      await readProcess(discovery.processId) === 'active', 'The dedicated ControlHost identity changed');
    const request = hostRequest(fetchImpl, discovery);
    const identity = await request('/v1/identity', undefined, signal);
    if (!(identity.apiVersion === 1 && identity.instanceId === discovery.instanceId &&
      identity.processId === discovery.processId && samePath(identity.stateDirectory, settings.stateDirectory)))
      throw identityConflict('The dedicated ControlHost identity changed');
    return { binding: { instanceId: identity.instanceId, processId: identity.processId,
      configDirectory: settings.configDirectory, stateDirectory: settings.stateDirectory }, request };
  }

  function assertJobState(state, instanceId) {
    if (!(state?.instanceId === instanceId && state?.profileId === 'default' &&
      Array.isArray(state.sessions) && Array.isArray(state.jobs)))
      throw unready('The dedicated ControlHost job store answered for another host', false);
    if (state.sessions.length !== 0)
      throw unready('The dedicated ControlHost is owned by an active GUI session', false);
    const statuses = state.jobs.map(job => job?.status);
    if (statuses.some(status => activeJobs.has(status)))
      throw unready('Another dedicated Whisper batch still owns the ControlHost', false);
    if (statuses.some(status => stalledJobs.has(status)))
      throw unready('The dedicated ControlHost is parked on unfinished engine cleanup');
    if (statuses.some(status => !terminalJobs.has(status)))
      throw unready('The dedicated ControlHost reports an unknown job state', false);
  }

  // The engine log is written lazily; only the host's own identity, capabilities and state prove readiness.
  async function assertWorkerFiles(settings) {
    const discovery = await metadata(settings.discoveryFile);
    need(discovery?.isFile() && !discovery.isSymbolicLink(),
      'The dedicated ControlHost discovery is not a regular file');
    const storePath = join(settings.stateDirectory, 'Automation', 'jobs.sqlite');
    const store = await metadata(storePath);
    if (!(store?.isFile() && !store.isSymbolicLink() && store.size > 0))
      throw unready('The dedicated ControlHost job store is missing');
    const handle = await open(storePath, 'r');
    await handle.close();
  }

  async function probeReady(settings, instanceId, request, signal) {
    signal?.throwIfAborted();
    let state;
    try {
      await assertWorkerFiles(settings);
      const caps = await request('/v1/capabilities?profileId=default', undefined, signal);
      const find = id => caps?.operations?.find(item => item?.operation?.id === id &&
        item.supported === true && item.available === true);
      const properties = find('recognition.start')?.inputSchema?.properties;
      need(properties && Object.hasOwn(properties, 'detectAsrOmissions') && find('recognition.omissions.read'),
        'The dedicated ControlHost does not support omission checks');
      state = await request('/v1/state?profileId=default', undefined, signal);
    } catch (error) {
      signal?.throwIfAborted();
      // An unreadable job store may hide a live batch. Report it; never kill what cannot be inspected.
      throw Object.assign(unready('The dedicated ControlHost did not answer its readiness probe', false),
        { cause: error });
    }
    assertJobState(state, instanceId);
    return state;
  }

  async function awaitReady(settings, instanceId, request, signal) {
    let last;
    for (let attempt = 0; attempt < readinessAttempts; attempt++) {
      try { return await probeReady(settings, instanceId, request, signal); }
      catch (error) { signal?.throwIfAborted(); last = error; }
      if (attempt + 1 < readinessAttempts) await wait(readinessTickMs, undefined, { signal });
    }
    throw last;
  }

  // Stop only the exact process this controller launched. The image check runs immediately before
  // the kill; a reused or foreign PID is never terminated. The bound leaves a stuck host reportable.
  async function stopStaleWorker(settings, worker, signal) {
    const image = await readProcessImage(worker.processId, signal);
    need(absoluteLocal(image) && basename(image).toLowerCase() === workerExecutable.toLowerCase(),
      'The recorded dedicated PID is no longer the ControlHost');
    if (await stopProcess(worker.processId, signal) === false)
      throw unready('The dedicated ControlHost refused to stop');
    const deadline = Date.now() + stopAttempts * stopTickMs;
    while (Date.now() < deadline) {
      if (await readProcess(worker.processId) === 'ended') return;
      await wait(stopTickMs, undefined, { signal });
    }
    throw unready('The dedicated ControlHost did not stop within its watchdog deadline');
  }

  function checkRegistry(worker, settings) {
    need(worker?.schema === 1 && ['launching', 'starting', 'ready'].includes(worker.phase) &&
      samePath(worker.configDirectory, settings.configDirectory) && samePath(worker.stateDirectory, settings.stateDirectory) &&
      uuid.test(worker.launchId ?? '') && shaPattern.test(worker.profileDigest ?? '') &&
      shaPattern.test(worker.binarySha256 ?? '') && (worker.phase === 'launching' || validPid(worker.processId)) &&
      (worker.bootIdentity === undefined || validBoot(worker.bootIdentity)) &&
      (worker.phase !== 'ready' || uuid.test(worker.instanceId ?? '')), 'The dedicated GPU controller registry changed');
  }

  // The registry can outlive the host that wrote it (a reboot, a crash, or a relocated state
  // root), and it can also survive a host the controller itself launched but never recorded as
  // ready. Before the stale record is trusted, adopt the host that is actually live in the
  // configured state directory: verified process, matching /v1/identity, and an idle/terminal
  // job state. A different boot necessarily yields a different live instance, so the recorded
  // boot identity needs no separate probe. Adoption only rewrites the registry; it never stops,
  // restarts, or relaunches.
  async function adoptLiveHost(settings, profileDigest, worker, signal) {
    const discovery = await readJson(settings.discoveryFile, 16384, true);
    if (!discovery || !matchesLiveDiscovery(discovery, settings)) return undefined;
    if (worker?.phase === 'ready' && discovery.processId === worker.processId &&
      discovery.instanceId === worker.instanceId && samePath(worker.configDirectory, settings.configDirectory) &&
      samePath(worker.stateDirectory, settings.stateDirectory))
      return undefined;
    // A recorded PID may be reused by an unrelated program; only a live descriptor is trusted.
    if (await readProcess(discovery.processId) !== 'active') return undefined;
    signal?.throwIfAborted();
    const request = hostRequest(fetchImpl, discovery);
    let identity;
    try { identity = await request('/v1/identity', undefined, signal); }
    catch (cause) {
      signal?.throwIfAborted();
      throw Object.assign(unready('The live dedicated ControlHost did not answer its identity probe', false), { cause });
    }
    if (!(identity.apiVersion === 1 && identity.instanceId === discovery.instanceId &&
      identity.processId === discovery.processId && samePath(identity.stateDirectory, settings.stateDirectory)))
      throw identityConflict('The live dedicated ControlHost identity changed');
    // A busy or parked host is alive but not ready: fail closed, never stop it, never orphan a plan.
    await probeReady(settings, identity.instanceId, request, signal);
    const boot = await readBoot(signal);
    signal?.throwIfAborted();
    const processStartedAt = await readProcessStart(discovery.processId, signal);
    signal?.throwIfAborted();
    let binarySha256 = shaPattern.test(worker?.binarySha256 ?? '') ? worker.binarySha256.toLowerCase() : undefined;
    if (!binarySha256) {
      const image = await readProcessImage(discovery.processId, signal);
      need(absoluteLocal(image) && basename(image).toLowerCase() === workerExecutable.toLowerCase(),
        'The live dedicated ControlHost build is not verifiable');
      binarySha256 = await fileSha(image, signal);
    }
    const adopted = {
      schema: 1, phase: 'ready',
      launchId: uuid.test(worker?.launchId ?? '') ? worker.launchId : randomUUID(),
      configDirectory: settings.configDirectory, stateDirectory: settings.stateDirectory,
      profileDigest, binarySha256, processId: discovery.processId, instanceId: discovery.instanceId,
      address: discovery.address, ...(validBoot(boot) ? { bootIdentity: boot } : {}),
      ...(typeof processStartedAt === 'string' ? { processStartedAt } : {}),
      adoptedAt: new Date().toISOString(),
    };
    await save(adopted);
    return { instanceId: adopted.instanceId, processId: adopted.processId,
      configDirectory: adopted.configDirectory, stateDirectory: adopted.stateDirectory };
  }

  async function startHost(settings, profileDigest, signal) {
    const health = await responseJson(await fetchImpl('http://127.0.0.1:1236/healthz',
      { redirect: 'error', signal: AbortSignal.timeout(8000) }));
    need(health.ok === true && !health.blocked && !health.quarantined &&
      !health.maintenance?.closed && !health.maintenance?.foreignGate &&
      (!health.externalGpu || health.externalGpu.phase === 'COMPLETE'),
      'The broker is not settled for a new dedicated ControlHost');
    const binary = workerReceipt ? await verifyPinnedWorker(workerReceipt, signal) : await verifyDesktop(desktopPointer, signal);
    const boot = workerReceipt ? await readBoot(signal) : undefined;
    signal?.throwIfAborted();
    const launchId = randomUUID();
    const { configDirectory, stateDirectory } = settings;
    const worker = { schema: 1, phase: 'launching', launchId, configDirectory, stateDirectory,
      profileDigest, binarySha256: binary.binarySha256, ...(validBoot(boot) && { bootIdentity: boot }) };
    await save(worker);
    const processId = await launch({ ...binary, registryDir, launchId,
      args: ['--broker-serve', '--config-dir', configDirectory, '--state-dir', dirname(stateDirectory)] });
    need(validPid(processId), 'The dedicated ControlHost launch remains unconfirmed');
    const starting = { ...worker, phase: 'starting', processId };
    await save(starting);
    return starting;
  }

  async function ensureWorker(settings, profileDigest, signal) {
    let worker = await readJson(registryPath, 16384, true);
    // A lost registry is rebuilt from the live host of this profile; nothing is stopped or relaunched.
    if (!worker && await metadata(settings.discoveryFile)) {
      const adopted = await adoptLiveHost(settings, profileDigest, undefined, signal);
      if (adopted) return adopted;
    }
    if (worker) {
      // An unconfirmed launch is resolved below by its boot evidence, never by adoption.
      const adopted = worker.phase === 'launching' ? undefined :
        await adoptLiveHost(settings, profileDigest, worker, signal);
      if (adopted) return adopted;
      checkRegistry(worker, settings);
    }
    if (worker?.phase === 'launching') {
      const prior = worker.bootIdentity;
      const current = workerReceipt && prior ? await readBoot(signal) : undefined;
      signal?.throwIfAborted();
      need(validBoot(current) && prior.bootId < current.bootId && prior.bootTimeUtc < current.bootTimeUtc &&
        !await metadata(settings.discoveryFile), 'The earlier dedicated GPU launch is unconfirmed');
      worker = null;
    }
    if (worker) {
      const processState = await readProcess(worker.processId);
      let ended = processState === 'ended';
      if (!ended) {
        need(processState === 'active' && worker.profileDigest === profileDigest,
          'The dedicated GPU worker or its CUDA profile changed');
        if (worker.phase === 'ready') {
          let authenticated;
          try { authenticated = await authenticate(settings, worker, signal); }
          catch (error) {
            signal?.throwIfAborted();
            if (!workerReceipt) throw error;
            const image = await readProcessImage(worker.processId, signal);
            if (!absoluteLocal(image) || basename(image).toLowerCase() === workerExecutable.toLowerCase())
              throw error;
            // Windows may give the old PID to an unrelated program after a crash or reboot.
            ended = true;
          }
          if (authenticated) {
            let stale;
            try { await awaitReady(settings, worker.instanceId, authenticated.request, signal); }
            catch (error) {
              signal?.throwIfAborted();
              // A host that reports another owner or a live foreign batch is never stopped.
              if (error?.restartable === false) throw error;
              // Only a host this controller still owns may be stopped; foreign discovery stays untouched.
              need(matchesDiscovery(await readJson(settings.discoveryFile, 16384), settings, worker),
                'The dedicated ControlHost discovery is not owned by this controller');
              stale = error;
            }
            if (!stale) return authenticated.binding;
            // Bounded watchdog: one verified stop, then one fresh launch. A second failure fails closed.
            await stopStaleWorker(settings, worker, signal);
            worker = null;
            signal?.throwIfAborted();
          }
        }
      }
      if (worker && ended) {
        if (await metadata(settings.discoveryFile)) {
          // The pinned ControlHost claims its native lock before replacing its own descriptor.
          need(workerReceipt && worker.phase === 'ready' &&
            matchesDiscovery(await readJson(settings.discoveryFile, 16384), settings, worker),
          'The ended worker still has dedicated discovery; inspect the owner');
        }
        worker = null;
      }
    } else {
      need(!await metadata(settings.discoveryFile), 'Existing GPU discovery was not created by this controller');
    }
    worker ??= await startHost(settings, profileDigest, signal);
    const deadline = AbortSignal.timeout(startupDeadlineMs);
    const startupSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let lastError;
    let ready;
    for (let attempt = 0; attempt < startupAttempts && !startupSignal.aborted; attempt++) {
      try { ready = await authenticate(settings, worker, startupSignal); }
      catch (error) { lastError = error; }
      if (ready) break;
      if (attempt + 1 < startupAttempts && !startupSignal.aborted) {
        try { await wait(startupTickMs, undefined, { signal: startupSignal }); }
        catch (error) { if (!startupSignal.aborted) throw error; }
      }
    }
    signal?.throwIfAborted();
    if (!ready) throw new Error('The dedicated ControlHost identity did not become available', { cause: lastError });
    try { await awaitReady(settings, ready.binding.instanceId, ready.request, startupSignal); }
    catch (error) {
      // A caller abort still propagates; the startup deadline becomes a retryable readiness failure.
      signal?.throwIfAborted();
      throw unready('The dedicated ControlHost is alive but its job store or engine is not ready: ' +
        (error?.message ?? String(error)), error?.restartable !== false);
    }
    await save({ ...worker, phase: 'ready', instanceId: ready.binding.instanceId });
    return ready.binding;
  }

  async function prepare({ batchId, targetLanguage, files, detectAsrOmissions, signal, purpose }) {
    signal?.throwIfAborted();
    need(uuid.test(batchId ?? '') && targetLanguage === 'ru', 'Expected a verified Russian CUDA batch intent');
    need(detectAsrOmissions === undefined || typeof detectAsrOmissions === 'boolean', 'detectAsrOmissions must be a boolean');
    // Schema 3 is the first plan that may omit a file language; schemas 1 and 2 stay valid for saved admissions.
    const inputs=await validateFiles(files, signal);
    const extra=inputs.filter(f=>f.witnesses);
    if (extra.length) need(['test','final'].includes(purpose) &&
      extra.every(f=>f.witnesses.coverage!=='omissions' || detectAsrOmissions===true),'Invalid GPU witness scope');
    const plan = { schema: extra.length?4:3, batchId, targetLanguage, ...(extra.length && {purpose}),
      ...(detectAsrOmissions === undefined ? {} : { detectAsrOmissions }), files:inputs };
    const bytes = Buffer.from(JSON.stringify(plan, null, 2) + '\n');
    need(bytes.length <= 32768, 'The CUDA batch plan exceeds the broker limit');
    await mkdir(registryDir, { recursive: true, mode: 0o700 });
    await assertDirectory(registryDir);
    return withLock('dedicated-gpu-worker', async () => {
      signal?.throwIfAborted();
      const settings = await loadSettings(settingsFile);
      if (extra.some(f=>f.witnesses.required)) {
        const hash=sha(await readBytes(join(settings.configDirectory,'LLPlayer.Witnesses.json'),65536));
        need(extra.every(f=>f.witnesses.profileSha256===hash),'GPU witness profile changed');
      }
      const profileDigest = await validateCudaProfile(settings.configDirectory);
      const planPath = join(settings.planDirectory, batchId + '.json');
      // An existing conflicting plan still fails before any host work. The immutable plan itself is
      // only published after the dedicated host proved ready, so a readiness failure cannot orphan it.
      await checkPlan(planPath, bytes);
      const binding = await ensureWorker(settings, profileDigest, signal);
      await publishPlan(planPath, bytes);
      return { batchId, plan, planSha256: sha(bytes), planDigest: sha(JSON.stringify(plan)), binding };
    });
  }

  async function connect(binding, signal) {
    const settings = await loadSettings(settingsFile);
    const worker = await readJson(registryPath, 16384);
    checkRegistry(worker, settings);
    need(worker.phase === 'ready' && worker.instanceId === binding?.instanceId && worker.processId === binding?.processId &&
      samePath(binding.configDirectory, settings.configDirectory) && samePath(binding.stateDirectory, settings.stateDirectory),
    'The dedicated ControlHost identity changed');
    return (await authenticate(settings, worker, signal)).request;
  }

  return { prepare, connect };
}
