import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const hash = 'A'.repeat(64);
const finalHash = 'B'.repeat(64);
const fileHash = 'c'.repeat(64);
const sourceCues = Array.from({ length: 65 }, (_, index) => ({
  cueId: randomUUID(), text: 'Source ' + index,
  start: '00:01:' + String(index % 50).padStart(2, '0') + '.100',
  end: '00:01:' + String(index % 50).padStart(2, '0') + '.200',
}));
const draft = {
  mediaPath: join(tmpdir(), 'lesson.mp4'), jobId: randomUUID(), documentId: randomUUID(),
  revision: hash, totalCount: sourceCues.length, sourceCues,
};
const cues = sourceCues.map(({ cueId }, index) => ({ cueId, text: 'Реплика ' + index }));
const expectedPath = join(tmpdir(), 'lesson.ru.srt');
const exportJobId = randomUUID();
const uncertain = () => Object.assign(new Error('Controlled lost reply'), { code: 'mcp_transport', uncertain: true });
const module = () => import('./publish.mjs');

function fixture({ drop = null, drift = null } = {}) {
  let waiting = true;
  let jobRevision = 7;
  let checkpointState = null;
  let exportAdmitted = false;
  let acknowledgementLost = false;
  const confirmedTranslations = new Map();
  const mutations = { apply: 0, commit: 0, export: 0 };
  const calls = [];
  const guards = [];
  const summary = () => ({
    documentId: draft.documentId, revision: waiting ? hash : finalHash, targetLanguage: 'ru',
    totalCount: draft.totalCount, selectedCount: waiting ? draft.totalCount : null,
    receivedCount: waiting ? confirmedTranslations.size : null,
  });
  const committedCues = () => draft.sourceCues.map((row, index) => ({
    ...row, translatedText: drift === 'translation' && index === 0 ? 'Сдвинутая реплика.' : confirmedTranslations.get(row.cueId),
    end: drift === 'time' && index === 0 ? '00:01:00.900' : row.end,
  }));
  const lose = phase => {
    if (drop === phase && !acknowledgementLost) {
      acknowledgementLost = true;
      throw uncertain();
    }
  };
  const client = {
    async getJob(jobId, { operation }) {
      if (operation === 'export.subtitles') {
        assert.equal(jobId, exportJobId);
        assert.equal(exportAdmitted, true);
        return { jobId, status: 'completed', operationId: operation, revision: 3, error: null,
          value: { path: expectedPath, sha256: fileHash } };
      }
      assert.equal(jobId, draft.jobId);
      assert.equal(operation, 'recognition.start');
      return { jobId, operationId: operation, revision: jobRevision,
        status: waiting ? 'awaitingTranslation' : 'completed', value: summary(), error: null };
    },
    async readDraft(ref) {
      assert.deepEqual(ref, { jobId: draft.jobId, revision: hash });
      return { documentId: draft.documentId, revision: hash, targetLanguage: 'ru',
        totalCount: draft.totalCount, receivedCount: confirmedTranslations.size, cues: draft.sourceCues };
    },
    async applyTranslationPage(page) {
      assert.equal(page.expectedRevision, jobRevision);
      assert.equal(page.requestId, checkpointState.pageRequestIds[page.offset / 64]);
      calls.push(['apply', structuredClone(page)]);
      let changed = false;
      for (const cue of page.cues) {
        if (confirmedTranslations.get(cue.cueId) === cue.text) continue;
        assert.equal(confirmedTranslations.has(cue.cueId), false);
        confirmedTranslations.set(cue.cueId, cue.text);
        changed = true;
      }
      if (changed) {
        mutations.apply++;
        jobRevision++;
      }
      lose('apply');
      return summary();
    },
    async commitDraft(request) {
      calls.push(['commit', structuredClone(request)]);
      assert.equal(request.expectedRevision, jobRevision);
      assert.equal(request.requestId, checkpointState.commitRequestId);
      assert.equal(checkpointState.commitExpectedRevision, jobRevision);
      assert.equal(confirmedTranslations.size, draft.totalCount);
      waiting = false;
      jobRevision++;
      mutations.commit++;
      lose('commit');
      return summary();
    },
    async readCommitted(ref) {
      assert.deepEqual(ref, { jobId: draft.jobId, revision: finalHash });
      return { ...summary(), cues: committedCues() };
    },
    async startExport(request) {
      calls.push(['export', structuredClone(request)]);
      assert.equal(checkpointState.exportStarted, true);
      assert.deepEqual(request, {
        jobId: draft.jobId, revision: finalHash, requestId: checkpointState.exportRequestId,
        path: expectedPath, format: 'srt', text: 'translatedOnly', overwrite: false, utf8Bom: true, speakerLabels: false,
      });
      if (!exportAdmitted) {
        exportAdmitted = true;
        mutations.export++;
      }
      lose('export');
      return { jobId: exportJobId };
    },
  };
  const options = {
    client, draft, cues, expectedPath,
    checkpoint: {
      get state() { return checkpointState; },
      async save(value) { checkpointState = JSON.parse(JSON.stringify(value)); },
    },
    async verifySource() { guards.push('source'); },
    async checkMissingOutput(path) {
      assert.equal(path, expectedPath);
      assert.equal(exportAdmitted, false);
      guards.push('missing');
    },
    async verifyExportReceipt({ mediaPath, exportJobId: id, job, expectedCues }) {
      assert.equal(checkpointState.exportJobId, exportJobId);
      assert.equal(mediaPath, draft.mediaPath);
      assert.equal(id, exportJobId);
      assert.equal(job.jobId, exportJobId);
      assert.deepEqual(expectedCues, committedCues());
      return { path: expectedPath, sha256: fileHash, cueCount: cues.length };
    },
  };
  return { options, calls, mutations, guards };
}

test('publishes only ordered pages and rechecks the existing export job on restart', async () => {
  const { publishTranslation } = await module();
  const { options, calls, mutations } = fixture();
  const result = await publishTranslation(options);
  assert.equal(result.verified.sha256, fileHash);
  assert.deepEqual(mutations, { apply: 2, commit: 1, export: 1 });
  assert.deepEqual(calls.filter(([name]) => name === 'apply').map(([, request]) => request.cues.length), [64, 1]);
  assert.deepEqual(await publishTranslation(options), result);
  assert.equal(calls.length, 4);
});

test('lost apply response recovers by replaying exact text with a fresh job revision', async () => {
  const { publishTranslation } = await module();
  const { options, calls, mutations } = fixture({ drop: 'apply' });
  await assert.rejects(publishTranslation(options), { uncertain: true });
  assert.equal(options.checkpoint.state.appliedPageCount, 0);
  await publishTranslation(options);
  assert.deepEqual(calls[1], ['apply', { ...calls[0][1], expectedRevision: 8 }]);
  assert.deepEqual(mutations, { apply: 2, commit: 1, export: 1 });
});

test('lost commit acknowledgement recovers from the completed job without a second commit', async () => {
  const { publishTranslation } = await module();
  const { options, calls, mutations } = fixture({ drop: 'commit' });
  await publishTranslation(options);
  assert.equal(calls.filter(([name]) => name === 'commit').length, 1);
  assert.deepEqual(mutations, { apply: 2, commit: 1, export: 1 });
});

test('lost export ACK reuses the exact durable request and bypasses the now-existing destination preflight', async () => {
  const { publishTranslation } = await module();
  const { options, calls, mutations } = fixture({ drop: 'export' });
  await assert.rejects(publishTranslation(options), { code: 'export_outcome_unknown', uncertain: true });
  assert.equal(options.checkpoint.state.exportStarted, true);
  assert.equal(options.checkpoint.state.exportJobId, null);
  await publishTranslation(options);
  const exports = calls.filter(([name]) => name === 'export');
  assert.deepEqual(exports, [exports[0], exports[0]]);
  assert.deepEqual(mutations, { apply: 2, commit: 1, export: 1 });
});

test('existing output, changed approved translation or changed committed timing stops publication', async () => {
  const { publishTranslation } = await module();
  const existing = fixture();
  await assert.rejects(publishTranslation({ ...existing.options, checkMissingOutput: async () => { throw Error('output_exists'); } }),
    /output_exists/);
  assert.deepEqual(existing.mutations, { apply: 0, commit: 0, export: 0 });

  const stale = fixture({ drop: 'apply' });
  await assert.rejects(publishTranslation(stale.options), { uncertain: true });
  const changed = [{ ...cues[0], text: 'Другой перевод' }, ...cues.slice(1)];
  await assert.rejects(publishTranslation({ ...stale.options, cues: changed }), /checkpoint/);
  assert.equal(stale.calls.length, 1);

  for (const drift of ['translation', 'time']) {
    const corrupted = fixture({ drift });
    await assert.rejects(publishTranslation(corrupted.options), /committed cue/);
    assert.equal(corrupted.mutations.export, 0);
  }
});

test('a foreign output appearing during interrupted apply prevents further writes on resume', async () => {
  const { publishTranslation } = await module();
  const { options, mutations } = fixture({ drop: 'apply' });
  await assert.rejects(publishTranslation(options), { uncertain: true });
  await assert.rejects(publishTranslation({
    ...options, checkMissingOutput: async () => { throw Error('output_exists'); },
  }), /output_exists/);
  assert.deepEqual(mutations, { apply: 1, commit: 0, export: 0 });
});
