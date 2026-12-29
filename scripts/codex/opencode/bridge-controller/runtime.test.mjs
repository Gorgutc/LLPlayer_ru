import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { publishSourceSrt } from './review-publication.mjs';
import { createBrokerStatus, createMediaAccess } from './runtime.mjs';

test('frame crops reject non-numbers, extra keys and out-of-bounds regions before opening the file',async()=>{
  const media=createMediaAccess({roots:[],ffprobe:join(tmpdir(),'ffprobe.exe')});
  const box={x:0,y:0,width:20,height:10};
  for (const crop of [null,{...box,x:-1},{...box,height:0},{...box,y:91},{...box,x:90},{...box,width:'10,scale=50'},
    {...box,x:1.2},{...box,filter:'null'}]) {
    await assert.rejects(media.readFrame('missing.mp4',2000,undefined,crop),/Invalid frame crop/);
  }
});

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
    {mediaPath: known.mediaPath, sourceRevision: known.sourceRevision, streamIndex: 1, sourceLanguage: 'en',
      sourceLanguageTagged: false});
});

test('source srt: inspectMedia marks a tagged source language and falls back to the profile without a tag', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'llplayer-bridge-language-')));
  const file = join(root, 'input.mp4');
  await writeFile(file, 'test media bytes');
  t.after(async () => { await unlink(file); await rmdir(root); });
  let streams = [{ index: 1 }];
  const media = createMediaAccess({ roots: [root], ffprobe: 'ffprobe', defaultSourceLanguage: 'en',
    async runProbe() { return { stdout: JSON.stringify({ streams, format: { duration: '1' } }) }; },
  });
  const language = async () => {
    const { mediaPath, sourceRevision, ...rest } = await media.inspectMedia(file, {}, 'final');
    return rest;
  };
  assert.deepEqual(await language(), { streamIndex: 1, sourceLanguage: 'en', sourceLanguageTagged: false, durationMs: 1000 });
  for (const [tag, sourceLanguage] of [['DEU', 'de'], ['fr', 'fr']]) {
    streams = [{ index: 1, tags: { language: tag } }];
    assert.deepEqual(await language(), { streamIndex: 1, sourceLanguage, sourceLanguageTagged: true, durationMs: 1000 });
  }
});

test('source srt: the runtime wires the original SRT saver into the controller', async () => {
  const source = await readFile(new URL('./runtime.mjs', import.meta.url), 'utf8');
  assert.match(source, /import \{ publishSourceSrt \} from '\.\/review-publication\.mjs';/);
  assert.match(source, /saveSourceSrt: publishSourceSrt/);
  assert.equal(typeof publishSourceSrt, 'function');
});
