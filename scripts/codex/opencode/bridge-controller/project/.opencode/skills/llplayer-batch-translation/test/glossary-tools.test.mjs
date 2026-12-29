import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
// Installed, the bridge sits three levels up; in the product source tree it is under scripts/codex/opencode.
const { compileGlossary } = await import('../../../bridge-controller/review.mjs').catch(error => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  return import('../../../../../review.mjs');
});
import { applyDecisions, asPattern, mergeGlossary } from '../tools/glossary-apply.mjs';
import { buildReport, loadBase, readGlossaries, readPairs, render, reportIds } from '../tools/glossary-report.mjs';

const base = loadBase();

test('base lists parse and the report pairs source with translation only where both files exist, by time', () => {
  assert.ok(base.names.includes('Plasticity') && base.mishears.some(m => m.from === 'fill it') && base.commonWords.split(' ').includes('select'));
  const files = {
    '/course/Part 1/1 -Intro.en.srt': '1\n00:00:00.000 --> 00:00:02.000\nKeep the solid.\n\n2\n00:00:03.000 --> 00:00:05.000\nPress OK.\n',
    '/course/Part 1/1 -Intro.ru.srt': '1\n00:00:00.500 --> 00:00:02.500\nОставь solid.\n\n2\n00:00:02.600 --> 00:00:03.000\nХорошо.\n\n3\n00:00:03.200 --> 00:00:05.000\nНажми OK.\n',
    // A downloaded track keeps its language tag and WebVTT times.
    '/course/Part 1/3 -Track.en_US.srt': 'WEBVTT\n\n00:01.000 --> 00:02.000\nHello there.\n',
    '/course/Part 1/3 -Track.ru.srt': '1\n00:00:01,000 --> 00:00:02,000\nПривет.\n',
    '/course/Part 1/llplayer-glossary.json': JSON.stringify({ asr: [{ from: 'fill it', to: 'fillet it' }], terms: [{ en: '\\bsolid\\b', ru: ['тверд\\w*'] }] }),
    '/course/Part 2/llplayer-glossary.json': JSON.stringify({ asr: [{ from: 'fill it', to: 'fillet it' }], terms: [{ en: '\\bviewport\\b', ru: ['вьюпорт\\w*'] }] }),
    '/course/Part 1/2 -Alone.en.srt': '1\n00:00:00.000 --> 00:00:02.000\nNo translation yet.\n',
    '/course/Part 1/2 -Alone.en_US.srt': '1\n00:00:00.000 --> 00:00:02.000\nNo translation yet.\n',
  };
  const readdir = (dir) => { const key = dir.replace(/\\/g, '/'); return key === '/course' ? [{ name: 'Part 1', isDirectory: () => true }, { name: 'Part 2', isDirectory: () => true }]
    : key === '/course/Part 1' ? ['1 -Intro.en.srt', '1 -Intro.ru.srt', '2 -Alone.en.srt', '2 -Alone.en_US.srt', '3 -Track.en_US.srt', '3 -Track.ru.srt', 'llplayer-glossary.json'].map(name => ({ name, isDirectory: () => false }))
    : key === '/course/Part 2' ? [{ name: 'llplayer-glossary.json', isDirectory: () => false }] : []; };
  const read = path => { const key = path.replace(/\\/g, '/'); if (!(key in files)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return files[key]; };
  const pairs = readPairs('/course', readdir, read);
  assert.deepEqual(pairs.map(p => p.file), ['1 -Intro', '3 -Track']);
  // An inserted Russian cue does not shift the pairing: each source cue takes the Russian cue it overlaps most.
  assert.deepEqual(pairs[0].cues, [{ en: 'Keep the solid.', ru: 'Оставь solid.', number: 1 }, { en: 'Press OK.', ru: 'Нажми OK.', number: 3 }]);
  assert.deepEqual(pairs[1].cues, [{ en: 'Hello there.', ru: 'Привет.', number: 1 }]);
  assert.deepEqual(readGlossaries('/course', readdir, read), { asr: [{ from: 'fill it', to: 'fillet it' }],
    terms: [{ en: '\\bsolid\\b', ru: ['тверд\\w*'] }, { en: '\\bviewport\\b', ru: ['вьюпорт\\w*'] }], allowedVariants: [] });
});

test('the report proposes mode phrases and multiword names, skips terms rendered one way and what the glossary already settles', () => {
  const cues = [
    { en: 'Go to face mode and select the face.', ru: 'Перейди в face mode и выбери грань.', number: 1 },
    { en: 'In face mode press Alt X.', ru: 'В режиме граней нажми Alt+X.', number: 2 },
    { en: 'In edge mode select the edge.', ru: 'В edge mode выбери ребро.', number: 3 },
    { en: 'So in edge mode pick one edge.', ru: 'В режиме рёбер выбери ребро.', number: 4 },
    { en: 'Then run the Delete Redundant Topology command.', ru: 'Затем запусти удаление лишней топологии.', number: 5 },
    { en: 'Open the Temporary Plane here.', ru: 'Открой Temporary Plane здесь.', number: 6 },
    { en: 'Then with Shift select the second body, this guy.', ru: 'Затем Shift-выбери второе тело, этого парня.', number: 7 },
    { en: 'I will create a circle.', ru: 'Я создам круг.', number: 8 },
  ];
  const small = { commonWords: 'this that with will from the and in to then so here one go press open run second mode', names: [], mishears: [],
    calques: [{ en: 'shift select', wrong: ['shift-выб', 'shift выб'], note: 'выбери с нажатым Shift' }, { en: 'this guy', wrong: ['парен\\w*', 'парн\\w*'], note: 'этот объект' }] };
  const glossary = { terms: [{ en: '\\bface mode\\b', ru: ['режим\\w* гран\\w*'] }, { wrong: ['парен\\w*', 'парн[а-яё]\\w*'], note: 'этот объект' }] };
  const report = buildReport([{ file: '1 -Intro', cues }], small, { maxTerms: 10, minCount: 2, glossary });
  assert.deepEqual(report.terms.map(t => t.term), ['edge mode']);
  assert.ok(report.terms[0].variants.includes('латиницей «edge mode» ×1') && report.terms[0].variants.includes('иначе ×1'));
  assert.deepEqual(report.names.map(n => n.label), ['Delete Redundant Topology'], 'a name left in the translation and a key with a following word are not proposed');
  assert.deepEqual(report.calques.map(c => c.label), ['shift select'], 'a calque the glossary already forbids is not proposed again');
  assert.ok(report.covered.A >= 2 && report.covered.E === 1, JSON.stringify(report.covered));
  const text = render(report);
  assert.match(text, /Уже закрыто глоссарием курса и не повторяется: A \d+, B \d+, C \d+, E 1\./);
  assert.match(text, /A1\. \*\*edge mode\*\* \(в исходнике ×2\)/);
  assert.match(text, /B1\. \*\*Delete Redundant Topology\*\* — 1 раз/);
  assert.match(text, /E1\. \*\*shift select\*\* переведено как «shift-выб», «shift выб»\. Подсказка: выбери с нажатым Shift/, 'the note the model is told to copy is printed with the item');
  const plain = render(buildReport([{ file: '1 -Intro', cues }], small, { maxTerms: 10, minCount: 2 }));
  assert.match(plain, /^Видео: 1\. Отчёт собран без модели по исходным и русским субтитрам\.$/m);
  assert.ok(report.terms.every(t => !['face', 'create', 'circle'].includes(t.term)));
});

test('the report lists split renderings, missing names, known mishears and colloquial phrases with both sentences', () => {
  const cues = [
    { en: 'So the solid stays a solid.', ru: 'Тело остаётся телом.', number: 1 },
    { en: 'Select the solid and the solid.', ru: 'Выбери solid и этот solid.', number: 2 },
    { en: 'In Plasticity we fill it and this guy stays.', ru: 'В пластичности мы заполним его, и этот парень остаётся.', number: 3 },
    { en: 'Select all and press OK.', ru: 'Выбери всё и нажми OK.', number: 4 },
    { en: 'Select everything and press Enter.', ru: 'Select всё и нажми Enter.', number: 5 },
  ];
  const report = buildReport([{ file: '1 -Intro', cues }], base, { maxTerms: 5, minCount: 2 });
  const solid = report.terms.find(t => t.term === 'solid');
  assert.equal(solid.count, 2, 'a term is counted per cue that contains it');
  assert.ok(solid.variants.includes('латиницей «solid» ×1') && solid.variants.includes('иначе ×1'));
  // "select" is split here too (Latin once, translated twice): only the stop list keeps it out of the report.
  assert.ok(!report.terms.some(t => t.term === 'select' || t.term === 'simply'), 'ordinary words are not terms');
  assert.equal(report.names.length, 1);
  assert.equal(report.names[0].label, 'Plasticity');
  assert.equal(report.names[0].examples[0].number, 3);
  assert.equal(report.mishears.length, 1);
  assert.equal(report.mishears[0].to, 'fillet it');
  assert.equal(report.calques.length, 1, 'a known calque counts only where source phrase and Russian both occur');
  assert.equal(report.calques[0].examples[0].number, 3);
  const text = render(report);
  for (const id of ['A1', 'B1', 'C1', 'E1']) assert.ok(reportIds(text).includes(id), id);
  assert.match(text, /B1\. \*\*Plasticity\*\* — 1 раз/);
  assert.match(text, /C1\. \*\*fill it\*\* \(возможное исправление: fillet it\)/);
  assert.match(text, /E1\. \*\*this guy\|that guy\|these guys\*\* переведено как «парен\\w\*», «парн\\w\*»/);
  assert.match(text, /исходник: «In Plasticity we fill it/);
});

test('selection guardrails: consistency items only allow, names, mishears and calques forbid, conflicts are dropped', () => {
  assert.equal(asPattern('заполн\\w*'), 'заполн\\w*');
  assert.equal(asPattern('fill it'), '\\bfill it');
  const base = { calques: [{ en: 'this guy', wrong: ['парн\\w*'], note: 'этот объект' }] };
  const corpus = ['Выбери этого парня.', 'Мы заполним это.', 'Здесь что-то вроде этого.', 'Это пластицизм и пластичность.'];
  const applied = applyDecisions([
    { id: 'A1', action: 'entries', entries: [{ en: '\\bsolids?\\b', ru: ['твёрд\\w*'], wrong: ['solid'] }, { en: '\\bcircles?\\b', ru: ['окружн\\w*'], wrong: ['круг\\w*'] }] },
    { id: 'A2', action: 'entries', entries: [{ en: '\\bobject mode\\b', ru: ['объектн\\w* режим'], wrong: ['объект\\w*'] }] },
    { id: 'A9', action: 'skip' },
    { id: 'B1', action: 'entries', entries: [{ en: 'plasticity', as: 'Plasticity', wrong: ['пластицизм\\w*', 'пластичност\\w*'] }] },
    { id: 'C2', action: 'entries', entries: [{ from: 'fill it', to: 'fillet it' }, { wrong: ['заполн\\w*'], note: 'fillet it' }] },
    { id: 'C4', action: 'entries', entries: [{ from: 'matte cap', to: 'Matcap' }, { wrong: ['маткап\\w*'], note: 'Matcap' }] },
    { id: 'C7', action: 'entries', entries: [{ from: 'matte cap', to: 'matte cap' }] },
    { id: 'E1', action: 'entries', entries: [{ wrong: ['что-то вроде\\w*'], note: 'такой' }] },
    { id: 'E2', action: 'entries', entries: [{ wrong: ['этого парн\\w*'], note: 'этот объект' }] },
    { id: 'E4', action: 'entries', entries: [{ note: 'no forbidden variant' }] },
    { id: 'D1', action: 'entries', entries: [{ wrong: ['нормальн\\w*'], note: 'ок' }] },
  ], { base, corpus });
  assert.equal(applied.terms.some(t => (t.wrong ?? []).some(w => /solid|круг/.test(w))), false);
  assert.deepEqual(applied.allowedVariants.find(a => a.en === '\\bsolids?\\b').variants.sort(), ['solid', 'твёрд\\w*']);
  assert.ok(applied.allowedVariants.find(a => a.en === '\\bobject mode\\b').variants.includes('объект\\w*'), 'the other rendering is allowed, not forbidden');
  const name = applied.terms.find(t => t.en === '\\bplasticity');
  assert.equal(name.as, 'Plasticity');
  assert.deepEqual(name.wrong, ['пластицизм\\w*', 'пластичност\\w*']);
  assert.deepEqual(applied.asr, [{ from: 'fill it', to: 'fillet it' }, { from: 'matte cap', to: 'Matcap' }]);
  assert.ok(applied.terms.some(t => t.wrong?.[0] === 'заполн\\w*' && t.note === 'fillet it'));
  assert.ok(!applied.terms.some(t => (t.wrong ?? []).some(w => w.includes('маткап'))), 'a variant absent from the course is not forbidden');
  assert.ok(applied.terms.some(t => t.wrong?.[0] === 'этого парн\\w*'), 'a known calque is forbidden without an English term');
  assert.ok(!applied.terms.some(t => (t.wrong ?? []).some(w => w.includes('вроде'))), 'an ordinary phrase is not forbidden as a calque');
  for (const start of ['D1', 'E1', 'E4']) assert.ok(applied.dropped.some(d => d.startsWith(start)), start);
  assert.ok(applied.dropped.some(d => d.includes('ничего не меняет')) && applied.dropped.some(d => d.includes('не встречается')));
  compileGlossary(applied);
});

test('guardrails after review: one string is one variant, a shortened calque stem is dropped, skip is skip, plus and dot are literal', () => {
  assert.deepEqual(applyDecisions([{ id: 'B1', action: 'entries', entries: [{ en: 'plasticity', as: 'Plasticity', wrong: 'пластичност' }] }]).terms[0].wrong,
    ['\\bпластичност'], 'a single string is one forbidden variant, not one rule per letter');
  const base = { calques: [{ en: 'shift select', wrong: ['shift-выб'], note: 'Shift-клик' }] };
  const corpus = ['Затем Shift-выбери второе тело.'];
  const shortened = applyDecisions([{ id: 'E1', action: 'entries', entries: [{ wrong: ['shift'], note: 'Shift-клик' }] }], { base, corpus });
  assert.equal(shortened.terms.length, 0, 'a piece of a known calque stem would forbid the correct rendering too');
  assert.ok(shortened.dropped.some(d => d.includes('не относится к известной кальке')));
  const whole = applyDecisions([{ id: 'E1', action: 'entries', entries: [{ wrong: ['Shift-выбери'], note: 'Shift-клик' }] }], { base, corpus });
  assert.deepEqual(whole.terms[0].wrong, ['\\bShift-выбери'], 'the whole stem or a longer part of it is accepted');
  assert.equal(applyDecisions([{ id: 'B2', action: 'skip', entries: [{ en: 'topology', as: 'Topology' }] }]).terms.length, 0, 'an entry attached to a skipped item is not applied');
  assert.equal(asPattern('Ctrl+P'), '\\bCtrl\\+P');
  assert.equal(asPattern('BD.01'), '\\bBD\\.01');
  assert.equal(asPattern('solids?\\b'), 'solids?\\b', 'a regex is kept as written');
});

test('the apply command checks every folder before the first write and refuses an incomplete option', () => {
  const root = mkdtempSync(join(tmpdir(), 'glossary-apply-'));
  const first = join(root, 'Part 1'), missing = join(root, 'Part 2');
  mkdirSync(first);
  const decisions = join(root, 'decisions.json');
  writeFileSync(decisions, JSON.stringify({ decisions: [{ id: 'B1', action: 'entries', entries: [{ en: 'topology', as: 'Topology' }] }] }));
  const tool = fileURLToPath(new URL('../tools/glossary-apply.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [tool, decisions, ...args], { encoding: 'utf8' });
  const partial = run(first, missing);
  assert.equal(partial.status, 1);
  assert.match(partial.stderr, /glossary not written: /);
  assert.equal(existsSync(join(first, 'llplayer-glossary.json')), false, 'a missing later folder leaves the earlier one untouched');
  const twice = run(first, first);
  assert.equal(twice.status, 0, twice.stderr);
  assert.equal(readdirSync(first).filter(name => name.startsWith('llplayer-glossary.json')).length, 1, 'one folder named twice gets one file and no backup');
  assert.equal(run(first, '--course').status, 2);
  assert.equal(run(first, '--dry-run').status, 2);
});

test('a forbidden pattern that matches the required rendering of its own term is dropped', () => {
  const applied = applyDecisions([{ id: 'B3', action: 'entries', entries: [{ en: 'keep tools', as: 'Keep Tools', wrong: ['keep tool\\w*', 'режущ\\w*'] }] }]);
  assert.deepEqual(applied.terms[0].wrong, ['режущ\\w*']);
  assert.ok(applied.dropped.some(d => d.includes('совпадает с допустимым')));
  const finding = compileGlossary(applied).terms[0];
  assert.ok(finding.en.re.test('and press keep tools') && finding.as === 'Keep Tools');
});

test('merging keeps earlier entries and unions the new ones; the bridge accepts the merged file', () => {
  const existing = { microCues: 15, asr: [{ from: 'pause mode', to: 'pose mode' }], terms: [{ en: '\\btopology\\b', ru: ['тополог\\w*'] }], allowedVariants: [{ en: '\\bsolid\\b', variants: ['solid'] }] };
  const addition = applyDecisions([{ id: 'B1', action: 'entries', entries: [{ en: 'topology', as: 'Topology' }] }, { id: 'C1', action: 'entries', entries: [{ from: 'fill it', to: 'fillet it' }] },
    { id: 'A1', action: 'entries', entries: [{ en: '\\bsolid\\b', ru: ['твёрд\\w*'] }] }]);
  const merged = mergeGlossary(existing, addition);
  assert.equal(merged.microCues, 15);
  assert.deepEqual(merged.asr.map(a => a.from), ['pause mode', 'fill it']);
  assert.deepEqual(merged.terms, [{ en: '\\btopology\\b', ru: ['тополог\\w*'], as: 'Topology' }]);
  assert.deepEqual(merged.allowedVariants, [{ en: '\\bsolid\\b', variants: ['solid', 'твёрд\\w*'] }]);
  assert.equal(compileGlossary(merged).terms[0].as, 'Topology');
});
