import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, parse } from 'node:path';
import { milliseconds, reviewedSrt } from './review.mjs';

const digest = /^[a-f0-9]{64}$/i;
const id = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const maxBytes = 64 * 1024 * 1024;
const srtTimestamp = /^(\d{2,}):([0-5]\d):([0-5]\d),([0-9]{3}) --> (\d{2,}):([0-5]\d):([0-5]\d),([0-9]{3})$/;

function need(condition, message) {
  if (!condition) throw Error(message);
}

function samePath(left, right) {
  return process.platform === 'win32' ? normalize(left).toLowerCase() === normalize(right).toLowerCase() :
    normalize(left) === normalize(right);
}

function sameNode(left, right) {
  return left.ino !== 0n && left.ino === right.ino && left.dev === right.dev;
}

async function inspect(path) {
  const item = await lstat(path, { bigint: true }).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!item) return null;
  need(item.isFile() && !item.isSymbolicLink() && item.size <= maxBytes,
    'Expected a bounded physical SRT file');
  const handle = await open(path, 'r');
  try {
    const opened = await handle.stat({ bigint: true });
    need(sameNode(item, opened), 'SRT identity changed while opening it');
    const chunks = [];
    let total = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      total += chunk.length;
      need(total <= maxBytes, 'SRT exceeded the review file limit');
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks, total);
    const current = await handle.stat({ bigint: true });
    need(current.size === BigInt(total) && current.mtimeNs === opened.mtimeNs &&
      sameNode(item, await lstat(path, { bigint: true })), 'SRT changed while reading it');
    return { item, bytes, sha256: sha256(bytes) };
  } finally { await handle.close(); }
}

function verifyContent(file, expectedSha, count) {
  need(file?.sha256 === expectedSha, 'The reviewed SRT checksum changed');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(file.bytes).replace(/\r\n|\r/g, '\n');
  const blocks = text.endsWith('\n') ? text.trimEnd().split('\n\n') : [];
  need(blocks.length === count && blocks.every((block, index) => {
    const [number, time, ...lines] = block.split('\n');
    const match = srtTimestamp.exec(time ?? '');
    if (!(number === String(index + 1) && match && lines.some(line => line.trim()) && !block.includes('\0'))) return false;
    const timeMs = ([hours, minutes, seconds, milliseconds]) =>
      (((BigInt(hours) * 60n + BigInt(minutes)) * 60n + BigInt(seconds)) * 1000n + BigInt(milliseconds));
    return timeMs(match.slice(5, 9)) > timeMs(match.slice(1, 5));
  }), 'The reviewed SRT structure or cue count changed');
}

export async function verifyPublishedSrt(mediaPath, receipt) {
  const expectedPath = join(dirname(mediaPath), parse(mediaPath).name + '.ru.srt');
  need(typeof receipt?.path === 'string' && samePath(receipt.path, expectedPath) &&
    digest.test(receipt.sha256 ?? '') && Number.isSafeInteger(receipt.cueCount) && receipt.cueCount > 0 &&
    samePath(mediaPath, await realpath(mediaPath)), 'The published SRT receipt does not identify this source');
  verifyContent(await inspect(expectedPath), receipt.sha256, receipt.cueCount);
}

async function stagePath({ mediaPath, expectedPath, requestId }) {
  need(typeof mediaPath === 'string' && isAbsolute(mediaPath) && typeof expectedPath === 'string' && isAbsolute(expectedPath) &&
    id.test(requestId ?? '') && samePath(mediaPath, await realpath(mediaPath)), 'Expected an exact physical media path and approved review request');
  const directory = await realpath(dirname(mediaPath));
  need(samePath(expectedPath, join(directory, parse(mediaPath).name + '.ru.srt')),
    'The reviewed SRT must be the exact sibling of the approved media');
  const stage = join(directory, '.llplayer-review-' + requestId);
  return { stage, candidate: join(stage, 'candidate.srt'), backup: join(stage, 'previous.srt') };
}

async function assertStageDirectory(stage) {
  const item = await lstat(stage);
  need(item.isDirectory() && !item.isSymbolicLink() && samePath(stage, await realpath(stage)),
    'Expected the review’s physical staging directory');
}

async function stageCandidate(candidate, bytes) {
  const temporary = candidate + '.' + randomUUID() + '.tmp';
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally { await handle.close(); }
    await link(temporary, candidate).catch(error => { if (error.code !== 'EEXIST') throw error; });
  } finally { await unlink(temporary); }
}

function outputExists() {
  return Object.assign(Error('The destination SRT already exists'), { code: 'output_exists' });
}

async function restoreVacant(backup, expectedPath) {
  await link(backup, expectedPath).catch(error => { if (error.code !== 'EEXIST') throw error; });
}

export async function publishReviewedSrt(input) {
  const { expectedPath, cues, previousSha256, previousCueCount } = input;
  const { stage, candidate, backup } = await stagePath(input);
  const correction = previousSha256 !== undefined;
  need(!correction || (digest.test(previousSha256) && Number.isSafeInteger(previousCueCount) && previousCueCount > 0),
    'An exact previous published SRT hash and count are required');
  const bytes = reviewedSrt(cues);
  const sha = sha256(bytes);
  need(!correction || sha !== previousSha256, 'The correction does not change the published SRT bytes');
  await mkdir(stage, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  await assertStageDirectory(stage);
  await stageCandidate(candidate, bytes);
  const staged = await inspect(candidate);
  verifyContent(staged, sha, cues.length);

  const visible = await inspect(expectedPath);
  const alreadyLinked = visible && sameNode(staged.item, visible.item);
  if (correction) {
    let original = await inspect(backup);
    if (!original) {
      verifyContent(visible, previousSha256, previousCueCount);
      // Capture the directory entry before linking to its old name, then verify the moved identity.
      await rename(expectedPath, backup);
      try {
        original = await inspect(backup);
        need(original && sameNode(visible.item, original.item), 'The published SRT identity changed during correction');
        verifyContent(original, previousSha256, previousCueCount);
      } catch (error) {
        await restoreVacant(backup, expectedPath);
        throw error;
      }
    } else {
      verifyContent(original, previousSha256, previousCueCount);
      if (visible && !alreadyLinked) throw outputExists();
    }
  } else if (visible && !alreadyLinked) {
    throw outputExists();
  }

  if (!alreadyLinked) {
    try { await link(candidate, expectedPath); }
    catch (error) {
      if (error.code === 'EEXIST') throw outputExists();
      if (correction) await restoreVacant(backup, expectedPath);
      throw error;
    }
  }
  const published = await inspect(expectedPath);
  need(published && sameNode(staged.item, published.item), 'The reviewed SRT no longer has its staged identity');
  verifyContent(published, sha, cues.length);
  return { path: expectedPath, sha256: sha, cueCount: cues.length, ...(correction ? { previousSha256 } : {}) };
}

// Called after the new receipt is durable. A failed cleanup leaves recoverable operation files.
export async function finishReviewedSrt(input) {
  const { stage, candidate, backup } = await stagePath(input);
  await assertStageDirectory(stage);
  const { receipt, expectedPath } = input;
  const staged = await inspect(candidate);
  const published = await inspect(expectedPath);
  need(staged && published && sameNode(staged.item, published.item) && staged.sha256 === receipt.sha256,
    'The reviewed SRT changed before staging cleanup');
  if (receipt.previousSha256) {
    const previous = await inspect(backup);
    need(previous?.sha256 === receipt.previousSha256, 'The previous SRT changed before staging cleanup');
    await unlink(backup);
  }
  await unlink(candidate);
  await rmdir(stage);
}

// The original speech SRT is saved beside the media once, before any translation page, and never replaced.
export async function publishSourceSrt({ mediaPath, language, sourceCues }) {
  // A UNC or device path is not local media.
  need(typeof mediaPath === 'string' && isAbsolute(mediaPath) && !/^[\\/]{2}/.test(mediaPath),
    'Expected an absolute local media path');
  need(typeof language === 'string' && /^[a-z]{2}$/.test(language), 'Expected a two-letter source language code');
  need(Array.isArray(sourceCues) && sourceCues.length > 0 && sourceCues.every(cue =>
    typeof cue?.start === 'string' && typeof cue?.end === 'string' && typeof cue?.text === 'string'),
  'Expected nonempty source cues');
  const path = join(dirname(mediaPath), parse(mediaPath).name + '.' + language + '.srt');
  let bytes;
  try {
    bytes = reviewedSrt(sourceCues.map(cue =>
      ({ start: milliseconds(cue.start), end: milliseconds(cue.end), text: cue.text })), true);
  } catch { return { path, state: 'failed', error: 'invalid_source_cues' }; }
  const sha = sha256(bytes);
  const temporary = join(dirname(mediaPath), '.llplayer-source-' + randomUUID() + '.tmp');
  const handle = await open(temporary, 'wx', 0o600);
  let linked = false;
  let decided = false;
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally { await handle.close(); }
    try { await link(temporary, path); linked = true; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    decided = true;
  } finally {
    // The link attempt settled the outcome; a leftover temporary name is not a failed save.
    await unlink(temporary).catch(error => { if (!decided) throw error; });
  }
  if (linked) return { path, state: 'saved', sha256: sha, cueCount: sourceCues.length };
  const existing = await inspect(path);
  need(existing, 'The existing source SRT is no longer readable');
  return existing.sha256 === sha ? { path, state: 'identical', sha256: sha, cueCount: sourceCues.length }
    : { path, state: 'exists', sha256: existing.sha256 };
}
