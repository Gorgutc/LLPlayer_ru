// Candidate report for the course glossary, collected without a model from the source (`.en.srt`)
// and Russian (`.ru.srt`) subtitles of finished videos. The local model only chooses among the items.
//
// Usage: node glossary-report.mjs <courseRoot> <out.md> [maxTerms]
//   <courseRoot>  folder searched recursively for `.en.srt` files that have a `.ru.srt` sibling
//   <out.md>      the report; item ids A1…, B1…, C1…, E1… are referenced by the selection answer
// Sections: A — one source term rendered differently (a word, or a phrase ending in "mode"); B — a name
//           missing from the translation; C — a known mishear of the recogniser with the sentence;
//           E — a colloquial phrase of the source. Items the course glossary already settles are left out.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
// Installed, the bridge sits three levels up; in the product source tree it is under scripts/codex/opencode.
const { compileGlossary } = await import('../../../bridge-controller/review.mjs').catch(error => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  return import('../../../../../review.mjs');
});

const here = dirname(fileURLToPath(import.meta.url));
export const loadBase = (path = join(here, 'glossary-base.json')) => JSON.parse(readFileSync(path, 'utf8'));

const translit = s => s.toLowerCase().replace(/ь|ъ/g, '').replace(/ю/g, 'yu').replace(/я/g, 'ya').replace(/ж/g, 'zh').replace(/ш/g, 'sh').replace(/щ/g, 'sch')
  .replace(/ч/g, 'ch').replace(/ц/g, 'ts').replace(/х/g, 'h').replace(/ы/g, 'y').replace(/й/g, 'y').replace(/э/g, 'e').replace(/ё/g, 'e')
  .replace(/[абвгдезиклмнопрстуф]/g, c => ({ а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', з: 'z', и: 'i', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f' }[c]));
const cognate = (ruWord, term) => translit(ruWord).slice(0, 4) === term.slice(0, 4);
const stem = w => w.length > 5 && /ing$/.test(w) ? w.slice(0, -3) : w.length > 4 && /ed$/.test(w) && !/ted|red|sed$/.test(w) ? w.slice(0, -2) : w.length > 4 && /[^su]s$/.test(w) ? w.slice(0, -1) : w;

// SRT and WebVTT times: "mm:ss.mmm", "hh:mm:ss,mmm" or with days.
const milliseconds = value => { const p = value.trim().replace(',', '.').split(':').map(Number); return (p.length === 4 ? p[0] * 86400 + p.slice(1).reduce((t, n) => t * 60 + n, 0) : p.reduce((t, n) => t * 60 + n, 0)) * 1000; };

export const parseSrt = text => text.replace(/^\uFEFF/, '').split(/\r?\n\r?\n/).map(block => block.split(/\r?\n/))
  .filter(lines => lines.some(line => /-->/.test(line))).map(lines => {
    const at = lines.findIndex(line => /-->/.test(line));
    const [from, to] = lines[at].split('-->');
    return { start: milliseconds(from), end: milliseconds(to), text: lines.slice(at + 1).join(' ').replace(/<[^>]+>/g, '').trim() };
  }).filter(cue => cue.text);

const walk = function* (dir, readdir) {
  for (const entry of readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) yield* walk(join(dir, entry.name), readdir);
    else yield join(dir, entry.name);
  }
};

/** Pairs of source and translation cues for every `.en.srt` with a `.ru.srt` sibling under root.
 *  A source cue takes the Russian cue that overlaps it most: the counts differ after inserted or merged cues. */
export function readPairs(root, readdir = readdirSync, read = readFileSync) {
  const pairs = [];
  for (const enPath of walk(root, readdir)) {
    // The source file is `<name>.<language>.srt`: the bridge writes `en`, a downloaded track may be `en-US`.
    const match = /^(.*)\.([a-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*)\.srt$/i.exec(enPath.split(/[\\/]/).pop() ?? '');
    if (!match || match[2].toLowerCase().startsWith('ru')) continue;
    let ru; try { ru = parseSrt(read(join(dirname(enPath), `${match[1]}.ru.srt`), 'utf8')); } catch { continue; }
    const cues = [];
    for (const e of parseSrt(read(enPath, 'utf8'))) {
      let best = null, overlap = 0;
      for (const [i, r] of ru.entries()) { if (r.start >= e.end) break; const o = Math.min(r.end, e.end) - Math.max(r.start, e.start); if (o > overlap) { overlap = o; best = i; } }
      if (best !== null) cues.push({ en: e.text, ru: ru[best].text, number: best + 1 });
    }
    if (cues.length) pairs.push({ file: match[1].slice(0, 18), cues });
  }
  return pairs.sort((a, b) => a.file.localeCompare(b.file));
}

/** The course glossaries found under root, as the tools read them: one list of terms, ASR fixes and allowed renderings. */
export function readGlossaries(root, readdir = readdirSync, read = readFileSync) {
  const merged = { asr: [], terms: [], allowedVariants: [] };
  for (const path of walk(root, readdir)) {
    if (!path.endsWith('llplayer-glossary.json')) continue;
    try {
      const g = JSON.parse(read(path, 'utf8').replace(/^\uFEFF/, ''));
      for (const key of Object.keys(merged)) for (const item of g?.[key] ?? []) if (!merged[key].some(x => JSON.stringify(x) === JSON.stringify(item))) merged[key].push(item);
    } catch { /* an unreadable glossary is reported by the bridge at start */ }
  }
  return merged;
}

// Words with a capital inside a sentence: "run the Delete Redundant Topology command". A connector may stay lowercase.
const titleCase = /(?<=[a-z,;] )([A-Z][a-z]{2,}(?:(?: of| from| to| the| for| with| by| in| on)? [A-Z][a-z]+)+)/g;
// "from object mode to edit mode" yields two phrases: the words before "mode" may not contain "mode" itself.
const modePhrase = /\b(?:(?!mode\b)[a-z-]+ )+mode\b/g;

/** The report as structured items; `render` turns it into the text the model reads. */
export function buildReport(pairs, base, { maxTerms = 18, minCount = 3, glossary } = {}) {
  const stop = new Set(String(base.commonWords ?? '').split(/\s+/).filter(Boolean));
  // The course glossary is compiled with the bridge's own code, so its word boundaries mean the same thing here.
  const compile = terms => { try { return compileGlossary({ terms }).terms; } catch { return []; } };
  // Compiled separately: the bridge limits one glossary to 200 entries, and allowed renderings are not its concern.
  const rules = [...compile(glossary?.terms ?? []), ...compile(glossary?.allowedVariants ?? [])];
  const settled = (...texts) => rules.some(t => t.en && texts.some(x => t.en.re.test(x)));
  const forbids = compile([{ wrong: (glossary?.terms ?? []).flatMap(t => t.wrong ?? []) }]).flatMap(t => t.wrong.map(w => w.re));
  const core = value => String(value).replace(/\\[bB]/g, '').replace(/\\w\*$/, '').replace(/[\\?*+()[\]|{}^$]/g, '').trim();
  // A base calque is settled when a course rule covers its stem itself or at least two of its inflected forms;
  // a rule for one form only ("парень" without "парня") leaves the calque open.
  const endings = ['', 'а', 'е', 'и', 'о', 'у', 'ы', 'ю', 'я', 'ь', 'й', 'ый', 'ий', 'ая', 'яя', 'ое', 'ее', 'ые', 'ие', 'ого', 'его', 'ому', 'ему', 'ым', 'им', 'ых', 'их', 'ам', 'ям', 'ами', 'ями', 'ах', 'ях', 'ов', 'ев', 'ей', 'ой', 'ом', 'ем'];
  const covers = (re, stem) => { const hits = endings.map(e => re.test(stem + e)); return hits[0] || hits.filter(Boolean).length >= 2; };
  const calqueSettled = c => c.wrong.every(w => { const b = core(w); return b && forbids.some(re => covers(re, b)); });
  // A mishear is a literal phrase; a calque source may be an alternation ("this guy|that guy").
  const literal = phrase => new RegExp(`(?<![\\p{L}])${phrase.trim().replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&').replace(/\\s+/g, '\\s+')}(?![\\p{L}])`, 'iu');
  const mishears = (base.mishears ?? []).map(m => ({ m, re: literal(m.from) }));
  const calques = (base.calques ?? []).map(c => ({ c, re: new RegExp(`\\b(?:${c.en})\\b`, 'iu'),
    wrong: compileGlossary({ terms: [{ wrong: c.wrong }] }).terms[0].wrong.map(w => w.re) }));
  const covered = { A: 0, B: 0, C: 0, E: 0 };
  const stats = new Map();
  const groups = new Map();
  /** Hits of one base-list phrase, grouped for the model: it decides once per phrase, not per occurrence. */
  const hit = (section, key, label, extra, file, number, en, ru) => {
    const g = groups.get(key) ?? { section, label, ...extra, count: 0, examples: [] };
    g.count++;
    if (g.examples.length < 3) g.examples.push({ file, number, en, ru });
    groups.set(key, g);
  };
  for (const { file, cues } of pairs) for (const { en, ru, number } of cues) {
    const ruWords = ru.match(/[\p{Script=Cyrillic}]{3,}/gu) ?? [];
    const words = [...new Set(en.toLowerCase().match(/[a-z][a-z\-]{3,}/g) ?? [])].filter(raw => !(stop.has(raw) || stop.has(stem(raw)))).map(stem).filter(w => w.length >= 4);
    // "so what i do is go to face mode" is proposed as "face mode"; "control point mode" keeps its three words.
    const phrases = [...new Set(en.toLowerCase().match(modePhrase) ?? [])].map(p => { const w = p.trim().split(' '); return w.slice(w.at(-3) === 'control' ? -3 : -2).join(' '); });
    for (const w of [...words, ...phrases]) {
      if (settled(w)) { covered.A++; continue; }
      const s = stats.get(w) ?? { n: 0, latin: 0, cognates: new Map(), other: [] };
      s.n++;
      // A word that only stays Latin inside a mode name ("edge" in "edge mode") is not split by itself.
      if ((w.includes(' ') ? new RegExp(`\\b${w}`, 'i') : new RegExp(`\\b${w}(?! mode\\b)`, 'i')).test(ru)) s.latin++;
      else { const c = ruWords.find(word => cognate(word, w)); if (c) s.cognates.set(c.toLowerCase(), (s.cognates.get(c.toLowerCase()) ?? 0) + 1); else s.other.push({ file, number, en, ru }); }
      stats.set(w, s);
    }
    for (const name of base.names ?? []) if (new RegExp(`\\b${name}(?![\\p{L}])`, 'iu').test(en) && !ru.includes(name)) {
      if (settled(name)) { covered.B++; continue; }
      hit('names', `n:${name}`, name, {}, file, number, en, ru);
    }
    for (const m of en.matchAll(titleCase)) {
      const name = m[1];
      if (/^(?:Alt|Shift|Ctrl|Control|Cmd)\b/.test(name) || ru.toLowerCase().includes(name.toLowerCase())) continue;
      if (settled(name)) { covered.B++; continue; }
      hit('names', `t:${name}`, name, { title: true }, file, number, en, ru);
    }
    for (const { m, re } of mishears) if (re.test(en)) {
      if ((glossary?.asr ?? []).some(a => a.from.toLowerCase() === m.from.toLowerCase()) || settled(m.from, m.to ?? '')) { covered.C++; continue; }
      hit('mishears', `m:${m.from}`, m.from, { to: m.to }, file, number, en, ru);
    }
    // A known calque counts only where the source phrase and the forbidden Russian both occur in the pair.
    for (const { c, re, wrong } of calques) if (re.test(en) && wrong.some(w => w.test(ru))) {
      if (calqueSettled(c)) { covered.E++; continue; }
      hit('calques', `c:${c.en}`, c.en, { wrong: c.wrong, note: c.note }, file, number, en, ru);
    }
  }
  // A name written with capitals inside a sentence is proposed from one occurrence of three words or two occurrences.
  const names = of => [...groups.values()].filter(g => g.section === of).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  const proposed = names('names').filter(g => !g.title || g.label.split(' ').length >= 3 || g.count >= 2);
  // A term is a candidate when the course renders it in more than one way: Latin beside Russian, or two Russian renderings.
  const split = s => s.latin && (s.cognates.size || s.other.length) || s.cognates.size + (s.other.length ? 1 : 0) >= 2;
  const terms = [...stats].filter(([, s]) => s.n >= minCount && split(s)).sort((a, b) => b[1].n - a[1].n).slice(0, maxTerms);
  return {
    files: pairs.length,
    terms: terms.map(([term, s]) => {
      const variants = [];
      if (s.latin) variants.push(`латиницей «${term}» ×${s.latin}`);
      if (s.cognates.size) variants.push(`похожим словом ${[...s.cognates].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([word, n]) => `«${word}» ×${n}`).join(', ')}`);
      if (s.other.length) variants.push(`иначе ×${s.other.length}`);
      return { term, count: s.n, variants, examples: s.other.slice(0, 2) };
    }),
    names: proposed, mishears: names('mishears'), calques: names('calques'), covered,
  };
}

export function render(report) {
  const line = x => `   - ${x.file} #${x.number}: исходник: «${x.en.slice(0, 90)}» → перевод: ${x.ru.slice(0, 88)}`;
  const settled = report.covered && Object.values(report.covered).some(Boolean);
  const lines = ['# Отчёт-кандидаты для глоссария курса', '', `Видео: ${report.files}. Отчёт собран без модели по исходным и русским субтитрам.` +
    (settled ? ` Уже закрыто глоссарием курса и не повторяется: A ${report.covered.A}, B ${report.covered.B}, C ${report.covered.C}, E ${report.covered.E}.` : ''), '',
    '## A. Один термин исходника переведён по-разному', ''];
  report.terms.forEach((t, k) => { lines.push(`A${k + 1}. **${t.term}** (в исходнике ×${t.count}): ${t.variants.join('; ')}.`); t.examples.forEach(x => lines.push(line(x))); });
  if (!report.terms.length) lines.push('— нет');
  const section = (title, prefix, items, head) => {
    lines.push('', `## ${title}`, '');
    if (!items.length) { lines.push('— нет'); return; }
    items.slice(0, 12).forEach((g, k) => { lines.push(`${prefix}${k + 1}. ${head(g)} — ${g.count} раз(а).`); g.examples.forEach(x => lines.push(line(x))); });
  };
  section('B. Имя или название, которых нет в переводе', 'B', report.names, g => `**${g.label}**`);
  section('C. Известные ослышки распознавания в исходнике', 'C', report.mishears, g => `**${g.label}**${g.to ? ` (возможное исправление: ${g.to})` : ''}`);
  section('E. Известные кальки разговорного оборота', 'E', report.calques, g => `**${g.label}** переведено как ${g.wrong.map(w => `«${w}»`).join(', ')}${g.note ? `. Подсказка: ${g.note}` : ''}`);
  return lines.join('\n') + '\n';
}

export const reportIds = text => [...text.matchAll(/^([ABCE]\d+)\./gm)].map(m => m[1]);

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [root, out, maxArg] = process.argv.slice(2);
  if (!root || !out) { console.error('Usage: node glossary-report.mjs <courseRoot> <out.md> [maxTerms]'); process.exit(2); }
  const report = buildReport(readPairs(root), loadBase(), { maxTerms: Number(maxArg ?? 18), glossary: readGlossaries(root) });
  writeFileSync(out, render(report), 'utf8');
  console.log(`${report.files} videos, ${report.terms.length} terms, ${report.names.length} names, ${report.mishears.length} mishears, ${report.calques.length} calques` +
    (report.covered && Object.values(report.covered).some(Boolean) ? `, already settled A ${report.covered.A} B ${report.covered.B} C ${report.covered.C} E ${report.covered.E}` : '') + ` → ${out}`);
}
