// Turns the local model's selection (decisions.json) into the bridge glossary `llplayer-glossary.json`
// and merges it into every folder that holds videos of the course. The bridge reads that file at `start`.
//
// Usage: node glossary-apply.mjs <decisions.json> <folder> [<folder> ...] [--dry]
//   decisions.json  {"decisions":[{"id":"A1","action":"entries","entries":[…],"why":"…"},{"id":"B2","action":"skip"}, …]}
//                   ids come from glossary-report.mjs: A — term rendered differently, B — name, C — mishear, E — colloquial phrase.
// Guardrails (course convention, 29.12.2026):
//   A items only record allowed renderings, both Latin and Russian; they never forbid anything.
//   Forbidden renderings are kept only for names (B), mishears (C) and calques (E); a forbidden pattern
//   that matches an allowed rendering of the same term is dropped. Any other item kind is dropped.
import { copyFileSync, existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
// Installed, the bridge sits three levels up; in the product source tree it is under scripts/codex/opencode.
const { compileGlossary } = await import('../../../bridge-controller/review.mjs').catch(error => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  return import('../../../../../review.mjs');
});
import { loadBase, readPairs } from './glossary-report.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const flat = value => (value ?? '').replace(/ё/g, 'е');
// A value without regex syntax matches as a prefix; in such a value a plus or a dot is literal ("Ctrl+P", "BD.01").
const plain = value => !/[\\|()[\]?*{}\/^$]/.test(value);
/** A plain word or stem matches as a prefix: «заполн» covers all forms, «curve» covers «curves». */
export const asPattern = (value) => {
  const v = String(value).trim();
  if (!v) throw new Error('empty pattern');
  return plain(v) ? `\\b${v.replace(/[.+]/g, '\\$&')}` : v;
};
// The model may answer with one string where a list is expected.
const list = value => (typeof value === 'string' ? [value] : Array.isArray(value) ? value : []).map(String);
const sample = name => flat(name.replace(/\\w\*$/, '').replace(/\\b/g, ''));
const core = value => String(value).replace(/\\[bB]/g, '').replace(/\\w\*$/, '').replace(/[\\?*+()[\]|{}^$]/g, '');

/** One glossary from the model's decisions; returns enforced terms, ASR fixes, allowed renderings and what was dropped.
 *  `base.calques` limits calque rules to known ones; `corpus` (Russian cues of the course) drops rules that match nothing. */
export function applyDecisions(decisions, { base = {}, corpus } = {}) {
  const terms = new Map(), asr = new Map(), allowed = new Map(), dropped = [];
  const termFor = (entry) => {
    const key = entry.en ? `en:${String(entry.en).toLowerCase().replace(/\s+/g, '')}` : `wrong:${list(entry.wrong).sort().join('|')}`;
    const t = terms.get(key) ?? { ...(entry.en ? { en: entry.en } : {}), ru: new Set(), wrong: new Set(), as: null, note: null };
    terms.set(key, t);
    return t;
  };
  for (const decision of decisions) {
    if (decision?.action === 'skip') continue;
    const kind = String(decision?.id ?? '').toUpperCase()[0];
    for (const entry of decision?.entries ?? []) {
      const ru = list(entry.ru), wrong = list(entry.wrong);
      if (kind === 'A') {
        // The Latin rendering is shown as the plain word behind the pattern ("solid" for "\bsolids?\b").
        const latin = String(entry.en ?? '').replace(/\\[bB]/g, '').replace(/[\\?*+()[\]|{}^$]/g, '').replace(/(?<!s[su])s$/, '');
        const variants = new Set([...ru, ...wrong, ...(entry.as ? [String(entry.as)] : []), ...(latin ? [latin] : [])]);
        const key = String(entry.en ?? '').toLowerCase().replace(/\s+/g, '');
        const a = allowed.get(key) ?? { en: entry.en, variants: new Set() };
        for (const v of variants) a.variants.add(v);
        allowed.set(key, a);
        if (wrong.length) dropped.push(`${decision.id}: запрет «${wrong.join(', ')}» в пункте расхождения не применён — вариант записан как допустимый`);
        continue;
      }
      if (kind === 'E') {
        if (!wrong.length) { dropped.push(`${decision.id}: запись без запрещённого варианта`); continue; }
        // Only a calque the base list knows can be forbidden, and only as the whole known stem or a longer part of it:
        // a shorter piece ("shift" of "shift-выб") would forbid the correct rendering too.
        const known = (base.calques ?? []).flatMap(c => c.wrong).map(w => core(w).toLowerCase()).filter(Boolean);
        const kept = wrong.filter(w => known.some(k => core(w).toLowerCase().includes(k)));
        for (const w of wrong) if (!kept.includes(w)) dropped.push(`${decision.id}: запрет «${w}» не относится к известной кальке — отброшен`);
        if (!kept.length) continue;
        const t = termFor({ wrong: kept });
        for (const w of kept) t.wrong.add(asPattern(w));
        if (entry.note) t.note = String(entry.note).slice(0, 160);
        continue;
      }
      if (kind !== 'B' && kind !== 'C') { dropped.push(`${decision.id}: пункт этого типа не становится правилом`); continue; }
      if (entry.from !== undefined || entry.to !== undefined) {
        const from = String(entry.from ?? '').trim(), to = String(entry.to ?? '').trim();
        if (!from || !to || from.toLowerCase() === to.toLowerCase()) { dropped.push(`${decision.id}: правка расшифровки «${from}» → «${to}» пуста или ничего не меняет`); continue; }
        asr.set(from.toLowerCase(), { from, to });
        continue;
      }
      if (!(entry.as || ru.length || wrong.length) || ((entry.as || ru.length) && !entry.en)) { dropped.push(`${decision.id}: неполная запись ${JSON.stringify(entry)}`); continue; }
      const t = termFor({ ...entry, wrong });
      if (entry.as) t.as = String(entry.as).trim();
      for (const r of ru) t.ru.add(asPattern(r));
      for (const w of wrong) t.wrong.add(asPattern(w));
      if (entry.note) t.note = String(entry.note).slice(0, 160);
    }
  }
  const enforced = [];
  for (const t of terms.values()) {
    const keep = [...t.wrong].filter(w => {
      const re = compileGlossary({ terms: [{ wrong: [w] }] }).terms[0].wrong[0].re;
      const clash = t.as && re.test(flat(t.as)) || [...t.ru].some(r => re.test(sample(r)));
      if (clash) dropped.push(`${t.en ?? ''}: запрет «${w}» совпадает с допустимым вариантом — отброшен`);
      const unused = !clash && corpus && !corpus.some(ru => re.test(flat(ru)));
      if (unused) dropped.push(`${t.en ?? ''}: запрет «${w}» не встречается в переводах курса — отброшен`);
      return !clash && !unused;
    });
    const entry = { ...(t.en ? { en: asPattern(t.en) } : {}), ...(t.as ? { as: t.as } : {}), ...(t.ru.size ? { ru: [...t.ru] } : {}),
      ...(keep.length ? { wrong: keep } : {}), ...(t.note ? { note: t.note } : {}) };
    // An entry that neither requires, keeps nor forbids anything would only clutter the file.
    if (!(entry.as || entry.ru || entry.wrong)) { dropped.push(`${t.en ?? ''}: запись без требования и запрета после отбрасывания — удалена`); continue; }
    if (entry.en || entry.wrong) enforced.push(entry);
  }
  return { asr: [...asr.values()], terms: enforced, allowedVariants: [...allowed.values()].map(a => ({ en: a.en, variants: [...a.variants] })), dropped };
}

/** Union of two glossaries: entries are matched by the English term, ASR fixes by the source phrase. */
export function mergeGlossary(existing, addition) {
  const out = { ...(existing?.microCues !== undefined ? { microCues: existing.microCues } : {}), asr: [], terms: [], allowedVariants: [] };
  const keyOf = t => t.en ? `en:${String(t.en).toLowerCase().replace(/\\b/g, '').replace(/\s+/g, '')}` : `wrong:${[...(t.wrong ?? [])].map(String).sort().join('|')}`;
  const terms = new Map(), asr = new Map(), allowed = new Map();
  for (const g of [existing ?? {}, addition]) {
    for (const a of g.asr ?? []) asr.set(String(a.from).toLowerCase(), { from: a.from, to: a.to });
    for (const t of g.terms ?? []) {
      const k = keyOf(t); const m = terms.get(k) ?? { en: t.en, ru: new Set(), wrong: new Set() };
      if (t.as) m.as = t.as; for (const r of t.ru ?? []) m.ru.add(r); for (const w of t.wrong ?? []) m.wrong.add(w);
      if (t.label) m.label = t.label; if (t.note) m.note = t.note;
      terms.set(k, m);
    }
    for (const a of g.allowedVariants ?? []) { const k = String(a.en).toLowerCase().replace(/\s+/g, ''); const m = allowed.get(k) ?? { en: a.en, variants: new Set() }; for (const v of a.variants ?? []) m.variants.add(v); allowed.set(k, m); }
  }
  out.asr = [...asr.values()];
  out.terms = [...terms.values()].map(m => ({ ...(m.en ? { en: m.en } : {}), ...(m.as ? { as: m.as } : {}), ...(m.ru.size ? { ru: [...m.ru] } : {}),
    ...(m.wrong.size ? { wrong: [...m.wrong] } : {}), ...(m.label ? { label: m.label } : {}), ...(m.note ? { note: m.note } : {}) }));
  out.allowedVariants = [...allowed.values()].map(m => ({ en: m.en, variants: [...m.variants] }));
  return out;
}

const usage = 'Usage: node glossary-apply.mjs <decisions.json> <folder> [<folder> …] [--course <courseRoot>] [--dry]';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const written = [];
  const folders = [];
  let courseRoot, decisionsPath, dry = false;
  const fail = message => { console.error(message); process.exit(2); };
  try {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--dry') dry = true;
      else if (arg === '--course' || arg.startsWith('--course=')) {
        const value = arg === '--course' ? args[++i] : arg.slice(9);
        if (!value || value.startsWith('--')) fail(`glossary not written: --course needs the course root. ${usage}`);
        if (courseRoot !== undefined) fail(`glossary not written: --course is given twice. ${usage}`);
        courseRoot = value;
      } else if (arg.startsWith('--')) fail(`glossary not written: unknown option ${arg}. ${usage}`);
      else if (decisionsPath === undefined) decisionsPath = arg;
      else folders.push(arg);
    }
    if (!decisionsPath || !folders.length) fail(usage);
    // Every folder is checked before the first file is written; one folder named twice gets one file and one backup.
    const targets = [...new Set(folders.map(folder => realpathSync.native(folder)))];
    for (const folder of targets) if (!statSync(folder).isDirectory()) throw new Error(`not a folder: ${folder}`);
    // PowerShell's Out-File adds a byte order mark; it is not part of the JSON.
    const parsed = JSON.parse(readFileSync(decisionsPath, 'utf8').replace(/^\uFEFF/, ''));
    const decisions = parsed.decisions ?? parsed;
    const corpus = courseRoot ? readPairs(courseRoot).flatMap(p => p.cues.map(c => c.ru)) : undefined;
    const applied = applyDecisions(decisions, { base: loadBase(join(here, 'glossary-base.json')), corpus });
    const target = join(targets[0], 'llplayer-glossary.json');
    const existing = existsSync(target) ? JSON.parse(readFileSync(target, 'utf8').replace(/^\uFEFF/, '')) : {};
    const merged = mergeGlossary(existing, applied);
    compileGlossary(merged); // throws on anything the bridge would refuse
    const text = JSON.stringify(merged, null, 2) + '\n';
    console.log(`terms ${merged.terms.length}, asr ${merged.asr.length}, allowed ${merged.allowedVariants.length}${merged.microCues ? `, microCues ${merged.microCues}` : ''}; dropped ${applied.dropped.length}`);
    for (const d of applied.dropped) console.log('  dropped: ' + d);
    if (dry) { console.log(text); process.exit(0); }
    // Local time, in the form the bridge uses for its own backups.
    const now = new Date(), pad = n => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    for (const folder of targets) {
      const path = join(folder, 'llplayer-glossary.json'), backup = `${path}.bak-${stamp}`;
      if (existsSync(path) && !existsSync(backup)) copyFileSync(path, backup);
      writeFileSync(path, text, 'utf8');
      written.push(path);
      console.log(`written ${path}`);
    }
  } catch (error) {
    console.error(`glossary not written${written.length ? ` completely: ${written.length} folder(s) already updated: ${written.join(', ')}` : ''}: ${error.message}`);
    process.exit(1);
  }
}
