import assert from 'node:assert/strict';
import test from 'node:test';
import { createTranslationPage, resolveTranslationPage } from './translation-pages.mjs';

const cueId = number => '1163ac61-2ca2-49d0-96fb-' + String(number).padStart(12, '0');
const time = seconds => '00:00:' + String(seconds).padStart(2, '0');
const cues = Array.from({ length: 34 }, (_, index) => ({
  cueId: cueId(index + 1),
  start: time(index),
  end: time(index + 2),
  text: 'Source ' + (index + 1),
}));
const options = {
  workflowId: 'aa569f1e-a814-495b-92ee-b3a6c0a0e05b',
  draftId: '696f80da-3d3b-4e1b-bcf5-ce8a4926a837',
  draftJobId: '6b408c07-1557-4ee1-bdfb-7e9bee2c6256',
  documentId: '08b1ce32-ee2e-4770-9f4e-647828ed4550',
  revision: 'B'.repeat(64),
  tokenKey: '1'.repeat(64),
  cues,
};
const pageFor = changes => createTranslationPage({ ...options, ...changes });
const expectedViewCue = index => {
  const { start, end, text } = cues[index - 1];
  return { number: index, start, end, text };
};
const submission = page => ({
  pageToken: page.view.pageToken,
  translations: page.view.cues.map(cue => ({ number: cue.number, text: 'Перевод ' + cue.number })),
});

test('keeps source order and exact overlapping timings in bounded pages, with context outside the writable range', () => {
  const first = pageFor();
  assert.equal(first.offset, 0);
  assert.equal(first.nextOffset, 32);
  assert.equal(first.source.length, 32);
  assert.deepEqual(first.source, cues.slice(0, 32));
  assert.deepEqual(first.view.cues, Array.from({ length: 32 }, (_, i) => expectedViewCue(i + 1)));
  assert.deepEqual(first.view.context, { before: [], after: [expectedViewCue(33)] });
  const last = pageFor({ offset: first.nextOffset });
  assert.equal(last.nextOffset, null);
  assert.deepEqual(last.view.cues, [expectedViewCue(33), expectedViewCue(34)]);
  assert.deepEqual(last.view.context, { before: [expectedViewCue(32)], after: [] });
  assert.ok(!JSON.stringify(first.view).includes(cues[0].cueId));
  assert.ok(!JSON.stringify(first.view).includes(options.draftJobId));
});

test('uses an opaque stable token tied to identity, source/context, revision and the exact page', () => {
  const first = pageFor({ pageSize: 3 });
  assert.match(first.view.pageToken, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(first.view.pageToken, createTranslationPage(structuredClone({ ...options, pageSize: 3 })).view.pageToken);
  for (const changes of [
    { workflowId: options.documentId },
    { draftJobId: options.documentId },
    { documentId: options.workflowId },
    { revision: 'C'.repeat(64) },
    { tokenKey: '2'.repeat(64) },
    { offset: 1 },
    { pageSize: 4 },
    { cues: cues.map((cue, i) => i === 0 ? { ...cue, text: cue.text + '!' } : cue) },
    { cues: cues.map((cue, i) => i === 3 ? { ...cue, text: cue.text + '!' } : cue) },
  ]) {
    const other = pageFor({ pageSize: 3, ...changes });
    assert.notEqual(first.view.pageToken, other.view.pageToken);
    assert.throws(() => resolveTranslationPage(other, submission(first)), /token/i);
  }
});

test('provides ready submission arguments with only writable cue numbers and preserves existing tokens', () => {
  const page = pageFor({ offset: 4, pageSize: 2 });
  assert.deepEqual(page.view.submit, {
    workflowId: options.workflowId,
    draftId: options.draftId,
    offset: 4,
    pageToken: page.view.pageToken,
    translations: [{ number: 5, text: '' }, { number: 6, text: '' }],
  });
  const old = pageFor({ draftId: undefined, offset: 4, pageSize: 2 });
  assert.equal(page.view.pageToken, old.view.pageToken);
  const { pageToken, translations } = page.view.submit;
  const filled = translations.map(({ number }) => ({ number, text: 'Перевод ' + number }));
  assert.deepEqual(resolveTranslationPage(page, { pageToken, translations: filled }), [
    { cueId: cues[4].cueId, text: 'Перевод 5' },
    { cueId: cues[5].cueId, text: 'Перевод 6' },
  ]);
});

test('reports all missing, extra, empty and duplicate cue numbers and allows retry at the same offset', () => {
  const page = pageFor({ offset: 4, pageSize: 5 });
  const original = structuredClone(page);
  const bad = { pageToken: page.view.pageToken, translations: [
    { number: 11, text: 'extra' }, { number: 6, text: '\u00a0\t' }, { number: 8, text: 'good' },
    { number: 6, text: 'duplicate' }, { number: 10, text: 'extra' },
  ] };
  assert.throws(() => resolveTranslationPage(page, bad), {
    code: 'invalid_translation_page',
    message: 'Translation page at offset 4 was rejected. Missing cues: 5, 7, 9; extra cues: 10, 11; empty translations: 6; duplicate cues: 6.',
    details: { offset: 4, missingCueNumbers: [5, 7, 9], extraCueNumbers: [10, 11], emptyCueNumbers: [6],
      duplicateCueNumbers: [6], invalidEntryIndexes: [], outOfOrder: false },
  });
  assert.deepEqual(page, original);
  assert.deepEqual(resolveTranslationPage(page, submission(page)).map(cue => cue.cueId), cues.slice(4, 9).map(cue => cue.cueId));
});

test('reports every expected cue as missing for an empty submission', () => {
  const page = pageFor({ offset: 4, pageSize: 2 });
  assert.throws(() => resolveTranslationPage(page, { pageToken: page.view.pageToken, translations: [] }), {
    code: 'invalid_translation_page',
    details: { offset: 4, missingCueNumbers: [5, 6], extraCueNumbers: [], emptyCueNumbers: [],
      duplicateCueNumbers: [], invalidEntryIndexes: [], outOfOrder: false },
  });
});

test('returns exact cue IDs and text only, in the source page order, when a submission is repeated', () => {
  const page = pageFor({ offset: 5, pageSize: 2 });
  const answer = submission(page);
  answer.translations[0].text = 'Сохрани строку.\r\nВторую, тоже. ';
  const expected = [
    { cueId: cues[5].cueId, text: answer.translations[0].text },
    { cueId: cues[6].cueId, text: answer.translations[1].text },
  ];
  assert.deepEqual(resolveTranslationPage(page, answer), expected);
  assert.deepEqual(resolveTranslationPage(createTranslationPage(structuredClone({ ...options, offset: 5, pageSize: 2 })), answer), expected);
});

test('rejects malformed source receipts before offering a page', () => {
  for (const changes of [
    { cues: [] }, { offset: -1 }, { offset: 34 }, { pageSize: 0 }, { pageSize: 33 }, { pageSize: 2.5 },
    { draftJobId: 'wrong key' }, { revision: 'bad' }, { tokenKey: 'wrong' },
    { cues: [cues[0], cues[0]] },
    { cues: [{ ...cues[0], start: '00:00:60' }] },
    { cues: [{ ...cues[0], end: cues[0].start }] },
    { cues: [{ ...cues[0], text: ' ' }] },
  ]) assert.throws(() => pageFor(changes));
});

test('rejects missing, duplicated, reordered, context-only and malformed translations', () => {
  const page = pageFor({ offset: 4, pageSize: 2 });
  for (const mutate of [
    answer => { answer.translations.pop(); },
    answer => { answer.translations.reverse(); },
    answer => { answer.translations[1].number = answer.translations[0].number; },
    answer => { answer.translations[0].number = page.view.context.before[0].number; },
    answer => { answer.translations[0].number = String(answer.translations[0].number); },
    answer => { answer.translations[0].text = ' \t'; },
    answer => { answer.translations[0].text = 'Перевод\0'; },
    answer => { answer.translations[0].text = 'т'.repeat(16_385); },
    answer => { answer.translations[0].cueId = 'injected'; },
    answer => { answer.revision = options.revision; },
    answer => { answer.pageToken += '\n'; },
  ]) {
    const answer = submission(page);
    mutate(answer);
    assert.throws(() => resolveTranslationPage(page, answer));
  }
});
