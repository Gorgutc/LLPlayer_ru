import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBridgeController } from './controller.mjs';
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
    ...overrides,
  };
  return { calls, store: createWorkflowStore(directory),
    create: () => createBridgeController({ ...options, store: createWorkflowStore(directory) }) };
}

test('CPU and GPU choices are explicit and a repeated start retains the same workflow without a second route call', async t => {
  const f = await fixture(t);
  const first = f.create();
  const cpu = await first.start(request('cpu'), owner);
  const gpu = await first.start(request('gpu'), owner);
  assert.deepEqual(f.calls, ['cpu', 'gpu']);
  assert.notEqual(cpu.workflowId, gpu.workflowId);
  assert.deepEqual(await f.create().start(request('cpu'), owner), cpu);
  await assert.rejects(f.create().status({ workflowId: gpu.workflowId }, another), /not available/);
  assert.deepEqual(f.calls, ['cpu', 'gpu']);
  assert.equal(cpu.files[0].status, 'awaitingTranslation');
  assert.equal(Object.hasOwn(cpu.files[0], 'jobId'), false);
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
  } finally { release.resolve(); }
  const blocked = await first;
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.files[0].status, 'blocked');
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
