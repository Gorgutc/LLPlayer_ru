import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { createBridgeController } from './controller.mjs';

const owner = { sessionID: 'ses_omissions' };
const mediaPath = resolve('omissions-test.mp4');
const input = { compute: 'cpu', mediaPaths: [mediaPath], targetLanguage: 'ru', purpose: 'test' };
const sourceCues = [{ cueId: '46a4ed20-9f99-4bc1-86cb-30a12c091d01', start: '00:00:00.000', end: '00:00:01.000', text: 'source A' }];
const check = enabled => ({ enabled, applied: enabled, mode: enabled ? 'full' : 'off',
  status: enabled ? 'analyzed' : 'disabled', totalCount: enabled ? 1 : 0 });

function fixture() {
  const saved = new Map();
  const starts = [];
  const reads = [];
  const record = key => ({ read: () => store.read(key), write: async value => saved.set(key, structuredClone(value)) });
  const store = {
    async read(key) { return structuredClone(saved.get(key)); },
    async withLock(key, work) { return work(record(key)); },
    async withLocks(keys, work) { return work(new Map(keys.map(key => [key, record(key)]))); },
    async *legacyWorkflows() {},
  };
  const api = createBridgeController({ store,
    async inspectMedia(path) { return { mediaPath: path, sourceRevision: 'a'.repeat(64) }; },
    routes: { cpu: {
      async recognize(workflow) {
        starts.push(workflow.detectAsrOmissions);
        const [{ mediaPath }] = workflow.files;
        return { files: [{ mediaPath, omissionDetection: check(workflow.detectAsrOmissions),
          draft: { mediaPath, targetLanguage: 'ru', jobId: '9cc19412-993c-4ae2-a99d-b799570afcc2',
            documentId: '2435db1d-df54-482f-90b4-bba92ab37f5b', revision: 'b'.repeat(64), totalCount: 1, sourceCues } }] };
      },
      async readOmissions(file, workflow, context, options) {
        reads.push([file.draft.jobId, context.sessionID, options]);
        return { omissionDetection: check(workflow.detectAsrOmissions),
          candidates: workflow.detectAsrOmissions ? [{ text: 'extra proposed words' }] : [], nextOffset: null };
      },
    } },
  });
  return { api, saved, starts, reads };
}

test('omission checking defaults on and the same default is exactly replayed; off is a separate job', async () => {
  const { api, starts } = fixture();
  const on = await api.start(input, owner);
  assert.deepEqual(await api.start({ ...input, detectAsrOmissions: true }, owner), on);
  const off = await api.start({ ...input, mediaPaths: [resolve('omissions-off-test.mp4')], detectAsrOmissions: false }, owner);
  assert.deepEqual(starts, [true, false]);
  assert.notEqual(off.workflowId, on.workflowId);
  assert.deepEqual(on.files[0].omissionDetection, check(true));
  assert.deepEqual(off.files[0].omissionDetection, check(false));
  await assert.rejects(api.start({ ...input, detectAsrOmissions: null }, owner), /omission/i);
});

test('omissions are read only by the owning session and remain separate from the source page', async () => {
  const { api, reads, saved } = fixture();
  const { workflowId, files: [{draftId}] } = await api.start(input, owner);
  const ref = { workflowId, draftId };
  const before = structuredClone(saved.get(workflowId));
  const page = await api.read({ ...ref, offset: 0 }, owner);
  assert.equal(page.cues[0].text, 'source A');
  assert.equal(JSON.stringify(page).includes('extra proposed words'), false);
  await assert.rejects(api.omissions(ref, { sessionID: 'ses_outsider' }), /not available/);
  const candidates = await api.omissions(ref, owner);
  assert.equal(candidates.candidates[0].text, 'extra proposed words');
  assert.deepEqual(reads, [['9cc19412-993c-4ae2-a99d-b799570afcc2', owner.sessionID, {offset:0, limit:32}]]);
  assert.deepEqual(saved.get(workflowId), before);
  assert.deepEqual(await api.read({ ...ref, offset: 0 }, owner), page);
});
