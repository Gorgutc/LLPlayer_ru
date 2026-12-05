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
  renewMs = 7000, deadlineMs = 3600000, statusAttempts = 6, statusRetryMs = 1000, onState = () => {},
} = {}) {
  async function run({ batchId, sessionId, provider, model, expectedPlanDigest, preemptible = false, signal }) {
    const route = Object.hasOwn(whisperRoutes, provider) ? whisperRoutes[provider] : undefined;
    require(uuid.test(batchId) && /^ses_[A-Za-z0-9]{1,128}$/.test(sessionId) && route?.model === model,
      'Owned batch and an exact current local OpenCode route are required');
    require(typeof expectedPlanDigest === 'string' && digest.test(expectedPlanDigest), 'An approved Whisper plan digest is required');
    // Walk-away batches are not preemptible. Only a deliberate interactive start may pass true, and the
    // broker preempts such a lease only for an explicit foreground chat from another session.
    require(typeof preemptible === 'boolean', 'preemptible must be a boolean');
    signal?.throwIfAborted();
    const key = (await readFile(keyPath, 'utf8')).trim();
    require(key.length > 16 && !/[\r\n]/.test(key), 'Local broker credential unavailable');
    const call = async (path, data, timeoutMs = 12000) => {
      const response = await fetchImpl(origin + path, {
        method: data === undefined ? 'GET' : 'POST', redirect: 'error',
        headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
        body: data === undefined ? undefined : JSON.stringify(data), signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        const failure = Error('Local broker HTTP ' + response.status);
        failure.status = response.status;
        const detail = await response.json().catch(() => null);
        if (typeof detail?.code === 'string') failure.brokerCode = detail.code;
        throw failure;
      }
      const parsed = await response.json();
      if (!parsed || parsed.ok === false) {
        const failure = Error('Local broker rejected the batch operation');
        if (typeof parsed?.code === 'string') failure.brokerCode = parsed.code;
        throw failure;
      }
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
      canonicalRole: route.role, captureAtAcquire: true, preemptible,
      ...(route.nativeProvider ? { nativeProvider: route.nativeProvider } : {}),
    }, 120000));
    observe(acquired);
    require(acquired.preemptible === undefined || acquired.preemptible === preemptible,
      'The broker persisted a different preemption policy for this batch');
    if (acquired.phase === 'COMPLETE') return finish(checkPlan(acquired));
    const fence = { jobId: batchId, leaseId: acquired.leaseId, epoch: acquired.epoch,
      revision: acquired.revision, token: acquired.token };
    require(fence.token && acquired.phase === 'RESERVED', 'Broker batch acquisition is unresolved');

    let heart = acquired.heartbeatSequence ?? 0;
    let keepAlive;
    let cancellation;
    let cancellationRequested = false;
    let dispatched = false;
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
    const terminalStatuses = new Set([403, 404, 423]);
    // Only a settled, missing or forbidden receipt may cancel a batch. Transport
    // failures, timeouts, 5xx and non-JSON replies keep the lease heartbeat running.
    const terminal = error => terminalStatuses.has(error?.status) ||
      error?.brokerCode === 'WHISPER_BATCH_NOT_FOUND' || error?.code === 'whisper_status_deadline';
    const deadlineError = () => Object.assign(
      Error('Broker has not settled this exact batch within its deadline'), { code: 'whisper_status_deadline' });
    async function settledStatus() {
      for (let attempt = 1; ; attempt++) {
        try {
          return await status();
        } catch (error) {
          if (terminal(error) || cancellationRequested) throw error;
          const left = until - Date.now();
          if (attempt >= statusAttempts || left <= 0) throw error;
          await sleep(Math.min(statusRetryMs * 2 ** (attempt - 1), 8000, left));
        }
      }
    }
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
        const submitted = await call(base + 'submit', { mode, fence }, 30000);
        // The batch is dispatched as soon as this call returns; a malformed
        // receipt must not turn into a cancellation of running files.
        dispatched = true;
        observe(checkPlan(check(submitted)));
      }
      while (Date.now() < until) {
        const state = await settledStatus();
        observe(state);
        if (state.phase === 'COMPLETE') return finish(state);
        await sleep(pollingMs);
      }
      throw deadlineError();
    } catch (error) {
      if (!dispatched || terminal(error) || cancellationRequested) cancelOwned();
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
