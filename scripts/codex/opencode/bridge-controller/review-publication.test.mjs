import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { finishReviewedSrt, publishReviewedSrt, publishSourceSrt } from './review-publication.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const cues = text => [{ cueId: randomUUID(), start: 251, end: 2002, text }];
const original = [
  { cueId: randomUUID(), start: '00:00:01.100', end: '00:00:02.200', text: 'First line' },
  { cueId: randomUUID(), start: '00:00:03.000', end: '00:00:04.500', text: 'Second\nline' },
];
const entries = async directory => (await readdir(directory)).sort();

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

test('source srt: writes <name>.<lang>.srt beside the media with the source cues', async t => {
  const f = await fixture(t);
  const path = join(f.directory, 'lesson.en.srt');
  const result = await publishSourceSrt({ mediaPath: f.mediaPath, language: 'en', sourceCues: original });
  const bytes = await readFile(path);
  assert.equal(bytes.subarray(0, 3).toString('hex'), 'efbbbf');
  assert.equal(bytes.toString('utf8'), '\ufeff1\r\n00:00:01,100 --> 00:00:02,200\r\nFirst line\r\n\r\n' +
    '2\r\n00:00:03,000 --> 00:00:04,500\r\nSecond\r\nline\r\n');
  assert.deepEqual(result, { path, state: 'saved', sha256: hash(bytes), cueCount: 2 });
  assert.deepEqual(await entries(f.directory), ['lesson.en.srt', 'lesson.mp4']);
});

test('source srt: the transcript is saved verbatim; only the Russian output spells keys one way', async t => {
  const f = await fixture(t);
  const sourceCues = [{ start: '00:00:01.100', end: '00:00:05.000', text: 'So we control a bone and then press control P.' }];
  const result = await publishSourceSrt({ mediaPath: f.mediaPath, language: 'en', sourceCues });
  assert.equal(await readFile(result.path, 'utf8'), '\ufeff1\r\n00:00:01,100 --> 00:00:05,000\r\nSo we control a bone and then press control P.\r\n');
});

test('source srt: identical existing file is kept and reported as identical', async t => {
  const f = await fixture(t);
  const input = { mediaPath: f.mediaPath, language: 'en', sourceCues: original };
  const first = await publishSourceSrt(input);
  const before = await stat(first.path, { bigint: true });
  const again = await publishSourceSrt(input);
  assert.deepEqual(again, { path: first.path, state: 'identical', sha256: first.sha256, cueCount: 2 });
  const after = await stat(first.path, { bigint: true });
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeNs, before.mtimeNs);
  assert.equal(hash(await readFile(first.path)), first.sha256);
  assert.deepEqual(await entries(f.directory), ['lesson.en.srt', 'lesson.mp4']);
});

test('source srt: a different existing file is never overwritten', async t => {
  const f = await fixture(t);
  const path = join(f.directory, 'lesson.en.srt');
  await writeFile(path, 'foreign subtitles');
  const result = await publishSourceSrt({ mediaPath: f.mediaPath, language: 'en', sourceCues: original });
  assert.deepEqual(result, { path, state: 'exists', sha256: hash('foreign subtitles') });
  assert.equal(await readFile(path, 'utf8'), 'foreign subtitles');
  assert.deepEqual(await entries(f.directory), ['lesson.en.srt', 'lesson.mp4']);
});

test('source srt: invalid source cues produce no file', async t => {
  const f = await fixture(t);
  for (const sourceCues of [[{ ...original[0], end: '00:00:01.100' }], [{ ...original[0], start: 'soon' }]]) {
    assert.deepEqual(await publishSourceSrt({ mediaPath: f.mediaPath, language: 'en', sourceCues }),
      { path: join(f.directory, 'lesson.en.srt'), state: 'failed', error: 'invalid_source_cues' });
  }
  assert.deepEqual(await entries(f.directory), ['lesson.mp4']);
});

test('source srt: rejects an invalid language code', async t => {
  const f = await fixture(t);
  for (const language of ['en-US', '../x', 'EN', 'e', '']) {
    await assert.rejects(publishSourceSrt({ mediaPath: f.mediaPath, language, sourceCues: original }), /language/);
  }
  assert.deepEqual(await entries(f.directory), ['lesson.mp4']);
});

test('source srt: rejects a non-local media path and empty source cues', async t => {
  const f = await fixture(t);
  for (const [input, message] of [[{ mediaPath: 'lesson.mp4' }, /local media path/],
    [{ mediaPath: '\\\\server\\share\\lesson.mp4' }, /local media path/], [{ sourceCues: [] }, /nonempty source cues/]]) {
    await assert.rejects(publishSourceSrt({ mediaPath: f.mediaPath, language: 'en', sourceCues: original, ...input }), message);
  }
  assert.deepEqual(await entries(f.directory), ['lesson.mp4']);
});
