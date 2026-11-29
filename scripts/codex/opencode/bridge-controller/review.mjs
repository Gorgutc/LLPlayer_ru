import { createHash, randomUUID } from 'node:crypto';
import { subtitleTicks } from './translation-pages.mjs';

const maxCueLength = 16_384;
const pageLimit = 16;
const maxPageBytes = 12_000;
const reviewEnvelopeBytes = 768;
const maxTextBytes = 10_800;
const maxTime = 922_337_203_685_477;
const validTime = value => Number.isSafeInteger(value) && value >= 0 && value <= maxTime;
const validText = value => typeof value === 'string' && value.length <= maxCueLength &&
  /[^\p{White_Space}]/u.test(value) && !value.includes('\0');

function need(condition, message) {
  if (!condition) throw Error(message);
}

const jsonBytes = value => Buffer.byteLength(JSON.stringify(value));

export function requireBoundedReviewText(text, number) {
  const label = number === undefined ? 'Cue text' : `Cue ${number} text`;
  need(jsonBytes(text) <= maxTextBytes, `${label} exceeds the ${maxTextBytes} byte limit for review`);
}

function milliseconds(time) {
  const ticks = subtitleTicks(time);
  need(ticks !== null, 'The source draft contains an invalid subtitle timestamp');
  return Number(ticks / 10_000n);
}

function interval({ start, end }) {
  return validTime(start) && validTime(end) && end > start;
}

function revision(cues, identity = randomUUID()) {
  return createHash('sha256').update(JSON.stringify([identity, cues])).digest('hex');
}

export function prepareReview(draft, accepted, identity) {
  const translations = new Map(accepted.flatMap(page => page.cues).map(cue => [cue.cueId, cue.text]));
  need(translations.size === draft.sourceCues.length, 'Complete all source pages before review');
  const cues = draft.sourceCues.map(cue => ({ cueId: cue.cueId, start: milliseconds(cue.start),
    end: milliseconds(cue.end), text: translations.get(cue.cueId) }));
  need(cues.every(cue => validText(cue.text)), 'Complete all source pages before review');
  return { cues, revision: revision(cues, identity) };
}

export function editReview(review, changes, durationMs) {
  need(Array.isArray(changes) && changes.length >= 1 && changes.length <= 32, 'Supply one to 32 review changes');
  const cues = review.cues.map(cue => ({ ...cue }));
  for (const change of changes) {
    need(change && typeof change === 'object' && !Array.isArray(change), 'Invalid review change');
    const { kind, cueId, afterCueId, start, end, text } = change;
    const index = cues.findIndex(cue => cue.cueId === cueId);
    const fields = Object.keys(change);
    if (kind === 'remove') {
      need(index >= 0 && fields.length === 2, 'Removal requires one existing cue ID');
      cues.splice(index, 1);
    } else if (kind === 'insert') {
      const after = cues.findIndex(cue => cue.cueId === afterCueId);
      need((afterCueId === undefined || after >= 0) && start !== undefined && end !== undefined &&
        text !== undefined && fields.length === (afterCueId === undefined ? 4 : 5),
      'Insertion requires start, end, text and a valid preceding cue when supplied');
      const cue = { cueId: randomUUID(), start, end, text };
      validateChange(cue, durationMs);
      requireBoundedReviewText(text);
      cues.splice(after + 1, 0, cue);
    } else if (kind === 'update') {
      need(index >= 0 && fields.length > 2 && fields.every(field =>
        ['kind', 'cueId', 'start', 'end', 'text'].includes(field)), 'A cue edit requires an existing cue and a change');
      const cue = { ...cues[index], ...(start !== undefined && { start }), ...(end !== undefined && { end }),
        ...(text !== undefined && { text }) };
      validateChange(cue, durationMs);
      if (text !== undefined) requireBoundedReviewText(text);
      cues[index] = cue;
    } else {
      throw Error('Unknown review change kind');
    }
  }
  need(cues.every((cue, index) => index === 0 || cue.start >= cues[index - 1].start),
    'Reviewed cues must remain in playback order');
  need(JSON.stringify(cues) !== JSON.stringify(review.cues), 'Review changes do not alter the subtitle');
  return { cues, revision: revision(cues) };
}

function validateChange(cue, durationMs) {
  need(interval(cue) && (durationMs === undefined || cue.end <= durationMs) && validText(cue.text),
    'Review edits require nonempty text and a positive interval within the media in whole milliseconds');
}

function legacyTextPage(review, offset, textOffset) {
  const cue = review.cues[offset];
  const character = cue.text.charCodeAt(textOffset);
  const before = cue.text.charCodeAt(textOffset - 1);
  need(textOffset < cue.text.length && !(character >= 0xdc00 && character <= 0xdfff &&
    before >= 0xd800 && before <= 0xdbff), 'The requested legacy review text offset is unavailable');
  let end = textOffset;
  let bytes = 2;
  for (const symbol of cue.text.slice(textOffset)) {
    bytes += jsonBytes(symbol) - 2;
    if (bytes > maxTextBytes) break;
    end += symbol.length;
  }
  const partial = end < cue.text.length;
  return { revision: review.revision, offset, textOffset, totalCount: review.cues.length,
    nextOffset: partial ? offset : offset + 1 < review.cues.length ? offset + 1 : null,
    ...(partial ? { nextTextOffset: end } : {}),
    cues: [{ ...cue, number: offset + 1, text: cue.text.slice(textOffset, end) }] };
}

export function reviewPage(review, source, offset, textOffset = 0) {
  need(Number.isSafeInteger(offset) && offset >= 0 && offset < Math.max(1, review.cues.length),
    'The requested review page offset is unavailable');
  need(Number.isSafeInteger(textOffset) && textOffset >= 0, 'The requested review text offset is unavailable');
  const first = review.cues[offset];
  if (first && jsonBytes(first.text) > maxTextBytes) return legacyTextPage(review, offset, textOffset);
  need(textOffset === 0, 'A text continuation is only available for a long historical cue');
  const sourceText = new Map(source.map(cue => [cue.cueId, cue.text]));
  const cues = [];
  let bytes = reviewEnvelopeBytes;
  for (const cue of review.cues.slice(offset, offset + pageLimit)) {
    const index = offset + cues.length;
    if (jsonBytes(cue.text) > maxTextBytes) break;
    const row = { ...cue, number: index + 1, sourceText: sourceText.get(cue.cueId) };
    if (cues.length === 0 && bytes + jsonBytes(row) > maxPageBytes) delete row.sourceText;
    const rowBytes = jsonBytes(row) + 1;
    if (bytes + rowBytes > maxPageBytes) break;
    cues.push(row);
    bytes += rowBytes;
  }
  const end = offset + cues.length;
  return { revision: review.revision, offset, nextOffset: end < review.cues.length ? end : null,
    totalCount: review.cues.length, cues };
}

export function validateApprovedReview(cues) {
  need(cues.every((cue, index) => interval(cue) && validText(cue.text) &&
    (index === 0 || cue.start >= cues[index - 1].start)), 'Approved review contains invalid or out-of-order cues');
}

function srtTime(value) {
  const hours = Math.floor(value / 3_600_000);
  const minutes = Math.floor(value / 60_000) % 60;
  const seconds = Math.floor(value / 1000) % 60;
  return [hours, minutes, seconds].map(part => String(part).padStart(2, '0')).join(':') + ',' +
    String(value % 1000).padStart(3, '0');
}

export function reviewedSrt(cues) {
  need(cues.length > 0, 'An empty review has no SRT');
  validateApprovedReview(cues);
  const blocks = cues.map(({ start, end, text }, index) => {
    const lines = text.replace(/\r\n|\r/g, '\n').split('\n').filter(line => line.length > 0);
    return [index + 1, srtTime(start) + ' --> ' + srtTime(end), ...lines].join('\r\n');
  });
  return Buffer.from('\ufeff' + blocks.join('\r\n\r\n') + '\r\n', 'utf8');
}
