// Dedicated LLPlayer Whisper client for the self-contained LLM Broker.
// It talks to broker control directly (HMAC v1), drives the packaged Runner
// for one whisper lease and reads the adapter's lease settlement.
import { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstat, mkdir, readFile, readdir } from 'node:fs/promises';
import { connect as netConnect } from 'node:net';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export const whisperRoutes = {
  'broker-worker': { model: 'qwen3.8-27b-turbo-fable-cold-fusion-735-882-heretic-uncensored-neo-coder-max-mtp', role: 'coder' },
  strata: { model: 'qwen3.8-flash-next-unsloth-ud-q4_k_xl', role: 'strata-architect', nativeProvider: 'strata' },
};

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const session = /^ses_[A-Za-z0-9_]{1,128}$/;
const digest = /^[a-f0-9]{64}$/;
const maximumFileBytes = 65536;
const maximumLeaseDirectories = 512;
const automaticSettlement = 'not_sent';
const require = (condition, message) => { if (!condition) throw Error(message); };
const error = (code, message) => Object.assign(Error(message), { code });
const absolute = path => typeof path === 'string' && isAbsolute(path);
const samePath = (first, second) => typeof first === 'string' && typeof second === 'string' &&
  (process.platform === 'win32' ? resolve(first).toLowerCase() === resolve(second).toLowerCase() : resolve(first) === resolve(second));

async function metadata(path) {
  try { return await lstat(path); }
  catch (failure) { if (failure.code === 'ENOENT') return null; throw failure; }
}

async function readBytes(path, limit = maximumFileBytes, missing = false) {
  const info = await metadata(path);
  if (!info && missing) return null;
  require(info?.isFile() && !info.isSymbolicLink() && info.size <= limit, 'Expected a bounded local broker file');
  const bytes = await readFile(path);
  require(bytes.length <= limit, 'Local broker file exceeded its size limit');
  return bytes;
}

async function readJson(path, limit = maximumFileBytes, missing = false) {
  const bytes = await readBytes(path, limit, missing);
  return bytes && JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
}

async function sha256File(path) {
  return createHash('sha256').update(await readBytes(path, 16 * 1024 * 1024)).digest('hex');
}

export async function readDirect(directFile) {
  require(absolute(directFile), 'The broker direct configuration path must be absolute');
  const direct = await readJson(directFile);
  require(direct && typeof direct === 'object' && absolute(direct.brokerProfile) && absolute(direct.brokerJournal),
    'The broker direct configuration has no control profile or journal');
  return direct;
}

export async function readBrokerProfile(profileFile) {
  require(absolute(profileFile), 'The broker control profile must be an absolute path');
  const bytes = await readBytes(profileFile);
  const fields = new Map();
  for (const line of bytes.toString('utf8').split(/\r?\n/)) {
    if (!line) continue;
    const separator = line.indexOf('=');
    require(separator > 0 && !fields.has(line.slice(0, separator)), 'The broker control profile is invalid');
    fields.set(line.slice(0, separator), line.slice(separator + 1));
  }
  const port = Number(fields.get('port'));
  const key = fields.get('key');
  const actor = fields.get('actor');
  require(Number.isSafeInteger(port) && port >= 1024 && port <= 65535, 'The broker control port is invalid');
  require(typeof key === 'string' && /^[A-Za-z0-9]{16,}$/.test(key), 'The broker control key is invalid');
  require(actor === undefined || actor === 'owner', 'The bridge requires the broker owner profile');
  return { port, key };
}

function mac(key, role, client, server, body) {
  return createHmac('sha256', key)
    .update(Buffer.concat([Buffer.from('gpu-broker-v1\0'), Buffer.from(role), Buffer.from('\0'), client, server, Buffer.from(body)]))
    .digest();
}

function proof(key, role, client, server, body) {
  return mac(key, role, client, server, body).toString('hex');
}

function verified(key, role, client, server, body, token) {
  require(typeof token === 'string' && /^[a-f0-9]{64}$/i.test(token), 'Broker control proof is invalid');
  const expected = mac(key, role, client, server, body);
  const actual = Buffer.from(token, 'hex');
  require(actual.length === expected.length && timingSafeEqual(actual, expected), 'Broker control authentication failed');
}

// One authenticated control transaction per connection. The bridge never
// speaks to the former 1236 administration surface.
export function controlRequest(profile, request, { timeoutMs = 15000 } = {}) {
  return new Promise((done, fail) => {
    const client = randomBytes(32);
    const socket = netConnect({ host: '127.0.0.1', port: profile.port });
    let buffer = '';
    let server;
    let stage = 0;
    let settled = false;
    const stop = (failure, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (failure) fail(failure); else done(value);
    };
    const timer = setTimeout(() => stop(error('gpu_broker_unavailable', 'Broker control did not answer')), timeoutMs);
    socket.setNoDelay(true);
    socket.once('error', failure => stop(error('gpu_broker_unavailable', 'Broker control is unavailable: ' + failure.code)));
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      if (buffer.length > 262144) return stop(error('gpu_broker_unavailable', 'Broker control reply is too large'));
      for (;;) {
        const end = buffer.indexOf('\n');
        if (end < 0) break;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          if (stage === 0) {
            const [token, encoded] = line.split(' ');
            require(/^[a-f0-9]{64}$/i.test(encoded ?? ''), 'Broker control greeting is invalid');
            server = Buffer.from(encoded, 'hex');
            verified(profile.key, 'server', client, server, 'owner', token);
            const command = 'transaction ' + JSON.stringify(request);
            socket.write(proof(profile.key, 'request', client, server, command) + ' ' + command + '\n');
            stage = 1;
          } else {
            const [token, response] = line.split(' ');
            require(typeof response === 'string', 'Broker control response is invalid');
            verified(profile.key, 'response', client, server, response, token);
            const value = JSON.parse(response);
            stop(null, value);
            return;
          }
        } catch (failure) { stop(failure); return; }
      }
    });
    socket.once('connect', () => {
      socket.write('gpu-broker-v1 owner ' + client.toString('hex') + '\n');
    });
  });
}

function processResult(exe, args, timeoutMs) {
  return new Promise((done, fail) => {
    const child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      fail(error('gpu_runner_timeout', 'Runner did not answer in time'));
    }, timeoutMs);
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (stdout.length > 262144 && !settled) {
        settled = true;
        clearTimeout(timer);
        child.kill();
        fail(error('gpu_runner_failed', 'Runner reply is too large'));
      }
    });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', failure => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fail(error('gpu_runner_unavailable', 'Runner is unavailable: ' + failure.code));
    });
    child.once('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) return fail(error('gpu_runner_failed', stderr.trim().slice(0, 200) || 'Runner failed'));
      try { done(JSON.parse(stdout.trim())); }
      catch { fail(error('gpu_runner_failed', 'Runner returned an invalid receipt')); }
    });
  });
}

function leasePath(root, leaseId) {
  return join(root, 'leases', leaseId);
}

export async function findWhisperLease(root, batchId) {
  require(absolute(root) && typeof batchId === 'string', 'Invalid broker lease lookup');
  const leases = join(root, 'leases');
  let entries;
  try { entries = await readdir(leases, { withFileTypes: true }); }
  catch (failure) { if (failure.code === 'ENOENT') return null; throw failure; }
  require(entries.length <= maximumLeaseDirectories, 'The broker lease directory is not bounded');
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/i.test(entry.name)) continue;
    const identity = await readJson(join(leases, entry.name, 'identity.json'), 16384, true);
    if (identity?.job === batchId) return join(leases, entry.name);
  }
  return null;
}

export async function readWhisperJournal(directFile, batchId) {
  const direct = await readDirect(directFile);
  const directory = await findWhisperLease(dirname(directFile), batchId);
  if (!directory) throw Object.assign(Error('No execution journal for this broker batch'), { code: 'ENOENT' });
  return readJson(join(directory, 'journal.json'));
}

function notSentSettlement({ batchId, sessionId, model }) {
  return {
    batchId, sessionId: sessionId, status: 'cancelled', leaseId: 'not-sent-' + batchId,
    submitOutcome: automaticSettlement, cancelRequested: true,
    cleanup: { verified: true, engine: 'llplayer-whisper', nativeFree: true, drainVerified: true, notRequired: true },
    restore: { verified: true, modelKey: model, notRequired: true },
    files: [],
  };
}

function createLegacyWhisperBatchClient({keyPath, nativeOrigin, fetchImpl, pollingMs, deadlineMs, wait, clock}) {
  async function credential() {
    const value = (await readFile(keyPath, 'utf8')).trim();
    require(value.length > 16 && !/[\r\n]/.test(value), 'Local broker credential unavailable');
    return value;
  }
  async function call(method, path, body) {
    const headers = { authorization: 'Bearer ' + await credential() };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetchImpl(nativeOrigin + path, { method, headers, redirect: 'error',
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    let value;
    try { value = text ? JSON.parse(text) : null; }
    catch { throw error('gpu_broker_unavailable', 'Broker control response is not JSON'); }
    if (!response.ok) throw error(value?.error?.type || 'gpu_broker_unavailable',
      value?.error?.message || ('Broker status read failed with HTTP ' + response.status));
    return value;
  }
  const stateOf = value => value?.externalGpu ?? value;
  const settlement = state => state && ({
    batchId: state.jobId, sessionId: state.ownerSessionId, status: state.result?.status,
    files: state.result?.files, submitOutcome: state.submitOutcome,
    cancelRequested: state.cancelRequested, leaseId: state.leaseId,
    cleanup: state.cleanupProof, restore: state.restoreProof,
  });
  async function run(binding) {
    const { batchId, sessionId, provider, model, expectedPlanDigest, signal } = binding ?? {};
    require(uuid.test(batchId ?? '') && session.test(sessionId ?? '') && digest.test(expectedPlanDigest ?? ''),
      'An owned batch, its native session and an approved plan digest are required');
    const route = whisperRoutes[provider];
    require(route?.model === model, 'An exact current local OpenCode route is required');
    signal?.throwIfAborted();
    const acquire = await call('POST', '/admin/external-gpu/acquire', {
      mode: 'llplayer-whisper-v1', jobId: batchId, ownerSessionId: sessionId,
      expectedModelKey: model, canonicalRole: route.role,
      ...(route.nativeProvider ? { nativeProvider: route.nativeProvider } : {}),
      captureAtAcquire: true,
    });
    const initial = stateOf(acquire);
    if (initial?.status === 'WHISPER_BATCH_ALREADY_FINISHED' || initial?.phase === 'COMPLETE') return settlement(initial);
    const fence = { leaseId: initial.leaseId, jobId: initial.jobId, epoch: initial.epoch,
      revision: initial.revision, token: initial.token };
    require(fence.leaseId && fence.jobId && fence.token, 'The broker acquire did not return an ownership fence');
    await call('POST', '/admin/external-gpu/prepare', { fence });
    await call('POST', '/admin/external-gpu/submit', { fence, mode: 'llplayer-whisper-v1' });
    const deadline = clock() + deadlineMs;
    while (clock() < deadline) {
      signal?.throwIfAborted();
      const reply = await call('GET', '/admin/external-gpu/whisper-status?jobId=' +
        encodeURIComponent(batchId) + '&ownerSessionId=' + encodeURIComponent(sessionId));
      const state = stateOf(reply);
      if (state?.phase === 'COMPLETE') return settlement(state);
      await wait(pollingMs, undefined, { signal });
    }
    throw error('gpu_settlement_pending', 'The original GPU batch did not settle before the deadline');
  }
  return { run };
}

export function createWhisperBatchClient({
  directFile, keyPath, nativeOrigin = 'http://127.0.0.1:1236', fetchImpl = fetch,
  runner, adapter, leaseDirectory,
  pollingMs = 750, deadlineMs = 6 * 3600 * 1000, controlTimeoutMs = 15000, runnerTimeoutMs = 30000,
  request = controlRequest, spawnProcess = processResult, wait = sleep, clock = Date.now,
} = {}) {
  if (keyPath && !directFile) return createLegacyWhisperBatchClient({keyPath, nativeOrigin, fetchImpl,
    pollingMs, deadlineMs, wait, clock});

  function gateway(profile) {
    return value => request(profile, value, { timeoutMs: controlTimeoutMs });
  }

  async function context() {
    require(absolute(directFile), 'The broker direct configuration is required');
    const direct = await readDirect(directFile);
    const profile = await readBrokerProfile(direct.brokerProfile);
    return { direct, profile, root: dirname(directFile), control: gateway(profile) };
  }

  async function pinnedBinary(option, fallback) {
    const path = option?.path ?? option ?? fallback;
    require(absolute(path), 'The packaged Runner and adapter require absolute paths');
    const expected = option?.sha256;
    require(expected === undefined || digest.test(expected), 'The packaged Runner pin is invalid');
    const sha256 = expected ? expected.toLowerCase() : await sha256File(path);
    return { path, sha256 };
  }

  async function binaries({ direct }) {
    const install = dirname(dirname(direct.brokerProfile));
    const [runnerBinary, adapterBinary] = await Promise.all([
      pinnedBinary(runner, join(install, 'runner.exe')),
      pinnedBinary(adapter, join(install, 'gpu-direct.exe')),
    ]);
    return { runnerBinary, adapterBinary };
  }

  async function generation({ control }) {
    const snapshot = await control({ action: 'snapshot' });
    const value = snapshot?.instances?.whisper?.generation;
    require(Number.isSafeInteger(value) && value > 0, 'The broker did not confirm the whisper resource');
    return value;
  }

  async function submit({ control }, batchId, sessionId, value) {
    return control({ action: 'submit', job: batchId, instance: 'whisper', generation: value,
      batch: batchId, session: sessionId });
  }

  async function job({ control }, batchId) {
    const state = await control({ action: 'job', job: batchId });
    if (state?.error) throw error(state.error === 'job_not_found' ? 'gpu_admission_unconfirmed' : state.error,
      'The broker did not confirm this batch: ' + state.error);
    return state;
  }

  async function cancel({ control }, batchId, value, signal) {
    const reply = await control({ action: 'cancel', op_id: 'cancel-' + batchId, job: batchId, generation: value });
    if (reply?.error && !['stale_job', 'not_cancellable'].includes(reply.error))
      throw error('gpu_cancel_unconfirmed', 'The broker did not confirm cancellation: ' + reply.error);
    signal?.throwIfAborted?.();
    return reply;
  }

  async function ownedTarget({ control }, batchId, sessionId) {
    const state = await job({ control }, batchId);
    require(state.target?.model === batchId && state.target?.session === sessionId,
      'The broker target is outside the owned whisper batch');
    return state;
  }

  async function settlement(root, batchId, sessionId, expectedModel, { optional = false } = {}) {
    const directory = await findWhisperLease(root, batchId);
    if (!directory) {
      if (optional) return null;
      throw error('gpu_settlement_unconfirmed', 'The dedicated Whisper lease has no settlement');
    }
    const value = await readJson(join(directory, 'settlement.json'), 262144, true);
    if (!value) {
      if (optional) return null;
      throw error('gpu_settlement_unconfirmed', 'The dedicated Whisper lease has no settlement');
    }
    require(value.batchId === batchId && value.sessionId === sessionId &&
      typeof value.leaseId === 'string' && value.leaseId.length > 0 &&
      value.restore?.verified === true && value.restore?.modelKey === expectedModel,
    'The dedicated Whisper settlement belongs to another batch or route');
    return value;
  }

  async function run(binding) {
    const { batchId, sessionId, provider, model, expectedPlanDigest, signal } = binding ?? {};
    require(uuid.test(batchId ?? '') && session.test(sessionId ?? '') && digest.test(expectedPlanDigest ?? ''),
      'An owned batch, its native session and an approved plan digest are required');
    require(whisperRoutes[provider]?.model === model, 'An exact current local OpenCode route is required');
    signal?.throwIfAborted();
    const ctx = await context();
    const { runnerBinary, adapterBinary } = await binaries(ctx);
    require(absolute(leaseDirectory ?? ''), 'A private lease directory is required');
    await mkdir(leaseDirectory, { recursive: true, mode: 0o700 });
    let value = await generation(ctx);
    let reply = await submit(ctx, batchId, sessionId, value);
    if (reply?.error === 'stale_instance') {
      value = await generation(ctx);
      reply = await submit(ctx, batchId, sessionId, value);
    }
    if (reply?.error) throw error(reply.error, 'The broker rejected the whisper batch: ' + reply.error);
    require(reply.status === 'active' || reply.status === 'queued', 'The broker did not admit the whisper batch');
    await ownedTarget(ctx, batchId, sessionId);

    let cancelled = signal?.aborted === true;
    let cancelSent = false;
    const onAbort = () => { cancelled = true; };
    signal?.addEventListener('abort', onAbort, { once: true });
    let lease;
    let terminal;
    try {
      if (cancelled && !cancelSent) { await cancel(ctx, batchId, value, signal); cancelSent = true; }
      const deadline = clock() + deadlineMs;
      while (clock() < deadline) {
        if (cancelled && !cancelSent) { await cancel(ctx, batchId, value, signal); cancelSent = true; }
        const state = await job(ctx, batchId);
        terminal = state.status;
        if (['cancelled', 'completed', 'interrupted'].includes(state.status)) break;
        if (!lease) {
          const snapshot = await ctx.control({ action: 'snapshot' });
          if (snapshot?.active?.id === batchId) {
            lease = join(leaseDirectory, batchId + '-' + randomUUID() + '.lease');
            await spawnProcess(runnerBinary.path,
              ['run', ctx.direct.brokerProfile, batchId, 'whisper', String(value),
                adapterBinary.path, adapterBinary.sha256, lease], runnerTimeoutMs);
          }
        } else {
          const step = await spawnProcess(runnerBinary.path, ['step', lease], runnerTimeoutMs);
          if (step?.status === 'released') break;
        }
        await wait(pollingMs);
      }
      const state = await ownedTarget(ctx, batchId, sessionId);
      terminal = state.status;
      if (!['cancelled', 'completed', 'interrupted'].includes(terminal))
        throw error('gpu_settlement_unconfirmed', 'The whisper batch did not settle in time');
      const settled = await settlement(ctx.root, batchId, sessionId, model, { optional: true });
      if (settled) return settled;
      if (state.status === 'cancelled') return notSentSettlement({ batchId, sessionId, model });
      throw error('gpu_settlement_unconfirmed', 'The dedicated Whisper lease has no terminal settlement');
    } catch (failure) {
      if (!cancelSent) await cancel(ctx, batchId, value, signal).catch(() => {});
      throw failure;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async function status(binding) {
    const { batchId, sessionId, model } = binding ?? {};
    require(uuid.test(batchId ?? '') && session.test(sessionId ?? ''), 'An owned batch and native session are required');
    const ctx = await context();
    let state;
    try { state = await job(ctx, batchId); }
    catch (failure) { throw failure; }
    require(!state.target || (state.target.model === batchId && state.target.session === sessionId),
      'The broker recovery receipt is outside the owned whisper batch');
    if (state.status === 'active' || state.status === 'queued') return null;
    const settled = await settlement(ctx.root, batchId, sessionId, model, { optional: true });
    if (settled) return settled;
    if (state.status === 'cancelled') return notSentSettlement({ batchId, sessionId, model });
    throw error('gpu_settlement_unconfirmed', 'The original whisper batch has no verified lease settlement');
  }

  return { run, status };
}
