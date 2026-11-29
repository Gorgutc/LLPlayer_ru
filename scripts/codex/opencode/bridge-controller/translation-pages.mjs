import { createHmac, timingSafeEqual } from 'node:crypto';

const maxPageSize = 32;
const maxCueLength = 16_384;
const uuidPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const sha256 = /^[a-f\d]{64}$/i;
const tokenPattern = /^[a-z\d_-]{43}$/i;
const timeSpan = /^(?:(\d{1,8})\.)?([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.(\d{1,7}))?$/;
const containsText = /[^\p{White_Space}]/u;

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isId = value => typeof value === 'string' && value.length === 36 && uuidPattern.test(value) &&
  value !== '00000000-0000-0000-0000-000000000000';
const isDigest = value => typeof value === 'string' && value.length === 64 && sha256.test(value);
const isToken = value => typeof value === 'string' && value.length === 43 && tokenPattern.test(value);
const hasOnly = (value, ...keys) => isRecord(value) && Object.keys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));
const hasText = value => typeof value === 'string' && containsText.test(value) && !value.includes('\0');

function need(condition, message) {
  if (!condition) throw new Error(message);
}

export function subtitleTicks(value) {
  const match = typeof value === 'string' ? timeSpan.exec(value) : null;
  if (!match || match[0].length !== value.length) return null;
  const [, days = '0', hours, minutes, seconds, fraction = ''] = match;
  const whole = Number(days) * 86_400 + Number(hours) * 3_600 + Number(minutes) * 60 + Number(seconds);
  const result = BigInt(whole) * 10_000_000n + BigInt(fraction.padEnd(7, '0'));
  return result <= 9_223_372_036_854_775_807n ? result : null;
}

const copyCue = ({ cueId, start, end, text }) => ({ cueId, start, end, text });
const visibleCue = ({ start, end, text }, number) => ({ number, start, end, text });

/** Build from the controller's ordered LLPlayer source snapshot. Expose only view and nextOffset to the model. */
export function createTranslationPage({
  workflowId, draftId, draftJobId, documentId, revision, cues, offset = 0, pageSize = maxPageSize, tokenKey,
} = {}) {
  need(isId(workflowId) && (draftId === undefined || isId(draftId)) && isId(draftJobId) &&
    isId(documentId) && isDigest(revision) && isDigest(tokenKey),
    'A translation page requires trusted workflow, draft, document, revision and token key.');
  need(Array.isArray(cues) && Number.isSafeInteger(offset) && offset >= 0 && offset < cues.length &&
    Number.isSafeInteger(pageSize) && pageSize >= 1 && pageSize <= maxPageSize,
    'A nonempty translation page requires an in-range offset and a size from 1 to 32.');

  const ids = new Set();
  for (const cue of cues) {
    need(isId(cue?.cueId) && !ids.has(cue.cueId.toLowerCase()) && hasText(cue.text),
      'The LLPlayer source must contain unique cue IDs and text.');
    const start = subtitleTicks(cue.start);
    const end = subtitleTicks(cue.end);
    need(start !== null && end !== null && end > start, 'The LLPlayer source contains an invalid cue interval.');
    ids.add(cue.cueId.toLowerCase());
  }

  const end = Math.min(cues.length, offset + pageSize);
  const source = cues.slice(offset, end).map(copyCue);
  const before = offset > 0 ? copyCue(cues[offset - 1]) : null;
  const after = end < cues.length ? copyCue(cues[end]) : null;
  const binding = JSON.stringify([
    'llplayer-translation-page-v1', workflowId.toLowerCase(), draftJobId.toLowerCase(), documentId.toLowerCase(),
    revision.toLowerCase(), cues.length, offset, pageSize, before, source, after,
  ]);
  const pageToken = createHmac('sha256', Buffer.from(tokenKey, 'hex')).update(binding, 'utf8').digest('base64url');
  const numbered = source.map((cue, index) => visibleCue(cue, offset + index + 1));
  const view = {
    pageToken,
    cues: numbered,
    context: {
      before: before ? [visibleCue(before, offset)] : [],
      after: after ? [visibleCue(after, end + 1)] : [],
    },
  };
  if (draftId !== undefined) {
    view.submit = { workflowId, draftId, offset, pageToken,
      translations: numbered.map(({ number }) => ({ number, text: '' })) };
  }
  return {
    offset,
    nextOffset: after ? end : null,
    source,
    view,
  };
}

function validateTranslations(page, translations) {
  need(Array.isArray(translations) && translations.length <= maxPageSize * 2,
    'A translation submission requires an array with at most 64 entries.');
  const expected = page.source.map((_, index) => page.offset + index + 1);
  const expectedSet = new Set(expected);
  const seen = new Set();
  const duplicates = new Set();
  const empty = new Set();
  const invalidEntryIndexes = [];
  for (const [index, answer] of translations.entries()) {
    const { number, text } = answer ?? {};
    if (!Number.isSafeInteger(number) || number < 1) {
      invalidEntryIndexes.push(index + 1);
      continue;
    }
    if (seen.has(number)) duplicates.add(number);
    seen.add(number);
    if (!hasOnly(answer, 'number', 'text') || typeof text !== 'string' || text.includes('\0') || text.length > maxCueLength)
      invalidEntryIndexes.push(index + 1);
    else if (!containsText.test(text)) empty.add(number);
  }
  const byNumber = (left, right) => left - right;
  const missingCueNumbers = expected.filter(number => !seen.has(number));
  const extraCueNumbers = [...seen].filter(number => !expectedSet.has(number)).sort(byNumber);
  const emptyCueNumbers = [...empty].sort(byNumber);
  const duplicateCueNumbers = [...duplicates].sort(byNumber);
  const outOfOrder = !missingCueNumbers.length && !extraCueNumbers.length && !duplicateCueNumbers.length &&
    !invalidEntryIndexes.length && translations.some(({ number }, index) => number !== expected[index]);
  const diagnostics = [
    ['Missing cues', missingCueNumbers],
    ['extra cues', extraCueNumbers],
    ['empty translations', emptyCueNumbers],
    ['duplicate cues', duplicateCueNumbers],
    ['invalid entries (1-based positions)', invalidEntryIndexes],
  ].filter(([, numbers]) => numbers.length).map(([label, numbers]) => label + ': ' + numbers.join(', '));
  if (outOfOrder) diagnostics.push('expected cue order: ' + expected.join(', '));
  if (diagnostics.length) {
    throw Object.assign(new Error(`Translation page at offset ${page.offset} was rejected. ${diagnostics.join('; ')}.`), {
      code: 'invalid_translation_page',
      details: { offset: page.offset, missingCueNumbers, extraCueNumbers, emptyCueNumbers, duplicateCueNumbers,
        invalidEntryIndexes, outOfOrder },
    });
  }
}

/** Resolve against a page rebuilt from current controller state. The caller owns retry and write policy. */
export function resolveTranslationPage(page, submission) {
  need(isToken(page?.view?.pageToken) && hasOnly(submission, 'pageToken', 'translations') &&
    isToken(submission.pageToken) &&
    timingSafeEqual(Buffer.from(page.view.pageToken, 'ascii'), Buffer.from(submission.pageToken, 'ascii')),
  'Translation page token is invalid, stale or foreign.');
  const { translations } = submission;
  validateTranslations(page, translations);
  return page.source.map((cue, index) => ({ cueId: cue.cueId, text: translations[index].text }));
}
