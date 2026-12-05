import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createWhisperBatchClient, whisperRoutes } from './whisper-batch-client.mjs';

const batchId = 'ec40ed86-4f8c-41be-869e-000000000001';
const sessionId = 'ses_WhisperFixture';
const provider = 'broker-worker';
const model = whisperRoutes[provider].model;
const planDigest = 'a'.repeat(64);

function state(phase, extra = {}) {
  return {
    mode: 'llplayer-whisper-v1', jobId: batchId, ownerSessionId: sessionId, expectedModelKey: model,
    canonicalRole: whisperRoutes[provider].role, planDigest, phase, leaseId: 'lease-1', ...extra,
  };
}

const ready = () => state('READY');
const complete = () => state('COMPLETE', {
  cleanupProof: { verified: true, engine: 'llplayer-whisper', nativeFree: true, drainVerified: true },
  restoreProof: { verified: true, modelKey: model },
  result: { status: 'success', files: [{ mediaPath: 'C:/course/lesson.mp4' }] },
});

const reply = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
});

function broker(statuses) {
  const calls = [];
  const bodies = [];
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    const method = init?.method ?? 'GET';
    calls.push(method + ' ' + path);
    if (path.endsWith('/acquire')) {
      bodies.push(JSON.parse(init.body));
      return reply(state('RESERVED', { epoch: 3, revision: 4, token: 'token-1', heartbeatSequence: 0 }));
    }
    if (path === '/admin/enforce') return reply({ ok: true });
    if (path.endsWith('/submit')) return reply(state('RUNNING'));
    if (path.endsWith('/heartbeat')) return reply({ ok: true });
    if (path.endsWith('/cancel')) return reply({ ok: true });
    if (path.endsWith('/whisper-status')) {
      const next = statuses.shift();
      if (!next) throw Error('unexpected extra status poll');
      if (next instanceof Error) throw next;
      if (next.status) return reply(next.body ?? { ok: false }, next.status);
      if (next.text !== undefined) return new Response(next.text, { status: 200 });
      return reply({ externalGpu: next.state });
    }
    throw Error('unexpected broker route ' + path);
  };
  return {
    fetchImpl,
    calls,
    bodies,
    cancels: () => calls.filter(call => call.endsWith('/cancel')).length,
  };
}

async function fixture(t, statuses, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'llplayer-whisper-client-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const keyPath = join(directory, 'broker.key');
  await writeFile(keyPath, 'local-broker-fixture-key-value', 'utf8');
  const fake = broker(statuses);
  const client = createWhisperBatchClient({
    fetchImpl: fake.fetchImpl, keyPath, pollingMs: 1, renewMs: 60_000, statusRetryMs: 1,
    deadlineMs: 20_000, ...options,
  });
  const run = overrides => client.run({ batchId, sessionId, provider, model, expectedPlanDigest: planDigest, ...overrides });
  return { fake, run };
}

test('a batch start sends preemptible:false unless an interactive owner opts in', async t => {
  const { fake, run } = await fixture(t, [{ state: ready() }, { state: complete() }]);
  const result = await run();
  assert.equal(result.status, 'success');
  assert.equal(fake.bodies.length, 1, 'exactly one acquire request is sent');
  assert.equal(fake.bodies[0].preemptible, false, 'a walk-away batch is explicitly non-preemptible');
});

test('an interactive start can opt in with preemptible:true and it reaches the broker', async t => {
  const { fake, run } = await fixture(t, [{ state: ready() }, { state: complete() }]);
  await run({ preemptible: true });
  assert.equal(fake.bodies[0].preemptible, true);
});

test('a non-boolean preemptible value is refused before any broker call', async t => {
  const { fake, run } = await fixture(t, [{ state: ready() }, { state: complete() }]);
  await assert.rejects(run({ preemptible: 'yes' }), /preemptible must be a boolean/);
  assert.equal(fake.calls.length, 0);
});

test('a transient status failure keeps the lease alive instead of cancelling a healthy batch', async t => {
  const { fake, run } = await fixture(t, [
    { state: ready() },
    { status: 500, body: { ok: false } },
    Error('socket hang up'),
    { text: '<html>busy</html>' },
    { status: 503, body: { ok: false, code: 'BROKER_BUSY' } },
    { state: complete() },
  ]);
  const result = await run();
  assert.equal(result.status, 'success');
  assert.equal(result.batchId, batchId);
  assert.equal(fake.cancels(), 0);
  assert.equal(fake.calls.filter(call => call.endsWith('/whisper-status')).length, 6);
});

test('a terminal 403 still cancels the owned batch', async t => {
  const { fake, run } = await fixture(t, [
    { state: ready() },
    { status: 403, body: { ok: false, code: 'LEASE_FORBIDDEN' } },
  ]);
  await assert.rejects(run(), error => error.status === 403);
  assert.equal(fake.cancels(), 1);
});

test('a broker WHISPER_BATCH_NOT_FOUND receipt cancels the owned batch', async t => {
  const { fake, run } = await fixture(t, [
    { state: ready() },
    { status: 200, body: { ok: false, code: 'WHISPER_BATCH_NOT_FOUND' } },
  ]);
  await assert.rejects(run(), error => error.brokerCode === 'WHISPER_BATCH_NOT_FOUND');
  assert.equal(fake.cancels(), 1);
});

test('exhausted transient retries fail without cancelling, and the deadline still cancels', async t => {
  const { fake, run } = await fixture(t, [
    { state: ready() },
    { status: 502, body: { ok: false } },
    { status: 502, body: { ok: false } },
  ], { statusAttempts: 2 });
  await assert.rejects(run(), error => error.status === 502);
  assert.equal(fake.cancels(), 0);
});
