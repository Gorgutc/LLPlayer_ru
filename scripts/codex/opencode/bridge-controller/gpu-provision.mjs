import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, lstat, mkdir, open, readFile, realpath, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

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

function need(condition, message) {
  if (!condition) throw new Error(message);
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
    const { mediaPath, streamIndex, sourceLanguage, sourceRevision, requestId } = file ?? {};
    need(absoluteLocal(mediaPath) && mediaPath.length <= 1400 && Number.isSafeInteger(streamIndex) &&
      streamIndex >= 0 && /^[a-z]{2}$/.test(sourceLanguage ?? '') && shaPattern.test(sourceRevision ?? '') &&
      uuid.test(requestId ?? '') && !paths.has(pathKey(mediaPath)) && !requests.has(requestId),
    'The CUDA batch input is not unique or has not been verified');
    const info = await metadata(mediaPath);
    need(info?.isFile() && !info.isSymbolicLink() && samePath(await realpath(mediaPath), mediaPath) &&
      await fileSha(mediaPath, signal) === sourceRevision.toLowerCase(), 'The approved CUDA source has changed');
    paths.add(pathKey(mediaPath));
    requests.add(requestId);
    validated.push({ mediaPath, streamIndex, sourceLanguage, sourceRevision, requestId });
  }
  return validated;
}

export function createGpuProvision({
  settingsFile,
  desktopPointer = join(homedir(), 'Applications', 'LLPlayer-Avalonia-TestBuild', 'current.json'),
  workerReceipt, registryDir, withLock, fetchImpl = fetch, launch = detachedLaunch, readProcess = observeProcess,
  readProcessImage = observeProcessImage, readBoot = observeBoot,
  startupAttempts = 100, startupTickMs = 250, startupDeadlineMs = 35000, wait = delay,
} = {}) {
  need(absoluteLocal(settingsFile) && absoluteLocal(desktopPointer) && absoluteLocal(registryDir) &&
    typeof withLock === 'function', 'Dedicated GPU provisioning requires trusted local paths and an exclusive lock');
  need(workerReceipt === undefined || (absoluteLocal(workerReceipt?.path) && shaPattern.test(workerReceipt.sha256 ?? '')),
    'Invalid dedicated ControlHost receipt pin');
  const registryPath = join(registryDir, 'dedicated-gpu-worker.json');
  const save = worker => stageFile(registryPath, JSON.stringify(worker) + '\n', rename);

  function matchesDiscovery(discovery, settings, worker) {
    return discovery.apiVersion === 1 && discovery.profileId === 'default' && uuid.test(discovery.instanceId ?? '') &&
      discovery.processId === worker.processId && (!worker.instanceId || discovery.instanceId === worker.instanceId) &&
      samePath(discovery.configDirectory, settings.configDirectory) &&
      /^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(discovery.address ?? '') && /^[a-f0-9]{64}$/i.test(discovery.credential ?? '');
  }

  async function authenticate(settings, worker, signal) {
    const discovery = await readJson(settings.discoveryFile, 16384);
    need(matchesDiscovery(discovery, settings, worker) &&
      await readProcess(discovery.processId) === 'active', 'The dedicated ControlHost identity changed');
    const request = hostRequest(fetchImpl, discovery);
    const identity = await request('/v1/identity', undefined, signal);
    need(identity.apiVersion === 1 && identity.instanceId === discovery.instanceId &&
      identity.processId === discovery.processId && samePath(identity.stateDirectory, settings.stateDirectory),
    'The dedicated ControlHost identity changed');
    return { binding: { instanceId: identity.instanceId, processId: identity.processId,
      configDirectory: settings.configDirectory, stateDirectory: settings.stateDirectory }, request };
  }

  function checkRegistry(worker, settings) {
    need(worker?.schema === 1 && ['launching', 'starting', 'ready'].includes(worker.phase) &&
      samePath(worker.configDirectory, settings.configDirectory) && samePath(worker.stateDirectory, settings.stateDirectory) &&
      uuid.test(worker.launchId ?? '') && shaPattern.test(worker.profileDigest ?? '') &&
      shaPattern.test(worker.binarySha256 ?? '') && (worker.phase === 'launching' || validPid(worker.processId)) &&
      (worker.bootIdentity === undefined || validBoot(worker.bootIdentity)) &&
      (worker.phase !== 'ready' || uuid.test(worker.instanceId ?? '')), 'The dedicated GPU controller registry changed');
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
    if (worker) checkRegistry(worker, settings);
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
          try { return (await authenticate(settings, worker, signal)).binding; }
          catch (error) {
            signal?.throwIfAborted();
            if (!workerReceipt) throw error;
            const image = await readProcessImage(worker.processId, signal);
            if (!absoluteLocal(image) || basename(image).toLowerCase() === workerExecutable.toLowerCase()) throw error;
            // Windows may give the old PID to an unrelated program after a crash or reboot.
            ended = true;
          }
        }
      }
      if (ended) {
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
    for (let attempt = 0; attempt < startupAttempts && !startupSignal.aborted; attempt++) {
      let binding;
      try { ({ binding } = await authenticate(settings, worker, startupSignal)); }
      catch (error) { lastError = error; }
      if (binding) {
        await save({ ...worker, phase: 'ready', instanceId: binding.instanceId });
        return binding;
      }
      if (attempt + 1 < startupAttempts && !startupSignal.aborted) {
        try { await wait(startupTickMs, undefined, { signal: startupSignal }); }
        catch (error) { if (!startupSignal.aborted) throw error; }
      }
    }
    signal?.throwIfAborted();
    throw new Error('The dedicated ControlHost identity did not become available', { cause: lastError });
  }

  async function prepare({ batchId, targetLanguage, files, detectAsrOmissions, signal }) {
    signal?.throwIfAborted();
    need(uuid.test(batchId ?? '') && targetLanguage === 'ru', 'Expected a verified Russian CUDA batch intent');
    need(detectAsrOmissions === undefined || typeof detectAsrOmissions === 'boolean', 'detectAsrOmissions must be a boolean');
    const plan = { schema: detectAsrOmissions === undefined ? 1 : 2, batchId, targetLanguage,
      ...(detectAsrOmissions === undefined ? {} : { detectAsrOmissions }), files: await validateFiles(files, signal) };
    const bytes = Buffer.from(JSON.stringify(plan, null, 2) + '\n');
    need(bytes.length <= 32768, 'The CUDA batch plan exceeds the broker limit');
    await mkdir(registryDir, { recursive: true, mode: 0o700 });
    await assertDirectory(registryDir);
    return withLock('dedicated-gpu-worker', async () => {
      signal?.throwIfAborted();
      const settings = await loadSettings(settingsFile);
      const profileDigest = await validateCudaProfile(settings.configDirectory);
      await publishPlan(join(settings.planDirectory, batchId + '.json'), bytes);
      const binding = await ensureWorker(settings, profileDigest, signal);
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
