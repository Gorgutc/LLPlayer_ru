import assert from 'node:assert/strict';
import { mkdtemp, realpath, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBrokerStatus, createMediaAccess } from './runtime.mjs';

test('status reports only a matching in-progress GPU lease as pending and surfaces a broker 404', async t => {
  const root = await mkdtemp(join(tmpdir(), 'llplayer-broker-status-'));
  const keyPath = join(root, 'key');
  await writeFile(keyPath, 'fixture-broker-credential');
  t.after(async () => { await unlink(keyPath); await rmdir(root); });
  const binding = { batchId: 'batch', sessionId: 'ses_fixture', provider: 'strata',
    model: 'fixture-model', expectedPlanDigest: 'fixture-digest' };
  const requests = [];
  const state = { mode: 'llplayer-whisper-v1', jobId: binding.batchId, ownerSessionId: binding.sessionId,
    expectedModelKey: binding.model, canonicalRole: 'fixture-role', planDigest: binding.expectedPlanDigest, phase: 'RUNNING' };
  let response = new Response(JSON.stringify({ externalGpu: state }));
  const status = createBrokerStatus({
    keyPath, whisperRoutes: { strata: { role: 'fixture-role', model: binding.model } },
    async fetchImpl(url, options) {
      requests.push({ url: new URL(url), options });
      return response;
    },
  });
  assert.equal(await status(binding), null);
  const cleanupProof = { verified: true, engine: 'llplayer-whisper', notRequired: true };
  const restoreProof = { verified: true, modelKey: binding.model };
  response = new Response(JSON.stringify({ externalGpu: {
    ...state, phase: 'COMPLETE', submitOutcome: 'not_sent', cancelRequested: true,
    result: { status: 'cancelled', files: [] }, leaseId: 'fixture-lease', cleanupProof, restoreProof,
  } }));
  assert.deepEqual(await status(binding), {
    batchId: binding.batchId, sessionId: binding.sessionId, status: 'cancelled', files: [],
    leaseId: 'fixture-lease', submitOutcome: 'not_sent', cancelRequested: true,
    cleanup: cleanupProof, restore: restoreProof,
  });
  response = new Response(null, { status: 404 });
  await assert.rejects(status(binding), { code: 'gpu_admission_unconfirmed', retryable: true });
  assert.ok(requests.every(request => request.url.pathname === '/admin/external-gpu/whisper-status' &&
    request.url.searchParams.get('jobId') === binding.batchId &&
    request.url.searchParams.get('ownerSessionId') === binding.sessionId && request.options.body === undefined));
});

test('probes source duration for review edits while retaining streams without duration', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'llplayer-review-media-')));
  const file = join(root, 'input.mp4');
  await writeFile(file, 'test media bytes');
  t.after(async () => { await unlink(file); await rmdir(root); });
  let duration = '23.035';
  const media = createMediaAccess({ roots: [root], ffprobe: 'ffprobe', defaultSourceLanguage: 'en',
    async runProbe(_, arguments_) {
      assert.match(arguments_[arguments_.indexOf('-show_entries') + 1], /format=duration/);
      return { stdout: JSON.stringify({ streams: [{index:1}], format: {duration} }) };
    },
  });
  const known = await media.inspectMedia(file, {}, 'final');
  assert.equal(known.durationMs, 23035);
  assert.equal(known.streamIndex, 1);
  duration = 'N/A';
  assert.deepEqual(await media.inspectMedia(file, {}, 'final'),
    {mediaPath: known.mediaPath, sourceRevision: known.sourceRevision, streamIndex: 1, sourceLanguage: 'en'});
});
