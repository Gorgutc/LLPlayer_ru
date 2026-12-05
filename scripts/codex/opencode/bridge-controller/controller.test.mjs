import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, normalize } from 'node:path';
import test from 'node:test';
import { createBridgeController } from './controller.mjs';
import { createCpuRoute } from './cpu-route.mjs';
import { createWorkflowStore } from './journal.mjs';
import { finishReviewedSrt, publishReviewedSrt } from './review-publication.mjs';
import { createMediaAccess } from './runtime.mjs';
import { createTranslationPage } from './translation-pages.mjs';

const owner = { sessionID: 'ses_controller' };
const another = { sessionID: 'ses_different' };
const source = ['one', 'two'].map((text, i) => ({
  cueId: `d41fc354-14cb-4852-9ae9-1697317d9ac${i}`, start: `00:00:0${i}.000`, end: `00:00:0${i + 1}.000`, text,
}));
const request = compute => ({ compute, mediaPaths: ['S:/course/lesson.mp4'], targetLanguage: 'ru' });
const claimKeyFor = mediaPath => 'media-' + createHash('sha256')
  .update(process.platform === 'win32' ? normalize(mediaPath).toLowerCase() : normalize(mediaPath))
  .digest('hex').slice(0, 58);
const draftFor = (mediaPath, cues = source) => ({ mediaPath, targetLanguage: 'ru',
  jobId: '03818416-0834-4d06-9db7-6aad30f9ecfc', documentId: '22d381db-167b-413f-b1d7-4db9836dce20',
  revision: 'a'.repeat(64), totalCount: cues.length, sourceCues: cues });

async function fixture(t, { sourceCues = source, clientFor = compute => ({ compute }), ...overrides } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'llplayer-bridge-controller-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = [];
  const route = compute => ({
    async recognize(workflow, save) {
      calls.push(compute);
      await save({ observed: compute });
      return { files: workflow.files.map(({ mediaPath }) => ({ mediaPath, draft: {
        mediaPath, targetLanguage: 'ru', jobId: '03818416-0834-4d06-9db7-6aad30f9ecfc',
        documentId: '22d381db-167b-413f-b1d7-4db9836dce20', revision: 'a'.repeat(64),
        totalCount: sourceCues.length, sourceCues,
      } })) };
    },
    async clientFor(file, workflow, context, options) { return clientFor(compute, options); },
  });
  const options = {
    routes: { cpu: route('cpu'), gpu: route('gpu') },
    async inspectMedia(mediaPath) { return { mediaPath, sourceRevision: 'e'.repeat(64), streamIndex: 1 }; },
    async verifySource() {},
    async publish({ client, cues, expectedPath, checkpoint }) {
      calls.push(['publish', client.compute, cues]);
      await checkpoint.save({ admitted: true });
      return { verified: { path: expectedPath, sha256: 'b'.repeat(64), cueCount: cues.length } };
    },
    async publishReviewed({ cues, expectedPath }) {
      calls.push(['publish reviewed', cues]);
      return { path: expectedPath, sha256: 'b'.repeat(64), cueCount: cues.length };
    },
    async finishReviewed() {},
    async verifyPublished() {},
    ...overrides,
  };
  return { calls, store: createWorkflowStore(directory),
    create: () => createBridgeController({ ...options, store: createWorkflowStore(directory) }) };
}

test('CPU and GPU choices are explicit and a repeated start retains the same workflow without a second route call', async t => {
  const f = await fixture(t);
  const first = f.create();
  const cpu = await first.start(request('cpu'), owner);
  const gpu = await first.start({ ...request('gpu'), mediaPaths: ['S:/course/next.mp4'] }, owner);
  assert.deepEqual(f.calls, ['cpu', 'gpu']);
  assert.notEqual(cpu.workflowId, gpu.workflowId);
  assert.deepEqual(await f.create().start(request('cpu'), owner), cpu);
  await assert.rejects(f.create().status({ workflowId: gpu.workflowId }, another), /not available/);
  assert.deepEqual(f.calls, ['cpu', 'gpu']);
  assert.equal(cpu.files[0].status, 'awaitingTranslation');
  assert.equal(Object.hasOwn(cpu.files[0], 'jobId'), false);
});

test('foreign text blocks publication until the exact cue is fixed and its current revision reread', async t => {
  const f = await fixture(t);
  const bridge = f.create();
  const { workflowId, files: [{ draftId }] } = await bridge.start(request('cpu'), owner);
  const draft = { workflowId, draftId };
  const ref = { ...draft, offset: 0 };
  const { pageToken } = await bridge.read(ref, owner);
  const submitted = await bridge.submit({ ...ref, pageToken, translations: [
    { number: 1, text: 'Мы можем 我们可以 продолжить.' }, { number: 2, text: 'Откройте Bone Collections.' },
  ] }, owner);
  const cueId = source[0].cueId;
  const [submittedFile] = submitted.files;
  const first = await bridge.review(ref, owner);
  assert.equal(first.revision, submittedFile.reviewRevision);
  const bad = { cueId, number: 1, offset: 0, start: 0, end: 1000, issue: 'unexplained_cjk' };
  assert.deepEqual(first.languageIssues, [bad]);
  function expectIssue(issue) {
    return error => error.code === 'subtitle_language_review_required' &&
      error.details.issues.some(finding => finding.cueId === cueId && finding.issue === issue);
  }
  const approve = expectedRevision => f.create().confirm({ ...draft, expectedRevision }, owner);
  await assert.rejects(approve(first.revision), expectIssue('unexplained_cjk'));
  await assert.rejects(bridge.edit({ ...draft, expectedRevision: first.revision,
    changes: [{ kind: 'remove', cueId }],
  }, owner), expectIssue('unexplained_cjk'));
  const edited = await bridge.edit({ ...draft, expectedRevision: first.revision,
    changes: [{ kind: 'update', cueId, text: 'Мы можем продолжить.' }],
  }, owner);
  let editedRevision = edited.files[0].reviewRevision;
  await assert.rejects(approve(editedRevision), expectIssue('readback_required'));
  await bridge.review({ ...draft, offset: 1 }, owner);
  await assert.rejects(approve(editedRevision), expectIssue('readback_required'));
  const clean = await f.create().review(ref, owner);
  assert.equal(clean.languageIssues, undefined);
  assert.deepEqual(clean.recheckedCueIds, [cueId]);
  await assert.rejects(bridge.edit({ ...draft, expectedRevision: editedRevision,
    changes: [{ kind: 'remove', cueId }],
  }, owner), expectIssue('readback_required'));
  assert.deepEqual(clean.cues.map(({ cueId, start, end }) => [cueId, start, end]), [
    [cueId, 0, 1000], [source[1].cueId, 1000, 2000],
  ]);
  const held = await f.create().hold({ ...draft, reason: 'Повторная сверка' }, owner);
  editedRevision = held.files[0].reviewRevision;
  await assert.rejects(approve(editedRevision), expectIssue('readback_required'));
  await f.create().review(ref, owner);
  assert.deepEqual(f.calls, ['cpu']);
  const done = await approve(editedRevision);
  assert.equal(done.files[0].status, 'completed');
  assert.deepEqual(f.calls, ['cpu', ['publish reviewed', [
    { cueId, start: 0, end: 1000, text: 'Мы можем продолжить.' },
    { cueId: source[1].cueId, start: 1000, end: 2000, text: 'Откройте Bone Collections.' },
  ]]]);
  assert.deepEqual(await approve(editedRevision), done);
});

test('a later SHA-bound correction can remove a repaired cue from a completed revision', async t => {
  const f = await fixture(t, {
    async publishReviewed({ cues, expectedPath, previousSha256 }) {
      return { path: expectedPath, sha256: (previousSha256 ? 'c' : 'b').repeat(64), cueCount: cues.length,
        ...(previousSha256 ? { previousSha256 } : {}) };
    },
  });
  const bridge = f.create();
  const { workflowId, files: [{ draftId }] } = await bridge.start(request('cpu'), owner);
  const draft = { workflowId, draftId };
  const ref = { ...draft, offset: 0 };
  const { pageToken } = await bridge.read(ref, owner);
  const submitted = await bridge.submit({ ...ref, pageToken, translations: [
    { number: 1, text: 'Первый 我们可以' }, { number: 2, text: 'Второй' },
  ] }, owner);
  const cueId = source[0].cueId;
  const repaired = await bridge.edit({ ...draft, expectedRevision: submitted.files[0].reviewRevision,
    changes: [{ kind: 'update', cueId, text: 'Первый' }],
  }, owner);
  await bridge.review(ref, owner);
  const expectedRevision = repaired.files[0].reviewRevision;
  const published = await bridge.confirm({ ...draft, expectedRevision }, owner);
  const expectedOutputSha256 = published.files[0].output.sha256;
  const removal = { ...draft, expectedRevision, expectedOutputSha256, changes: [{ kind: 'remove', cueId }] };
  await assert.rejects(f.create().edit({ ...removal, expectedOutputSha256: 'f'.repeat(64) }, owner), /SHA-256/);
  const correction = await f.create().edit(removal, owner);
  assert.equal(correction.files[0].status, 'awaitingReview');
  const removed = await f.create().correct({ ...draft, expectedOutputSha256,
    expectedRevision: correction.files[0].reviewRevision,
  }, owner);
  assert.equal(removed.files[0].output.previousSha256, expectedOutputSha256);
  assert.equal(removed.files[0].output.cueCount, 1);
});

test('language check preserves an exact CJK source token and blocks fragments, variants and bidi controls', async t => {
  const sourceCues = [
    { ...source[0], text: 'Use Adobe and 東京メニュー.' },
    { ...source[1], text: 'Keep 東京メニュー \u202e in the note.' },
    { ...source[1], cueId: 'd41fc354-14cb-4852-9ae9-1697317d9ac2', text: 'Read 葛\u{e0100}.' },
  ];
  const f = await fixture(t, { sourceCues });
  const bridge = f.create();
  const { workflowId, files: [{ draftId }] } = await bridge.start(request('cpu'), owner);
  const draft = { workflowId, draftId };
  const ref = { ...draft, offset: 0 };
  const { pageToken } = await bridge.read(ref, owner);
  await bridge.submit({ ...ref, pageToken, translations: [
    { number: 1, text: 'Откройте Adobe и 東京メニュー.' }, { number: 2, text: 'Проверьте 東京 \u202e.' },
    { number: 3, text: 'Прочитайте 葛\u{e0101}.' },
  ] }, owner);
  const viewed = await bridge.review(ref, owner);
  assert.deepEqual(viewed.languageIssues.map(({ cueId, issue }) => [cueId, issue]), [
    [source[1].cueId, 'unexplained_cjk'], [source[1].cueId, 'bidi_control'],
    [sourceCues[2].cueId, 'unexplained_cjk'],
  ]);
  await assert.rejects(bridge.confirm({ ...draft, expectedRevision: viewed.revision }, owner),
    { code: 'subtitle_language_review_required' });
  assert.deepEqual(f.calls, ['cpu']);
});

test('status after a restart does not start publication from an older approval containing an insertion', async t => {
  const f = await fixture(t);
  const bridge = f.create();
  const { workflowId, files: [{ draftId }] } = await bridge.start(request('gpu'), owner);
  const ref = { workflowId, draftId, offset: 0 };
  const { pageToken } = await bridge.read(ref, owner);
  await bridge.submit({ ...ref, pageToken, translations: [
    { number: 1, text: 'Первый 한국어' }, { number: 2, text: 'Второй' },
  ] }, owner);
  await f.store.withLock(workflowId, async ({ read, write }) => {
    const workflow = await read();
    const [file] = workflow.files;
    file.status = 'publishing';
    file.review.approvedRevision = file.review.revision;
    file.review.requestId = '1ed69644-bf29-4ce9-9ca4-29e6c08c20fe';
    await write(workflow);
  });
  const afterRestart = await f.create().status({ workflowId }, owner);
  assert.equal(afterRestart.files[0].status, 'needsReview');
  assert.equal(afterRestart.files[0].error.code, 'subtitle_language_review_required');
  assert.equal(afterRestart.files[0].output, undefined);
  assert.deepEqual(f.calls, ['gpu']);
});

test('a language issue in a correction leaves the published receipt until the fixed cue is reread', async t => {
  const f = await fixture(t, {
    async publishReviewed({ cues, expectedPath, previousSha256 }) {
      f.calls.push(cues.map(cue => cue.text));
      return { path: expectedPath, sha256: (previousSha256 ? 'c' : 'b').repeat(64), cueCount: cues.length,
        ...(previousSha256 ? { previousSha256 } : {}) };
    },
  });
  const bridge = f.create();
  const { workflowId, files: [{ draftId }] } = await bridge.start(request('cpu'), owner);
  const draft = { workflowId, draftId };
  const ref = { ...draft, offset: 0 };
  const { pageToken } = await bridge.read(ref, owner);
  const accepted = await bridge.submit({ ...ref, pageToken, translations: [
    { number: 1, text: 'Первый' }, { number: 2, text: 'Второй' },
  ] }, owner);
  const expectedRevision = accepted.files[0].reviewRevision;
  const published = await bridge.confirm({ ...draft, expectedRevision }, owner);
  const previous = published.files[0].output;
  const cueId = source[0].cueId;
  const edit = (revision, text) => f.create().edit({
    ...draft, expectedRevision: revision, expectedOutputSha256: previous.sha256,
    changes: [{ kind: 'update', cueId, text }],
  }, owner);
  const correct = revision => f.create().correct({
    ...draft, expectedRevision: revision, expectedOutputSha256: previous.sha256,
  }, owner);
  const dirty = (await edit(expectedRevision, 'Первая правка \u2066')).files[0].reviewRevision;
  await assert.rejects(correct(dirty), { code: 'subtitle_language_review_required' });
  assert.deepEqual((await f.create().status({ workflowId }, owner)).files[0].output, previous);
  const clean = (await edit(dirty, 'Первая правка')).files[0].reviewRevision;
  await assert.rejects(correct(clean), error => error.details?.issues[0]?.issue === 'readback_required');
  assert.deepEqual(f.calls, ['cpu', ['Первый', 'Второй']]);
  assert.deepEqual((await f.create().review(ref, owner)).recheckedCueIds, [cueId]);
  assert.equal((await correct(clean)).files[0].output.sha256, 'c'.repeat(64));
  assert.deepEqual(f.calls, ['cpu', ['Первый', 'Второй'], ['Первая правка', 'Второй']]);
});

test('a recovered GPU workflow keeps ready pages usable and singles out the sources that need another run', async t => {
  let calls = 0;
  const f = await fixture(t, { routes: { gpu: { async recognize(workflow) {
    calls++;
    if (calls === 1) throw Object.assign(Error('The broker result was not available'), { code: 'gpu_settlement_unconfirmed' });
    if (calls === 2) return { pending: true, error: { code: 'gpu_settlement_pending', message: 'Still working' } };
    return { files: [
      { mediaPath: workflow.files[0].mediaPath, draft: {
        mediaPath: workflow.files[0].mediaPath, targetLanguage: 'ru',
        jobId: '03818416-0834-4d06-9db7-6aad30f9ecfc',
        documentId: '22d381db-167b-413f-b1d7-4db9836dce20', revision: 'a'.repeat(64),
        totalCount: source.length, sourceCues: source,
      } },
      { mediaPath: workflow.files[1].mediaPath, error: {
        code: 'gpu_recognition_not_completed', message: 'Run this source separately', retryable: true,
      } },
    ] };
  } } } });
  const mediaPaths = ['S:/course/lesson.mp4', 'S:/course/next.mp4'];
  const blocked = await f.create().start({ ...request('gpu'), mediaPaths }, owner);
  assert.equal(blocked.status, 'blocked');
  const waiting = await f.create().status({ workflowId: blocked.workflowId }, owner);
  assert.equal(waiting.status, 'recognizing');
  const ready = await f.create().status({ workflowId: waiting.workflowId }, owner);
  assert.equal(ready.status, 'awaitingTranslation');
  assert.equal(ready.error, undefined);
  assert.equal(ready.files[0].status, 'awaitingTranslation');
  assert.equal(ready.files[1].status, 'needsReview');
  assert.equal(ready.files[1].error.retryable, true);
  assert.equal(ready.files[1].draftId, undefined);
  const page = await f.create().read({ workflowId: ready.workflowId, draftId: ready.files[0].draftId, offset: 0 }, owner);
  assert.equal(page.cues.length, 2);
  assert.equal((await f.store.read(ready.workflowId)).status, 'awaitingTranslation');
  assert.deepEqual(await f.create().status({ workflowId: ready.workflowId }, owner), ready);
  assert.equal(calls, 3);
});

test('start rejects drive-relative and malformed media before contacting a route', async t => {
  const f = await fixture(t);
  const paths = process.platform === 'win32'
    ? ['/course/lesson.mp4', '\\course\\lesson.mp4', 'S:course/lesson.mp4',
      '//server/share/lesson.mp4', 'S:/course/lesson.mp4:stream', 'S:/course/lesson*.mp4',
      'S:/course/\tlesson.mp4']
    : ['course/lesson.mp4', '//server/share/lesson.mp4', '/course/\tlesson.mp4'];
  for (const mediaPath of paths) {
    await assert.rejects(f.create().start({ ...request('cpu'), mediaPaths: [mediaPath] }, owner),
      /local absolute media paths/, mediaPath);
  }
  assert.deepEqual(f.calls, []);
});

test('the last numbered page persists for review, and only the explicit reviewed revision publishes', async t => {
  const f = await fixture(t);
  const { workflowId, files: [{ draftId }] } = await f.create().start(request('cpu'), owner);
  const ref = { workflowId, draftId, offset: 0 };
  const page = await f.create().read(ref, owner);
  assert.deepEqual(page.cues.map(cue => cue.number), [1, 2]);
  assert.equal(JSON.stringify(page).includes(source[0].cueId), false);
  const submit = { ...ref, pageToken: page.pageToken, translations: [
    { number: 1, text: 'Первый' }, { number: 2, text: 'Второй' },
  ] };
  const waiting = await f.create().submit(submit, owner);
  assert.equal(waiting.status, 'awaitingReview');
  assert.equal(waiting.files[0].output, undefined);
  assert.deepEqual(f.calls, ['cpu']);
  const review = await f.create().review(ref, owner);
  assert.deepEqual(review.cues.map(cue => cue.cueId), source.map(cue => cue.cueId));
  assert.deepEqual(await f.create().submit(submit, owner), waiting);
  await assert.rejects(f.create().confirm({ workflowId, draftId, expectedRevision: 'f'.repeat(64) }, owner), /revision/);
  const approval = { workflowId, draftId, expectedRevision: review.revision };
  await assert.rejects(f.create().confirm(approval, another), /not available/);
  const done = await f.create().confirm(approval, owner);
  assert.equal(done.status, 'completed');
  assert.equal(done.purpose, 'final');
  assert.equal(done.files[0].output.path, 'S:/course/lesson.ru.srt');
  assert.deepEqual(await f.create().submit(submit, owner), done);
  assert.deepEqual(await f.create().confirm(approval, owner), done);
  await assert.rejects(f.create().submit({ ...submit, translations: [
    { number: 1, text: 'Другой' }, submit.translations[1],
  ] }, owner), /accepted translation/);
  assert.deepEqual(f.calls, ['cpu', ['publish reviewed', review.cues.map(({ cueId, start, end, text }) => (
    { cueId, start, end, text }
  ))]]);
});

test('a copy under the configured test root can only produce a test receipt beside the copy', async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'llplayer-bridge-media-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const root = await realpath(temporary);
  const testRoot = join(root, 'test-media');
  await mkdir(testRoot);
  const original = join(root, 'lesson.mp4');
  const copy = join(testRoot, 'lesson.mp4');
  await writeFile(original, 'original');
  await writeFile(copy, 'copy');
  const f = await fixture(t, createMediaAccess({ roots: [root], testRoots: [testRoot],
    ffprobe: 'ffprobe', defaultSourceLanguage: 'en',
    async runProbe() { return { stdout: '{"streams":[{"index":0}]}' }; },
  }));
  const start = (mediaPath, purpose) => f.create().start({
    compute: 'cpu', mediaPaths: [mediaPath], targetLanguage: 'ru', purpose,
  }, owner);

  assert.equal((await start(copy)).files[0].error?.code, 'media_purpose_mismatch');
  assert.equal((await start(original, 'test')).files[0].error?.code, 'media_purpose_mismatch');
  assert.deepEqual(f.calls, []);

  const { workflowId, files: [{ draftId }], purpose } = await start(copy, 'test');
  assert.equal(purpose, 'test');
  const ref = { workflowId, draftId, offset: 0 };
  const { pageToken } = await f.create().read(ref, owner);
  const waiting = await f.create().submit({ ...ref, pageToken, translations: [
    { number: 1, text: 'Первый' }, { number: 2, text: 'Второй' },
  ] }, owner);
  const done = await f.create().confirm({ workflowId, draftId, expectedRevision: waiting.files[0].reviewRevision }, owner);
  assert.equal(done.status, 'completed');
  assert.equal(done.purpose, 'test');
  assert.equal(done.files[0].output.path, join(testRoot, 'lesson.ru.srt'));
  assert.deepEqual(await f.create().status({ workflowId }, owner), done);
});

test('final publication blocks a receipt beside a different input', async t => {
  const f = await fixture(t, {
    async publishReviewed({ cues }) {
      return { path: 'S:/test/lesson.ru.srt', sha256: 'b'.repeat(64), cueCount: cues.length };
    },
  });
  const { workflowId, files: [{ draftId }] } = await f.create().start(request('cpu'), owner);
  const ref = { workflowId, draftId, offset: 0 };
  const { pageToken } = await f.create().read(ref, owner);
  const waiting = await f.create().submit({ ...ref, pageToken, translations: [
    { number: 1, text: 'Первый' }, { number: 2, text: 'Второй' },
  ] }, owner);
  const result = await f.create().confirm({ workflowId, draftId, expectedRevision: waiting.files[0].reviewRevision }, owner);
  assert.equal(result.status, 'blocked');
  assert.equal(result.files[0].output, undefined);
});

test('status rechecks the exact published SRT without changing an invalid output or its receipt', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'llplayer-bridge-output-status-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mediaPath = join(root, 'lesson.mp4');
  await writeFile(mediaPath, 'separate test media');
  const f = await fixture(t, { publishReviewed: publishReviewedSrt, finishReviewed: finishReviewedSrt,
    verifyPublished: undefined });
  const bridge = f.create();
  const { workflowId, files: [{ draftId }] } = await bridge.start({
    ...request('cpu'), mediaPaths: [mediaPath],
  }, owner);
  const ref = { workflowId, draftId };
  const { submit } = await bridge.read({ ...ref, offset: 0 }, owner);
  submit.translations.forEach(cue => { cue.text = 'Перевод ' + cue.number; });
  const translated = await bridge.submit(submit, owner);
  const approval = { ...ref, expectedRevision: translated.files[0].reviewRevision };
  const completed = await bridge.confirm(approval, owner);
  const output = completed.files[0].output.path;
  const stored = await f.store.read(workflowId);
  const retained = output + '.retained';
  await rename(output, retained);
  const restarted = f.create();

  async function expectBlocked(read = () => restarted.status({ workflowId }, owner)) {
    const result = await read();
    assert.equal(result.status, 'blocked');
    assert.equal(result.files[0].error.code, 'subtitle_output_unverified');
    assert.equal(result.files[0].output, undefined);
    assert.deepEqual(await f.store.read(workflowId), stored);
  }
  await expectBlocked();
  await expectBlocked(() => restarted.start({ ...request('cpu'), mediaPaths: [mediaPath] }, owner));
  await expectBlocked(() => restarted.confirm(approval, owner));
  await expectBlocked(() => restarted.submit(submit, owner));
  await mkdir(output);
  await expectBlocked();
  await rmdir(output);
  await writeFile(output, 'Different subtitle bytes');
  await expectBlocked();
  assert.equal(await readFile(output, 'utf8'), 'Different subtitle bytes');
  await rm(output);
  await rename(retained, output);
  assert.deepEqual(await restarted.status({ workflowId }, owner), completed);

  const expectedOutputSha256 = completed.files[0].output.sha256;
  const revised = await restarted.edit({ ...approval, expectedOutputSha256,
    changes: [{ kind: 'update', cueId: source[0].cueId, text: 'Уточнение' }],
  }, owner);
  const correction = { ...ref, expectedRevision: revised.files[0].reviewRevision, expectedOutputSha256 };
  const corrected = await restarted.correct(correction, owner);
  assert.equal(corrected.status, 'completed');
  await rename(output, retained);
  const savedCorrection = await f.store.read(workflowId);
  const repeated = await restarted.correct(correction, owner);
  assert.equal(repeated.status, 'blocked');
  assert.equal(repeated.files[0].error.code, 'subtitle_output_unverified');
  assert.deepEqual(await f.store.read(workflowId), savedCorrection);
  await rename(retained, output);
  assert.deepEqual(await restarted.correct(correction, owner), corrected);

  await f.store.withLock(workflowId, async ({ read, write }) => {
    const workflow = await read();
    workflow.files[0].output.cueCount++;
    await write(workflow);
  });
  const mismatched = await restarted.status({ workflowId }, owner);
  assert.equal(mismatched.files[0].error.code, 'subtitle_output_unverified');
  assert.equal((await f.store.read(workflowId)).files[0].output.cueCount, completed.files[0].output.cueCount + 1);
});

test('a saved GPU review uses the local writer after the dedicated host is gone', async t => {
  for (const { previousStatus, existingOutput } of [
    { previousStatus: 'awaitingReview' },
    { previousStatus: 'blocked' },
    { previousStatus: 'blocked', existingOutput: 'Existing subtitles' },
  ]) {
    await t.test(existingOutput ? 'protects an existing SRT' : previousStatus, async t => {
      const root = await realpath(await mkdtemp(join(tmpdir(), 'llplayer-bridge-restart-')));
      t.after(() => rm(root, { recursive: true, force: true }));
      const mediaPath = join(root, 'lesson.mp4');
      const expectedPath = join(root, 'lesson.ru.srt');
      await writeFile(mediaPath, 'separate test media');
      const clientCalls = [];
      const f = await fixture(t, {
        ...createMediaAccess({ roots: [root], testRoots: [root], ffprobe: 'ffprobe', defaultSourceLanguage: 'en',
          async runProbe() { return { stdout: '{"streams":[{"index":0}]}' }; },
        }),
        clientFor(compute) {
          clientCalls.push(compute);
          throw Error('The dedicated ControlHost identity changed');
        },
        publishReviewed: publishReviewedSrt,
        finishReviewed: finishReviewedSrt,
      });
      const beforeRestart = f.create();
      const { workflowId, files: [{ draftId }] } = await beforeRestart.start({
        compute: 'gpu', targetLanguage: 'ru', purpose: 'test', mediaPaths: [mediaPath],
      }, owner);
      const ref = { workflowId, draftId, offset: 0 };
      const { pageToken } = await beforeRestart.read(ref, owner);
      const translated = await beforeRestart.submit({ ...ref, pageToken,
        translations: [{ number: 1, text: 'Первый' }, { number: 2, text: 'Второй' }],
      }, owner);
      const edited = await beforeRestart.edit({ workflowId, draftId, expectedRevision: translated.files[0].reviewRevision,
        changes: [{ kind: 'update', cueId: source[0].cueId, text: 'После вычитки' }],
      }, owner);
      const approval = { workflowId, draftId, expectedRevision: edited.files[0].reviewRevision };
      if (previousStatus === 'blocked') {
        await f.store.withLock(workflowId, async ({ read, write }) => {
          const workflow = await read();
          delete workflow.detectAsrOmissions;
          const [file] = workflow.files;
          file.status = previousStatus;
          file.error = { code: 'publication_blocked', message: 'The dedicated ControlHost identity changed' };
          file.review.approvedRevision = approval.expectedRevision;
          file.review.requestId = '1ed69644-bf29-4ce9-9ca4-29e6c08c20fe';
          await write(workflow);
        });
      }

      const restarted = f.create();
      await assert.rejects(readFile(expectedPath), { code: 'ENOENT' });
      assert.equal((await restarted.status({ workflowId }, owner)).files[0].status, previousStatus);
      if (existingOutput) await writeFile(expectedPath, existingOutput);
      const done = await restarted.confirm(approval, owner);
      assert.equal(done.purpose, 'test');
      if (existingOutput) {
        assert.equal(done.files[0].status, 'blocked');
        assert.match(done.files[0].error.message, /already exists/);
        assert.equal(await readFile(expectedPath, 'utf8'), existingOutput);
      } else {
        assert.equal(done.files[0].status, 'completed');
        assert.equal(done.files[0].output.cueCount, 2);
        assert.equal(await readFile(expectedPath, 'utf8'),
          '\ufeff1\r\n00:00:00,000 --> 00:00:01,000\r\nПосле вычитки\r\n\r\n' +
          '2\r\n00:00:01,000 --> 00:00:02,000\r\nВторой\r\n');
        assert.deepEqual(await f.create().confirm(approval, owner), done);
      }
      assert.deepEqual(f.calls, ['gpu']);
      assert.deepEqual(clientCalls, []);
    });
  }
});

test('a saved reviewed native export resumes its original checkpoint', async t => {
  for (const exportJobId of [null, '287df47b-3717-4ef8-b2f8-4800df52acba']) {
    await t.test(exportJobId ? 'acknowledged export job' : 'lost export acknowledgement', async t => {
      const f = await fixture(t, {
        clientFor(compute, options) {
          assert.equal(compute, 'gpu');
          assert.equal(options.exportJobId, exportJobId);
          return { compute };
        },
        async publish({ checkpoint, expectedPath, cues }) {
          assert.deepEqual(checkpoint.state, { exportStarted: true, exportJobId });
          assert.equal(cues.length, 2);
          return { verified: { path: expectedPath, sha256: 'b'.repeat(64), cueCount: cues.length } };
        },
      });
      const bridge = f.create();
      const { workflowId, files: [{ draftId }] } = await bridge.start(request('gpu'), owner);
      const ref = { workflowId, draftId, offset: 0 };
      const { pageToken } = await bridge.read(ref, owner);
      await bridge.submit({ ...ref, pageToken,
        translations: [{ number: 1, text: 'Первый' }, { number: 2, text: 'Второй' }],
      }, owner);
      await f.store.withLock(workflowId, async ({ read, write }) => {
        const workflow = await read();
        const [file] = workflow.files;
        file.review.approvedRevision = file.review.revision;
        file.review.requestId = '1ed69644-bf29-4ce9-9ca4-29e6c08c20fe';
        file.status = 'publishing';
        file.publication = { exportStarted: true, exportJobId };
        await write(workflow);
      });
      assert.equal((await f.create().status({ workflowId }, owner)).files[0].status, 'completed');
      assert.deepEqual(f.calls, ['gpu']);
    });
  }
});

test('review retimes and inserts cues, then an explicit correction links exact previous and current output', async t => {
  const f = await fixture(t, {
    async publishReviewed({ cues, expectedPath, previousSha256 }) {
      return { path: expectedPath, sha256: (previousSha256 ? 'c' : 'b').repeat(64), cueCount: cues.length,
        ...(previousSha256 ? { previousSha256 } : {}) };
    },
  });
  const { workflowId, files: [{ draftId }] } = await f.create().start(request('cpu'), owner);
  const ref = { workflowId, draftId, offset: 0 };
  const page = await f.create().read(ref, owner);
  const accepted = await f.create().submit({ ...ref, pageToken: page.pageToken, translations: [
    { number: 1, text: 'Первый' }, { number: 2, text: 'Второй' },
  ] }, owner);
  const expectedRevision = accepted.files[0].reviewRevision;
  const edited = await f.create().edit({ workflowId, draftId, expectedRevision, changes: [
    { kind: 'update', cueId: source[0].cueId, end: 500, text: 'Правка' },
    { kind: 'insert', afterCueId: source[0].cueId, start: 500, end: 900, text: 'Новая реплика' },
  ] }, owner);
  const locked = await f.create().review(ref, owner);
  assert.deepEqual(locked.cues.map(({ start, end, text }) => [start, end, text]), [
    [0, 500, 'Правка'], [500, 900, 'Новая реплика'], [1000, 2000, 'Второй'],
  ]);
  await assert.rejects(f.create().confirm({ workflowId, draftId, expectedRevision }, owner), /revision/);
  const approved = { workflowId, draftId, expectedRevision: edited.files[0].reviewRevision };
  const done = await f.create().confirm(approved, owner);
  assert.equal(done.files[0].output.cueCount, 3);
  const change = { ...approved, changes: [{ kind: 'remove', cueId: locked.cues[1].cueId }] };
  await assert.rejects(f.create().edit(change, owner), /SHA-256/);
  const expectedOutputSha256 = done.files[0].output.sha256;
  const pending = await f.create().edit({ ...change, expectedOutputSha256 }, owner);
  assert.equal(pending.status, 'awaitingReview');
  const correction = { ...approved, expectedRevision: pending.files[0].reviewRevision, expectedOutputSha256 };
  await assert.rejects(f.create().confirm({ ...correction, expectedOutputSha256: undefined }, owner), /correction action/);
  await assert.rejects(f.create().confirm(correction, owner), /correction action/);
  await assert.rejects(f.create().correct({ ...correction, expectedOutputSha256: 'f'.repeat(64) }, owner), /SHA-256/);
  assert.equal((await f.create().status({ workflowId }, owner)).files[0].output.sha256, expectedOutputSha256);
  const corrected = await f.create().correct(correction, owner);
  assert.equal(corrected.files[0].output.previousSha256, expectedOutputSha256);
  assert.equal(corrected.files[0].output.sha256, 'c'.repeat(64));
  assert.equal(corrected.files[0].output.cueCount, 2);
  assert.deepEqual(await f.create().correct(correction, owner), corrected);
  assert.deepEqual(f.calls, ['cpu']);
});

test('confirmed deletion of every suspect cue yields no SRT', async t => {
  const f = await fixture(t);
  const { workflowId, files: [{ draftId }] } = await f.create().start(request('cpu'), owner);
  const ref = { workflowId, draftId, offset: 0 };
  const { pageToken } = await f.create().read(ref, owner);
  const translated = await f.create().submit({ ...ref, pageToken, translations: [
    { number: 1, text: 'Первый' }, { number: 2, text: 'Второй' },
  ] }, owner);
  const edited = await f.create().edit({ workflowId, draftId, expectedRevision: translated.files[0].reviewRevision,
    changes: source.map(cue => ({ kind: 'remove', cueId: cue.cueId })) }, owner);
  const outcome = await f.create().confirm({ workflowId, draftId, expectedRevision: edited.files[0].reviewRevision }, owner);
  assert.equal(outcome.files[0].status, 'noSpeech');
  assert.equal(outcome.files[0].output, undefined);
  assert.deepEqual(f.calls, ['cpu']);
});

test('an explicit hold invalidates an earlier approval and the publisher uses the new reviewed text', async t => {
  const f = await fixture(t);
  const bridge = f.create();
  const { workflowId, files: [{ draftId }] } = await bridge.start(request('cpu'), owner);
  const target = { workflowId, draftId };
  const page = await bridge.read({ ...target, offset: 0 }, owner);
  const pending = await bridge.submit({ ...target, offset: 0, pageToken: page.pageToken,
    translations: [{ number: 1, text: 'Первый' }, { number: 2, text: 'Второй' }] }, owner);
  const held = await bridge.hold({ ...target, reason: 'Нужно сверить термин' }, owner);
  assert.equal(held.status, 'needsReview');
  await assert.rejects(bridge.confirm({ ...target, expectedRevision: pending.files[0].reviewRevision }, owner), /revision/);
  assert.deepEqual(f.calls, ['cpu']);
  const revised = await bridge.edit({ ...target, expectedRevision: held.files[0].reviewRevision,
    changes: [{ kind: 'update', cueId: source[1].cueId, text: 'Исправленный термин' }] }, owner);
  const done = await bridge.confirm({ ...target, expectedRevision: revised.files[0].reviewRevision }, owner);
  assert.equal(done.status, 'completed');
  assert.deepEqual(f.calls[1], ['publish reviewed', [
    { cueId: source[0].cueId, start: 0, end: 1000, text: 'Первый' },
    { cueId: source[1].cueId, start: 1000, end: 2000, text: 'Исправленный термин' },
  ]]);
});

test('legacy publishing continues the saved path and the completed output gets a stable view-only review revision', async t => {
  const f = await fixture(t);
  const bridge = f.create();
  const { workflowId, files: [{ draftId }] } = await bridge.start(request('cpu'), owner);
  const ref = { workflowId, draftId, offset: 0 };
  const page = await bridge.read(ref, owner);
  await bridge.submit({ ...ref, pageToken: page.pageToken,
    translations: [{ number: 1, text: 'Первый' }, { number: 2, text: 'Второй' }] }, owner);
  await f.store.withLock(workflowId, async ({ read, write }) => {
    const workflow = await read();
    delete workflow.files[0].review;
    workflow.files[0].status = 'publishing';
    await write(workflow);
  });
  const completed = await f.create().status({ workflowId }, owner);
  assert.equal(completed.status, 'completed');
  assert.equal(f.calls.length, 2);
  assert.equal(completed.files[0].reviewRevision, undefined);
  const review = await bridge.review(ref, owner);
  assert.deepEqual(await f.create().review(ref, owner), review);
  assert.equal(review.displayedOutputSha256, completed.files[0].output.sha256);
  assert.equal((await f.store.read(workflowId)).files[0].review, undefined);
});

test('a legacy partial workflow preserves its saved page size, token, offset and accepted text through new review', async t => {
  const time = seconds => `00:00:${String(seconds).padStart(2, '0')}.000`;
  const sourceCues = Array.from({ length: 18 }, (_, index) => ({
    cueId: `d41fc354-14cb-4852-9ae9-1697317d9a${index.toString(16).padStart(2, '0')}`,
    start: time(index), end: time(index + 1), text: `Source ${index + 1}`,
  }));
  const f = await fixture(t, { sourceCues });
  const bridge = f.create();
  const { workflowId, files: [{ draftId }] } = await bridge.start(request('cpu'), owner);
  const ref = { workflowId, draftId, offset: 0 };
  const first = await bridge.read(ref, owner);
  assert.equal(first.nextOffset, 16);
  await bridge.submit({ ...ref, pageToken: first.pageToken,
    translations: first.cues.map(cue => ({ number: cue.number, text: `Перевод ${cue.number}` })) }, owner);
  const old = await f.store.withLock(workflowId, async ({ read, write }) => {
    const workflow = await read();
    delete workflow.detectAsrOmissions;
    const [file] = workflow.files;
    delete file.detectAsrOmissions;
    await write(workflow);
    return { workflow, file };
  });
  const last = createTranslationPage({ workflowId, draftJobId: old.file.draft.jobId,
    documentId: old.file.draft.documentId, revision: old.file.draft.revision, tokenKey: old.workflow.tokenKey,
    offset: old.file.nextOffset, pageSize: old.file.pageSize, cues: sourceCues });
  const tail = await f.create().read({ ...ref, offset: old.file.nextOffset }, owner);
  assert.equal(tail.pageToken, last.view.pageToken);
  assert.equal(tail.nextOffset, null);
  assert.deepEqual(tail.cues.map(cue => cue.number), [17, 18]);
  const outcome = await f.create().submit({ ...ref, offset: old.file.nextOffset, pageToken: last.view.pageToken,
    translations: [{ number: 17, text: 'Семнадцать' }, { number: 18, text: 'Восемнадцать' }] }, owner);
  assert.equal(outcome.status, 'awaitingReview');
  const [saved] = (await f.store.read(workflowId)).files;
  assert.equal(saved.pageSize, old.file.pageSize);
  assert.deepEqual(saved.accepted[0], old.file.accepted[0]);
  assert.equal(saved.nextOffset, null);
  assert.deepEqual(f.calls, ['cpu']);
});

test('a resumed child reads the durable cursor after a lost first submit response', async t => {
  const time = seconds => `00:00:${String(seconds).padStart(2, '0')}.000`;
  const sourceCues = Array.from({ length: 18 }, (_, index) => ({
    cueId: `d41fc354-14cb-4852-9ae9-1697317d9a${index.toString(16).padStart(2, '0')}`,
    start: time(index), end: time(index + 1), text: `Source ${index + 1}`,
  }));
  const f = await fixture(t, { sourceCues });
  const bridge = f.create();
  const { workflowId, files: [{ draftId, mediaPath }] } = await bridge.start(request('gpu'), owner);
  const ref = { workflowId, draftId };
  const { submit } = await bridge.read({ ...ref, offset: 0 }, owner);
  submit.translations.forEach(cue => { cue.text = 'Перевод ' + cue.number; });
  await bridge.submit(submit, owner);

  const resumed = f.create();
  const status = await resumed.status({ workflowId }, owner);
  assert.equal(status.files[0].mediaPath, mediaPath);
  assert.equal(status.files[0].draftId, draftId);
  assert.equal(status.files[0].nextOffset, 16);
  await assert.rejects(resumed.status({ workflowId }, another), /not available/);
  const after = await f.store.read(workflowId);
  assert.deepEqual(await resumed.submit(submit, owner), status);
  submit.translations[0].text = 'Непринятый текст';
  await assert.rejects(resumed.submit(submit, owner), /accepted translation/);
  assert.deepEqual(await f.store.read(workflowId), after);
  const tail = await resumed.read({ ...ref, offset: status.files[0].nextOffset }, owner);
  assert.deepEqual(tail.cues.map(cue => cue.number), [17, 18]);
  assert.deepEqual(f.calls, ['gpu']);
});

test('submission and edit reject oversized UTF-8 or escaped cue text before writing or advancing', async t => {
  const f = await fixture(t);
  const bridge = f.create();
  const { workflowId, files: [{ draftId }] } = await bridge.start(request('cpu'), owner);
  const ref = { workflowId, draftId, offset: 0 };
  const { pageToken } = await bridge.read(ref, owner);
  const translations = [{ number: 1, text: '汉'.repeat(3700) }, { number: 2, text: 'Второй' }];
  const original = await f.store.read(workflowId);
  await assert.rejects(bridge.submit({ ...ref, pageToken, translations }, owner), /byte limit/);
  assert.deepEqual(await f.store.read(workflowId), original);
  translations[0].text = 'Первый';
  const pending = await bridge.submit({ ...ref, pageToken, translations }, owner);
  const stored = await f.store.read(workflowId);
  const text = 'Строка' + '\n'.repeat(6000);
  await assert.rejects(bridge.edit({ workflowId, draftId, expectedRevision: pending.files[0].reviewRevision,
    changes: [{ kind: 'update', cueId: source[0].cueId, text }] }, owner), /byte limit/);
  assert.deepEqual(await f.store.read(workflowId), stored);
});

test('oversized historical translations remain fully readable across bounded review continuations', async t => {
  const f = await fixture(t);
  const bridge = f.create();
  const { workflowId, files: [{ draftId }] } = await bridge.start(request('cpu'), owner);
  const ref = { workflowId, draftId, offset: 0 };
  const { pageToken } = await bridge.read(ref, owner);
  const translations = [{ number: 1, text: 'Первый' }, { number: 2, text: 'Второй' }];
  const prepared = await bridge.submit({ ...ref, pageToken, translations }, owner);
  await bridge.confirm({ workflowId, draftId, expectedRevision: prepared.files[0].reviewRevision }, owner);
  translations[0].text = '🙂\t'.repeat(3200);
  await f.store.withLock(workflowId, async ({ read, write }) => {
    const workflow = await read();
    delete workflow.files[0].review;
    workflow.files[0].accepted[0].cues[0].text = translations[0].text;
    await write(workflow);
  });
  const chunks = [];
  let next = ref;
  while (next.offset === 0) {
    const page = await bridge.review(next, owner);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 12_000);
    assert.equal(page.cues.length, 1);
    assert.equal(page.cues[0].cueId, source[0].cueId);
    chunks.push(page.cues[0].text);
    assert.ok(chunks.length < 10);
    next = { ...ref, offset: page.nextOffset, textOffset: page.nextTextOffset };
  }
  assert.ok(chunks.length > 1);
  assert.equal(chunks.join(''), translations[0].text);
  assert.equal((await bridge.review(next, owner)).cues[0].text, 'Второй');
  assert.equal((await bridge.submit({ ...ref, pageToken, translations }, owner)).status, 'completed');
});

test('the same workflow serializes across stores while an unavailable GPU never falls through to CPU', async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = await fixture(t, { routes: { gpu: { async recognize() {
    entered.resolve();
    await release.promise;
    return { blocked: true, error: { code: 'gpu_unavailable', message: 'GPU is busy' } };
  } } } });
  const first = f.create().start(request('gpu'), owner);
  await entered.promise;
  try {
    assert.equal((await f.create().start(request('gpu'), owner)).status, 'busy');
  } finally {
    release.resolve();
    await first;
  }
  const blocked = await first;
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.files[0].status, 'blocked');
  assert.deepEqual(f.calls, []);
});

test('canonical media claims survive an ambiguous admission without reserving unrelated files in another batch', async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const lesson = 'S:/course/lesson.mp4';
  const next = 'S:/course/next.mp4';
  const calls = [];
  const f = await fixture(t, {
    async inspectMedia(mediaPath) {
      return { mediaPath: mediaPath.replace('alias.mp4', 'lesson.mp4'), sourceRevision: 'e'.repeat(64) };
    },
    routes: { gpu: { async recognize(workflow, save) {
      calls.push(workflow.files.map(file => file.mediaPath));
      if (calls.length === 1) {
        await save({ admitted: 'original' });
        entered.resolve();
        await release.promise;
        throw Object.assign(Error('Original admission uncertain'), { code: 'admission_unconfirmed' });
      }
      if (workflow.sessionId === owner.sessionID) {
        assert.deepEqual(workflow.routeState, { admitted: 'original' });
      }
      return { files: workflow.files.map(({ mediaPath }) => ({ mediaPath,
        error: { code: 'no_text_cues', message: 'No recognized cues' } })) };
    } } },
  });
  const first = f.create().start(request('gpu'), owner);
  await entered.promise;
  try {
    const overlap = await f.create().start({ ...request('gpu'), mediaPaths: ['S:/course/alias.mp4', next] }, another);
    assert.equal(overlap.error?.code, 'media_workflow_active');
    assert.deepEqual(calls, [[lesson]]);
  } finally {
    release.resolve();
    await first;
  }
  const original = await first;
  assert.equal(original.error.code, 'admission_unconfirmed');
  const separate = await f.create().start({ ...request('gpu'), mediaPaths: [next] }, another);
  assert.equal(separate.files[0].error.code, 'no_text_cues');
  const blocked = await f.create().start({ ...request('gpu'), mediaPaths: [lesson] }, another);
  assert.equal(blocked.error?.code, 'media_workflow_active');
  const settled = await f.create().status({ workflowId: original.workflowId }, owner);
  assert.equal(settled.files[0].error.code, 'no_text_cues');
  const retry = await f.create().status({ workflowId: blocked.workflowId }, another);
  assert.equal(retry.files[0].error.code, 'no_text_cues');
  assert.deepEqual(calls, [[lesson], [next], [lesson], [lesson]]);
});

test('pre-upgrade drafts remain inspectable and only settled files can be reclaimed', async t => {
  const f = await fixture(t);
  const workflowId = 'c0d89309-7cac-4e8d-aec8-24e7e5ea465b';
  const draftId = '7ee351af-1263-4adf-8494-4d19d238d7b4';
  const [mediaPath] = request('cpu').mediaPaths;
  const completedPath = 'S:/course/next.mp4';
  await f.store.withLock(workflowId, ({ write }) => write({
    workflowId, sessionId: owner.sessionID, compute: 'cpu', targetLanguage: 'ru',
    recognized: true, status: 'awaitingTranslation', tokenKey: 'b'.repeat(64), files: [{
      mediaPath, sourceRevision: 'e'.repeat(64), draftId, status: 'awaitingTranslation', nextOffset: 0, accepted: [],
      draft: { mediaPath, targetLanguage: 'ru', jobId: '03818416-0834-4d06-9db7-6aad30f9ecfc',
        documentId: '22d381db-167b-413f-b1d7-4db9836dce20', revision: 'a'.repeat(64),
        totalCount: source.length, sourceCues: source },
    }, {
      mediaPath: completedPath, sourceRevision: 'e'.repeat(64), status: 'completed',
      output: { path: 'S:/course/next.ru.srt', sha256: 'a'.repeat(64), cueCount: 2 },
    }],
  }));
  const competing = await f.create().start(request('gpu'), another);
  assert.equal(competing.error?.code, 'media_workflow_active');
  assert.deepEqual(f.calls, []);
  const bridge = f.create();
  const legacy = await bridge.status({ workflowId }, owner);
  assert.equal(legacy.files[0].draftId, draftId);
  assert.equal(legacy.files[1].status, 'completed');
  const separate = await bridge.start({ ...request('gpu'), mediaPaths: [completedPath] }, another);
  assert.equal(separate.files[0].status, 'awaitingTranslation');
  assert.deepEqual((await bridge.status({ workflowId }, owner)).files[1], legacy.files[1]);
  const ref = { workflowId, draftId };
  const page = await bridge.read({ ...ref, offset: 0 }, owner);
  const translated = await bridge.submit({ ...ref, ...page.submit,
    translations: page.submit.translations.map(cue => ({ ...cue, text: 'Текст ' + cue.number })),
  }, owner);
  const edited = await bridge.edit({ ...ref, expectedRevision: translated.files[0].reviewRevision,
    changes: source.map(cue => ({ kind: 'remove', cueId: cue.cueId })) }, owner);
  const settled = await bridge.confirm({ ...ref, expectedRevision: edited.files[0].reviewRevision }, owner);
  assert.equal(settled.files[0].status, 'noSpeech');
  assert.equal((await f.create().status({ workflowId: competing.workflowId }, another)).status, 'awaitingTranslation');
  assert.deepEqual(f.calls, ['gpu', 'gpu']);
});

test('only an explicitly started replacement can claim a source after its original GPU request was proved not sent', async t => {
  const calls = [];
  const f = await fixture(t, { routes: { gpu: { async recognize(workflow, save) {
    calls.push([workflow.sessionId, workflow.routeState ? 'status' : 'start']);
    if (!workflow.routeState) {
      await save({ phase: 'admission_pending' });
      return { pending: true };
    }
    return { files: [{ mediaPath: workflow.files[0].mediaPath,
      error: { code: 'gpu_submit_not_sent', message: 'Dispatch did not begin', retryable: true } }] };
  } } } });
  const input = request('gpu');
  const bridge = f.create();
  const original = await bridge.start(input, owner);
  assert.equal(original.status, 'recognizing');

  const fenced = await bridge.start(input, another);
  assert.equal(fenced.error.code, 'media_workflow_active');
  const proved = await bridge.status({ workflowId: original.workflowId }, owner);
  assert.equal(proved.files[0].status, 'needsReview');
  assert.equal(proved.files[0].error.code, 'gpu_submit_not_sent');
  assert.equal(proved.files[0].error.retryable, true);
  assert.equal(proved.files[0].draftId, undefined);
  const before = await f.store.read(original.workflowId);
  assert.deepEqual(await f.create().start(input, owner), proved);

  const replacement = { sessionID: 'ses_explicit_replacement' };
  assert.equal((await f.create().start(input, replacement)).status, 'recognizing');
  assert.equal((await f.create().status({ workflowId: fenced.workflowId }, another)).error.code, 'media_workflow_active');
  assert.deepEqual(calls, [[owner.sessionID, 'start'], [owner.sessionID, 'status'], [replacement.sessionID, 'start']]);
  assert.deepEqual(await f.store.read(original.workflowId), before);
});

test('a terminal GPU batch releases a held media claim for a separate workflow', async t => {
  const [mediaPath] = request('gpu').mediaPaths;
  const holderId = 'c0d89309-7cac-4e8d-aec8-24e7e5ea465b';
  const claimKey = 'media-' + createHash('sha256')
    .update(process.platform === 'win32' ? normalize(mediaPath).toLowerCase() : normalize(mediaPath))
    .digest('hex').slice(0, 58);
  const reconciliations = [];
  let terminal = false;
  const f = await fixture(t, { routes: { gpu: {
    async recognize(workflow, save) {
      f.calls.push('recognize');
      await save({ phase: 'admission_pending', batchId: workflow.workflowId });
      return { pending: true };
    },
    async reconcile(workflow) {
      reconciliations.push([workflow.workflowId, workflow.routeState.sessionId]);
      return terminal ? { settlement: { files: [] } } : null;
    },
  } } });
  await f.store.withLock(holderId, ({ write }) => write({
    workflowId: holderId, sessionId: 'ses_gpu_holder', compute: 'gpu', targetLanguage: 'ru',
    recognized: false, status: 'recognizing', tokenKey: 'b'.repeat(64), mediaClaimVersion: 1,
    files: [{ mediaPath, sourceRevision: 'e'.repeat(64), streamIndex: 1, sourceLanguage: 'en', status: 'recognizing' }],
    routeState: { schema: 1, kind: 'gpu', phase: 'admission_pending', batchId: holderId,
      sessionId: 'ses_gpu_holder', provider: 'strata', model: 'qwen3.8-flash-next-unsloth-ud-q4_k_xl',
      binding: { instanceId: '22d381db-167b-413f-b1d7-4db9836dce20' }, plan: {}, planDigest: 'a'.repeat(64) },
  }));
  await f.store.withLock(claimKey, ({ write }) => write({ workflowId: holderId }));

  const blocked = await f.create().start(request('gpu'), { sessionID: 'ses_blocked_owner' });
  assert.equal(blocked.error?.code, 'media_workflow_active');
  assert.deepEqual(reconciliations, [[holderId, 'ses_gpu_holder']]);
  assert.equal((await f.store.withLock(claimKey, ({ read }) => read())).workflowId, holderId);

  terminal = true;
  const started = await f.create().start(request('gpu'), { sessionID: 'ses_replacement_owner' });
  assert.equal(started.status, 'recognizing');
  assert.deepEqual(reconciliations, [[holderId, 'ses_gpu_holder'], [holderId, 'ses_gpu_holder']]);
  const holder = await f.store.read(holderId);
  assert.equal(holder.recognized, true);
  assert.equal(holder.routeState.phase, 'settled');
  assert.deepEqual(holder.routeState.terminalFiles, []);
  assert.equal(holder.files[0].status, 'needsReview');
  assert.equal(holder.files[0].error.code, 'gpu_recognition_not_completed');
  assert.equal(holder.files[0].error.retryable, true);
  assert.equal((await f.store.withLock(claimKey, ({ read }) => read())).workflowId, started.workflowId);
  assert.deepEqual(f.calls, ['recognize']);
});

test('conflicting legacy owners can read their exact admitted CPU jobs without dispatching an unacknowledged job', async t => {
  const [mediaPath] = request('cpu').mediaPaths;
  const sourceRecord = { mediaPath, sourceRevision: 'e'.repeat(64) };
  const documentId = '22d381db-167b-413f-b1d7-4db9836dce20';
  const readbacks = [];
  const cpu = createCpuRoute({
    async connect() { return { identity: 'old-cpu', call() {} }; },
    createClient: () => ({
      async probe() { assert.fail('Recovery must not probe or prepare another job'); },
      async attachRecognition(entry) {
        assert.ok(entry.jobId, 'Recovery must not send an unacknowledged request');
        readbacks.push(entry.jobId);
        return { jobId: entry.jobId, status: 'awaitingTranslation', value: { documentId, revision: 'a'.repeat(64),
          totalCount: source.length, targetLanguage: 'ru' } };
      },
      async readDraft() {
        return { documentId, revision: 'a'.repeat(64), totalCount: source.length, targetLanguage: 'ru', cues: source };
      },
    }),
  });
  const f = await fixture(t, { routes: { cpu } });
  const bindings = [
    { workflowId: '4aba6c6e-ac5d-4c62-9aa3-2048c8c0b42b', jobId: '03818416-0834-4d06-9db7-6aad30f9ecfc', context: owner },
    { workflowId: 'b6bf0241-4c31-43c6-b926-529cab8cd861', jobId: '1a8da4cb-4558-4041-9ae4-2dbb08e0c5ad', context: another },
    { workflowId: 'd0ae2136-d7a1-4f4f-b1d6-99829a0bc168', jobId: null, context: { sessionID: 'ses_ambiguous' } },
  ];
  for (const { workflowId, context, jobId } of bindings) {
    await f.store.withLock(workflowId, ({ write }) => write({
      workflowId, sessionId: context.sessionID, compute: 'cpu', targetLanguage: 'ru', recognized: false,
      status: 'recognizing', tokenKey: 'b'.repeat(64), files: [{ ...sourceRecord, status: 'recognizing' }],
      routeState: { profileIdentity: 'old-cpu', entries: [{ source: sourceRecord, request: { body: 'saved' }, jobId, outcome: null }] },
    }));
  }
  const bridge = f.create();
  const ambiguous = bindings[2];
  assert.equal((await bridge.status({ workflowId: ambiguous.workflowId }, ambiguous.context)).error.code, 'media_workflow_active');
  assert.deepEqual(readbacks, []);
  for (const { workflowId, context, jobId } of bindings.slice(0, 2)) {
    const recovered = await bridge.status({ workflowId }, context);
    assert.equal(recovered.files[0].status, 'awaitingTranslation', JSON.stringify(recovered.error));
    assert.ok(recovered.files[0].draftId);
    assert.equal((await f.store.read(workflowId)).files[0].draft.jobId, jobId);
  }
  assert.deepEqual(readbacks, bindings.slice(0, 2).map(item => item.jobId));
  assert.equal((await bridge.status({ workflowId: ambiguous.workflowId }, ambiguous.context)).error.code, 'media_workflow_active');

  const mixed = { workflowId: '79f94983-6959-4043-a9bf-4603ccb177f7', sessionID: 'ses_mixed_legacy' };
  const mixedJob = 'ea75421c-ec6a-4fdc-849c-ffd39263219e';
  const next = { ...sourceRecord, mediaPath: 'S:/course/next.mp4' };
  await f.store.withLock(mixed.workflowId, ({ write }) => write({
    workflowId: mixed.workflowId, sessionId: mixed.sessionID, compute: 'cpu', targetLanguage: 'ru', recognized: false,
    status: 'recognizing', tokenKey: 'b'.repeat(64),
    files: [sourceRecord, next].map(file => ({ ...file, status: 'recognizing' })),
    routeState: { profileIdentity: 'old-cpu', entries: [
      { source: sourceRecord, request: { body: 'saved' }, jobId: mixedJob, outcome: null },
      { source: next, request: null, jobId: null, outcome: null },
    ] },
  }));
  const checked = await f.create().status({ workflowId: mixed.workflowId }, mixed);
  assert.equal(checked.error.code, 'media_workflow_active');
  const saved = await f.store.read(mixed.workflowId);
  assert.equal(saved.routeState.entries[0].outcome.draft.jobId, mixedJob);
  assert.equal(saved.routeState.entries[1].request, null);
  assert.deepEqual(readbacks, [...bindings.slice(0, 2).map(item => item.jobId), mixedJob]);
});

test('a stale claim from a previous boot adopts the existing draft without a new recognition run', async t => {
  const [mediaPath] = request('gpu').mediaPaths;
  const holderId = 'c0d89309-7cac-4e8d-aec8-24e7e5ea465b';
  const draftId = '7ee351af-1263-4adf-8494-4d19d238d7b4';
  const oldSession = 'ses_old_dead';
  const newSession = { sessionID: 'ses_new_owner' };
  const identity = { bootId: 'boot-current', processStartedAt: 4242, ownerPid: process.pid };
  const f = await fixture(t, { identity });
  const claimKey = claimKeyFor(mediaPath);
  const holderDraft = draftFor(mediaPath);
  await f.store.withLock(holderId, ({ write }) => write({
    workflowId: holderId, sessionId: oldSession, compute: 'gpu', targetLanguage: 'ru', purpose: 'final',
    detectAsrOmissions: true, recognized: true, status: 'awaitingTranslation', mediaClaimVersion: 1,
    tokenKey: 'b'.repeat(64), files: [{ mediaPath, sourceRevision: 'e'.repeat(64), streamIndex: 1,
      sourceLanguage: 'en', status: 'awaitingTranslation', draftId, nextOffset: 0, accepted: [], pageSize: 2,
      draft: holderDraft }],
    routeState: { schema: 1, kind: 'gpu', phase: 'settled', batchId: holderId, sessionId: oldSession },
  }));
  await f.store.withLock(claimKey, ({ write }) => write({ workflowId: holderId, owner: {
    bootId: 'boot-previous', processStartedAt: 1, ownerPid: 1234567, sessionId: oldSession,
    claimedAt: '2026-12-04T20:20:34.000Z' } }));

  const adopted = await f.create().start(request('gpu'), newSession);
  assert.equal(adopted.workflowId, holderId);
  assert.equal(adopted.status, 'awaitingTranslation');
  assert.equal(adopted.files[0].draftId, draftId);
  assert.equal(adopted.files[0].cueCount, source.length);
  assert.deepEqual(f.calls, []);

  const holder = await f.store.read(holderId);
  assert.equal(holder.sessionId, newSession.sessionID);
  assert.equal(holder.adoptedFromSessionId, oldSession);
  assert.equal(holder.files[0].status, 'awaitingTranslation');
  assert.equal(holder.files[0].draftId, draftId);
  assert.deepEqual(holder.files[0].draft.revision, holderDraft.revision);
  assert.deepEqual(holder.files[0].draft.sourceCues, holderDraft.sourceCues);
  const claim = await f.store.withLock(claimKey, ({ read }) => read());
  assert.equal(claim.workflowId, holderId);
  assert.equal(claim.owner.sessionId, newSession.sessionID);
  assert.equal(claim.owner.bootId, identity.bootId);

  // The new session continues the preserved draft and a repeated start is idempotent.
  const ref = { workflowId: holderId, draftId, offset: 0 };
  const page = await f.create().read(ref, newSession);
  assert.equal(page.cues.length, source.length);
  const again = await f.create().start(request('gpu'), newSession);
  assert.equal(again.workflowId, holderId);
  assert.deepEqual(f.calls, []);
});

test('a stale claim recognizing a terminal GPU batch is reconciled and released', async t => {
  const [mediaPath] = request('gpu').mediaPaths;
  const holderId = 'c0d89309-7cac-4e8d-aec8-24e7e5ea465b';
  const oldSession = 'ses_old_dead';
  const identity = { bootId: 'boot-current', processStartedAt: 4242, ownerPid: process.pid };
  let terminal = false;
  const f = await fixture(t, { identity, routes: { gpu: {
    async recognize(workflow, save) {
      f.calls.push('recognize');
      await save({ phase: 'admission_pending', batchId: workflow.workflowId });
      return { pending: true };
    },
    async reconcile() { return terminal ? { settlement: { files: [] } } : null; },
  } } });
  const claimKey = claimKeyFor(mediaPath);
  await f.store.withLock(holderId, ({ write }) => write({
    workflowId: holderId, sessionId: oldSession, compute: 'gpu', targetLanguage: 'ru',
    recognized: false, status: 'recognizing', tokenKey: 'b'.repeat(64), mediaClaimVersion: 1,
    files: [{ mediaPath, sourceRevision: 'e'.repeat(64), streamIndex: 1, sourceLanguage: 'en', status: 'recognizing' }],
    routeState: { schema: 1, kind: 'gpu', phase: 'admission_pending', batchId: holderId, sessionId: oldSession,
      provider: 'strata', model: 'qwen3.8-flash-next-unsloth-ud-q4_k_xl',
      binding: { instanceId: '22d381db-167b-413f-b1d7-4db9836dce20' }, plan: {}, planDigest: 'a'.repeat(64) },
  }));
  await f.store.withLock(claimKey, ({ write }) => write({ workflowId: holderId, owner: {
    bootId: 'boot-previous', processStartedAt: 1, ownerPid: 1234567, sessionId: oldSession,
    claimedAt: '2026-12-04T20:20:34.000Z' } }));

  const blocked = await f.create().start(request('gpu'), { sessionID: 'ses_replacement_owner' });
  assert.equal(blocked.error?.code, 'media_workflow_active');
  assert.equal((await f.store.withLock(claimKey, ({ read }) => read())).workflowId, holderId);

  terminal = true;
  const started = await f.create().start(request('gpu'), { sessionID: 'ses_replacement_owner' });
  assert.equal(started.status, 'recognizing');
  assert.equal((await f.store.withLock(claimKey, ({ read }) => read())).workflowId, started.workflowId);
  const holder = await f.store.read(holderId);
  assert.equal(holder.recognized, true);
  assert.equal(holder.routeState.phase, 'settled');
  assert.equal(holder.files[0].status, 'needsReview');
  assert.deepEqual(f.calls, ['recognize']);
});

test('a stale claim with an active GPU route keeps the source claimed', async t => {
  const [mediaPath] = request('gpu').mediaPaths;
  const holderId = 'c0d89309-7cac-4e8d-aec8-24e7e5ea465b';
  const oldSession = 'ses_old_dead';
  const identity = { bootId: 'boot-current', processStartedAt: 4242, ownerPid: process.pid };
  const f = await fixture(t, { identity, routes: { gpu: {
    async recognize() { throw Error('Recognition must not start while the batch is active'); },
    async reconcile() { return null; },
  } } });
  const claimKey = claimKeyFor(mediaPath);
  await f.store.withLock(holderId, ({ write }) => write({
    workflowId: holderId, sessionId: oldSession, compute: 'gpu', targetLanguage: 'ru',
    recognized: false, status: 'recognizing', tokenKey: 'b'.repeat(64), mediaClaimVersion: 1,
    files: [{ mediaPath, sourceRevision: 'e'.repeat(64), streamIndex: 1, sourceLanguage: 'en', status: 'recognizing' }],
    routeState: { schema: 1, kind: 'gpu', phase: 'admission_pending', batchId: holderId, sessionId: oldSession,
      provider: 'strata', model: 'qwen3.8-flash-next-unsloth-ud-q4_k_xl',
      binding: { instanceId: '22d381db-167b-413f-b1d7-4db9836dce20' }, plan: {}, planDigest: 'a'.repeat(64) },
  }));
  await f.store.withLock(claimKey, ({ write }) => write({ workflowId: holderId, owner: {
    bootId: 'boot-previous', processStartedAt: 1, ownerPid: 1234567, sessionId: oldSession,
    claimedAt: '2026-12-04T20:20:34.000Z' } }));

  const blocked = await f.create().start(request('gpu'), { sessionID: 'ses_replacement_owner' });
  assert.equal(blocked.error?.code, 'media_workflow_active');
  const claim = await f.store.withLock(claimKey, ({ read }) => read());
  assert.equal(claim.workflowId, holderId);
  assert.equal((await f.store.read(holderId)).sessionId, oldSession);
  assert.deepEqual(f.calls, []);
});

test('a stale admission with neither broker record nor batch journal releases the source and keeps its draft', async t => {
  const [mediaPath] = request('gpu').mediaPaths;
  const holderId = 'c0d89309-7cac-4e8d-aec8-24e7e5ea465b';
  const oldSession = 'ses_old_dead';
  const draftId = '7ee351af-1263-4adf-8494-4d19d238d7b4';
  const identity = { bootId: 'boot-current', processStartedAt: 4242, ownerPid: process.pid };
  let verdict = 'unconfirmed';
  const reconciliations = [];
  const f = await fixture(t, { identity, routes: { gpu: {
    async recognize(workflow, save) {
      f.calls.push('recognize');
      await save({ phase: 'admission_pending', batchId: workflow.workflowId });
      const [source] = workflow.files;
      return { files: [{ mediaPath: source.mediaPath, draft: draftFor(source.mediaPath) }] };
    },
    async reconcile(workflow) {
      reconciliations.push([workflow.workflowId, workflow.routeState.sessionId, workflow.files[0].status]);
      return verdict === 'unconfirmed' ? { unconfirmed: true } : null;
    },
  } } });
  const claimKey = claimKeyFor(mediaPath);
  const draft = draftFor(mediaPath);
  await f.store.withLock(holderId, ({ write }) => write({
    workflowId: holderId, sessionId: oldSession, compute: 'gpu', targetLanguage: 'ru',
    recognized: false, status: 'recognizing', tokenKey: 'b'.repeat(64), mediaClaimVersion: 1,
    files: [{ mediaPath, sourceRevision: 'e'.repeat(64), streamIndex: 1, sourceLanguage: 'en',
      status: 'recognizing', draftId, nextOffset: 0, accepted: [], pageSize: 2, draft }],
    routeState: { schema: 1, kind: 'gpu', phase: 'admission_pending', batchId: holderId, sessionId: oldSession,
      provider: 'strata', model: 'qwen3.8-flash-next-unsloth-ud-q4_k_xl',
      binding: { instanceId: '22d381db-167b-413f-b1d7-4db9836dce20' }, plan: {}, planDigest: 'a'.repeat(64) },
  }));
  await f.store.withLock(claimKey, ({ write }) => write({ workflowId: holderId, owner: {
    bootId: 'boot-previous', processStartedAt: 1, ownerPid: 1234567, sessionId: oldSession,
    claimedAt: '2026-12-04T20:20:34.000Z' } }));

  // A broker record or batch journal that still exists keeps the claim while work may exist.
  verdict = 'active';
  const blocked = await f.create().start(request('gpu'), { sessionID: 'ses_replacement_owner' });
  assert.equal(blocked.error?.code, 'media_workflow_active');
  assert.equal((await f.store.withLock(claimKey, ({ read }) => read())).workflowId, holderId);
  assert.equal((await f.store.read(holderId)).recognized, false);
  assert.deepEqual(f.calls, []);

  verdict = 'unconfirmed';
  const started = await f.create().start(request('gpu'), { sessionID: 'ses_replacement_owner' });
  assert.notEqual(started.workflowId, holderId);
  assert.equal(started.files[0].status, 'awaitingTranslation');
  assert.deepEqual(f.calls, ['recognize']);
  const holder = await f.store.read(holderId);
  assert.equal(holder.recognized, true);
  assert.equal(holder.status, 'needsReview');
  assert.equal(holder.routeState.phase, 'settled');
  assert.equal(holder.files[0].status, 'needsReview');
  assert.equal(holder.files[0].error.code, 'gpu_admission_unconfirmed');
  assert.equal(holder.files[0].error.retryable, true);
  assert.equal(holder.files[0].draftId, draftId);
  assert.deepEqual(holder.files[0].draft.revision, draft.revision);
  assert.deepEqual(holder.files[0].draft.sourceCues, draft.sourceCues);
  assert.equal((await f.store.withLock(claimKey, ({ read }) => read())).workflowId, started.workflowId);
  assert.deepEqual(f.calls, ['recognize']);
  assert.ok(reconciliations.length >= 2);
  assert.ok(reconciliations.every(([id, session, status]) =>
    id === holderId && session === oldSession && status === 'recognizing'));
});

test('an admission pending with a batch journal or broker record keeps its source claimed', async t => {
  const [mediaPath] = request('gpu').mediaPaths;
  const holderId = 'c0d89309-7cac-4e8d-aec8-24e7e5ea465b';
  const oldSession = 'ses_old_dead';
  const identity = { bootId: 'boot-current', processStartedAt: 4242, ownerPid: process.pid };
  const f = await fixture(t, { identity, routes: { gpu: {
    async recognize() { throw Error('Recognition must not start while the batch may exist'); },
    async reconcile() { return null; },
  } } });
  const claimKey = claimKeyFor(mediaPath);
  await f.store.withLock(holderId, ({ write }) => write({
    workflowId: holderId, sessionId: oldSession, compute: 'gpu', targetLanguage: 'ru',
    recognized: false, status: 'recognizing', tokenKey: 'b'.repeat(64), mediaClaimVersion: 1,
    files: [{ mediaPath, sourceRevision: 'e'.repeat(64), streamIndex: 1, sourceLanguage: 'en', status: 'recognizing' }],
    routeState: { schema: 1, kind: 'gpu', phase: 'admission_pending', batchId: holderId, sessionId: oldSession,
      provider: 'strata', model: 'qwen3.8-flash-next-unsloth-ud-q4_k_xl',
      binding: { instanceId: '22d381db-167b-413f-b1d7-4db9836dce20' }, plan: {}, planDigest: 'a'.repeat(64) },
  }));
  await f.store.withLock(claimKey, ({ write }) => write({ workflowId: holderId, owner: {
    bootId: 'boot-previous', processStartedAt: 1, ownerPid: 1234567, sessionId: oldSession,
    claimedAt: '2026-12-04T20:20:34.000Z' } }));

  const blocked = await f.create().start(request('gpu'), { sessionID: 'ses_replacement_owner' });
  assert.equal(blocked.error?.code, 'media_workflow_active');
  assert.equal((await f.store.withLock(claimKey, ({ read }) => read())).workflowId, holderId);
  const holder = await f.store.read(holderId);
  assert.equal(holder.recognized, false);
  assert.equal(holder.files[0].status, 'recognizing');
  assert.equal(holder.files[0].error, undefined);
  assert.deepEqual(f.calls, []);
});

test('startup cleanup releases a stale unconfirmed admission but keeps its draft', async t => {
  const [mediaPath] = request('gpu').mediaPaths;
  const holderId = 'c0d89309-7cac-4e8d-aec8-24e7e5ea465b';
  const oldSession = 'ses_old_dead';
  const draftId = '7ee351af-1263-4adf-8494-4d19d238d7b4';
  const identity = { bootId: 'boot-current', processStartedAt: 4242, ownerPid: process.pid };
  const reconciliations = [];
  const f = await fixture(t, { identity, routes: { gpu: {
    async recognize() { throw Error('Recognition must not start during startup cleanup'); },
    async reconcile(workflow) { reconciliations.push(workflow.workflowId); return { unconfirmed: true }; },
  } } });
  const claimKey = claimKeyFor(mediaPath);
  const draft = draftFor(mediaPath);
  await f.store.withLock(holderId, ({ write }) => write({
    workflowId: holderId, sessionId: oldSession, compute: 'gpu', targetLanguage: 'ru',
    recognized: false, status: 'recognizing', tokenKey: 'b'.repeat(64), mediaClaimVersion: 1,
    files: [{ mediaPath, sourceRevision: 'e'.repeat(64), streamIndex: 1, sourceLanguage: 'en',
      status: 'recognizing', draftId, nextOffset: 0, accepted: [], pageSize: 2, draft }],
    routeState: { schema: 1, kind: 'gpu', phase: 'admission_pending', batchId: holderId, sessionId: oldSession,
      provider: 'strata', model: 'qwen3.8-flash-next-unsloth-ud-q4_k_xl',
      binding: { instanceId: '22d381db-167b-413f-b1d7-4db9836dce20' }, plan: {}, planDigest: 'a'.repeat(64) },
  }));
  await f.store.withLock(claimKey, ({ write }) => write({ workflowId: holderId, owner: {
    bootId: 'boot-previous', processStartedAt: 1, ownerPid: 1234567, sessionId: oldSession,
    claimedAt: '2026-12-04T20:20:34.000Z' } }));

  await f.create().recoverClaims();
  assert.equal(await f.store.withLock(claimKey, ({ read }) => read()), null);
  const holder = await f.store.read(holderId);
  assert.equal(holder.files[0].status, 'needsReview');
  assert.equal(holder.files[0].error.code, 'gpu_admission_unconfirmed');
  assert.equal(holder.files[0].draftId, draftId);
  assert.deepEqual(holder.files[0].draft.sourceCues, draft.sourceCues);
  assert.deepEqual(reconciliations, [holderId]);
  assert.deepEqual(f.calls, []);
});

test('a live owner session keeps the media conflict instead of adopting its draft', async t => {
  const [mediaPath] = request('gpu').mediaPaths;
  const holderId = 'c0d89309-7cac-4e8d-aec8-24e7e5ea465b';
  const liveSession = 'ses_live_owner';
  const identity = { bootId: 'boot-current', processStartedAt: 4242, ownerPid: process.pid };
  const f = await fixture(t, { identity });
  const claimKey = claimKeyFor(mediaPath);
  const draftId = '7ee351af-1263-4adf-8494-4d19d238d7b4';
  await f.store.withLock(holderId, ({ write }) => write({
    workflowId: holderId, sessionId: liveSession, compute: 'gpu', targetLanguage: 'ru', purpose: 'final',
    recognized: true, status: 'awaitingTranslation', mediaClaimVersion: 1, tokenKey: 'b'.repeat(64),
    files: [{ mediaPath, sourceRevision: 'e'.repeat(64), streamIndex: 1, sourceLanguage: 'en',
      status: 'awaitingTranslation', draftId, nextOffset: 0, accepted: [], pageSize: 2,
      draft: draftFor(mediaPath) }],
    routeState: { schema: 1, kind: 'gpu', phase: 'settled', batchId: holderId, sessionId: liveSession },
  }));
  await f.store.withLock(claimKey, ({ write }) => write({ workflowId: holderId, owner: {
    bootId: identity.bootId, processStartedAt: identity.processStartedAt, ownerPid: identity.ownerPid,
    sessionId: liveSession, claimedAt: new Date().toISOString() } }));

  const blocked = await f.create().start(request('gpu'), { sessionID: 'ses_other_owner' });
  assert.equal(blocked.error?.code, 'media_workflow_active');
  assert.equal((await f.store.read(holderId)).sessionId, liveSession);
  assert.equal((await f.store.withLock(claimKey, ({ read }) => read())).workflowId, holderId);
  assert.deepEqual(f.calls, []);
});

test('startup cleanup releases stale settled claims but keeps a draft-bearing workflow', async t => {
  const [mediaPath] = request('gpu').mediaPaths;
  const legacyPath = 'S:/course/next.mp4';
  const identity = { bootId: 'boot-current', processStartedAt: 4242, ownerPid: process.pid };
  const f = await fixture(t, { identity });
  const settledId = 'c0d89309-7cac-4e8d-aec8-24e7e5ea465b';
  const draftId = '7ee351af-1263-4adf-8494-4d19d238d7b4';
  const draftHolderId = 'c1d89309-7cac-4e8d-aec8-24e7e5ea465b';
  const staleOwner = { bootId: 'boot-previous', processStartedAt: 1, ownerPid: 7654321,
    sessionId: 'ses_old_dead', claimedAt: '2026-12-04T20:20:34.000Z' };
  await f.store.withLock(settledId, ({ write }) => write({
    workflowId: settledId, sessionId: 'ses_old_dead', compute: 'gpu', targetLanguage: 'ru',
    recognized: true, status: 'needsReview', tokenKey: 'b'.repeat(64), mediaClaimVersion: 1,
    files: [{ mediaPath, sourceRevision: 'e'.repeat(64), status: 'needsReview',
      error: { code: 'gpu_recognition_not_completed', message: 'retry' } }],
  }));
  await f.store.withLock(draftHolderId, ({ write }) => write({
    workflowId: draftHolderId, sessionId: 'ses_old_dead', compute: 'gpu', targetLanguage: 'ru',
    recognized: true, status: 'awaitingTranslation', tokenKey: 'b'.repeat(64), mediaClaimVersion: 1,
    files: [{ mediaPath: legacyPath, sourceRevision: 'e'.repeat(64), streamIndex: 1, sourceLanguage: 'en',
      status: 'awaitingTranslation', draftId, nextOffset: 0, accepted: [], pageSize: 2,
      draft: draftFor(legacyPath) }],
  }));
  const settledKey = claimKeyFor(mediaPath);
  const draftKey = claimKeyFor(legacyPath);
  await f.store.withLock(settledKey, ({ write }) => write({ workflowId: settledId, owner: staleOwner }));
  await f.store.withLock(draftKey, ({ write }) => write({ workflowId: draftHolderId, owner: staleOwner }));

  await f.create().recoverClaims();
  assert.equal(await f.store.withLock(settledKey, ({ read }) => read()), null);
  assert.equal((await f.store.withLock(draftKey, ({ read }) => read())).workflowId, draftHolderId);
  assert.equal((await f.store.read(draftHolderId)).files[0].draftId, draftId);
  assert.deepEqual(f.calls, []);
});

test('verbose source gets a stable smaller page below the tool output budget', async t => {
  const sourceCues = Array.from({ length: 8 }, (_, index) => ({ ...source[0],
    cueId: 'd41fc354-14cb-4852-9ae9-1697317d9ac' + index, text: 'подробный текст '.repeat(115),
  }));
  const f = await fixture(t, { sourceCues });
  const { workflowId, files: [{ draftId }] } = await f.create().start(request('cpu'), owner);
  const args = { workflowId, draftId, offset: 0 };
  const page = await f.create().read(args, owner);
  assert.ok(page.nextOffset > 0 && page.nextOffset < sourceCues.length);
  assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 12_000);
  assert.deepEqual(await f.create().read(args, owner), page);
});
