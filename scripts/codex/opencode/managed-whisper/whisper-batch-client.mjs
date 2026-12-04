import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

const mode = 'llplayer-whisper-v1';
const origin = 'http://127.0.0.1:1236';
export const whisperRoutes = {
  'broker-worker': { model: 'qwen3.8-27b-turbo-fable-cold-fusion-735-882-heretic-uncensored-neo-coder-max-mtp', role: 'coder' },
  strata: { model: 'qwen3.8-flash-next-unsloth-ud-q4_k_xl', role: 'strata-architect', nativeProvider: 'strata' },
};
const canRenew = new Set(['RESERVED', 'UNLOADING', 'READY', 'SUBMITTING', 'RUNNING', 'CLEANING', 'RESTORING', 'VERIFYING_RESTORE']);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const digest = /^[a-f0-9]{64}$/;
const require = (condition, message) => { if (!condition) throw Error(message); };

export function createWhisperBatchClient({
  fetchImpl = fetch, keyPath = 'S:/AI-Stack/state/llm-broker-admin.key', pollingMs = 950,
  renewMs = 7000, deadlineMs = 3600000, onState = () => {},
} = {}) {
  async function run({ batchId, sessionId, provider, model, expectedPlanDigest, signal }) {
    const route = Object.hasOwn(whisperRoutes, provider) ? whisperRoutes[provider] : undefined;
    require(uuid.test(batchId) && /^ses_[A-Za-z0-9]{1,128}$/.test(sessionId) && route?.model === model,
      'Owned batch and an exact current local OpenCode route are required');
    require(typeof expectedPlanDigest === 'string' && digest.test(expectedPlanDigest), 'An approved Whisper plan digest is required');
    signal?.throwIfAborted();
    const key = (await readFile(keyPath, 'utf8')).trim();
    require(key.length > 16 && !/[\r\n]/.test(key), 'Local broker credential unavailable');
    const call = async (path, data, timeoutMs = 12000) => {
      const response = await fetchImpl(origin + path, {
        method: data === undefined ? 'GET' : 'POST', redirect: 'error',
        headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
        body: data === undefined ? undefined : JSON.stringify(data), signal: AbortSignal.timeout(timeoutMs),
      });
      require(response.ok, 'Local broker HTTP ' + response.status);
      const parsed = await response.json();
      require(parsed && parsed.ok !== false, 'Local broker rejected the batch operation');
      return parsed;
    };
    function check(state) {
      require(state?.mode === mode && state.jobId === batchId && state.ownerSessionId === sessionId &&
        state.expectedModelKey === model && state.canonicalRole === route.role, 'Unrelated or changed batch state');
      return state;
    }
    function checkPlan(state) {
      require(state.planDigest === expectedPlanDigest, 'The broker acquired a different Whisper plan');
      return state;
    }
    let previousPhase;
    function observe(state) {
      if (state.phase !== previousPhase) onState({ batchId, sessionId, phase: state.phase, leaseId: state.leaseId });
      previousPhase = state.phase;
    }
    function finish(state) {
      require(state.phase === 'COMPLETE' && state.cleanupProof?.verified === true &&
        state.restoreProof?.verified === true && state.restoreProof.modelKey === model &&
        Array.isArray(state.result?.files), 'Broker has not verified this batch cleanup and exact restore');
      return { status: state.result.status, batchId, sessionId, files: state.result.files,
        leaseId: state.leaseId, cleanup: state.cleanupProof, restore: state.restoreProof };
    }
    const base = '/admin/external-gpu/';
    const identity = new URLSearchParams({ jobId: batchId, ownerSessionId: sessionId });
    const status = async () => checkPlan(check((await call(base + 'whisper-status?' + identity)).externalGpu));
    const acquired = check(await call(base + 'acquire', {
      mode, jobId: batchId, ownerSessionId: sessionId, expectedModelKey: model,
      canonicalRole: route.role, captureAtAcquire: true,
      ...(route.nativeProvider ? { nativeProvider: route.nativeProvider } : {}),
    }, 120000));
    observe(acquired);
    if (acquired.phase === 'COMPLETE') return finish(checkPlan(acquired));
    const fence = { jobId: batchId, leaseId: acquired.leaseId, epoch: acquired.epoch,
      revision: acquired.revision, token: acquired.token };
    require(fence.token && acquired.phase === 'RESERVED', 'Broker batch acquisition is unresolved');

    let heart = acquired.heartbeatSequence ?? 0;
    let keepAlive;
    let cancellation;
    let cancellationRequested = false;
    let timer;
    const cancelOwned = () => {
      cancellationRequested = true;
      cancellation ??= call(base + 'cancel', { fence }).catch(() => null);
    };
    signal?.addEventListener('abort', cancelOwned, { once: true });
    if (signal?.aborted) cancelOwned();
    function enableHeartbeat() {
      timer = setInterval(() => {
        if (cancellationRequested || keepAlive || !canRenew.has(previousPhase)) return;
        keepAlive = call(base + 'heartbeat', { fence, sequence: ++heart }).catch(() => null)
          .finally(() => { keepAlive = undefined; });
      }, renewMs);
      timer.unref();
    }
    const until = Date.now() + deadlineMs;
    enableHeartbeat();
    try {
      checkPlan(acquired);
      if (!cancellationRequested) {
        if (route.nativeProvider === 'strata') await call(base + 'prepare', { mode, fence }, 80000);
        else await call('/admin/enforce', { keep: 'none', externalGpu: fence }, 80000);
      }
      if (!cancellationRequested) {
        const ready = await status();
        observe(ready);
        require(ready.phase === 'READY' && ready.leaseId === fence.leaseId, 'Broker has not verified Whisper admission');
        observe(checkPlan(check(await call(base + 'submit', { mode, fence }, 30000))));
      }
      while (Date.now() < until) {
        const state = await status();
        observe(state);
        if (state.phase === 'COMPLETE') return finish(state);
        await sleep(pollingMs);
      }
      throw Error('Broker has not settled this exact batch within its deadline');
    } catch (error) {
      cancelOwned();
      await cancellation;
      throw error;
    } finally {
      clearInterval(timer);
      signal?.removeEventListener('abort', cancelOwned);
      await keepAlive;
      await cancellation;
    }
  }
  return { run };
}
