import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { finishReviewedSrt, publishReviewedSrt } from './review-publication.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const cues = text => [{ cueId: randomUUID(), start: 251, end: 2002, text }];

async function fixture(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'llplayer-reviewed-srt-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const mediaPath = join(directory, 'lesson.mp4');
  await writeFile(mediaPath, 'media');
  const expectedPath = join(directory, 'lesson.ru.srt');
  return { directory, mediaPath, expectedPath, requestId: randomUUID() };
}

test('publishes and recovers the exact staged regular SRT without overwriting an existing sibling', async t => {
  const f = await fixture(t);
  const request = { ...f, cues: cues('Строка\n\nВторая') };
  const first = await publishReviewedSrt(request);
  const result = Buffer.from('\ufeff1\r\n00:00:00,251 --> 00:00:02,002\r\nСтрока\r\nВторая\r\n', 'utf8');
  assert.deepEqual(await readFile(f.expectedPath), result);
  assert.equal(first.sha256, hash(result));
  assert.equal(first.cueCount, 1);
  assert.deepEqual(await publishReviewedSrt(request), first);
  await assert.rejects(publishReviewedSrt({ ...request, requestId: randomUUID() }), /already exists/);
  await assert.rejects(publishReviewedSrt({ ...request, expectedPath: join(f.directory, 'other.srt') }), /sibling/);
  await finishReviewedSrt({ ...request, receipt: first });
  assert.deepEqual(await readFile(f.expectedPath), result);
});

test('a correction uses the exact prior checksum, persists the SHA link, and tolerates an acknowledged-swap retry', async t => {
  const f = await fixture(t);
  const initial = await publishReviewedSrt({ ...f, cues: cues('Начало') });
  await finishReviewedSrt({ ...f, receipt: initial });
  const correction = { ...f, requestId: randomUUID(), cues: cues('Правка'), previousCueCount: 1 };
  await assert.rejects(publishReviewedSrt({ ...correction, previousSha256: 'b'.repeat(64) }), /checksum changed/);
  assert.equal(hash(await readFile(f.expectedPath)), initial.sha256);
  const request = { ...correction, previousSha256: initial.sha256 };
  const approved = await publishReviewedSrt(request);
  assert.equal(approved.previousSha256, initial.sha256);
  assert.notEqual(approved.sha256, initial.sha256);
  assert.deepEqual(await publishReviewedSrt(request), approved);
  await finishReviewedSrt({ ...request, receipt: approved });
  assert.equal(hash(await readFile(f.expectedPath)), approved.sha256);
});

test('resumes only a vacant correction target and preserves both a newly appeared file and old backup', async t => {
  const f = await fixture(t);
  const initial = await publishReviewedSrt({ ...f, cues: cues('Начало') });
  await finishReviewedSrt({ ...f, receipt: initial });
  const request = { ...f, requestId: randomUUID(), cues: cues('Правка'),
    previousSha256: initial.sha256, previousCueCount: 1 };
  const operation = join(f.directory, '.llplayer-review-' + request.requestId);
  await mkdir(operation);
  const backup = join(operation, 'previous.srt');
  await rename(f.expectedPath, backup);
  await writeFile(f.expectedPath, 'foreign work');
  await assert.rejects(publishReviewedSrt(request), /already exists/);
  assert.equal(hash(await readFile(backup)), initial.sha256);
  assert.equal(await readFile(f.expectedPath, 'utf8'), 'foreign work');
  await rename(f.expectedPath, join(f.directory, 'external.srt'));
  const result = await publishReviewedSrt(request);
  assert.equal(result.previousSha256, initial.sha256);
  assert.equal(hash(await readFile(f.expectedPath)), result.sha256);
});
