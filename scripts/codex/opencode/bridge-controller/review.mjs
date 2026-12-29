import { createHash, randomUUID } from 'node:crypto';
import { subtitleTicks } from './translation-pages.mjs';

const maxCueLength = 16_384;
const pageLimit = 16;
const maxPageBytes = 12_000;
const reviewEnvelopeBytes = 768;
const maxTextBytes = 10_800;
const limitCps = 35;
export const maxChars = (start,end) => Math.floor((end-start)*limitCps/1000);
const maxTime = 922_337_203_685_477;
const validTime = value => Number.isSafeInteger(value) && value >= 0 && value <= maxTime;
const validText = value => typeof value === 'string' && value.length <= maxCueLength &&
  /[^\p{White_Space}]/u.test(value) && !value.includes('\0');
const cjkToken = /(?:[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30fc\uff70\u3099\u309a\uff9e\uff9f]\p{Variation_Selector}*)+/gu;
const bidiControl = /\p{Bidi_Control}/u;

function need(condition, message) {
  if (!condition) throw Error(message);
}

const jsonBytes = value => Buffer.byteLength(JSON.stringify(value));

function sourceTexts(source) {
  return new Map(source.map(cue => [cue.cueId, cue.text]));
}

function cueIssue({ cueId, start, end }, offset, issue) {
  return { cueId, number: offset + 1, offset, start, end, issue };
}

const englishSpeech = /\b(?:you|we|they|this|that|these|those|just|let's|going|because|should|could|would|your|here|there)\b/i;
const normalized = text => text.trim().replace(/\s+/g, ' ').toLowerCase();
const speechTokens = text => normalized(text).replaceAll('ё','е').match(/[\p{L}\p{N}]+/gu) ?? [];

// Keys are written one way: Ctrl+Shift+C. "Alt and R", "Control K" and "Ctrl и P" name the same key.
const keyPart = '(?:numpad\\s?\\d|[a-z0-9]|f\\d{1,2}|space|tab|enter|esc|delete|home|end)(?!\\w)';
const modifier = '(?:ctrl|control|alt|shift|cmd)(?!\\w)';
const keySeparator = '(?:\\s*(?:\\+|-|and|и)\\s*|\\s+)';
const hotkey = new RegExp(`\\b${modifier}(?:${keySeparator}${modifier})*${keySeparator}${keyPart}`, 'giu');

export function canonicalHotkeys(text) {
  return text.replace(hotkey, match => match.replace(/numpad\s*(\d)/i, 'numpad$1')
    .split(/\s*(?:\+|-|and|и)\s*|\s+/iu).map(part => part.toLowerCase().replace(/^control$/, 'ctrl'))
    .map(part => part.length === 1 ? part.toUpperCase() : part[0].toUpperCase() + part.slice(1)).join('+'))
    // A bare keypad key ("numpad 7") is spelled the same way as after a modifier.
    .replace(/\bnumpad\s+(\d)\b/gi, 'Numpad $1');
}

// Russian texts mix е and ё; glossary patterns and the text they read are compared without the difference.
const unyo = value => (value ?? '').replace(/ё/g, 'е');

// The course glossary travels beside the media as llplayer-glossary.json and is validated once at start.
export function compileGlossary(glossary) {
  // Each pattern keeps the author's text for hints. JavaScript \b knows only ASCII letters,
  // so a Russian word boundary is spelled out.
  const pattern = (value, label) => {
    need(typeof value === 'string' && value.length >= 1 && value.length <= 120, `Glossary ${label} must be a 1–120 character string`);
    const boundary = '(?:(?<![\\p{L}\\p{N}_])(?=[\\p{L}\\p{N}_])|(?<=[\\p{L}\\p{N}_])(?![\\p{L}\\p{N}_]))';
    const re = new RegExp(unyo(value).replace(/\\b/g, boundary).replace(/\\W/g, '[^\\p{L}\\p{N}_]').replace(/\\w/g, '[\\p{L}\\p{N}_]'), 'iu');
    return { re, name: value.replace(/\\b/g, '').split('|')[0] };
  };
  need(glossary === undefined || (glossary && typeof glossary === 'object' && !Array.isArray(glossary) &&
    Array.isArray(glossary.asr ?? []) && Array.isArray(glossary.terms ?? []) &&
    (glossary.microCues === undefined || (Number.isSafeInteger(glossary.microCues) && glossary.microCues >= 8 && glossary.microCues <= 30))),
  'Glossary must be an object with asr and terms arrays, and microCues from 8 to 30');
  const asr = (glossary?.asr ?? []).map(entry => {
    need(entry && typeof entry.from === 'string' && entry.from.trim() && typeof entry.to === 'string' && entry.to.trim(), 'Glossary asr entries need from and to');
    // A shorter alias such as "cursor to select" must not match the start of "Cursor to Selected".
    const phrase = entry.from.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    const word = '[\\p{L}\\p{M}\\p{N}_]';
    return { from: new RegExp(`(?<!${word})${phrase}(?!${word})`, 'giu'), to: entry.to.trim() };
  });
  const terms = (glossary?.terms ?? []).map(entry => {
    const has = key => entry?.[key] !== undefined;
    need(entry && typeof entry === 'object' && !Array.isArray(entry) && (has('en') || has('wrong')), 'Glossary terms need en or wrong');
    need(!has('as') || (has('en') && typeof entry.as === 'string' && entry.as.trim()), 'Glossary as needs en and a label');
    need(!has('ru') || has('en'), 'Glossary ru needs en');
    return { en: has('en') ? pattern(entry.en, 'en') : null, as: has('as') ? entry.as.trim() : null,
      ru: (entry.ru ?? []).map(value => pattern(value, 'ru')), wrong: (entry.wrong ?? []).map(value => pattern(value, 'wrong')),
      ...(typeof entry.label === 'string' && entry.label.trim() && { label: entry.label.trim().slice(0, 60) }),
      ...(typeof entry.note === 'string' && entry.note.trim() && { note: entry.note.trim().slice(0, 160) }) };
  });
  need(asr.length + terms.length <= 200, 'Glossary is limited to 200 entries');
  return { asr, terms };
}

export function applyAsrMap(text, asr) {
  return asr.reduce((current, { from, to }) => current.replace(from, () => to), text);
}

// The stored draft keeps the transcript as recognised, so an original-language export stays verbatim;
// glossary fixes apply only to the source that pages, checks and review read.
export function sourceFor(draft, glossary) {
  const { asr } = compileGlossary(glossary);
  return asr.length ? draft.sourceCues.map(cue => ({ ...cue, text: applyAsrMap(cue.text, asr) })) : draft.sourceCues;
}

// A forbidden rendering of a known source term blocks; a missing one or a label that must stay Latin calls for review.
// A rendering may sit in a linked neighbouring cue when the source split differs.
function glossaryFindings(terms, { text, sourceText, nearby }) {
  const blocks = [], hints = [], checks = [];
  const flatText = unyo(text), flatNearby = unyo(nearby), flatSource = unyo(sourceText);
  const shown = (pattern, term) => term.label ?? pattern.name;
  const present = patterns => patterns.some(({ re }) => re.test(flatText) || re.test(flatNearby));
  for (const term of terms) {
    if (term.en && !term.en.re.test(flatSource)) continue;
    const wrong = term.wrong.find(({ re }) => re.test(flatText));
    if (wrong) {
      const expected = term.as || term.ru.map(({ name }) => name).join(' | ') || term.note || '';
      if (term.en) blocks.push({ issue: 'term_wrong', wrong: shown(wrong, term), expected, sourceTerm: term.en.name });
      else { checks.push('russian'); hints.push(`не писать «${shown(wrong, term)}»${term.note ? ': ' + term.note : ''}`); }
      continue;
    }
    const label = unyo(term.as);
    if (term.as && !flatText.includes(label) && !flatNearby.includes(label)) { checks.push('terminology'); hints.push(`${term.en.name}: оставить «${term.as}»`); }
    else if (term.ru.length && !present(term.ru)) { checks.push('terminology'); hints.push(`${term.en.name} → ${term.label ?? term.ru.map(({ name }) => name).join(' | ')}`); }
  }
  return { blocks, hints, checks };
}

const sentenceEnd = /[.!?…][»”"')\]]*$/u;
const leadIn = /[,;:…][»”"')\]]*$/u;

// A cue under the course limit joins a contiguous neighbour. A finished standalone sentence stays as it is.
function microTarget(cue, prev, next, limit) {
  const text = cue.text.trim();
  if (!(limit > 0) || text.length >= limit) return null;
  const fits = (a, b) => {
    const joined = (a.text.trim() + ' ' + b.text.trim()).length, span = Math.max(a.end, b.end) - Math.min(a.start, b.start);
    return joined <= 168 && span > 0 && (joined <= 84 && joined * 1000 <= 35 * span || joined * 1000 <= 20 * span);
  };
  const before = prev && cue.start - prev.end <= 300 && !sentenceEnd.test(prev.text.trim()) && fits(prev, cue);
  const after = next && next.start - cue.end <= 300 && fits(cue, next);
  if (leadIn.test(text) || !sentenceEnd.test(text)) return after ? 'next' : before ? 'prev' : null;
  return before ? 'prev' : null;
}

// Enabled by the course glossary (microCues); other material keeps its short cues as reviewed.
export function mergeMicroCues(cues, limit) {
  const merged = [];
  let lead = null;
  for (const [index, cue] of cues.entries()) {
    let current = cue;
    if (lead) { current = { ...cue, start: Math.min(cue.start, lead.start), text: lead.text.trim() + ' ' + cue.text.trim() }; lead = null; }
    const prev = merged.at(-1), target = microTarget(current, prev, cues[index + 1], limit);
    if (target === 'prev') merged[merged.length - 1] = { ...prev, end: Math.max(prev.end, current.end), text: prev.text.trim() + ' ' + current.text.trim() };
    else if (target === 'next') lead = current;
    else merged.push(current);
  }
  return merged;
}

// A shared term in two different instructions calls for review, not forced deletion.
function repetition(left, right) {
  if (left.length >= 2 && left.join(' ') === right.join(' ')) return 'duplicate_insertion';
  for (const size of [4,3]) {
    const spans = new Set();
    for (let i=0; i+size<=left.length; i++) {
      const part = left.slice(i,i+size).join(' ');
      if (part.length >= 16) spans.add(part);
    }
    for (let i=0; i+size<=right.length; i++) {
      const part = right.slice(i,i+size).join(' ');
      if (!spans.has(part)) continue;
      const atJoin = i === 0 && left.slice(-size).join(' ') === part;
      if (size===4 || atJoin || left.length===size || right.length===size) return 'duplicate_insertion';
      return 'check_repetition';
    }
  }
  // A two-word phrase echoed at the join ("точки поворота | точки поворота") is a repeated thought.
  const span = left.slice(-2).join(' ');
  if (left.length >= 2 && right.length >= 2 && span.length >= 10 && right.slice(0, 2).join(' ') === span) return 'check_repetition';
  if (right[0]?.length >= 5 && left.at(-1) === right[0]) return 'check_repetition';
  const a = new Set(left.filter(w=>w.length>=4)), b = new Set(right.filter(w=>w.length>=4));
  const shared = [...a].filter(w=>b.has(w)).length;
  if (shared >= 3 && shared >= 0.75 * Math.min(a.size,b.size)) return 'check_repetition';
}

// Two reviewed cues repeat a thought when a Russian two-word phrase is echoed at their join or the whole text repeats.
// A Latin echo is a menu path continued in the next cue ("View → Align View" | "Align View to Active").
function neighborRepetition(left, right) {
  if (left.length >= 4 && left.join(' ') === right.join(' ')) return true;
  const span = left.slice(-2).join(' ');
  return left.length >= 2 && right.length >= 2 && span.length >= 10 && /\p{Script=Cyrillic}/u.test(span) &&
    right.slice(0, 2).join(' ') === span;
}

function cueLimits(cues, offset, inserted) {
  const {start,end,text} = cues[offset];
  const blocks = [];
  let checkRepetition = false;
  const budget = maxChars(start,end);
  if (text.length > budget) blocks.push({issue:'too_fast',limitCps,maxChars:budget,
    cps:Number((text.length*1000/(end-start)).toFixed(2))});
  // One track shows one cue at a time; an inserted or retimed cue must not run into its neighbour.
  if (cues[offset+1] && cues[offset+1].start < end - 25) blocks.push({issue:'overlap',neighborOffsets:[offset+1]});
  if (inserted) {
    const words = speechTokens(text);
    const neighborOffsets = [];
    for (const i of [offset-1,offset+1]) {
      const other = cues[i];
      if (!other || Math.max(start-other.end,other.start-end) > 2000) continue;
      const adjacent = speechTokens(other.text);
      const match = i < offset ? repetition(adjacent,words) : repetition(words,adjacent);
      if (match === 'duplicate_insertion') neighborOffsets.push(i);
      if (match === 'check_repetition') checkRepetition = true;
    }
    if (neighborOffsets.length) blocks.push({issue:'duplicate_insertion',neighborOffsets});
  }
  return {blocks,checkRepetition};
}

// Reject new bad insertions atomically. Existing drafts must remain editable.
export function requireReleaseLimits(review, source, proposed) {
  const cues = proposed ?? review.cues;
  const existing = sourceTexts(proposed ? review.cues : source);
  const issues = [];
  for (const [offset,cue] of cues.entries()) {
    const inserted = !existing.has(cue.cueId);
    if (proposed && !inserted) continue;
    for (const block of cueLimits(cues,offset,inserted).blocks)
      issues.push({...block,offset,start:cue.start,end:cue.end,...(!proposed && {cueId:cue.cueId})});
  }
  if (!issues.length) return;
  throw Object.assign(Error(proposed
    ? 'Insert not saved. Check the gap words with review preflight probe, remove repeated speech and fit maxChars. Retry the corrected batch with the same revision.'
    : 'Review required before publication: correct excessive speed or duplicated speech.'), {
    code:'subtitle_quality_review_required',
    details:{revision:review.revision,ready:false,...(proposed && {saved:false}),issueCount:issues.length,issues:issues.slice(0,8)},
  });
}

const prose = text => text.replace(/«[^»]*»|“[^”]*”|"[^"]*"|`[^`]*`|https?:\/\/\S+|\b[\w-]+\.[a-z0-9]{2,8}\b/gi, ' ');

// English dialogue markers in unquoted Russian prose. UI labels and keys are common in lessons.
function speechFragment(text) {
  const plain = prose(text).replace(/\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+\b/g, ' ');
  if (!/[а-яё]/i.test(plain)) return false;
  return /\b(?:really|nicely|literally|basically|probably|actually|simply|just|very|quite|somewhat)\s+[a-z]{2,}\b/i.test(plain) ||
    /\b(?:you|we|they|it|this|that)\s+(?:can|will|have|should|could|would|need|is|are|want|look|looks)\b/i.test(plain) ||
    /(?:^|[^\p{L}])(?:очень|совсем|выглядит|будет|получится)\s+[a-z]{4,}ly\b/u.test(plain) ||
    /(?:^|[^\p{L}])(?:без\s+problem|вс[её]\s+way|весь\s+way)\b/u.test(plain);
}

// A label or quoted UI string can be correct verbatim. Keep uncertain findings advisory.
function copiedSentence(text, original) {
  return original && !/[а-яё«»“”"`=<>_\\/]/i.test(text) && englishSpeech.test(text) &&
    (text.match(/\b[a-z]{2,}\b/g)?.length ?? 0) >= 4 && normalized(text) === normalized(original);
}

// A pause or sentence ending separates thoughts. Do not invalidate an entire unpunctuated lesson.
function linked(left, right) {
  return left && right && right.start-left.end < 2000 && !/[.!?…][»”"')\]]*\s*$/u.test(left.text);
}

export function phraseBounds(cues, index) {
  let offset=index, through=index;
  while (index-offset < pageLimit && linked(cues[offset-1],cues[offset])) offset--;
  while (through-index < pageLimit && linked(cues[through],cues[through+1])) through++;
  return {offset,through};
}

const relations = [
  [/\b(?:if|unless)\b/, /(?:^|\s)(?:если|когда|пока|при условии)(?=$|\s|,)/u],
  [/\b(?:because|so that)\b/, /(?:потому что|так как|чтобы|из-за|поэтому)/u],
  [/\b(?:but|however|although)\b/, /(?:^|\s)(?:но|однако|хотя|зато|а|впрочем)(?=$|\s|,)/u],
  [/\b(?:it seems|i (?:think|suppose|guess)|maybe|perhaps|probably)\b/, /похоже|кажется|наверное|возможно|вероятно|может|по-моему|думаю|полагаю/u],
  [/\?/, /\?/],
];

export function reviewChecks({ text, start, end, sourceText }, nextText = '', nextSource = '', submittedText) {
  const checks = [];
  const plain = prose(text);
  if (speechFragment(text) || /[а-яё][a-z]|[a-z][а-яё]/i.test(plain) ||
      /(?:[а-яё]-[a-z]{3,}|\b(?:differently|without|problem|something|actually|really|basically|probably|simply)\b)/.test(plain) ||
      (englishSpeech.test(plain) && /(?:\b[a-z]+\b[ ,.!?]+){2}\b[a-z]+\b/i.test(plain)) ||
      // An English verb left inside Russian speech ("я freestyling", "деталь like this"); UI labels are capitalised.
      /\b[a-z]{3,}ing\b/.test(plain) || /\blike this\b/i.test(plain))
    checks.push('mixed_english');
  const visual = /\b(?:end (?:gun|gone)|smart come to view|cheap walters|keytops|glaad|london market|number of words to \d+|hard (?:and )?normals|nerves path|unlimited dissolve)\b/i;
  if (visual.test(normalized(sourceText ?? '')) || visual.test(normalized(text)))
    checks.push('verify_on_frame');
  const russian = normalized(text);
  const original = normalized(sourceText ?? '');
  if (/(?:^|\s)(?:эту|такую|нашу|вашу|мою)\s+(?:(?:очень|действительно|довольно)\s+)?[а-яё]+(?:ый|ий)(?=$|[\s,.!?])|(?:нужен|нужна|нужны) что-то|сотрёю|(?:намного|гораздо) слишком|(?:^|\s)(просто|чтобы|который|точно|будет) \1(?=$|[\s,.!?])/u.test(russian))
    checks.push('russian');
  if ((/\bnormal maps?\b/.test(original + ' ' + normalized(nextSource)) &&
       /нормальн[а-яё]+ карт[а-яё]*/u.test(russian + ' ' + normalized(nextText)) && /нормальн/u.test(russian)) ||
      (/\bplasticky\b/.test(original) && /пластичн/u.test(russian)) ||
      (/\btannish\b/.test(original) && /загар/u.test(russian)) ||
      (/\bcreative juices\b/.test(original) && /творческ[а-яё]+ сок/u.test(russian)))
    checks.push('terminology');
  if (sourceText) {
    if (submittedText && submittedText !== text) {
      const before = normalized(submittedText);
      if (before.length >= 48 && russian.length <= before.length * 0.6) checks.push('compression');
      if (russian.length < before.length && relations.some(([en,ru]) =>
        en.test(original) && ru.test(before) && !ru.test(russian))) checks.push('lost_link');
    }
    const numbers = s => (s.replace(/(\d)[–-](?=\d)/g, '$1 ').match(/[-−]?\d+(?:[.,]\d+)?/g) ?? [])
      .map(n => n.replace(',', '.').replace('−', '-')).join(' ');
    const shortcuts = s => (normalized(s).match(hotkey) ?? []).map(canonicalHotkeys).join(' ');
    if (numbers(sourceText) !== numbers(text)) checks.push('numbers');
    if (shortcuts(sourceText) !== shortcuts(text)) checks.push('shortcut');
    let negatives = original;
    if (/недостаточн|нехватк/u.test(russian)) negatives = negatives.replace(/\bnot enough\b/,'');
    if (/неважно/u.test(russian)) negatives = negatives.replace(/\bdoesn['’]t matter\b/,'');
    if (/\b(?:not|never|without|cannot|(?:do|ca|should|would|does|did|is|wo)n['’]t)\b/.test(negatives) &&
        !/(?:^|[^\p{L}])(?:(?:не|ни|без|нет|нельзя|вместо)(?!\p{L})|никогда|никак|прекрат|отключ|избег)/iu.test(text))
      checks.push('negation');
  } else checks.push('verify_insertion');
  if (text.length > 84 || text.length * 1000 > (end - start) * 20) checks.push('readability');
  if (text.length > 168 || (text.length >= 12 && text.length > maxChars(start,end))) checks.push('dense_text');
  return checks;
}

// Page hints and the release gate must inspect the same text, including edits to old drafts.
export function reviewRows(review, source, accepted = [], glossary) {
  const originals = sourceTexts(source);
  const submitted = sourceTexts(accepted.flatMap(page=>page.cues));
  const terms = compileGlossary(glossary).terms, micro = glossary?.microCues;
  return index => {
    const cue = review.cues[index], next = review.cues[index+1];
    const row = {...cue, number:index+1, sourceText:originals.get(cue.cueId)};
    const baseline = submitted.get(cue.cueId);
    const checks = reviewChecks(row,next?.text,originals.get(next?.cueId),baseline);
    const {blocks,checkRepetition} = cueLimits(review.cues,index,!originals.has(cue.cueId));
    if (checkRepetition) checks.push('check_repetition');
    // An inserted cue is checked from its own side; here only reviewed neighbours of source cues are compared.
    else if (next && originals.has(next.cueId) && next.start - cue.end < 2000 &&
        neighborRepetition(speechTokens(cue.text), speechTokens(next.text))) checks.push('check_repetition');
    if (micro && cue.text.trim().length < micro && !microTarget(cue, review.cues[index-1], next, micro) &&
        (leadIn.test(cue.text.trim()) || !sentenceEnd.test(cue.text.trim()))) checks.push('micro_cue');
    const found = glossaryFindings(terms, { ...row, nearby: [review.cues[index-1], next]
      .filter(other => other && Math.max(other.start - cue.end, cue.start - other.end) < 2000).map(other => other.text).join(' ') });
    blocks.push(...found.blocks);
    checks.push(...found.checks.filter(check => !checks.includes(check)));
    if (found.hints.length) row.terms = found.hints;
    if (blocks.length) {
      row.blocks = blocks;
      checks.push(...blocks.map(b=>b.issue));
    }
    if (linked(cue,next)) {
      const left = normalized(cue.text), right = normalized(next.text);
      const repeated = /(?:^|\s)(из-за|вместо|потому что|для того чтобы)$/u.exec(left)?.[1];
      if ((/(?:^|\s)(?:могу|можем|может|можешь|можете|могут|долж(?:ен|на|ны|но))$/u.test(left) &&
           /^(?:[а-яё-]+\s+){0,3}было бы (?:проще|легче|труднее|сложнее|лучше|хуже)(?!\p{L})/u.test(right)) ||
          (/(?:^|\s)то, что$/u.test(left) && /^это\s/u.test(right)) ||
          (repeated && right.startsWith(repeated+' ')))
        checks.push('broken_join');
    }
    if (checks.length) row.checks = checks;
    if (checks.includes('compression') || checks.includes('lost_link')) row.submittedText = baseline;
    return row;
  };
}

function cueLanguageIssues(cue, sourceText, offset) {
  const issues = [];
  if (copiedSentence(cue.text, sourceText)) issues.push(cueIssue(cue, offset, 'untranslated_sentence'));
  if (speechFragment(cue.text)) issues.push(cueIssue(cue, offset, 'untranslated_fragment'));
  const tokens = cue.text.match(cjkToken);
  if (tokens) {
    const remaining = new Map();
    for (const token of sourceText?.match(cjkToken) ?? []) {
      remaining.set(token, (remaining.get(token) ?? 0) + 1);
    }
    for (const token of tokens) {
      const count = remaining.get(token);
      if (!count) {
        issues.push(cueIssue(cue, offset, 'unexplained_cjk'));
        break;
      }
      remaining.set(token, count - 1);
    }
  }
  if (bidiControl.test(cue.text)) issues.push(cueIssue(cue, offset, 'bidi_control'));
  return issues;
}

function languageReviewError(revision, issues) {
  const first = issues[0];
  return Object.assign(Error(`Review cue ${first.number} (cueId ${first.cueId}, offset ${first.offset}). Fix flagged text by cueId and read the complete corrected cue in the current revision before publication.`), {
    code: 'subtitle_language_review_required',
    details: { revision, issues: issues.slice(0, 8), issueCount: issues.length },
  });
}

export function languageFindings(review, source) {
  const sourceText = sourceTexts(source);
  const pending = new Set(review.languageReview?.cueIds);
  const read = new Set(review.languageReview?.readCueIds);
  return review.cues.flatMap((cue, offset) => {
    const findings = cueLanguageIssues(cue, sourceText.get(cue.cueId), offset);
    return !findings.length && pending.has(cue.cueId) && !read.has(cue.cueId)
      ? [cueIssue(cue, offset, 'readback_required')] : findings;
  });
}

export function requireLanguageReview(review, source) {
  const issues = languageFindings(review, source);
  if (issues.length) throw languageReviewError(review.revision, issues);
}

export function requireBoundedReviewText(text, number) {
  const label = number === undefined ? 'Cue text' : `Cue ${number} text`;
  need(jsonBytes(text) <= maxTextBytes, `${label} exceeds the ${maxTextBytes} byte limit for review`);
}

export function milliseconds(time) {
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

export function editReview(review, changes, durationMs, source = []) {
  need(Array.isArray(changes) && changes.length >= 1 && changes.length <= 32, 'Supply one to 32 review changes');
  const cues = review.cues.map(cue => ({ ...cue }));
  const sourceText = sourceTexts(source);
  const tracked = new Set(review.languageReview?.cueIds);
  const previousIssues = new Map();
  for (const [offset, cue] of cues.entries()) {
    const issues = cueLanguageIssues(cue, sourceText.get(cue.cueId), offset);
    if (issues.length) {
      tracked.add(cue.cueId);
      previousIssues.set(cue.cueId, issues);
    }
  }
  for (const change of changes) {
    need(change && typeof change === 'object' && !Array.isArray(change), 'Invalid review change');
    const { kind, cueId, afterCueId, start, end, text } = change;
    const index = cues.findIndex(cue => cue.cueId === cueId);
    const fields = Object.keys(change);
    if (kind === 'remove') {
      need(index >= 0 && fields.length === 2, 'Removal requires one existing cue ID');
      if (tracked.has(cueId)) throw languageReviewError(review.revision, previousIssues.get(cueId) ??
        [cueIssue(cues[index], index, 'readback_required')]);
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
  need(JSON.stringify(cues) !== JSON.stringify(review.cues),
    'Review changes do not alter the subtitle. Read the current cue and revision. Skip an already applied edit; do not retry unchanged input.');
  if (changes.some(change=>change.kind==='insert')) requireReleaseLimits(review,source,cues);
  // Reopen the entire edited thought plus its immediate neighbours, even across pages.
  const seen = new Set(review.seenCueIds);
  const before = new Map(review.cues.map((cue, index) => [cue.cueId, index]));
  const revisit = new Set();
  for (const [i,cue] of cues.entries()) {
    if (cueLanguageIssues(cue, sourceText.get(cue.cueId), i).length) tracked.add(cue.cueId);
    else if (tracked.has(cue.cueId)) revisit.add(i);
    const old = before.get(cue.cueId);
    const changed = JSON.stringify(cue) !== JSON.stringify(review.cues[old]);
    if (!changed && [-1,1].every(step=>review.cues[old+step]?.cueId === cues[i+step]?.cueId)) continue;
    const {offset,through}=phraseBounds(cues,i);
    for (let j=offset;j<=through;j++) revisit.add(j);
    if (changed) { revisit.add(i-1); revisit.add(i+1); }
  }
  const seenCueIds = [];
  const readback = [];
  for (const [i,cue] of cues.entries()) {
    if (!revisit.has(i)) {
      if (seen.has(cue.cueId)) seenCueIds.push(cue.cueId);
    } else if (readback.at(-1)?.through === i-1) readback.at(-1).through=i;
    else readback.push({offset:i,through:i});
  }
  const frames = new Set(review.frameCueIds);
  const frameCueIds = cues.filter(cue => {
    const old = review.cues[before.get(cue.cueId)];
    return frames.has(cue.cueId) && old?.start === cue.start && old.end === cue.end;
  }).map(cue => cue.cueId);
  return { cues, revision: revision(cues), seenCueIds, frameCueIds, readback,
    ...(tracked.size ? { languageReview: { cueIds: [...tracked], readCueIds: [] } } : {}) };
}

function validateChange(cue, durationMs) {
  need(interval(cue) && (durationMs === undefined || cue.end <= durationMs) && validText(cue.text),
    'Review edits require nonempty text and a positive interval within the media in whole milliseconds');
}

function legacyTextPage(review, sourceText, offset, textOffset) {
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
  const languageIssues = cueLanguageIssues(cue, sourceText, offset);
  return { revision: review.revision, offset, textOffset, totalCount: review.cues.length,
    nextOffset: partial ? offset : offset + 1 < review.cues.length ? offset + 1 : null,
    ...(partial ? { nextTextOffset: end } : {}),
    ...(languageIssues.length ? { languageIssues } : {}),
    cues: [{ ...cue, number: offset + 1, text: cue.text.slice(textOffset, end) }] };
}

export function reviewPage(review, source, offset, textOffset = 0, accepted = [], through, glossary) {
  need(Number.isSafeInteger(offset) && offset >= 0 && offset < Math.max(1, review.cues.length),
    'The requested review page offset is unavailable');
  need(Number.isSafeInteger(textOffset) && textOffset >= 0, 'The requested review text offset is unavailable');
  need(through === undefined || (Number.isSafeInteger(through) && through >= offset && through < review.cues.length),
    'Use an inclusive through value from offset to the last cue offset.');
  const sourceText = sourceTexts(source);
  const first = review.cues[offset];
  if (first && jsonBytes(first.text) > maxTextBytes) return legacyTextPage(review, sourceText.get(first.cueId), offset, textOffset);
  need(textOffset === 0, 'A text continuation is only available for a long historical cue');
  const tracked = new Set(review.languageReview?.cueIds);
  const cues = [];
  const languageIssues = [];
  const recheckedCueIds = [];
  let bytes = reviewEnvelopeBytes;
  const rowAt = reviewRows(review, source, accepted, glossary);
  const stop = through === undefined ? offset + pageLimit : Math.min(through+1,offset+pageLimit);
  for (const cue of review.cues.slice(offset, stop)) {
    const index = offset + cues.length;
    if (jsonBytes(cue.text) > maxTextBytes) break;
    const row = rowAt(index);
    const issues = cueLanguageIssues(cue, row.sourceText, index);
    const rechecked = !issues.length && tracked.has(cue.cueId);
    const additionalBytes = issues.reduce((total, issue) => total + jsonBytes(issue) + 1, 0) +
      (rechecked ? jsonBytes(cue.cueId) + 1 : 0);
    if (bytes + jsonBytes(row) + additionalBytes + 1 > maxPageBytes) delete row.submittedText;
    if (cues.length === 0 && bytes + jsonBytes(row) + additionalBytes + 1 > maxPageBytes) delete row.sourceText;
    if (cues.length === 0 && bytes + jsonBytes(row) + additionalBytes + 1 > maxPageBytes) delete row.blocks;
    if (cues.length === 0 && bytes + jsonBytes(row) + additionalBytes + 1 > maxPageBytes) delete row.checks;
    const rowBytes = jsonBytes(row) + additionalBytes + 1;
    if (bytes + rowBytes > maxPageBytes) break;
    cues.push(row);
    languageIssues.push(...issues);
    if (rechecked) recheckedCueIds.push(cue.cueId);
    bytes += rowBytes;
  }
  const end = offset + cues.length;
  const context = {};
  for (const [side,index] of [['before',offset-1],['after',end]]) {
    const other = review.cues[index];
    if (!other) continue;
    context[side] = {offset:index,text:other.text,sourceText:sourceText.get(other.cueId)};
    if (bytes + jsonBytes(context) > maxPageBytes) context[side] = {offset:index};
  }
  const result = { revision: review.revision, offset, nextOffset: end < review.cues.length ? end : null,
    totalCount: review.cues.length, cues, context,
    ...(languageIssues.length ? { languageIssues } : {}),
    ...(recheckedCueIds.length ? { recheckedCueIds } : {}) };
  if (through !== undefined) {
    const join = field => cues.map(c=>c[field]).join(' ').replace(/\s+/g,' ').trim();
    const joined = {text:join('text')};
    if (cues.every(c=>c.sourceText)) joined.sourceText = join('sourceText');
    if (bytes + jsonBytes(context) + jsonBytes(joined) <= maxPageBytes) result.joined = joined;
  }
  return result;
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

// The Russian output writes keys one way; an original-language transcript is saved verbatim.
export function reviewedSrt(cues, verbatim = false) {
  need(cues.length > 0, 'An empty review has no SRT');
  validateApprovedReview(cues);
  const blocks = cues.map(({ start, end, text }, index) => {
    const lines = (verbatim ? text : canonicalHotkeys(text)).replace(/\r\n|\r/g, '\n').split('\n').filter(line => line.length > 0);
    return [index + 1, srtTime(start) + ' --> ' + srtTime(end), ...lines].join('\r\n');
  });
  return Buffer.from('\ufeff' + blocks.join('\r\n\r\n') + '\r\n', 'utf8');
}
