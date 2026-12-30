import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, normalize } from 'node:path';
import test from 'node:test';
import { createBridgeController } from './controller.mjs';
import { createCpuRoute } from './cpu-route.mjs';
import { createGpuRoute } from './gpu-route.mjs';
import { createWorkflowStore } from './journal.mjs';
import { finishReviewedSrt, publishReviewedSrt, publishSourceSrt } from './review-publication.mjs';
import { canonicalHotkeys, mergeMicroCues, reviewChecks, reviewRows, reviewedSrt } from './review.mjs';
import { createMediaAccess } from './runtime.mjs';
import { createTranslationPage } from './translation-pages.mjs';

const owner = { sessionID: 'ses_controller' };
const another = { sessionID: 'ses_different' };
const source = ['one', 'two'].map((text, i) => ({
  cueId: `d41fc354-14cb-4852-9ae9-1697317d9ac${i}`, start: `00:00:0${i}.000`, end: `00:00:0${i + 1}.000`, text,
}));
const request = compute => ({ compute, mediaPaths: ['S:/course/lesson.mp4'], targetLanguage: 'ru' });
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
// Every original SRT result names its language and says whether Whisper detected it from speech.
const tagged = { language: 'en', languageDetected: false };
const claimKeyFor = mediaPath => 'media-' + createHash('sha256')
  .update(process.platform === 'win32' ? normalize(mediaPath).toLowerCase() : normalize(mediaPath))
  .digest('hex').slice(0, 58);
const draftFor = (mediaPath, cues = source) => ({ mediaPath, targetLanguage: 'ru',
  jobId: '03818416-0834-4d06-9db7-6aad30f9ecfc', documentId: '22d381db-167b-413f-b1d7-4db9836dce20',
  revision: 'a'.repeat(64), totalCount: cues.length, sourceCues: cues });

async function fixture(t, { sourceCues = source, clientFor = compute => ({ compute }), detectedSourceLanguage,
  ...overrides } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'llplayer-bridge-controller-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = [];
  const route = compute => ({
    async recognize(workflow, save) {
      calls.push(compute);
      await save({ observed: compute });
      return { files: workflow.files.map(({ mediaPath }) => ({ mediaPath,
        ...(detectedSourceLanguage === undefined ? {} : { detectedSourceLanguage }),
        omissionDetection: { enabled: true, status: 'analyzed', applied: true, totalCount: 0, mode: 'full' }, draft: {
        mediaPath, targetLanguage: 'ru', jobId: '03818416-0834-4d06-9db7-6aad30f9ecfc',
        documentId: '22d381db-167b-413f-b1d7-4db9836dce20', revision: 'a'.repeat(64),
        totalCount: sourceCues.length, sourceCues,
      } })) };
    },
    async clientFor(file, workflow, context, options) { return clientFor(compute, options); },
  });
  const options = {
    routes: { cpu: route('cpu'), gpu: route('gpu') },
    async inspectMedia(mediaPath) { return { mediaPath, sourceRevision: 'e'.repeat(64), streamIndex: 1 }; },
    async verifySource() {},
    async publish({ client, cues, expectedPath, checkpoint }) {
      calls.push(['publish', client.compute, cues]);
      await checkpoint.save({ admitted: true });
      return { verified: { path: expectedPath, sha256: 'b'.repeat(64), cueCount: cues.length } };
    },
    async publishReviewed({ cues, expectedPath }) {
      calls.push(['publish reviewed', cues]);
      return { path: expectedPath, sha256: 'b'.repeat(64), cueCount: cues.length };
    },
    async finishReviewed() {},
    async verifyPublished() {},
    ...overrides,
  };
  return { calls, directory, store: createWorkflowStore(directory),
    create: () => createBridgeController({ ...options, store: createWorkflowStore(directory) }) };
}

// A course glossary beside the media, with a real media path in the fixture directory. A pair may carry its own start and end in ms.
async function glossaryReview(t, glossary, pairs, { admit = true } = {}) {
  const time = ms => `00:${String(Math.floor(ms / 60_000)).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
  const at = (pair, i) => pair[2] ?? i * 4000;
  const sourceCues = pairs.map(([text], i) => ({ text, start: time(at(pairs[i], i)), end: time(pairs[i][3] ?? at(pairs[i + 1] ?? [], i + 1)),
    cueId: `d41fc354-14cb-4852-9ae9-${String(i + 1).padStart(12, '0')}` }));
  const f = await fixture(t, { sourceCues });
  const mediaPath = join(f.directory, 'lesson.mp4');
  if (glossary !== undefined) await writeFile(join(f.directory, 'llplayer-glossary.json'), typeof glossary === 'string' ? glossary : JSON.stringify(glossary));
  const b = f.create();
  const start = () => b.start({ compute: 'cpu', mediaPaths: [mediaPath], targetLanguage: 'ru' }, owner);
  if (!admit) return { f, b, start };
  const { workflowId, files: [{ draftId }] } = await start();
  const ref = { workflowId, draftId, offset: 0 };
  const page = await b.read(ref, owner);
  page.submit.translations.forEach((cue, i) => { cue.text = pairs[i][1]; });
  const state = await b.submit(page.submit, owner);
  return { f, b, ref, page, sourceCues, expectedRevision: state.files[0].reviewRevision };
}

async function sourceSrtFixture(t, { sourceLanguage = 'en', sourceLanguageTagged = true, detectedSourceLanguage, mediaPath,
  ...overrides } = {}) {
  if (!mediaPath) {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'llplayer-bridge-source-srt-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    mediaPath = join(root, 'lesson.mp4');
    await writeFile(mediaPath, 'separate test media');
  }
  const f = await fixture(t, { saveSourceSrt: publishSourceSrt, detectedSourceLanguage,
    async inspectMedia(path) { return { mediaPath: path, sourceRevision: 'e'.repeat(64), streamIndex: 1,
      sourceLanguage, sourceLanguageTagged }; },
    ...overrides });
  return { ...f, mediaPath,
    sourcePath: join(dirname(mediaPath), 'lesson.' + (detectedSourceLanguage ?? sourceLanguage) + '.srt') };
}

// The dedicated route over stubs. Its plan names no language for a source without a track tag,
// and every draft document reports the language Whisper detected from speech.
function dedicatedRoute(documentLanguage) {
  const instanceId = '8f3c2f6e-1d4b-4c7a-9e2f-0b5a8c1d3e77';
  const model = 'qwen3.8-flash-next-unsloth-ud-q4_k_xl';
  const { jobId, documentId, revision } = draftFor('');
  const context = { ...owner, nativeRoute: { sessionId: owner.sessionID, provider: 'strata', model },
    verifyRequestedModel: async () => {} };
  let settlement;
  let journal;
  const route = createGpuRoute({
    resolveLocalRoute: ctx => ctx.nativeRoute,
    async provision({ batchId, files, detectAsrOmissions }) {
      const plan = { schema: 3, batchId, targetLanguage: 'ru',
        ...(detectAsrOmissions === undefined ? {} : { detectAsrOmissions }),
        files: files.map(({ sourceLanguageTagged, ...file }) => file) };
      const rows = files.map(file => ({ mediaPath: file.mediaPath, requestId: file.requestId, jobId, documentId,
        revision: 1, status: 'awaitingTranslation', draftRevision: revision, cueCount: source.length }));
      settlement = { batchId, sessionId: owner.sessionID, status: 'success', leaseId: 'controller-lease', files: rows,
        cleanup: { verified: true, engine: 'llplayer-whisper', nativeFree: true, drainVerified: true },
        restore: { verified: true, modelKey: model } };
      journal = { schema: 1, instanceId, phase: 'terminal', cancelRequested: false, pending: null,
        files: structuredClone(rows), identity: { batchId, ownerSessionId: owner.sessionID,
          planDigest: sha256(JSON.stringify(plan)), leaseId: 'controller-lease' } };
      return { binding: { instanceId }, plan };
    },
    broker: { run: async () => settlement, status: async () => settlement },
    readBrokerJournal: async () => journal,
    async connectDraft({ file }) {
      return {
        async readDraft() { return { documentId: file.documentId, revision: file.draftRevision,
          totalCount: file.cueCount, targetLanguage: 'ru', sourceLanguage: documentLanguage, cues: source }; },
        async getJob(id) { return { jobId: id, status: 'awaitingTranslation', value: { documentId: file.documentId,
          revision: file.draftRevision, selectedCount: file.cueCount,
          omissionDetection: { enabled: true, status: 'analyzed', totalCount: 0, applied: true } } }; },
      };
    },
  });
  return { route, context };
}

async function translatedReview(t, pairs, options = {}) {
  const time = i => `00:${String(Math.floor(i/10)).padStart(2,'0')}:${String(i%10*6).padStart(2,'0')}`;
  const sourceCues = pairs.map(([text],i)=>({text, start:time(i), end:time(i+1),
    cueId:`d41fc354-14cb-4852-9ae9-${String(i+1).padStart(12,'0')}`}));
  const f = await fixture(t,{sourceCues});
  const b = f.create();
  const {workflowId,files:[{draftId}]} = await b.start({...request('cpu'),...options},owner);
  const ref = {workflowId,draftId};
  let offset=0, state;
  do {
    const page = await b.read({...ref,offset},owner);
    page.submit.translations.forEach(c=>{c.text=pairs[c.number-1][1];});
    state = await b.submit(page.submit,owner);
    offset = page.nextOffset;
  } while (offset !== null);
  return {f,b,ref,sourceCues,expectedRevision:state.files[0].reviewRevision};
}

test('checks both sides of an insertion against the final batch and rejects copied speech without saving any edit',async t=>{
  const {b,ref,sourceCues,expectedRevision}=await translatedReview(t,[
    ['Check the direction of the light first.','Так что сначала проверим направление света.'],
    ['Just work with this.','Давай просто поработаем с этим.']
  ]);
  const args={...ref,expectedRevision};
  const insert={kind:'insert',afterCueId:sourceCues[0].cueId,start:3000,end:6000};
  const send=text=>b.edit({...args,changes:[{kind:'update',cueId:insert.afterCueId,end:3000},{...insert,text}]},owner);
  await assert.rejects(send('Ладно, так что сначала проверим направление света! Так что просто поработаем с этим.'),e=>{
    assert.equal(e.code,'subtitle_quality_review_required');
    assert.equal(e.details.saved,false);
    const issue=e.details.issues.find(x=>x.issue==='duplicate_insertion');
    assert.deepEqual(issue.neighborOffsets,[0,2]);
    return true;
  });
  const unchanged=await b.review({...args,offset:0},owner);
  assert.equal(unchanged.cues.length,2);
  assert.equal(unchanged.cues[0].end,6000);
  await assert.rejects(send('СНАЧАЛА, проверим\nнаправление света…'),e=>e.details.issues[0].issue==='duplicate_insertion');
  const ok=await send('Ладно. Теперь подвинем свет.');
  assert.equal(ok.files[0].status,'awaitingReview');
});

test('a repeated boundary word calls for review; a shared technical term does not ban a different instruction',async t=>{
  const {b,ref,sourceCues,expectedRevision}=await translatedReview(t,[
    ['You see the suspension.','Видна подвеска…'],
    ['Turn the light source left.','Поверни источник света влево.']
  ]);
  const edit=await b.edit({...ref,expectedRevision,changes:[
    {kind:'insert',afterCueId:sourceCues[0].cueId,start:6000,end:7560,text:'Подвеска, похоже, заказная.'},
    {kind:'update',cueId:sourceCues[1].cueId,start:7560},
    {kind:'insert',afterCueId:sourceCues[1].cueId,start:12100,end:14300,text:'Поверни источник света вправо.'}
  ]},owner);
  const current={...ref,expectedRevision:edit.files[0].reviewRevision,offset:0};
  const page=await b.review(current,owner);
  assert.ok(page.cues[1].checks.includes('check_repetition'));
  assert.ok(page.cues[3].checks.includes('check_repetition'));
  const q=await b.review({...current,preflight:true},owner);
  assert.equal(q.issues.length,2);
  assert.ok(q.issues.every(x=>x.issue==='editorial_check' && x.checks.includes('check_repetition')));
});

test('old inserts that echo another insert across the page boundary block confirmation after rereading',async t=>{
  const pairs=Array.from({length:15},()=>['Next.','Дальше.']);
  const {b,ref,sourceCues,expectedRevision}=await translatedReview(t,pairs);
  const first=await b.edit({...ref,expectedRevision,changes:[
    {kind:'insert',start:94000,end:97500,afterCueId:sourceCues[14].cueId,text:'Света на грузовик попадёт чуть меньше.'}]},owner);
  const last=(await b.review({...ref,offset:15},owner)).cues[0];
  const second=await b.edit({...ref,expectedRevision:first.files[0].reviewRevision,changes:[
    {kind:'insert',start:99000,end:102000,afterCueId:last.cueId,text:'Теперь уберём фон.'}]},owner);
  const inserted=(await b.review({...ref,offset:16},owner)).cues[0];
  const changed=await b.edit({...ref,expectedRevision:second.files[0].reviewRevision,changes:[
    {kind:'update',cueId:inserted.cueId,text:'Света на грузовик попадет чуть меньше…'}]},owner);
  const current={...ref,expectedRevision:changed.files[0].reviewRevision};
  const left=await b.review({...current,offset:0},owner);
  assert.ok(left.cues[15].checks.includes('duplicate_insertion'));
  await b.review({...current,offset:16},owner);
  const check={...current,preflight:true,offset:0};
  const result=await b.review(check,owner);
  assert.deepEqual(result.issues.map(x=>[x.issue,x.offset]),[['duplicate_insertion',15],['duplicate_insertion',16]]);
  await assert.rejects(b.review({...check,decisions:[{id:'text:16',cueId:inserted.cueId,
    quote:'Света',reason:'Это повтор соседней реплики.'}]},owner),/Unknown/);
  await assert.rejects(b.confirm(current,owner),{code:'subtitle_quality_review_required'});
  const fixed=await b.edit({...current,changes:[{kind:'update',cueId:inserted.cueId,text:'Теперь уберём фон.'}]},owner);
  await b.review({...ref,offset:14},owner);
  assert.equal((await b.confirm({...ref,expectedRevision:fixed.files[0].reviewRevision},owner)).status,'completed');
});

test('over 35 characters per second blocks even short cues, old waivers and corrections; exactly 35 is advisory',async t=>{
  const {b,ref,sourceCues,expectedRevision,f}=await translatedReview(t,[['Next.','Дальше.']]);
  const cueId=sourceCues[0].cueId;
  const change=(revision,end,extra={})=>b.edit({...ref,expectedRevision:revision,...extra,
    changes:[{kind:'update',cueId,end}]},owner);
  const bad=await change(expectedRevision,199);
  const args={...ref,expectedRevision:bad.files[0].reviewRevision,offset:0};
  await b.review(args,owner);
  await f.store.withLock(ref.workflowId,async({read,write})=>{
    const w=await read();
    w.files[0].review.decisions=[{id:'text:0',cueId,quote:'Дальше.',reason:'Прежняя проверка скорости.'}];
    await write(w);
  });
  const audit=await b.review({...args,preflight:true},owner);
  assert.equal(audit.ready,false);
  assert.equal(audit.issues[0].issue,'too_fast');
  assert.equal(audit.issues[0].maxChars,6);
  assert.equal(audit.issues[0].limitCps,35);
  await assert.rejects(b.confirm(args,owner),{code:'subtitle_quality_review_required'});
  await assert.rejects(b.review({...args,preflight:true,decisions:[{id:'text:0',cueId,quote:'Дальше.',
    reason:'Скорость приходится сохранить.'}]},owner),/Unknown/);
  const good=await change(args.expectedRevision,200);
  const ok={...args,expectedRevision:good.files[0].reviewRevision};
  assert.deepEqual((await b.review(ok,owner)).cues[0].checks,['readability']);
  const receipt=(await b.confirm(ok,owner)).files[0].output;
  const correction={expectedOutputSha256:receipt.sha256};
  const again=await change(ok.expectedRevision,100,correction);
  const retry={...ok,...correction,expectedRevision:again.files[0].reviewRevision};
  await b.review(retry,owner);
  await assert.rejects(b.correct(retry,owner),{code:'subtitle_quality_review_required'});
  assert.deepEqual((await b.status({workflowId:ref.workflowId},owner)).files[0].output,receipt);
});

test('a 780 ms gap cannot save a full neighboring CPU segment',async t=>{
  const {b,ref,sourceCues,expectedRevision}=await translatedReview(t,[['Check the light.','Сверим освещение.']]);
  const insert={kind:'insert',afterCueId:sourceCues[0].cueId,start:6099,end:6879,
    text:'Ладно, так что сначала проверим направление света, ладно? Так что просто поработаем с этим.'};
  await assert.rejects(b.edit({...ref,expectedRevision,changes:[insert]},owner),e=>{
    const issue=e.details.issues[0];
    assert.equal(issue.issue,'too_fast');
    assert.equal(issue.cps,116.67);
    assert.equal(issue.maxChars,27);
    return true;
  });
  const ok=await b.edit({...ref,expectedRevision,changes:[{...insert,text:'Ладно. Итак…'}]},owner);
  assert.equal(ok.files[0].status,'awaitingReview');
});

test('a previously approved fast draft returns to review before a new export begins',async t=>{
  const {f,ref,expectedRevision}=await translatedReview(t,[['Move.','Сдвинь деталь.']]);
  await f.store.withLock(ref.workflowId,async({read,write})=>{
    const workflow=await read();
    const file=workflow.files[0];
    file.review.cues[0].end=300;
    file.review.approvedRevision=expectedRevision;
    file.review.requestId='1ed69644-bf29-4ce9-9ca4-29e6c08c20fe';
    file.status='publishing';
    await write(workflow);
  });
  const [file]=(await f.create().status({workflowId:ref.workflowId},owner)).files;
  assert.equal(file.status,'needsReview');
  assert.equal(file.error.code,'subtitle_quality_review_required');
  assert.deepEqual(f.calls,['cpu']);
});

test('a strongly shortened explanation stays open after rereading until checked against the source', async t => {
  const {b,ref,sourceCues,expectedRevision} = await translatedReview(t,[
    ['The artist gets positive feedback, thinking', 'Художника хвалят, и он думает:'],
    ["that's what I should be doing, and it's just not what you should be doing. So, this is what we're going to talk about.",
      '«Вот как надо работать». Хотя на самом деле так делать не стоит. Именно об этом мы сегодня и поговорим.'],
  ]);
  const edit = await b.edit({...ref,expectedRevision,changes:[
    {kind:'update',cueId:sourceCues[0].cueId,text:'Художник получает отзывы —'},
    {kind:'update',cueId:sourceCues[1].cueId,text:'я должен, а ты не должен.'}]},owner);
  const current={...ref,expectedRevision:edit.files[0].reviewRevision};
  const page=await b.review({...current,offset:0},owner);
  await assert.rejects(b.confirm(current,owner),e=>e.code==='subtitle_quality_review_required' &&
    e.details.issues.some(i=>i.checks?.includes('compression')));
  assert.ok(page.cues[1].checks.includes('compression'));
  const report=await b.review({...current,offset:0,preflight:true},owner);
  const flag=report.issues.find(i=>i.cueId===sourceCues[1].cueId);
  const decision={id:flag.id,cueId:flag.cueId,quote:'я должен',reason:'Общий смысл предложения сохранён.'};
  const keep=d=>b.review({...current,offset:0,preflight:true,decisions:[d]},owner);
  await assert.rejects(keep(decision),/sourceQuote/);
  await assert.rejects(keep({...decision,sourceQuote:'this text never appeared'}),/sourceQuote/);
  const fixed=await b.edit({...current,changes:[
    {kind:'update',cueId:sourceCues[0].cueId,text:'Художника хвалят, и он думает:'},
    {kind:'update',cueId:sourceCues[1].cueId,text:'«Значит, я всё делаю правильно». А так как раз делать не стоит. Об этом и поговорим.'}]},owner);
  await b.review({...ref,offset:0},owner);
  assert.equal((await b.confirm({...ref,expectedRevision:fixed.files[0].reviewRevision},owner)).status,'completed');
});

test('a broken modal construction across two pages and a lost condition both require a contextual check',async t=>{
  const pairs = Array.from({length:19},()=>['Look at the model.', 'Посмотри на модель.']);
  pairs[14]=['There are so many details', 'Деталей так много,'];
  pairs[15]=['that you cannot', 'что ты не можешь'];
  pairs[16]=['read the form easily.', 'сразу разглядеть форму.'];
  pairs[17]=['If it looks good, save it.', 'Если всё в порядке, сохрани.'];
  const {b,ref,sourceCues,expectedRevision}=await translatedReview(t,pairs);
  await b.review({...ref,offset:0},owner);
  await b.review({...ref,offset:16},owner);
  const edited=await b.edit({...ref,expectedRevision,changes:[
    {kind:'update',cueId:sourceCues[16].cueId,text:'форму было бы легче прочитать.'},
    {kind:'update',cueId:sourceCues[17].cueId,text:'Сохрани файл сейчас.'}
  ]},owner);
  const current={...ref,expectedRevision:edited.files[0].reviewRevision};
  await b.review({...current,offset:14},owner);
  const report=await b.review({...current,offset:0,preflight:true},owner);
  assert.equal(report.ready,false);
  const joint=report.issues.find(x=>x.checks?.includes('broken_join'));
  assert.equal(joint.offset,15);
  assert.deepEqual(joint.phrase,{offset:14,through:16});
  assert.ok(report.issues.some(x=>x.offset===17&&x.checks?.includes('lost_link')));
  const page=await b.review({...current,offset:0},owner);
  assert.ok(page.cues[15].checks.includes('broken_join'));
  assert.equal(page.context.after.text,'форму было бы легче прочитать.');
  assert.equal(page.context.after.sourceText,pairs[16][0]);
  const next=await b.review({...current,offset:16},owner);
  assert.equal(next.context.before.text,pairs[15][1]);
  await assert.rejects(b.confirm(current,owner),{code:'subtitle_quality_review_required'});
  const repaired=await b.edit({...current,changes:[
    {kind:'update',cueId:sourceCues[16].cueId,text:'сразу различить форму.'},
    {kind:'update',cueId:sourceCues[17].cueId,text:'Если всё хорошо, сохрани файл.'},
  ]},owner);
  const final={...ref,expectedRevision:repaired.files[0].reviewRevision};
  assert.deepEqual(repaired.files[0].readback,[{offset:14,through:18}]);
  const partial=await b.review({...final,offset:16},owner);
  assert.equal(partial.nextOffset,null);
  assert.deepEqual(partial.reviewCursor,{offset:14});
  await assert.rejects(b.confirm(final,owner),{code:'subtitle_quality_review_required'});
  const complete=await b.review({...final,offset:14},owner);
  assert.equal(complete.reviewCursor,null);
  assert.equal((await b.confirm(final,owner)).status,'completed');
});

test('review cursor follows actual text coverage through an edit and a restart, independently of issue pages',async t=>{
  const pairs=Array.from({length:35},()=>['Next step.', 'Дальше.']);
  const {f,b,ref,expectedRevision,sourceCues}=await translatedReview(t,pairs);
  const check=await b.review({...ref,offset:0,expectedRevision,preflight:true},owner);
  assert.equal(check.nextOffset,8);
  assert.deepEqual(check.reviewCursor,{offset:0});
  const first=await b.review({...ref,offset:0},owner);
  assert.equal(first.nextOffset,16);
  assert.deepEqual(first.reviewCursor,{offset:16});
  const second=await b.review({...ref,offset:first.nextOffset},owner);
  assert.deepEqual(second.reviewCursor,{offset:32});
  const edited=await b.edit({...ref,expectedRevision,changes:[
    {kind:'update',cueId:sourceCues[15].cueId,text:'Дальше покажу пример.'}
  ]},owner);
  assert.deepEqual(edited.files[0].readback,[{offset:14,through:16}]);
  const current={...ref,expectedRevision:edited.files[0].reviewRevision};
  const restart=f.create();
  assert.deepEqual((await restart.status({workflowId:ref.workflowId},owner)).files[0].reviewCursor,{offset:14});
  const readback=await restart.review({...current,offset:14},owner);
  assert.deepEqual(readback.reviewCursor,{offset:32});
  assert.equal(readback.nextOffset,30);
  const last=await restart.review({...current,...readback.reviewCursor},owner);
  assert.equal(last.reviewCursor,null);
  assert.equal((await b.review({...current,offset:0,preflight:true},owner)).ready,true);
});

test('a missing named CPU witness or injected command cannot start the main job', async t => {
  const f = await sourceSrtFixture(t);
  const start = witnesses => f.create().start({ ...request('gpu'), mediaPaths:[f.mediaPath], witnesses }, owner);
  await assert.rejects(start({mode:'sequential',third:'cohere-2'}), {code:'witness_disabled'});
  await assert.rejects(start({mode:'auto',command:'untrusted.exe'}), {code:'witness_invalid'});
  assert.deepEqual(f.calls, []);
});

test('ASR: an unreadable mandatory CPU profile cannot permanently pin a new job to a missing digest',async t=>{
  const cpu={};
  const f=await sourceSrtFixture(t,{witnessSettings:{cpu}});
  cpu.configDirectory=f.directory;
  const start=mode=>f.create().start({...request('gpu'),mediaPaths:[f.mediaPath],witnesses:{mode}},owner);
  for (const mode of ['auto','single'])
    await assert.rejects(start(mode),{code:'witness_profile_unavailable'});
  const path=join(f.directory,'LLPlayer.Recognition.json');
  await writeFile(path,'{"ASREngine":');
  await assert.rejects(start('auto'),{code:'witness_profile_unavailable'});
  assert.deepEqual(f.calls,[]);
  assert.deepEqual(await f.store.claimKeys(),[]);
  const profile='\uFEFF{"ASREngine":"FasterWhisper"}';
  await writeFile(path,profile);
  const {workflowId}=await start('auto');
  assert.equal((await f.store.read(workflowId)).witnessPlan.whisperProfileSha256,sha256(profile));
  assert.deepEqual(f.calls,['gpu']);
});

test('ASR: track tags, missing evidence and detected speech stay separate across one course', async t => {
  const f = await fixture(t, {async inspectMedia(mediaPath) {
    const tag = mediaPath.endsWith('1.mp4') ? 'ru' : mediaPath.endsWith('2.mp4') ? 'zh' : null;
    return {mediaPath, sourceRevision:'e'.repeat(64), streamIndex:1, sourceLanguage:tag ?? 'en', sourceLanguageTagged:!!tag};
  }});
  const mediaPaths = [1,2,3].map(i => join(f.directory,`input ${i}.mp4`));
  const result = await f.create().start({...request('gpu'),mediaPaths,witnesses:{mode:'auto'}},owner);
  assert.deepEqual(result.files.map(file => file.asr?.language),['ru','zh',null]);
  assert.equal(result.files[2].asr.reason,'language_unknown');
  assert.deepEqual(f.calls,['gpu']);
  const g = await sourceSrtFixture(t,{detectedSourceLanguage:'en',sourceLanguageTagged:false});
  const detected = await g.create().start({...request('cpu'),mediaPaths:[g.mediaPath],witnesses:{}},owner);
  assert.equal(detected.files[0].asr.origin,'whisper');
  assert.equal(detected.files[0].asr.language,'en');
});

test('ASR: unsupported modes and a conflicting source language fail before admission', async t => {
  const f = await sourceSrtFixture(t);
  const start = witnesses => f.create().start({ ...request('gpu'), mediaPaths:[f.mediaPath], witnesses }, owner);
  for (const [witnesses,code] of [[{mode:'parallel'},'witness_parallel_unavailable'],
    [{primary:'other'},'witness_primary_unavailable'],[{second:'other'},'witness_second_unavailable'],
    [{fourth:'other'},'witness_gpu_unavailable'],[{language:'ru'},'witness_language_mismatch']])
    await assert.rejects(start(witnesses), {code});
  assert.deepEqual(f.calls,[]);
});

test('ASR: a legacy job stays legacy and a changed policy cannot start another job',async t => {
  const f = await fixture(t);
  const old = await f.create().start(request('cpu'),owner);
  assert.equal('witnesses' in old,false);
  const conflict = await f.create().start({...request('cpu'),witnesses:{mode:'auto'}},owner);
  assert.equal(conflict.error?.code,'witness_conflict');
  assert.equal(conflict.workflowId,old.workflowId);
  assert.equal('witnessPlan' in await f.store.read(old.workflowId),false);
  assert.deepEqual(f.calls,['cpu']);
});

test('ASR: owner can explicitly accept the actual language on the deferred draft without changing policy or recognizing again', async t=>{
  const f=await sourceSrtFixture(t,{sourceLanguageTagged:false,detectedSourceLanguage:'ru'});
  const start=await f.create().start({...request('cpu'),mediaPaths:[f.mediaPath],witnesses:{language:'en'}},owner);
  const {workflowId,files:[{draftId}]}=start;
  assert.equal(start.files[0].status,'needsReview');
  const query={action:'find',workflowId};
  const found=await f.create().status(query,owner);
  const resume={action:'resume',workflowId,expectedVersion:found.version};
  const held=await f.create().status(resume,owner);
  assert.equal(held.files[0].status,'needsReview');
  const accept={...resume,draftId,expectedVersion:held.version,acceptDetectedLanguage:'ru'};
  await assert.rejects(f.create().status({...accept,acceptDetectedLanguage:'en'},owner),/language/);
  await assert.rejects(f.create().status({...accept,expectedVersion:found.version},owner),/version/);
  await assert.rejects(f.create().status({...accept,action:'redo'},owner),/language/);
  const continued=await f.create().status(accept,owner);
  assert.equal(continued.files[0].status,'awaitingTranslation');
  assert.deepEqual(continued.witnesses,found.witnesses);
  assert.equal(continued.files[0].asr.acceptedLanguage,'ru');
  assert.equal(continued.files[0].draftId,draftId);
  assert.equal((await f.create().read({workflowId,draftId,offset:0},owner)).cues.length,2);
  assert.deepEqual(f.calls,['cpu']);
});

test('339: a saved ASR route survives transfer and redo without loading the changed catalog',async t => {
  const settings = {};
  const f = await sourceSrtFixture(t,{witnessSettings:settings});
  const args = {...request('cpu'),mediaPaths:[f.mediaPath],witnesses:{mode:'auto'}};
  const started = await f.create().start(args,owner);
  const {workflowId,files:[{draftId}]} = started;
  const before = (await f.store.read(workflowId)).witnessPlan;
  settings.witnessProfile = join(f.directory,'not-installed.json');
  const find = () => f.create().status({workflowId,action:'find'},another);
  const found = await find();
  assert.equal(found.witnesses?.mode,'auto');
  assert.equal(found.files[0].asr.origin,'track');
  assert.equal(found.files[0].asr.actual,'single');
  assert.deepEqual(await f.create().start({...args,witnesses:{}},owner),started);
  const refused = await f.create().start({...args,witnesses:{mode:'single'}},owner);
  assert.equal(refused.error?.code,'witness_conflict');
  assert.deepEqual(refused.witnesses,started.witnesses);
  assert.equal((await find()).version, found.version);
  const moved = await f.create().status({workflowId,action:'resume',expectedVersion:found.version},another);
  assert.equal(moved.files[0].draftId,draftId);
  const redo = await f.create().status({workflowId,action:'redo',draftId,expectedVersion:moved.version},another);
  assert.notEqual(redo.files[0].draftId,draftId);
  assert.deepEqual(redo.witnesses,started.witnesses);
  assert.deepEqual((await f.store.read(workflowId)).witnessPlan,before);
  assert.deepEqual(f.calls,['cpu']);
});

test('339: review handoff at 288 preserves joined phrases and rejects stale readback across chats', async t=>{
  const pairs=Array.from({length:290},()=>['Another step.', 'Ещё шаг.']);
  pairs[286]=['I use the brush', 'Беру кисть,'];
  pairs[287]=['to show this.', 'чтобы это показать.'];
  const {f,b,ref,expectedRevision,sourceCues}=await translatedReview(t,pairs);
  const {workflowId}=ref;
  for(let offset=0;offset<288;offset+=16) await b.review({...ref,offset,expectedRevision},owner);
  const find=ctx=>f.create().status({workflowId,action:'find'},ctx);
  const found=await find(another);
  assert.deepEqual(found.files[0].reviewCursor,{offset:288});
  const moved=await f.create().status({workflowId,action:'resume',expectedVersion:found.version},another);
  assert.deepEqual(moved.files[0].reviewCursor,{offset:288});
  const current={...ref,expectedRevision:moved.files[0].reviewRevision};
  assert.notEqual(current.expectedRevision,expectedRevision);
  await assert.rejects(b.review({...ref,offset:288,expectedRevision},owner),/not available/);
  await assert.rejects(b.review({...ref,offset:288,expectedRevision},another),/revision/);
  const edit=await b.edit({...current,changes:[{kind:'update',cueId:sourceCues[286].cueId,text:'Возьму кисть,'}]},another);
  const [range]=edit.files[0].readback;
  assert.deepEqual(range,{offset:285,through:287});
  const back=await f.create().status({workflowId,action:'resume',expectedVersion:(await find(owner)).version},owner);
  assert.deepEqual(back.files[0].reviewCursor,{offset:285});
  await assert.rejects(b.review({...ref,...range,expectedRevision:edit.files[0].reviewRevision},owner),/revision/);
  const fresh={...ref,expectedRevision:back.files[0].reviewRevision};
  const page=await b.review({...fresh,...range},owner);
  assert.equal(page.joined.text,'Ещё шаг. Возьму кисть, чтобы это показать.');
  assert.equal(page.joined.sourceText,'Another step. I use the brush to show this.');
  assert.deepEqual(page.reviewCursor,{offset:288});
  assert.deepEqual((await f.create().status({workflowId},owner)).files[0].reviewCursor,{offset:288});
  assert.equal((await b.review({...fresh,offset:288},owner)).reviewCursor,null);
});

test('339: automatic ASR keeps cursor 288, old replies fenced, one primary admission', async t => {
  const pairs=Array.from({length:290},()=>['Another step.', 'Ещё шаг.']);
  const {f,b,ref,expectedRevision}=await translatedReview(t,pairs,{witnesses:{mode:'auto'}});
  for(let offset=0;offset<288;offset+=16) await b.review({...ref,offset,expectedRevision},owner);
  const {workflowId}=ref;
  const found=await f.create().status({workflowId,action:'find'},another);
  const moved=await f.create().status({workflowId,action:'resume',expectedVersion:found.version},another);
  assert.equal(moved.witnesses?.primary,'whisper');
  assert.deepEqual(moved.files[0].reviewCursor,{offset:288});
  await assert.rejects(b.review({...ref,offset:288,expectedRevision},another),/revision/);
  assert.deepEqual(f.calls,['cpu']);
});

test('a bounded readback joins a corrected sentence without crediting the unseen next page',async t=>{
  const pairs=Array.from({length:22},()=>['Another step.', 'Ещё шаг.']);
  pairs[14]=['I use the brush', 'Беру кисть,'];
  pairs[15]=['to show this.', 'чтобы это показать.'];
  const {b,ref,expectedRevision,sourceCues}=await translatedReview(t,pairs);
  await b.review({...ref,offset:0},owner);
  const edit=await b.edit({...ref,expectedRevision,changes:[{kind:'update',cueId:sourceCues[14].cueId,text:'Возьму кисть,'}]},owner);
  const current={...ref,expectedRevision:edit.files[0].reviewRevision};
  const [range]=edit.files[0].readback;
  assert.deepEqual(range,{offset:13,through:15});
  await assert.rejects(b.review({...ref,...range},owner),/revision/i);
  await assert.rejects(b.review({...current,...range,preflight:true},owner),/through/i);
  await assert.rejects(b.review({...current,...range,through:12},owner),/through/i);
  await assert.rejects(b.review({...current,...range,through:22},owner),/through/i);
  const reread=await b.review({...current,...range},owner);
  assert.equal(reread.cues.length,3);
  assert.equal(reread.joined.text,'Ещё шаг. Возьму кисть, чтобы это показать.');
  assert.equal(reread.joined.sourceText,'Another step. I use the brush to show this.');
  assert.equal(reread.context.after.offset,16);
  assert.deepEqual(reread.reviewCursor,{offset:16});
  const result=await b.review({...current,preflight:true,offset:0},owner);
  assert.equal(result.read,16);
  assert.equal(result.ready,false);
});

test('a remaining language issue does not trap the reading cursor on an already seen cue',async t=>{
  const {b,ref,sourceCues,expectedRevision}=await translatedReview(t,[
    ['Move it.', 'Сдвинь это.'],['It fits nicely.', 'Это nicely fits.']
  ]);
  const edit=await b.edit({...ref,expectedRevision,changes:[{kind:'update',cueId:sourceCues[0].cueId,text:'Сдвинь.'}]},owner);
  const current={...ref,expectedRevision:edit.files[0].reviewRevision};
  const page=await b.review({...current,offset:0},owner);
  assert.equal(page.reviewCursor,null);
  assert.equal(page.languageIssues[0].issue,'untranslated_fragment');
  await assert.rejects(b.confirm(current,owner),{code:'subtitle_language_review_required'});
});

test('a concise faithful rendition can be retained by citing the actual source and explaining the edit',async t=>{
  const {b,ref,sourceCues,expectedRevision}=await translatedReview(t,[
    ['Let me just grab a brush\nso I can show you.', 'Видишь, давай я просто возьму кисть сейчас, чтобы тебе всё это показать.']
  ]);
  const edited=await b.edit({...ref,expectedRevision,changes:[{kind:'update',cueId:sourceCues[0].cueId,text:'Возьму кисть и покажу.'}]},owner);
  const current={...ref,expectedRevision:edited.files[0].reviewRevision};
  const page=await b.review({...current,offset:0},owner);
  assert.equal(page.cues[0].submittedText,'Видишь, давай я просто возьму кисть сейчас, чтобы тебе всё это показать.');
  const check={...current,offset:0,preflight:true};
  const issue=(await b.review(check,owner)).issues[0];
  assert.equal(issue.sourceQuoteRequired,true);
  const explanation={id:issue.id,sourceQuote:'grab a brush so I can show you',cueId:sourceCues[0].cueId,
    quote:'Возьму кисть и покажу',reason:'Убрал вводные слова. Сохранил и действие с кистью, и цель показа.'};
  assert.equal((await b.review({...check,decisions:[explanation]},owner)).ready,true);
  const done=await b.confirm(current,owner);
  assert.equal(done.files[0].quality.resolved,1);
});

test('a shorter edit must keep uncertainty; a prior decision without the new evidence cannot waive the check',async t=>{
  const {b,f,ref,sourceCues,expectedRevision}=await translatedReview(t,[
    ['It seems like there are random cuts.', 'Похоже, здесь есть случайные разрезы.'],
    ["It doesn't matter. Not enough space here.", 'Неважно. Тут недостаточно места.']
  ]);
  const edit=await b.edit({...ref,expectedRevision,changes:[
    {kind:'update',cueId:sourceCues[0].cueId,text:'Здесь есть случайные разрезы.'}
  ]},owner);
  const current={...ref,expectedRevision:edit.files[0].reviewRevision};
  const page=await b.review({...current,offset:0},owner);
  assert.ok(page.cues[0].checks.includes('lost_link'));
  assert.equal(page.cues[1].checks?.includes('negation')??false,false);
  const check={...current,offset:0,preflight:true};
  const flag=(await b.review(check,owner)).issues[0];
  await f.store.withLock(ref.workflowId,async({read,write})=>{
    const w=await read();
    w.files[0].review.decisions=[{id:flag.id,cueId:flag.cueId,quote:'разрезы',reason:'Прежняя проверка длины реплики.'}];
    await write(w);
  });
  const fresh=await b.review(check,owner);
  assert.equal(fresh.ready,false);
  assert.equal(fresh.resolved,0);
  await assert.rejects(b.confirm(current,owner),{code:'subtitle_quality_review_required'});
});

test('long readback returns all source and target IDs within the page budget, without skipping neighbours',async t=>{
  const pairs=Array.from({length:21},()=>['This part is very detailed. '.repeat(23),'Проверь размеры этой детали. '.repeat(17)]);
  const {b,ref,expectedRevision}=await translatedReview(t,pairs);
  const ids=new Set();
  let offset=1;
  do {
    const page=await b.review({...ref,expectedRevision,offset,through:19},owner);
    assert.ok(Buffer.byteLength(JSON.stringify(page))<=12_000);
    assert.ok(page.cues.length);
    assert.equal(page.reviewCursor.offset,0);
    for(const c of page.cues) {
      assert.equal(c.sourceText,pairs[c.number-1][0]);
      ids.add(c.number);
    }
    offset=page.nextOffset;
  } while(offset!==null&&offset<=19);
  assert.deepEqual([...ids],Array.from({length:19},(_,i)=>i+2));
  assert.equal((await b.review({...ref,expectedRevision,offset:0,preflight:true},owner)).read,19);
});

test('CPU and GPU choices are explicit and a repeated start retains the same workflow without a second route call', async t => {
  const f = await fixture(t);
  const first = f.create();
  const cpu = await first.start(request('cpu'), owner);
  const gpu = await first.start({ ...request('gpu'), mediaPaths: ['S:/course/next.mp4'] }, owner);
  assert.deepEqual(f.calls, ['cpu', 'gpu']);
  assert.notEqual(cpu.workflowId, gpu.workflowId);
  assert.deepEqual(await f.create().start(request('cpu'), owner), cpu);
  await assert.rejects(f.create().status({ workflowId: gpu.workflowId }, another), /not available/);
  assert.deepEqual(f.calls, ['cpu', 'gpu']);
  assert.equal(cpu.files[0].status, 'awaitingTranslation');
  assert.equal(Object.hasOwn(cpu.files[0], 'jobId'), false);
});

test('Russian review flags untranslated dialogue but keeps UI names, shortcuts and quoted strings', async t => {
  const original = ['copy, select this one, shift F,', 'Open Camera Raw.', 'You can see the change.'];
  const f = await fixture(t, { sourceCues: original.map((text, i) => ({ start:`00:00:0${2*i}`, end:`00:00:0${2*i+2}`,
    cueId: source[0].cueId.slice(0,-1) + i, text })) });
  const b = f.create();
  const { workflowId, files:[{draftId}] } = await b.start(request('gpu'), owner);
  const ref = {workflowId, draftId, offset:0};
  const {pageToken} = await b.read(ref, owner);
  await b.submit({...ref,pageToken,translations:[original[0], 'Открой Camera Raw.', 'Надпись «You can see the change.»']
    .map((text,i)=>({number:i+1,text}))},owner);
  const first = await b.review(ref, owner);
  assert.deepEqual(first.languageIssues.map(x=>[x.number,x.issue]), [[1,'untranslated_sentence']]);
  await assert.rejects(b.confirm({...ref,expectedRevision:first.revision},owner), {code:'subtitle_language_review_required'});
  const edited = await b.edit({...ref,expectedRevision:first.revision,
    changes:[{kind:'update',cueId:first.cues[0].cueId,text:'Скопируй, выдели этот объект и нажми Shift+F.'}]},owner);
  const current = edited.files[0].reviewRevision;
  await assert.rejects(b.confirm({...ref,expectedRevision:current},owner), {code:'subtitle_language_review_required'});
  const clean = await b.review(ref,owner);
  assert.equal(clean.languageIssues,undefined);
  assert.deepEqual(clean.cues[0].checks,['readability']);
  assert.equal(clean.cues[1].checks,undefined);
  assert.equal((await b.confirm({...ref,expectedRevision:current},owner)).status,'completed');
});

test('text coverage survives restart, excludes frames and preflight, and expires around an edit', async t => {
  const f = await fixture(t, { async readFrame() { return 'image'; } });
  const b = f.create();
  const {workflowId,files:[{draftId}]}=await b.start(request('cpu'),owner);
  const ref={workflowId,draftId};
  const {submit}=await b.read({...ref,offset:0},owner);
  submit.translations.forEach(x=>{x.text=`Перевод ${x.number}`;});
  let expectedRevision=(await b.submit(submit,owner)).files[0].reviewRevision;
  const pending = offset => e => e.code==='subtitle_quality_review_required' &&
    e.details.issues.some(x=>x.issue==='unread_text'&&x.offset===offset);
  await b.review({...ref,offset:0,expectedRevision,frameCueId:source[0].cueId},owner);
  await assert.rejects(b.confirm({...ref,expectedRevision},owner),pending(0));
  const audit=await b.review({...ref,offset:0,expectedRevision,preflight:true},owner);
  assert.equal(audit.ready,false);
  await b.review({...ref,offset:1},owner);
  await assert.rejects(f.create().confirm({...ref,expectedRevision},owner),pending(0));
  await b.review({...ref,offset:0},owner);
  const changed=await b.edit({...ref,expectedRevision,changes:[{kind:'update',cueId:source[1].cueId,text:'Иначе.'}]},owner);
  await assert.rejects(b.review({...ref,offset:0,expectedRevision,preflight:true},owner),/revision/);
  expectedRevision=changed.files[0].reviewRevision;
  await b.review({...ref,offset:1},owner);
  await assert.rejects(b.confirm({...ref,expectedRevision},owner),pending(0));
  assert.deepEqual(f.calls,['cpu']);
  await b.review({...ref,offset:0},owner);
  assert.equal((await f.create().review({...ref,offset:0,expectedRevision,preflight:true},owner)).ready,true);
  assert.equal((await b.confirm({...ref,expectedRevision},owner)).status,'completed');
});

test('mixed speech cannot pass even after all pages are read; real UI, quotes, URLs and keys stay usable', async t => {
  const original = ['Fits nicely at the bottom.', 'Move it all the way down.', 'And literally everything.',
    'It looks very differently.', 'Open Camera Raw and press Shift F.', 'Copy this one.', 'File on local disk.'];
  const f = await fixture(t,{sourceCues: original.map((text,i)=>({start:`00:00:0${i}`,end:`00:00:0${i===6?8:i+1}`,
    cueId:source[0].cueId.slice(0,-1)+i,text}))});
  const b=f.create();
  const {workflowId,files:[{draftId}]}=await b.start(request('cpu'),owner);
  const ref={workflowId,draftId,offset:0};
  const {submit}=await b.read(ref,owner);
  const translations=['Это nicely fits снизу.', 'Опусти до конца все way вниз.', 'Детали и literally everything.',
    'Выглядит очень differently.', 'Открой Camera Raw. Нажми Shift+F.', 'Выбери Very High.', 'Открой https://example.com/really/this.'];
  submit.translations.forEach((x,i)=>{x.text=translations[i];});
  await b.submit(submit,owner);
  const page=await b.review(ref,owner);
  assert.deepEqual(page.languageIssues.map(x=>x.number),[1,2,3,4]);
  await assert.rejects(b.confirm({...ref,expectedRevision:page.revision},owner),{code:'subtitle_language_review_required'});
  const fixed=await b.edit({...ref,expectedRevision:page.revision,changes:['Снизу к месту.','Опусти до упора.','И вообще всё.','Вид уже другой.']
    .map((text,i)=>({kind:'update',cueId:page.cues[i].cueId,text}))},owner);
  const expectedRevision=fixed.files[0].reviewRevision;
  await assert.rejects(b.confirm({...ref,expectedRevision},owner),{code:'subtitle_language_review_required'});
  await b.review(ref,owner);
  assert.equal((await b.confirm({...ref,expectedRevision},owner)).status,'completed');
});

test('critical editorial risks require a local citation; equivalent ranges and shortcuts need no justification', async t => {
  const originals = ['Use Ctrl+K with 10-20 objects.', "Don't scale by 0.5.", 'Run Unlimited Dissolve.',
    'Import the normal', 'maps.', 'Keep the label.'];
  const translations = ['Выбери 10–20 объектов и нажми Control K.', 'Увеличь в 5 раз.', 'Запусти Unlimited Dissolve.',
    'Импортируй нормальные', 'карты.', 'Эту действительно красивый деталь держи.'];
  const f = await fixture(t,{sourceCues:originals.map((text,i)=>({text,cueId:source[0].cueId.slice(0,-1)+i,
    start:`00:00:0${i?i+1:0}`,end:`00:00:0${i+2}`})), async readFrame(){return 'image';}});
  const b = f.create();
  const {workflowId,files:[{draftId}]}=await b.start(request('cpu'),owner);
  const ref={workflowId,draftId,offset:0};
  const {submit}=await b.read(ref,owner);
  submit.translations.forEach((c,i)=>{c.text=translations[i];});
  await b.submit(submit,owner);
  const page=await b.review(ref,owner);
  const args={...ref,expectedRevision:page.revision};
  const audit=await b.review({...args,preflight:true},owner);
  assert.equal(audit.ready,false);
  assert.equal(audit.issues.some(i=>i.offset===0),false);
  for(const [offset,check] of [[1,'negation'],[1,'numbers'],[2,'verify_on_frame'],[3,'terminology'],[5,'russian'],[5,'dense_text']])
    assert.ok(audit.issues.some(x=>x.offset===offset && x.checks.includes(check)),check);
  await assert.rejects(b.confirm(args,owner),{code:'subtitle_quality_review_required'});
  const visual=page.cues[2];
  const changes=['Не масштабируй в 0,5 раза.','Выбери Limited Dissolve.','Импортируй карты','нормалей.','Оставь подпись.']
    .map((text,i)=>({kind:'update',cueId:page.cues[i+1].cueId,text}));
  const edited=await b.edit({...args,changes},owner);
  const current={...ref,expectedRevision:edited.files[0].reviewRevision};
  await b.review(current,owner);
  const check={...current,preflight:true};
  const result=await b.review(check,owner);
  assert.equal(result.issueCount,1);
  const evidence={id:result.issues[0].id,cueId:visual.cueId,quote:'Limited Dissolve',reason:'В меню выделен пункт Limited Dissolve.'};
  const resolve=decision=>b.review({...check,decisions:[decision]},owner);
  await assert.rejects(resolve({...evidence,reason:'ок'}),/reason/i);
  await assert.rejects(resolve({...evidence,cueId:source[0].cueId,quote:'Выбери'}),/cue/i);
  await assert.rejects(resolve(evidence),/frame/i);
  await b.review({...current,frameCueId:visual.cueId},owner);
  assert.equal((await resolve(evidence)).ready,true);
  assert.equal((await b.confirm(current,owner)).files[0].quality.editorial,1);
});

test('a frame requires the same owner, cue, checked file and current revision, no automatic edits', async t => {
  const calls = [];
  const f = await fixture(t,{sourceCues:[{...source[0],text:'Grab an end\ngun.'},{...source[1],text:'Set Ctrl+J and 2.5 mm.'}],
    async verifySource(){calls.push('verify');},
    async readFrame(path,ms,signal,crop){calls.push([path,ms,crop]);return 'fixture-image';}});
  const b = f.create();
  const {workflowId,files:[{draftId}]}=await b.start(request('cpu'),owner);
  const ref={workflowId,draftId,offset:0};
  const {pageToken}=await b.read(ref,owner);
  await b.submit({...ref,pageToken,translations:[{number:1,text:'Выбери Ngon.'},
    {number:2,text:'Получится очень differently, 3 мм.'}]},owner);
  const page=await b.review(ref,owner);
  assert.ok(page.cues[0].checks.includes('verify_on_frame'));
  for (const check of ['mixed_english','numbers','shortcut']) assert.ok(page.cues[1].checks.includes(check));
  const args={...ref,expectedRevision:page.revision,frameCueId:source[0].cueId};
  await assert.rejects(b.review(args,another),/not available/);
  await assert.rejects(b.review({...args,expectedRevision:'0'.repeat(64)},owner),/revision/);
  await assert.rejects(b.review({...args,offset:1},owner),/page/);
  assert.equal(calls.length,0);
  const frame=await b.review(args,owner);
  assert.equal(frame.frame.png,'fixture-image');
  assert.deepEqual(calls,['verify',[request('cpu').mediaPaths[0],500,undefined]]);
  const frameCrop = {x:7,y:3,width:15,height:6};
  await b.review({...args,frameCrop},owner);
  assert.deepEqual(calls.at(-1),[request('cpu').mediaPaths[0],500,frameCrop]);
  await assert.rejects(b.review({...ref,frameCrop},owner),/frameCueId/);
  assert.deepEqual(page,await b.review(ref,owner));
});

test('foreign text blocks publication until the exact cue is fixed and its current revision reread', async t => {
  const f = await fixture(t);
  const bridge = f.create();
  const { workflowId, files: [{ draftId }] } = await bridge.start(request('cpu'), owner);
  const draft = { workflowId, draftId };
  const ref = { ...draft, offset: 0 };
  const { pageToken } = await bridge.read(ref, owner);
  const submitted = await bridge.submit({ ...ref, pageToken, translations: [
    { number: 1, text: 'Мы можем 我们可以 продолжить.' }, { number: 2, text: 'Откройте Bone Collections.' },
  ] }, owner);
  const cueId = source[0].cueId;
  const [submittedFile] = submitted.files;
  const first = await bridge.review(ref, owner);
  assert.equal(first.revision, submittedFile.reviewRevision);
  const bad = { cueId, number: 1, offset: 0, start: 0, end: 1000, issue: 'unexplained_cjk' };
  assert.deepEqual(first.languageIssues, [bad]);
  function expectIssue(issue) {
    return error => error.code === 'subtitle_language_review_required' &&
      error.details.issues.some(finding => finding.cueId === cueId && finding.issue === issue);
  }
  const approve = expectedRevision => f.create().confirm({ ...draft, expectedRevision }, owner);
  await assert.rejects(approve(first.revision), expectIssue('unexplained_cjk'));
  await assert.rejects(bridge.edit({ ...draft, expectedRevision: first.revision,
    changes: [{ kind: 'remove', cueId }],
  }, owner), expectIssue('unexplained_cjk'));
  const edited = await bridge.edit({ ...draft, expectedRevision: first.revision,
    changes: [{ kind: 'update', cueId, text: 'Мы можем продолжить.' }],
  }, owner);
  let editedRevision = edited.files[0].reviewRevision;
  await assert.rejects(approve(editedRevision), expectIssue('readback_required'));
  await bridge.review({ ...draft, offset: 1 }, owner);
  await assert.rejects(approve(editedRevision), expectIssue('readback_required'));
  const clean = await f.create().review(ref, owner);
  assert.equal(clean.languageIssues, undefined);
  assert.deepEqual(clean.recheckedCueIds, [cueId]);
  await assert.rejects(bridge.edit({ ...draft, expectedRevision: editedRevision,
    changes: [{ kind: 'remove', cueId }],
  }, owner), expectIssue('readback_required'));
  assert.deepEqual(clean.cues.map(({ cueId, start, end }) => [cueId, start, end]), [
    [cueId, 0, 1000], [source[1].cueId, 1000, 2000],
  ]);
  const held = await f.create().hold({ ...draft, reason: 'Повторная сверка' }, owner);
  editedRevision = held.files[0].reviewRevision;
  await assert.rejects(approve(editedRevision), expectIssue('readback_required'));
  await f.create().review(ref, owner);
  assert.deepEqual(f.calls, ['cpu']);
  const done = await approve(editedRevision);
  assert.equal(done.files[0].status, 'completed');
  assert.deepEqual(f.calls, ['cpu', ['publish reviewed', [
    { cueId, start: 0, end: 1000, text: 'Мы можем продолжить.' },
    { cueId: source[1].cueId, start: 1000, end: 2000, text: 'Откройте Bone Collections.' },
  ]]]);
  assert.deepEqual(await approve(editedRevision), done);
});

test('a later SHA-bound correction can remove a repaired cue from a completed revision', async t => {
  const f = await fixture(t, {
    async readProbe() { return {speech:false,wordTiming:'empty',sha256:'d'.repeat(64)}; },
    async publishReviewed({ cues, expectedPath, previousSha256 }) {
      return { path: expectedPath, sha256: (previousSha256 ? 'c' : 'b').repeat(64), cueCount: cues.length,
        ...(previousSha256 ? { previousSha256 } : {}) };
    },
  });
  const bridge = f.create();
  const { workflowId, files: [{ draftId }] } = await bridge.start(request('cpu'), owner);
  const draft = { workflowId, draftId };
  const ref = { ...draft, offset: 0 };
  const { pageToken } = await bridge.read(ref, owner);
  const submitted = await bridge.submit({ ...ref, pageToken, translations: [
    { number: 1, text: 'Первый 我们可以' }, { number: 2, text: 'Второй' },
  ] }, owner);
  const cueId = source[0].cueId;
  const repaired = await bridge.edit({ ...draft, expectedRevision: submitted.files[0].reviewRevision,
    changes: [{ kind: 'update', cueId, text: 'Первый' }],
  }, owner);
  await bridge.review(ref, owner);
  const expectedRevision = repaired.files[0].reviewRevision;
  const published = await bridge.confirm({ ...draft, expectedRevision }, owner);
  const expectedOutputSha256 = published.files[0].output.sha256;
  const removal = { ...draft, expectedRevision, expectedOutputSha256, changes: [{ kind: 'remove', cueId }] };
  await assert.rejects(f.create().edit({ ...removal, expectedOutputSha256: 'f'.repeat(64) }, owner), /SHA-256/);
  const correction = await f.create().edit(removal, owner);
  assert.equal(correction.files[0].status, 'awaitingReview');
  await bridge.review(ref, owner);
  const check={...ref,expectedRevision:correction.files[0].reviewRevision,preflight:true};
  const pending=await bridge.review(check,owner);
  assert.equal(pending.issues[0].kind,'removedSource');
  await bridge.review({...check,decisions:[{id:pending.issues[0].id,noSpeech:true,
    receiptId:'958addec-19f6-4c34-91fd-f2485078a1ed'}]},owner);
  const removed = await f.create().correct({ ...draft, expectedOutputSha256,
    expectedRevision: correction.files[0].reviewRevision,
  }, owner);
  assert.equal(removed.files[0].output.previousSha256, expectedOutputSha256);
  assert.equal(removed.files[0].output.cueCount, 1);
});

test('language check preserves an exact CJK source token and blocks fragments, variants and bidi controls', async t => {
  const sourceCues = [
    { ...source[0], text: 'Use Adobe and 東京メニュー.' },
    { ...source[1], text: 'Keep 東京メニュー \u202e in the note.' },
    { ...source[1], cueId: 'd41fc354-14cb-4852-9ae9-1697317d9ac2', text: 'Read 葛\u{e0100}.' },
  ];
  const f = await fixture(t, { sourceCues });
  const bridge = f.create();
  const { workflowId, files: [{ draftId }] } = await bridge.start(request('cpu'), owner);
  const draft = { workflowId, draftId };
  const ref = { ...draft, offset: 0 };
  const { pageToken } = await bridge.read(ref, owner);
  await bridge.submit({ ...ref, pageToken, translations: [
    { number: 1, text: 'Откройте Adobe и 東京メニュー.' }, { number: 2, text: 'Проверьте 東京 \u202e.' },
    { number: 3, text: 'Прочитайте 葛\u{e0101}.' },
  ] }, owner);
  const viewed = await bridge.review(ref, owner);
  assert.deepEqual(viewed.languageIssues.map(({ cueId, issue }) => [cueId, issue]), [
    [source[1].cueId, 'unexplained_cjk'], [source[1].cueId, 'bidi_control'],
    [sourceCues[2].cueId, 'unexplained_cjk'],
  ]);
  await assert.rejects(bridge.confirm({ ...draft, expectedRevision: viewed.revision }, owner),
    { code: 'subtitle_language_review_required' });
  assert.deepEqual(f.calls, ['cpu']);
});

test('status after a restart does not start publication from an older approval containing an insertion', async t => {
  const f = await fixture(t);
  const bridge = f.create();
  const { workflowId, files: [{ draftId }] } = await bridge.start(request('gpu'), owner);
  const ref = { workflowId, draftId, offset: 0 };
  const { pageToken } = await bridge.read(ref, owner);
  await bridge.submit({ ...ref, pageToken, translations: [
    { number: 1, text: 'Первый 한국어' }, { number: 2, text: 'Второй' },
  ] }, owner);
  await f.store.withLock(workflowId, async ({ read, write }) => {
    const workflow = await read();
    const [file] = workflow.files;
    file.status = 'publishing';
    file.review.approvedRevision = file.review.revision;
    file.review.requestId = '1ed69644-bf29-4ce9-9ca4-29e6c08c20fe';
    await write(workflow);
  });
  const afterRestart = await f.create().status({ workflowId }, owner);
  assert.equal(afterRestart.files[0].status, 'needsReview');
  assert.equal(afterRestart.files[0].error.code, 'subtitle_language_review_required');
  assert.equal(afterRestart.files[0].output, undefined);
  assert.deepEqual(f.calls, ['gpu']);
});

test('a language issue in a correction leaves the published receipt until the fixed cue is reread', async t => {
  const f = await fixture(t, {
    async publishReviewed({ cues, expectedPath, previousSha256 }) {
      f.calls.push(cues.map(cue => cue.text));
      return { path: expectedPath, sha256: (previousSha256 ? 'c' : 'b').repeat(64), cueCount: cues.length,
        ...(previousSha256 ? { previousSha256 } : {}) };
    },
  });
  const bridge = f.create();
  const { workflowId, files: [{ draftId }] } = await bridge.start(request('cpu'), owner);
  const draft = { workflowId, draftId };
  const ref = { ...draft, offset: 0 };
  const { pageToken } = await bridge.read(ref, owner);
  const accepted = await bridge.submit({ ...ref, pageToken, translations: [
    { number: 1, text: 'Первый' }, { number: 2, text: 'Второй' },
  ] }, owner);
  const expectedRevision = accepted.files[0].reviewRevision;
  await bridge.review(ref, owner);
  const published = await bridge.confirm({ ...draft, expectedRevision }, owner);
  const previous = published.files[0].output;
  const cueId = source[0].cueId;
  const edit = (revision, text) => f.create().edit({
    ...draft, expectedRevision: revision, expectedOutputSha256: previous.sha256,
    changes: [{ kind: 'update', cueId, text }],
  }, owner);
  const correct = revision => f.create().correct({
    ...draft, expectedRevision: revision, expectedOutputSha256: previous.sha256,
  }, owner);
  const dirty = (await edit(expectedRevision, 'Первая правка \u2066')).files[0].reviewRevision;
  await assert.rejects(correct(dirty), { code: 'subtitle_language_review_required' });
  assert.deepEqual((await f.create().status({ workflowId }, owner)).files[0].output, previous);
  const clean = (await edit(dirty, 'Первая правка')).files[0].reviewRevision;
  await assert.rejects(correct(clean), error => error.details?.issues[0]?.issue === 'readback_required');
  assert.deepEqual(f.calls, ['cpu', ['Первый', 'Второй']]);
  assert.deepEqual((await f.create().review(ref, owner)).recheckedCueIds, [cueId]);
  assert.equal((await correct(clean)).files[0].output.sha256, 'c'.repeat(64));
  assert.deepEqual(f.calls, ['cpu', ['Первый', 'Второй'], ['Первая правка', 'Второй']]);
});

test('a recovered GPU workflow keeps ready pages usable and singles out the sources that need another run', async t => {
  let calls = 0;
  const f = await fixture(t, { routes: { gpu: { async recognize(workflow) {
    calls++;
    if (calls === 1) throw Object.assign(Error('The broker result was not available'), { code: 'gpu_settlement_unconfirmed' });
    if (calls === 2) return { pending: true, error: { code: 'gpu_settlement_pending', message: 'Still working' } };
    return { files: [
      { mediaPath: workflow.files[0].mediaPath, draft: {
        mediaPath: workflow.files[0].mediaPath, targetLanguage: 'ru',
        jobId: '03818416-0834-4d06-9db7-6aad30f9ecfc',
        documentId: '22d381db-167b-413f-b1d7-4db9836dce20', revision: 'a'.repeat(64),
        totalCount: source.length, sourceCues: source,
      } },
      { mediaPath: workflow.files[1].mediaPath, error: {
        code: 'gpu_recognition_not_completed', message: 'Run this source separately', retryable: true,
      } },
    ] };
  } } } });
  const mediaPaths = ['S:/course/lesson.mp4', 'S:/course/next.mp4'];
  const blocked = await f.create().start({ ...request('gpu'), mediaPaths }, owner);
  assert.equal(blocked.status, 'blocked');
  const waiting = await f.create().status({ workflowId: blocked.workflowId }, owner);
  assert.equal(waiting.status, 'recognizing');
  const ready = await f.create().status({ workflowId: waiting.workflowId }, owner);
  assert.equal(ready.status, 'awaitingTranslation');
  assert.equal(ready.error, undefined);
  assert.equal(ready.files[0].status, 'awaitingTranslation');
  assert.equal(ready.files[1].status, 'needsReview');
  assert.equal(ready.files[1].error.retryable, true);
  assert.equal(ready.files[1].draftId, undefined);
  const page = await f.create().read({ workflowId: ready.workflowId, draftId: ready.files[0].draftId, offset: 0 }, owner);
  assert.equal(page.cues.length, 2);
  assert.equal((await f.store.read(ready.workflowId)).status, 'awaitingTranslation');
  assert.deepEqual(await f.create().status({ workflowId: ready.workflowId }, owner), ready);
  assert.equal(calls, 3);
});

test('start rejects drive-relative and malformed media before contacting a route', async t => {
  const f = await fixture(t);
  const paths = process.platform === 'win32'
    ? ['/course/lesson.mp4', '\\course\\lesson.mp4', 'S:course/lesson.mp4',
      '//server/share/lesson.mp4', 'S:/course/lesson.mp4:stream', 'S:/course/lesson*.mp4',
      'S:/course/\tlesson.mp4']
    : ['course/lesson.mp4', '//server/share/lesson.mp4', '/course/\tlesson.mp4'];
  for (const mediaPath of paths) {
    await assert.rejects(f.create().start({ ...request('cpu'), mediaPaths: [mediaPath] }, owner),
      /local absolute media paths/, mediaPath);
  }
  assert.deepEqual(f.calls, []);
});

test('the last numbered page persists for review, and only the explicit reviewed revision publishes', async t => {
  const f = await fixture(t);
  const { workflowId, files: [{ draftId }] } = await f.create().start(request('cpu'), owner);
  const ref = { workflowId, draftId, offset: 0 };
  const page = await f.create().read(ref, owner);
  assert.deepEqual(page.cues.map(cue => cue.number), [1, 2]);
  assert.equal(JSON.stringify(page).includes(source[0].cueId), false);
  const submit = { ...ref, pageToken: page.pageToken, translations: [
    { number: 1, text: 'Первый' }, { number: 2, text: 'Второй' },
  ] };
  const waiting = await f.create().submit(submit, owner);
  assert.equal(waiting.status, 'awaitingReview');
  assert.equal(waiting.files[0].output, undefined);
  assert.deepEqual(f.calls, ['cpu']);
  const review = await f.create().review(ref, owner);
  assert.deepEqual(review.cues.map(cue => cue.cueId), source.map(cue => cue.cueId));
  assert.deepEqual(await f.create().submit(submit, owner), waiting);
  await assert.rejects(f.create().confirm({ workflowId, draftId, expectedRevision: 'f'.repeat(64) }, owner), /revision/);
  const approval = { workflowId, draftId, expectedRevision: review.revision };
  await assert.rejects(f.create().confirm(approval, another), /not available/);
  const done = await f.create().confirm(approval, owner);
  assert.equal(done.status, 'completed');
  assert.equal(done.purpose, 'final');
  assert.equal(done.files[0].output.path, 'S:/course/lesson.ru.srt');
  assert.deepEqual(await f.create().submit(submit, owner), done);
  assert.deepEqual(await f.create().confirm(approval, owner), done);
  await assert.rejects(f.create().submit({ ...submit, translations: [
    { number: 1, text: 'Другой' }, submit.translations[1],
  ] }, owner), /accepted translation/);
  assert.deepEqual(f.calls, ['cpu', ['publish reviewed', review.cues.map(({ cueId, start, end, text }) => (
    { cueId, start, end, text }
  ))]]);
});

test('a copy under the configured test root can only produce a test receipt beside the copy', async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'llplayer-bridge-media-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const root = await realpath(temporary);
  const testRoot = join(root, 'test-media');
  await mkdir(testRoot);
  const original = join(root, 'lesson.mp4');
  const copy = join(testRoot, 'lesson.mp4');
  await writeFile(original, 'original');
  await writeFile(copy, 'copy');
  const f = await fixture(t, createMediaAccess({ roots: [root], testRoots: [testRoot],
    ffprobe: 'ffprobe', defaultSourceLanguage: 'en',
    async runProbe() { return { stdout: '{"streams":[{"index":0}]}' }; },
  }));
  const start = (mediaPath, purpose) => f.create().start({
    compute: 'cpu', mediaPaths: [mediaPath], targetLanguage: 'ru', purpose,
  }, owner);

  assert.equal((await start(copy)).files[0].error?.code, 'media_purpose_mismatch');
  assert.equal((await start(original, 'test')).files[0].error?.code, 'media_purpose_mismatch');
  assert.deepEqual(f.calls, []);

  const { workflowId, files: [{ draftId }], purpose } = await start(copy, 'test');
  assert.equal(purpose, 'test');
  const ref = { workflowId, draftId, offset: 0 };
  const { pageToken } = await f.create().read(ref, owner);
  const waiting = await f.create().submit({ ...ref, pageToken, translations: [
    { number: 1, text: 'Первый' }, { number: 2, text: 'Второй' },
  ] }, owner);
  await f.create().review(ref, owner);
  const done = await f.create().confirm({ workflowId, draftId, expectedRevision: waiting.files[0].reviewRevision }, owner);
  assert.equal(done.status, 'completed');
  assert.equal(done.purpose, 'test');
  assert.equal(done.files[0].output.path, join(testRoot, 'lesson.ru.srt'));
  assert.deepEqual(await f.create().status({ workflowId }, owner), done);
  const found = await f.create().status({ action: 'find', mediaPath: copy }, another);
  assert.equal(found.purpose, 'test');
  await writeFile(copy, 'replacement');
  await assert.rejects(f.create().status({ action: 'resume', workflowId, expectedVersion: found.version }, another), /SHA-256/);
  assert.equal((await f.store.read(workflowId)).sessionId, owner.sessionID);
});

test('final publication blocks a receipt beside a different input', async t => {
  const f = await fixture(t, {
    async publishReviewed({ cues }) {
      return { path: 'S:/test/lesson.ru.srt', sha256: 'b'.repeat(64), cueCount: cues.length };
    },
  });
  const { workflowId, files: [{ draftId }] } = await f.create().start(request('cpu'), owner);
  const ref = { workflowId, draftId, offset: 0 };
  const { pageToken } = await f.create().read(ref, owner);
  const waiting = await f.create().submit({ ...ref, pageToken, translations: [
    { number: 1, text: 'Первый' }, { number: 2, text: 'Второй' },
  ] }, owner);
  await f.create().review(ref, owner);
  const result = await f.create().confirm({ workflowId, draftId, expectedRevision: waiting.files[0].reviewRevision }, owner);
  assert.equal(result.status, 'blocked');
  assert.equal(result.files[0].output, undefined);
});

test('status rechecks the exact published SRT without changing an invalid output or its receipt', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'llplayer-bridge-output-status-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mediaPath = join(root, 'lesson.mp4');
  await writeFile(mediaPath, 'separate test media');
  const f = await fixture(t, { publishReviewed: publishReviewedSrt, finishReviewed: finishReviewedSrt,
    verifyPublished: undefined });
  const bridge = f.create();
  const { workflowId, files: [{ draftId }] } = await bridge.start({
    ...request('cpu'), mediaPaths: [mediaPath],
  }, owner);
  const ref = { workflowId, draftId };
  const { submit } = await bridge.read({ ...ref, offset: 0 }, owner);
  submit.translations.forEach(cue => { cue.text = 'Перевод ' + cue.number; });
  const translated = await bridge.submit(submit, owner);
  const approval = { ...ref, expectedRevision: translated.files[0].reviewRevision };
  await bridge.review({ ...ref, offset: 0 },owner);
  const completed = await bridge.confirm(approval, owner);
  const output = completed.files[0].output.path;
  const stored = await f.store.read(workflowId);
  const retained = output + '.retained';
  await rename(output, retained);
  const restarted = f.create();

  async function expectBlocked(read = () => restarted.status({ workflowId }, owner)) {
    const result = await read();
    assert.equal(result.status, 'blocked');
    assert.equal(result.files[0].error.code, 'subtitle_output_unverified');
    assert.equal(result.files[0].output, undefined);
    assert.deepEqual(await f.store.read(workflowId), stored);
  }
  await expectBlocked();
  await expectBlocked(() => restarted.start({ ...request('cpu'), mediaPaths: [mediaPath] }, owner));
  await expectBlocked(() => restarted.confirm(approval, owner));
  await expectBlocked(() => restarted.submit(submit, owner));
  await mkdir(output);
  await expectBlocked();
  await rmdir(output);
  await writeFile(output, 'Different subtitle bytes');
  await expectBlocked();
  assert.equal(await readFile(output, 'utf8'), 'Different subtitle bytes');
  await rm(output);
  await rename(retained, output);
  assert.deepEqual(await restarted.status({ workflowId }, owner), completed);

  const expectedOutputSha256 = completed.files[0].output.sha256;
  const revised = await restarted.edit({ ...approval, expectedOutputSha256,
    changes: [{ kind: 'update', cueId: source[0].cueId, text: 'Уточнение' }],
  }, owner);
  const correction = { ...ref, expectedRevision: revised.files[0].reviewRevision, expectedOutputSha256 };
  await restarted.review({ ...ref, offset: 0 }, owner);
  const corrected = await restarted.correct(correction, owner);
  assert.equal(corrected.status, 'completed');
  await rename(output, retained);
  const savedCorrection = await f.store.read(workflowId);
  const repeated = await restarted.correct(correction, owner);
  assert.equal(repeated.status, 'blocked');
  assert.equal(repeated.files[0].error.code, 'subtitle_output_unverified');
  assert.deepEqual(await f.store.read(workflowId), savedCorrection);
  await rename(retained, output);
  assert.deepEqual(await restarted.correct(correction, owner), corrected);

  await f.store.withLock(workflowId, async ({ read, write }) => {
    const workflow = await read();
    workflow.files[0].output.cueCount++;
    await write(workflow);
  });
  const mismatched = await restarted.status({ workflowId }, owner);
  assert.equal(mismatched.files[0].error.code, 'subtitle_output_unverified');
  assert.equal((await f.store.read(workflowId)).files[0].output.cueCount, completed.files[0].output.cueCount + 1);
});

test('a saved GPU review uses the local writer after the dedicated host is gone', async t => {
  for (const { previousStatus, existingOutput } of [
    { previousStatus: 'awaitingReview' },
    { previousStatus: 'blocked' },
    { previousStatus: 'blocked', existingOutput: 'Existing subtitles' },
  ]) {
    await t.test(existingOutput ? 'protects an existing SRT' : previousStatus, async t => {
      const root = await realpath(await mkdtemp(join(tmpdir(), 'llplayer-bridge-restart-')));
      t.after(() => rm(root, { recursive: true, force: true }));
      const mediaPath = join(root, 'lesson.mp4');
      const expectedPath = join(root, 'lesson.ru.srt');
      await writeFile(mediaPath, 'separate test media');
      const clientCalls = [];
      const f = await fixture(t, {
        ...createMediaAccess({ roots: [root], testRoots: [root], ffprobe: 'ffprobe', defaultSourceLanguage: 'en',
          async runProbe() { return { stdout: '{"streams":[{"index":0}]}' }; },
        }),
        clientFor(compute) {
          clientCalls.push(compute);
          throw Error('The dedicated ControlHost identity changed');
        },
        publishReviewed: publishReviewedSrt,
        finishReviewed: finishReviewedSrt,
      });
      const beforeRestart = f.create();
      const { workflowId, files: [{ draftId }] } = await beforeRestart.start({
        compute: 'gpu', targetLanguage: 'ru', purpose: 'test', mediaPaths: [mediaPath],
      }, owner);
      const ref = { workflowId, draftId, offset: 0 };
      const { pageToken } = await beforeRestart.read(ref, owner);
      const translated = await beforeRestart.submit({ ...ref, pageToken,
        translations: [{ number: 1, text: 'Первый' }, { number: 2, text: 'Второй' }],
      }, owner);
      const edited = await beforeRestart.edit({ workflowId, draftId, expectedRevision: translated.files[0].reviewRevision,
        changes: [{ kind: 'update', cueId: source[0].cueId, text: 'После вычитки' }],
      }, owner);
      const approval = { workflowId, draftId, expectedRevision: edited.files[0].reviewRevision };
      await beforeRestart.review(ref, owner);
      if (previousStatus === 'blocked') {
        await f.store.withLock(workflowId, async ({ read, write }) => {
          const workflow = await read();
          delete workflow.detectAsrOmissions;
          const [file] = workflow.files;
          file.status = previousStatus;
          file.error = { code: 'publication_blocked', message: 'The dedicated ControlHost identity changed' };
          file.review.approvedRevision = approval.expectedRevision;
          file.review.requestId = '1ed69644-bf29-4ce9-9ca4-29e6c08c20fe';
          await write(workflow);
        });
      }

      const restarted = f.create();
      await assert.rejects(readFile(expectedPath), { code: 'ENOENT' });
      assert.equal((await restarted.status({ workflowId }, owner)).files[0].status, previousStatus);
      if (existingOutput) await writeFile(expectedPath, existingOutput);
      const done = await restarted.confirm(approval, owner);
      assert.equal(done.purpose, 'test');
      if (existingOutput) {
        assert.equal(done.files[0].status, 'blocked');
        assert.match(done.files[0].error.message, /already exists/);
        assert.equal(await readFile(expectedPath, 'utf8'), existingOutput);
      } else {
        assert.equal(done.files[0].status, 'completed');
        assert.equal(done.files[0].output.cueCount, 2);
        assert.equal(await readFile(expectedPath, 'utf8'),
          '\ufeff1\r\n00:00:00,000 --> 00:00:01,000\r\nПосле вычитки\r\n\r\n' +
          '2\r\n00:00:01,000 --> 00:00:02,000\r\nВторой\r\n');
        assert.deepEqual(await f.create().confirm(approval, owner), done);
      }
      assert.deepEqual(f.calls, ['gpu']);
      assert.deepEqual(clientCalls, []);
    });
  }
});

test('a saved reviewed native export resumes its original checkpoint', async t => {
  for (const exportJobId of [null, '287df47b-3717-4ef8-b2f8-4800df52acba']) {
    await t.test(exportJobId ? 'acknowledged export job' : 'lost export acknowledgement', async t => {
      const f = await fixture(t, {
        clientFor(compute, options) {
          assert.equal(compute, 'gpu');
          assert.equal(options.exportJobId, exportJobId);
          return { compute };
        },
        async publish({ checkpoint, expectedPath, cues }) {
          assert.deepEqual(checkpoint.state, { exportStarted: true, exportJobId });
          assert.equal(cues.length, 2);
          return { verified: { path: expectedPath, sha256: 'b'.repeat(64), cueCount: cues.length } };
        },
      });
      const bridge = f.create();
      const { workflowId, files: [{ draftId }] } = await bridge.start(request('gpu'), owner);
      const ref = { workflowId, draftId, offset: 0 };
      const { pageToken } = await bridge.read(ref, owner);
      await bridge.submit({ ...ref, pageToken,
        translations: [{ number: 1, text: 'Первый' }, { number: 2, text: 'Второй' }],
      }, owner);
      await f.store.withLock(workflowId, async ({ read, write }) => {
        const workflow = await read();
        const [file] = workflow.files;
        file.review.approvedRevision = file.review.revision;
        file.review.requestId = '1ed69644-bf29-4ce9-9ca4-29e6c08c20fe';
        file.status = 'publishing';
        file.publication = { exportStarted: true, exportJobId };
        await write(workflow);
      });
      const { version } = await f.create().status({ action: 'find', workflowId }, another);
      const resumed = await f.create().status({ action: 'resume', workflowId, expectedVersion: version }, another);
      assert.equal(resumed.files[0].exportStarted, true);
      await assert.rejects(f.create().status({ workflowId }, owner), /not available/);
      assert.equal((await f.create().status({ workflowId }, another)).files[0].status, 'completed');
      assert.deepEqual(f.calls, ['gpu']);
    });
  }
});

test('review retimes and inserts cues, then an explicit correction links exact previous and current output', async t => {
  const f = await fixture(t, {
    async publishReviewed({ cues, expectedPath, previousSha256 }) {
      return { path: expectedPath, sha256: (previousSha256 ? 'c' : 'b').repeat(64), cueCount: cues.length,
        ...(previousSha256 ? { previousSha256 } : {}) };
    },
  });
  const { workflowId, files: [{ draftId }] } = await f.create().start(request('cpu'), owner);
  const ref = { workflowId, draftId, offset: 0 };
  const page = await f.create().read(ref, owner);
  const accepted = await f.create().submit({ ...ref, pageToken: page.pageToken, translations: [
    { number: 1, text: 'Первый' }, { number: 2, text: 'Второй' },
  ] }, owner);
  const expectedRevision = accepted.files[0].reviewRevision;
  const edited = await f.create().edit({ workflowId, draftId, expectedRevision, changes: [
    { kind: 'update', cueId: source[0].cueId, end: 500, text: 'Правка' },
    { kind: 'insert', afterCueId: source[0].cueId, start: 500, end: 900, text: 'Новая реплика' },
  ] }, owner);
  const locked = await f.create().review(ref, owner);
  assert.deepEqual(locked.cues.map(({ start, end, text }) => [start, end, text]), [
    [0, 500, 'Правка'], [500, 900, 'Новая реплика'], [1000, 2000, 'Второй'],
  ]);
  await assert.rejects(f.create().confirm({ workflowId, draftId, expectedRevision }, owner), /revision/);
  const approved = { workflowId, draftId, expectedRevision: edited.files[0].reviewRevision };
  const done = await f.create().confirm(approved, owner);
  assert.equal(done.files[0].output.cueCount, 3);
  const change = { ...approved, changes: [{ kind: 'remove', cueId: locked.cues[1].cueId }] };
  await assert.rejects(f.create().edit(change, owner), /SHA-256/);
  const expectedOutputSha256 = done.files[0].output.sha256;
  const pending = await f.create().edit({ ...change, expectedOutputSha256 }, owner);
  assert.equal(pending.status, 'awaitingReview');
  const correction = { ...approved, expectedRevision: pending.files[0].reviewRevision, expectedOutputSha256 };
  await assert.rejects(f.create().confirm({ ...correction, expectedOutputSha256: undefined }, owner), /correction action/);
  await assert.rejects(f.create().confirm(correction, owner), /correction action/);
  await assert.rejects(f.create().correct({ ...correction, expectedOutputSha256: 'f'.repeat(64) }, owner), /SHA-256/);
  assert.equal((await f.create().status({ workflowId }, owner)).files[0].output.sha256, expectedOutputSha256);
  await f.create().review(ref, owner);
  const corrected = await f.create().correct(correction, owner);
  assert.equal(corrected.files[0].output.previousSha256, expectedOutputSha256);
  assert.equal(corrected.files[0].output.sha256, 'c'.repeat(64));
  assert.equal(corrected.files[0].output.cueCount, 2);
  assert.deepEqual(await f.create().correct(correction, owner), corrected);
  assert.deepEqual(f.calls, ['cpu']);
});

test('confirmed deletion of every suspect cue yields no SRT', async t => {
  const f = await fixture(t,{async readProbe() { return {speech:false,wordTiming:'empty',sha256:'d'.repeat(64)}; }});
  const { workflowId, files: [{ draftId }] } = await f.create().start(request('cpu'), owner);
  const ref = { workflowId, draftId, offset: 0 };
  const { pageToken } = await f.create().read(ref, owner);
  const translated = await f.create().submit({ ...ref, pageToken, translations: [
    { number: 1, text: 'Первый' }, { number: 2, text: 'Второй' },
  ] }, owner);
  const edited = await f.create().edit({ workflowId, draftId, expectedRevision: translated.files[0].reviewRevision,
    changes: source.map(cue => ({ kind: 'remove', cueId: cue.cueId })) }, owner);
  const check={...ref,expectedRevision:edited.files[0].reviewRevision,preflight:true};
  const pending=await f.create().review(check,owner);
  assert.equal(pending.issueCount,2);
  await f.create().review({...check,decisions:pending.issues.map(({id})=>({id,noSpeech:true,
    receiptId:'958addec-19f6-4c34-91fd-f2485078a1ed'}))},owner);
  const outcome = await f.create().confirm({ workflowId, draftId, expectedRevision: edited.files[0].reviewRevision }, owner);
  assert.equal(outcome.files[0].status, 'noSpeech');
  assert.equal(outcome.files[0].output, undefined);
  const { version } = await f.create().status({workflowId,action:'find'},another);
  const redo = await f.create().status({workflowId,draftId,action:'redo',expectedVersion:version},another);
  assert.equal(redo.status,'awaitingTranslation');
  assert.notEqual(redo.files[0].draftId,draftId);
  assert.equal((await f.store.read(workflowId)).files[0].history[0].status,'noSpeech');
  assert.deepEqual(f.calls, ['cpu']);
});

test('an explicit hold invalidates an earlier approval and the publisher uses the new reviewed text', async t => {
  const f = await fixture(t);
  const bridge = f.create();
  const { workflowId, files: [{ draftId }] } = await bridge.start(request('cpu'), owner);
  const target = { workflowId, draftId };
  const page = await bridge.read({ ...target, offset: 0 }, owner);
  const pending = await bridge.submit({ ...target, offset: 0, pageToken: page.pageToken,
    translations: [{ number: 1, text: 'Первый' }, { number: 2, text: 'Второй' }] }, owner);
  const held = await bridge.hold({ ...target, reason: 'Нужно сверить термин' }, owner);
  assert.equal(held.status, 'needsReview');
  await assert.rejects(bridge.confirm({ ...target, expectedRevision: pending.files[0].reviewRevision }, owner), /revision/);
  assert.deepEqual(f.calls, ['cpu']);
  const revised = await bridge.edit({ ...target, expectedRevision: held.files[0].reviewRevision,
    changes: [{ kind: 'update', cueId: source[1].cueId, text: 'Исправленный термин' }] }, owner);
  await bridge.review({ ...target, offset: 0 }, owner);
  const done = await bridge.confirm({ ...target, expectedRevision: revised.files[0].reviewRevision }, owner);
  assert.equal(done.status, 'completed');
  assert.deepEqual(f.calls[1], ['publish reviewed', [
    { cueId: source[0].cueId, start: 0, end: 1000, text: 'Первый' },
    { cueId: source[1].cueId, start: 1000, end: 2000, text: 'Исправленный термин' },
  ]]);
});

test('legacy publishing continues the saved path and the completed output gets a stable view-only review revision', async t => {
  const f = await fixture(t);
  const bridge = f.create();
  const { workflowId, files: [{ draftId }] } = await bridge.start(request('cpu'), owner);
  const ref = { workflowId, draftId, offset: 0 };
  const page = await bridge.read(ref, owner);
  await bridge.submit({ ...ref, pageToken: page.pageToken,
    translations: [{ number: 1, text: 'Первый' }, { number: 2, text: 'Второй' }] }, owner);
  await f.store.withLock(workflowId, async ({ read, write }) => {
    const workflow = await read();
    delete workflow.files[0].review;
    workflow.files[0].status = 'publishing';
    await write(workflow);
  });
  const completed = await f.create().status({ workflowId }, owner);
  assert.equal(completed.status, 'completed');
  assert.equal(f.calls.length, 2);
  assert.equal(completed.files[0].reviewRevision, undefined);
  const review = await bridge.review(ref, owner);
  assert.deepEqual(await f.create().review(ref, owner), review);
  assert.equal(review.displayedOutputSha256, completed.files[0].output.sha256);
  assert.equal((await f.store.read(workflowId)).files[0].review, undefined);
});

test('a legacy partial workflow preserves its saved page size, token, offset and accepted text through new review', async t => {
  const time = seconds => `00:00:${String(seconds).padStart(2, '0')}.000`;
  const sourceCues = Array.from({ length: 18 }, (_, index) => ({
    cueId: `d41fc354-14cb-4852-9ae9-1697317d9a${index.toString(16).padStart(2, '0')}`,
    start: time(index), end: time(index + 1), text: `Source ${index + 1}`,
  }));
  const f = await fixture(t, { sourceCues });
  const bridge = f.create();
  const { workflowId, files: [{ draftId }] } = await bridge.start(request('cpu'), owner);
  const ref = { workflowId, draftId, offset: 0 };
  const first = await bridge.read(ref, owner);
  assert.equal(first.nextOffset, 16);
  await bridge.submit({ ...ref, pageToken: first.pageToken,
    translations: first.cues.map(cue => ({ number: cue.number, text: `Перевод ${cue.number}` })) }, owner);
  const old = await f.store.withLock(workflowId, async ({ read, write }) => {
    const workflow = await read();
    delete workflow.detectAsrOmissions;
    const [file] = workflow.files;
    delete file.detectAsrOmissions;
    await write(workflow);
    return { workflow, file };
  });
  const last = createTranslationPage({ workflowId, draftJobId: old.file.draft.jobId,
    documentId: old.file.draft.documentId, revision: old.file.draft.revision, tokenKey: old.workflow.tokenKey,
    offset: old.file.nextOffset, pageSize: old.file.pageSize, cues: sourceCues });
  const tail = await f.create().read({ ...ref, offset: old.file.nextOffset }, owner);
  assert.equal(tail.pageToken, last.view.pageToken);
  assert.equal(tail.nextOffset, null);
  assert.deepEqual(tail.cues.map(cue => cue.number), [17, 18]);
  const outcome = await f.create().submit({ ...ref, offset: old.file.nextOffset, pageToken: last.view.pageToken,
    translations: [{ number: 17, text: 'Семнадцать' }, { number: 18, text: 'Восемнадцать' }] }, owner);
  assert.equal(outcome.status, 'awaitingReview');
  const [saved] = (await f.store.read(workflowId)).files;
  assert.equal(saved.pageSize, old.file.pageSize);
  assert.deepEqual(saved.accepted[0], old.file.accepted[0]);
  assert.equal(saved.nextOffset, null);
  assert.deepEqual(f.calls, ['cpu']);
});

test('a resumed child reads the durable cursor after a lost first submit response', async t => {
  const time = seconds => `00:00:${String(seconds).padStart(2, '0')}.000`;
  const sourceCues = Array.from({ length: 18 }, (_, index) => ({
    cueId: `d41fc354-14cb-4852-9ae9-1697317d9a${index.toString(16).padStart(2, '0')}`,
    start: time(index), end: time(index + 1), text: `Source ${index + 1}`,
  }));
  const f = await fixture(t, { sourceCues });
  const bridge = f.create();
  const { workflowId, files: [{ draftId, mediaPath }] } = await bridge.start(request('gpu'), owner);
  const ref = { workflowId, draftId };
  const { submit } = await bridge.read({ ...ref, offset: 0 }, owner);
  submit.translations.forEach(cue => { cue.text = 'Перевод ' + cue.number; });
  await bridge.submit(submit, owner);

  const resumed = f.create();
  const status = await resumed.status({ workflowId }, owner);
  assert.equal(status.files[0].mediaPath, mediaPath);
  assert.equal(status.files[0].draftId, draftId);
  assert.equal(status.files[0].nextOffset, 16);
  await assert.rejects(resumed.status({ workflowId }, another), /not available/);
  const after = await f.store.read(workflowId);
  assert.deepEqual(await resumed.submit(submit, owner), status);
  submit.translations[0].text = 'Непринятый текст';
  await assert.rejects(resumed.submit(submit, owner), /accepted translation/);
  assert.deepEqual(await f.store.read(workflowId), after);
  const tail = await resumed.read({ ...ref, offset: status.files[0].nextOffset }, owner);
  assert.deepEqual(tail.cues.map(cue => cue.number), [17, 18]);
  assert.deepEqual(f.calls, ['gpu']);
});

test('submission and edit reject oversized UTF-8 or escaped cue text before writing or advancing', async t => {
  const f = await fixture(t);
  const bridge = f.create();
  const { workflowId, files: [{ draftId }] } = await bridge.start(request('cpu'), owner);
  const ref = { workflowId, draftId, offset: 0 };
  const { pageToken } = await bridge.read(ref, owner);
  const translations = [{ number: 1, text: '汉'.repeat(3700) }, { number: 2, text: 'Второй' }];
  const original = await f.store.read(workflowId);
  await assert.rejects(bridge.submit({ ...ref, pageToken, translations }, owner), /byte limit/);
  assert.deepEqual(await f.store.read(workflowId), original);
  translations[0].text = 'Первый';
  const pending = await bridge.submit({ ...ref, pageToken, translations }, owner);
  const stored = await f.store.read(workflowId);
  const text = 'Строка' + '\n'.repeat(6000);
  await assert.rejects(bridge.edit({ workflowId, draftId, expectedRevision: pending.files[0].reviewRevision,
    changes: [{ kind: 'update', cueId: source[0].cueId, text }] }, owner), /byte limit/);
  assert.deepEqual(await f.store.read(workflowId), stored);
});

test('oversized historical translations remain fully readable across bounded review continuations', async t => {
  const f = await fixture(t);
  const bridge = f.create();
  const { workflowId, files: [{ draftId }] } = await bridge.start(request('cpu'), owner);
  const ref = { workflowId, draftId, offset: 0 };
  const { pageToken } = await bridge.read(ref, owner);
  const translations = [{ number: 1, text: 'Первый' }, { number: 2, text: 'Второй' }];
  const prepared = await bridge.submit({ ...ref, pageToken, translations }, owner);
  await bridge.review(ref, owner);
  await bridge.confirm({ workflowId, draftId, expectedRevision: prepared.files[0].reviewRevision }, owner);
  translations[0].text = '🙂\t'.repeat(3200);
  await f.store.withLock(workflowId, async ({ read, write }) => {
    const workflow = await read();
    delete workflow.files[0].review;
    workflow.files[0].accepted[0].cues[0].text = translations[0].text;
    await write(workflow);
  });
  const chunks = [];
  let next = ref;
  while (next.offset === 0) {
    const page = await bridge.review(next, owner);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 12_000);
    assert.equal(page.cues.length, 1);
    assert.equal(page.cues[0].cueId, source[0].cueId);
    chunks.push(page.cues[0].text);
    assert.ok(chunks.length < 10);
    next = { ...ref, offset: page.nextOffset, textOffset: page.nextTextOffset };
  }
  assert.ok(chunks.length > 1);
  assert.equal(chunks.join(''), translations[0].text);
  assert.equal((await bridge.review(next, owner)).cues[0].text, 'Второй');
  assert.equal((await bridge.submit({ ...ref, pageToken, translations }, owner)).status, 'completed');
});

test('the same workflow serializes across stores while an unavailable GPU never falls through to CPU', async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = await fixture(t, { routes: { gpu: { async recognize() {
    entered.resolve();
    await release.promise;
    return { blocked: true, error: { code: 'gpu_unavailable', message: 'GPU is busy' } };
  } } } });
  const first = f.create().start(request('gpu'), owner);
  await entered.promise;
  try {
    assert.equal((await f.create().start(request('gpu'), owner)).status, 'busy');
  } finally {
    release.resolve();
    await first;
  }
  const blocked = await first;
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.files[0].status, 'blocked');
  assert.deepEqual(f.calls, []);
});

test('canonical media claims survive an ambiguous admission without reserving unrelated files in another batch', async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const lesson = 'S:/course/lesson.mp4';
  const next = 'S:/course/next.mp4';
  const calls = [];
  const f = await fixture(t, {
    async inspectMedia(mediaPath) {
      return { mediaPath: mediaPath.replace('alias.mp4', 'lesson.mp4'), sourceRevision: 'e'.repeat(64) };
    },
    routes: { gpu: { async recognize(workflow, save) {
      calls.push(workflow.files.map(file => file.mediaPath));
      if (calls.length === 1) {
        await save({ admitted: 'original' });
        entered.resolve();
        await release.promise;
        throw Object.assign(Error('Original admission uncertain'), { code: 'admission_unconfirmed' });
      }
      if (workflow.sessionId === owner.sessionID) {
        assert.deepEqual(workflow.routeState, { admitted: 'original' });
      }
      return { files: workflow.files.map(({ mediaPath }) => ({ mediaPath,
        error: { code: 'no_text_cues', message: 'No recognized cues' } })) };
    } } },
  });
  const first = f.create().start(request('gpu'), owner);
  await entered.promise;
  try {
    const overlap = await f.create().start({ ...request('gpu'), mediaPaths: ['S:/course/alias.mp4', next] }, another);
    assert.equal(overlap.error?.code, 'media_workflow_active');
    assert.deepEqual(calls, [[lesson]]);
  } finally {
    release.resolve();
    await first;
  }
  const original = await first;
  assert.equal(original.error.code, 'admission_unconfirmed');
  const separate = await f.create().start({ ...request('gpu'), mediaPaths: [next] }, another);
  assert.equal(separate.files[0].error.code, 'no_text_cues');
  const blocked = await f.create().start({ ...request('gpu'), mediaPaths: [lesson] }, another);
  assert.equal(blocked.error?.code, 'media_workflow_active');
  const settled = await f.create().status({ workflowId: original.workflowId }, owner);
  assert.equal(settled.files[0].error.code, 'no_text_cues');
  const retry = await f.create().status({ workflowId: blocked.workflowId }, another);
  assert.equal(retry.error.code, 'media_workflow_active');
  assert.deepEqual(calls, [[lesson], [next], [lesson]]);
});

test('pre-upgrade drafts remain inspectable and only settled files can be reclaimed', async t => {
  const f = await fixture(t);
  const workflowId = 'c0d89309-7cac-4e8d-aec8-24e7e5ea465b';
  const draftId = '7ee351af-1263-4adf-8494-4d19d238d7b4';
  const [mediaPath] = request('cpu').mediaPaths;
  const completedPath = 'S:/course/next.mp4';
  await f.store.withLock(workflowId, ({ write }) => write({
    workflowId, sessionId: owner.sessionID, compute: 'cpu', targetLanguage: 'ru',
    recognized: true, status: 'awaitingTranslation', tokenKey: 'b'.repeat(64), files: [{
      mediaPath, sourceRevision: 'e'.repeat(64), draftId, status: 'awaitingTranslation', nextOffset: 0, accepted: [],
      draft: { mediaPath, targetLanguage: 'ru', jobId: '03818416-0834-4d06-9db7-6aad30f9ecfc',
        documentId: '22d381db-167b-413f-b1d7-4db9836dce20', revision: 'a'.repeat(64),
        totalCount: source.length, sourceCues: source },
    }, {
      mediaPath: completedPath, sourceRevision: 'e'.repeat(64), status: 'completed',
      output: { path: 'S:/course/next.ru.srt', sha256: 'a'.repeat(64), cueCount: 2 },
    }],
  }));
  const competing = await f.create().start(request('gpu'), another);
  assert.equal(competing.error?.code, 'media_workflow_active');
  assert.equal((await f.create().status({ action: 'find', mediaPath }, another)).workflowId, workflowId);
  assert.deepEqual(f.calls, []);
  const bridge = f.create();
  const legacy = await bridge.status({ workflowId }, owner);
  assert.equal(legacy.files[0].draftId, draftId);
  assert.equal(legacy.files[1].status, 'completed');
  const separate = await bridge.start({ ...request('gpu'), mediaPaths: [completedPath] }, another);
  assert.equal(separate.files[0].status, 'awaitingTranslation');
  assert.deepEqual((await bridge.status({ workflowId }, owner)).files[1], legacy.files[1]);
  const ref = { workflowId, draftId };
  const page = await bridge.read({ ...ref, offset: 0 }, owner);
  const translated = await bridge.submit({ ...ref, ...page.submit,
    translations: page.submit.translations.map(cue => ({ ...cue, text: 'Текст ' + cue.number })),
  }, owner);
  const edited = await bridge.edit({ ...ref, expectedRevision: translated.files[0].reviewRevision,
    changes: source.map(cue => ({ kind: 'remove', cueId: cue.cueId })) }, owner);
  const settled = await bridge.confirm({ ...ref, expectedRevision: edited.files[0].reviewRevision }, owner);
  assert.equal(settled.files[0].status, 'noSpeech');
  assert.equal((await f.create().status({ workflowId: competing.workflowId }, another)).error.code, 'media_workflow_active');
  assert.deepEqual(f.calls, ['gpu']);
});

test('only an explicitly started replacement can claim a source after its original GPU request was proved not sent', async t => {
  const calls = [];
  const f = await fixture(t, { routes: { gpu: { async recognize(workflow, save) {
    calls.push([workflow.sessionId, workflow.routeState ? 'status' : 'start']);
    if (!workflow.routeState) {
      await save({ phase: 'admission_pending' });
      return { pending: true };
    }
    return { files: [{ mediaPath: workflow.files[0].mediaPath,
      error: { code: 'gpu_submit_not_sent', message: 'Dispatch did not begin', retryable: true } }] };
  } } } });
  const input = request('gpu');
  const bridge = f.create();
  const original = await bridge.start(input, owner);
  assert.equal(original.status, 'recognizing');

  const fenced = await bridge.start(input, another);
  assert.equal(fenced.error.code, 'media_workflow_active');
  const proved = await bridge.status({ workflowId: original.workflowId }, owner);
  assert.equal(proved.files[0].status, 'needsReview');
  assert.equal(proved.files[0].error.code, 'gpu_submit_not_sent');
  assert.equal(proved.files[0].error.retryable, true);
  assert.equal(proved.files[0].draftId, undefined);
  const before = await f.store.read(original.workflowId);
  assert.deepEqual(await f.create().start(input, owner), proved);

  const replacement = { sessionID: 'ses_explicit_replacement' };
  assert.equal((await f.create().start(input, replacement)).status, 'recognizing');
  assert.equal((await f.create().status({ workflowId: fenced.workflowId }, another)).error.code, 'media_workflow_active');
  assert.deepEqual(calls, [[owner.sessionID, 'start'], [owner.sessionID, 'status'], [replacement.sessionID, 'start']]);
  assert.deepEqual(await f.store.read(original.workflowId), before);
});

test('reconnects an aborted single GPU admission under the same owner, never runs recognition twice', async t => {
  let runs = 0, reads = 0, ready = false;
  const [mediaPath] = request('gpu').mediaPaths;
  const f = await fixture(t, { routes: { gpu: {
    async recognize(workflow, save) {
      runs++;
      await save({ phase: 'admission_pending', sessionId: workflow.sessionId, batchId: workflow.workflowId });
      throw Error('The operation was aborted.');
    },
    async reconcile() {
      return { settlement: { files: [{ mediaPath, status: 'awaitingTranslation' }] },
        async readReady() {
          reads++;
          if (!ready) throw Error('not reachable');
          return { files: [{ mediaPath, draft: draftFor(mediaPath) }], restore: { verified: true } };
        } };
    },
  } } });
  const { workflowId, status } = await f.create().start(request('gpu'), owner);
  assert.equal(status, 'blocked');
  const original = await f.store.read(workflowId);
  await f.create().recoverClaims(workflowId);
  assert.deepEqual(await f.store.read(workflowId), original);
  ready = true;
  await f.create().recoverClaims(workflowId);
  const saved = await f.store.read(workflowId);
  assert.equal(saved.status, 'awaitingTranslation');
  assert.equal(saved.routeState.phase, 'settled');
  assert.equal(saved.sessionId, owner.sessionID);
  assert.equal(saved.files[0].nextOffset, 0);
  const ref = { workflowId, draftId: saved.files[0].draftId, offset: 0 };
  assert.equal((await f.create().read(ref, owner)).cues.length, 2);
  await assert.rejects(f.create().read(ref, another), /not available/);
  await f.create().recoverClaims(workflowId);
  assert.deepEqual(await f.store.read(workflowId), saved);
  assert.equal(runs, 1);
  assert.equal(reads, 2);
});

test('a terminal GPU batch releases a held media claim for a separate workflow', async t => {
  const [mediaPath] = request('gpu').mediaPaths;
  const holderId = 'c0d89309-7cac-4e8d-aec8-24e7e5ea465b';
  const claimKey = 'media-' + createHash('sha256')
    .update(process.platform === 'win32' ? normalize(mediaPath).toLowerCase() : normalize(mediaPath))
    .digest('hex').slice(0, 58);
  const reconciliations = [];
  let terminal = false;
  const f = await fixture(t, { routes: { gpu: {
    async recognize(workflow, save) {
      f.calls.push('recognize');
      await save({ phase: 'admission_pending', batchId: workflow.workflowId });
      return { pending: true };
    },
    async reconcile(workflow) {
      reconciliations.push([workflow.workflowId, workflow.routeState.sessionId]);
      return terminal ? { settlement: { files: [] } } : null;
    },
  } } });
  await f.store.withLock(holderId, ({ write }) => write({
    workflowId: holderId, sessionId: 'ses_gpu_holder', compute: 'gpu', targetLanguage: 'ru',
    recognized: false, status: 'recognizing', tokenKey: 'b'.repeat(64), mediaClaimVersion: 1,
    files: [{ mediaPath, sourceRevision: 'e'.repeat(64), streamIndex: 1, sourceLanguage: 'en', status: 'recognizing' }],
    routeState: { schema: 1, kind: 'gpu', phase: 'admission_pending', batchId: holderId,
      sessionId: 'ses_gpu_holder', provider: 'strata', model: 'qwen3.8-flash-next-unsloth-ud-q4_k_xl',
      binding: { instanceId: '22d381db-167b-413f-b1d7-4db9836dce20' }, plan: {}, planDigest: 'a'.repeat(64) },
  }));
  await f.store.withLock(claimKey, ({ write }) => write({ workflowId: holderId }));

  const blocked = await f.create().start(request('gpu'), { sessionID: 'ses_blocked_owner' });
  assert.equal(blocked.error?.code, 'media_workflow_active');
  assert.deepEqual(reconciliations, [[holderId, 'ses_gpu_holder']]);
  assert.equal((await f.store.withLock(claimKey, ({ read }) => read())).workflowId, holderId);

  terminal = true;
  const started = await f.create().start(request('gpu'), { sessionID: 'ses_replacement_owner' });
  assert.equal(started.status, 'recognizing');
  assert.deepEqual(reconciliations, [[holderId, 'ses_gpu_holder'], [holderId, 'ses_gpu_holder']]);
  const holder = await f.store.read(holderId);
  assert.equal(holder.recognized, true);
  assert.equal(holder.routeState.phase, 'settled');
  assert.deepEqual(holder.routeState.terminalFiles, []);
  assert.equal(holder.files[0].status, 'needsReview');
  assert.equal(holder.files[0].error.code, 'gpu_recognition_not_completed');
  assert.equal(holder.files[0].error.retryable, true);
  assert.equal((await f.store.withLock(claimKey, ({ read }) => read())).workflowId, started.workflowId);
  assert.deepEqual(f.calls, ['recognize']);
});

test('conflicting legacy owners can read their exact admitted CPU jobs without dispatching an unacknowledged job', async t => {
  const [mediaPath] = request('cpu').mediaPaths;
  const sourceRecord = { mediaPath, sourceRevision: 'e'.repeat(64) };
  const documentId = '22d381db-167b-413f-b1d7-4db9836dce20';
  const readbacks = [];
  const cpu = createCpuRoute({
    async connect() { return { identity: 'old-cpu', call() {} }; },
    createClient: () => ({
      async probe() { assert.fail('Recovery must not probe or prepare another job'); },
      async attachRecognition(entry) {
        assert.ok(entry.jobId, 'Recovery must not send an unacknowledged request');
        readbacks.push(entry.jobId);
        return { jobId: entry.jobId, status: 'awaitingTranslation', value: { documentId, revision: 'a'.repeat(64),
          totalCount: source.length, targetLanguage: 'ru' } };
      },
      async readDraft() {
        return { documentId, revision: 'a'.repeat(64), totalCount: source.length, targetLanguage: 'ru', cues: source };
      },
    }),
  });
  const f = await fixture(t, { routes: { cpu } });
  const bindings = [
    { workflowId: '4aba6c6e-ac5d-4c62-9aa3-2048c8c0b42b', jobId: '03818416-0834-4d06-9db7-6aad30f9ecfc', context: owner },
    { workflowId: 'b6bf0241-4c31-43c6-b926-529cab8cd861', jobId: '1a8da4cb-4558-4041-9ae4-2dbb08e0c5ad', context: another },
    { workflowId: 'd0ae2136-d7a1-4f4f-b1d6-99829a0bc168', jobId: null, context: { sessionID: 'ses_ambiguous' } },
  ];
  for (const { workflowId, context, jobId } of bindings) {
    await f.store.withLock(workflowId, ({ write }) => write({
      workflowId, sessionId: context.sessionID, compute: 'cpu', targetLanguage: 'ru', recognized: false,
      status: 'recognizing', tokenKey: 'b'.repeat(64), files: [{ ...sourceRecord, status: 'recognizing' }],
      routeState: { profileIdentity: 'old-cpu', entries: [{ source: sourceRecord, request: { body: 'saved' }, jobId, outcome: null }] },
    }));
  }
  const bridge = f.create();
  const ambiguous = bindings[2];
  assert.equal((await bridge.status({ workflowId: ambiguous.workflowId }, ambiguous.context)).error.code, 'media_workflow_active');
  assert.deepEqual(readbacks, []);
  for (const { workflowId, context, jobId } of bindings.slice(0, 2)) {
    const recovered = await bridge.status({ workflowId }, context);
    assert.equal(recovered.files[0].status, 'awaitingTranslation', JSON.stringify(recovered.error));
    assert.ok(recovered.files[0].draftId);
    assert.equal((await f.store.read(workflowId)).files[0].draft.jobId, jobId);
  }
  assert.deepEqual(readbacks, bindings.slice(0, 2).map(item => item.jobId));
  assert.equal((await bridge.status({ workflowId: ambiguous.workflowId }, ambiguous.context)).error.code, 'media_workflow_active');

  const mixed = { workflowId: '79f94983-6959-4043-a9bf-4603ccb177f7', sessionID: 'ses_mixed_legacy' };
  const mixedJob = 'ea75421c-ec6a-4fdc-849c-ffd39263219e';
  const next = { ...sourceRecord, mediaPath: 'S:/course/next.mp4' };
  await f.store.withLock(mixed.workflowId, ({ write }) => write({
    workflowId: mixed.workflowId, sessionId: mixed.sessionID, compute: 'cpu', targetLanguage: 'ru', recognized: false,
    status: 'recognizing', tokenKey: 'b'.repeat(64),
    files: [sourceRecord, next].map(file => ({ ...file, status: 'recognizing' })),
    routeState: { profileIdentity: 'old-cpu', entries: [
      { source: sourceRecord, request: { body: 'saved' }, jobId: mixedJob, outcome: null },
      { source: next, request: null, jobId: null, outcome: null },
    ] },
  }));
  const checked = await f.create().status({ workflowId: mixed.workflowId }, mixed);
  assert.equal(checked.error.code, 'media_workflow_active');
  const saved = await f.store.read(mixed.workflowId);
  assert.equal(saved.routeState.entries[0].outcome.draft.jobId, mixedJob);
  assert.equal(saved.routeState.entries[1].request, null);
  assert.deepEqual(readbacks, [...bindings.slice(0, 2).map(item => item.jobId), mixedJob]);
});

test('339: reboot requires explicit resume, preserving the original admission', async t => {
  const [mediaPath] = request('gpu').mediaPaths;
  const holderId = 'c0d89309-7cac-4e8d-aec8-24e7e5ea465b';
  const draftId = '7ee351af-1263-4adf-8494-4d19d238d7b4';
  const oldSession = 'ses_old_dead';
  const newSession = { sessionID: 'ses_new_owner' };
  const identity = { bootId: 'boot-current', processStartedAt: 4242, ownerPid: process.pid };
  const f = await fixture(t, { identity });
  const claimKey = claimKeyFor(mediaPath);
  const holderDraft = draftFor(mediaPath);
  await f.store.withLock(holderId, ({ write }) => write({
    workflowId: holderId, sessionId: oldSession, compute: 'gpu', targetLanguage: 'ru', purpose: 'final',
    detectAsrOmissions: true, recognized: true, status: 'awaitingTranslation', mediaClaimVersion: 1,
    tokenKey: 'b'.repeat(64), files: [{ mediaPath, sourceRevision: 'e'.repeat(64), streamIndex: 1,
      sourceLanguage: 'en', status: 'awaitingTranslation', draftId, nextOffset: 0, accepted: [], pageSize: 2,
      draft: holderDraft }],
    routeState: { schema: 1, kind: 'gpu', phase: 'settled', batchId: holderId, sessionId: oldSession },
  }));
  await f.store.withLock(claimKey, ({ write }) => write({ workflowId: holderId, owner: {
    bootId: 'boot-previous', processStartedAt: 1, ownerPid: 1234567, sessionId: oldSession,
    claimedAt: '2026-12-04T20:20:34.000Z' } }));

  const blocked = await f.create().start(request('gpu'), newSession);
  assert.equal(blocked.error.code, 'media_workflow_active');
  const found = await f.create().status({ action: 'find', workflowId: blocked.workflowId }, newSession);
  const adopted = await f.create().status({ action: 'resume', workflowId: holderId, expectedVersion: found.version }, newSession);
  assert.equal(adopted.workflowId, holderId);
  assert.equal(adopted.status, 'awaitingTranslation');
  assert.equal(adopted.files[0].draftId, draftId);
  assert.equal(adopted.files[0].cueCount, source.length);
  assert.deepEqual(f.calls, []);

  const holder = await f.store.read(holderId);
  assert.equal(holder.sessionId, newSession.sessionID);
  assert.equal(holder.adoptedFromSessionId, oldSession);
  assert.equal(holder.files[0].status, 'awaitingTranslation');
  assert.equal(holder.files[0].draftId, draftId);
  assert.deepEqual(holder.files[0].draft.revision, holderDraft.revision);
  assert.deepEqual(holder.files[0].draft.sourceCues, holderDraft.sourceCues);
  const claim = await f.store.withLock(claimKey, ({ read }) => read());
  assert.equal(claim.workflowId, holderId);
  assert.equal(claim.owner.sessionId, newSession.sessionID);
  assert.equal(claim.owner.bootId, identity.bootId);

  // The new session continues the preserved draft and a repeated start is idempotent.
  const ref = { workflowId: holderId, draftId, offset: 0 };
  const page = await f.create().read(ref, newSession);
  assert.equal(page.cues.length, source.length);
  const again = await f.create().start(request('gpu'), newSession);
  assert.equal(again.error.code, 'media_workflow_active');
  assert.deepEqual(f.calls, []);

  await f.store.withLock(claimKey, ({ write }) => write({ ...claim, owner: { ...claim.owner, bootId: 'previous' } }));
  const next = { sessionID: 'ses_third' };
  const third = await f.create().status({ action: 'resume', workflowId: holderId, expectedVersion: adopted.version }, next);
  assert.equal(third.files[0].draftId, draftId);
  const transferred = await f.store.read(holderId);
  assert.equal(transferred.sessionId, next.sessionID);
  assert.equal(transferred.adoptedFromSessionId, oldSession);
  assert.deepEqual(transferred.routeState, holder.routeState);
  await assert.rejects(f.create().read(ref, newSession), /not available/);
  assert.deepEqual(f.calls, []);
});

test('a stale claim recognizing a terminal GPU batch is reconciled and released', async t => {
  const [mediaPath] = request('gpu').mediaPaths;
  const holderId = 'c0d89309-7cac-4e8d-aec8-24e7e5ea465b';
  const oldSession = 'ses_old_dead';
  const identity = { bootId: 'boot-current', processStartedAt: 4242, ownerPid: process.pid };
  let terminal = false;
  const f = await fixture(t, { identity, routes: { gpu: {
    async recognize(workflow, save) {
      f.calls.push('recognize');
      await save({ phase: 'admission_pending', batchId: workflow.workflowId });
      return { pending: true };
    },
    async reconcile() { return terminal ? { settlement: { files: [] } } : null; },
  } } });
  const claimKey = claimKeyFor(mediaPath);
  await f.store.withLock(holderId, ({ write }) => write({
    workflowId: holderId, sessionId: oldSession, compute: 'gpu', targetLanguage: 'ru',
    recognized: false, status: 'recognizing', tokenKey: 'b'.repeat(64), mediaClaimVersion: 1,
    files: [{ mediaPath, sourceRevision: 'e'.repeat(64), streamIndex: 1, sourceLanguage: 'en', status: 'recognizing' }],
    routeState: { schema: 1, kind: 'gpu', phase: 'admission_pending', batchId: holderId, sessionId: oldSession,
      provider: 'strata', model: 'qwen3.8-flash-next-unsloth-ud-q4_k_xl',
      binding: { instanceId: '22d381db-167b-413f-b1d7-4db9836dce20' }, plan: {}, planDigest: 'a'.repeat(64) },
  }));
  await f.store.withLock(claimKey, ({ write }) => write({ workflowId: holderId, owner: {
    bootId: 'boot-previous', processStartedAt: 1, ownerPid: 1234567, sessionId: oldSession,
    claimedAt: '2026-12-04T20:20:34.000Z' } }));

  const blocked = await f.create().start(request('gpu'), { sessionID: 'ses_replacement_owner' });
  assert.equal(blocked.error?.code, 'media_workflow_active');
  assert.equal((await f.store.withLock(claimKey, ({ read }) => read())).workflowId, holderId);

  terminal = true;
  assert.equal((await f.create().start(request('gpu'), { sessionID: 'ses_replacement_owner' })).error.code,'media_workflow_active');
  const started = await f.create().start(request('gpu'), { sessionID: 'ses_explicit_new' });
  assert.equal(started.status, 'recognizing');
  assert.equal((await f.store.withLock(claimKey, ({ read }) => read())).workflowId, started.workflowId);
  const holder = await f.store.read(holderId);
  assert.equal(holder.recognized, true);
  assert.equal(holder.routeState.phase, 'settled');
  assert.equal(holder.files[0].status, 'needsReview');
  assert.deepEqual(f.calls, ['recognize']);
});

test('a stale claim with an active GPU route keeps the source claimed', async t => {
  const [mediaPath] = request('gpu').mediaPaths;
  const holderId = 'c0d89309-7cac-4e8d-aec8-24e7e5ea465b';
  const oldSession = 'ses_old_dead';
  const identity = { bootId: 'boot-current', processStartedAt: 4242, ownerPid: process.pid };
  const f = await fixture(t, { identity, routes: { gpu: {
    async recognize() { throw Error('Recognition must not start while the batch is active'); },
    async reconcile() { return null; },
  } } });
  const claimKey = claimKeyFor(mediaPath);
  await f.store.withLock(holderId, ({ write }) => write({
    workflowId: holderId, sessionId: oldSession, compute: 'gpu', targetLanguage: 'ru',
    recognized: false, status: 'recognizing', tokenKey: 'b'.repeat(64), mediaClaimVersion: 1,
    files: [{ mediaPath, sourceRevision: 'e'.repeat(64), streamIndex: 1, sourceLanguage: 'en', status: 'recognizing' }],
    routeState: { schema: 1, kind: 'gpu', phase: 'admission_pending', batchId: holderId, sessionId: oldSession,
      provider: 'strata', model: 'qwen3.8-flash-next-unsloth-ud-q4_k_xl',
      binding: { instanceId: '22d381db-167b-413f-b1d7-4db9836dce20' }, plan: {}, planDigest: 'a'.repeat(64) },
  }));
  await f.store.withLock(claimKey, ({ write }) => write({ workflowId: holderId, owner: {
    bootId: 'boot-previous', processStartedAt: 1, ownerPid: 1234567, sessionId: oldSession,
    claimedAt: '2026-12-04T20:20:34.000Z' } }));

  const blocked = await f.create().start(request('gpu'), { sessionID: 'ses_replacement_owner' });
  assert.equal(blocked.error?.code, 'media_workflow_active');
  const claim = await f.store.withLock(claimKey, ({ read }) => read());
  assert.equal(claim.workflowId, holderId);
  assert.equal((await f.store.read(holderId)).sessionId, oldSession);
  assert.deepEqual(f.calls, []);
});

test('a stale admission with neither broker record nor batch journal releases the source and keeps its draft', async t => {
  const [mediaPath] = request('gpu').mediaPaths;
  const holderId = 'c0d89309-7cac-4e8d-aec8-24e7e5ea465b';
  const oldSession = 'ses_old_dead';
  const draftId = '7ee351af-1263-4adf-8494-4d19d238d7b4';
  const identity = { bootId: 'boot-current', processStartedAt: 4242, ownerPid: process.pid };
  let verdict = 'unconfirmed';
  const reconciliations = [];
  const f = await fixture(t, { identity, routes: { gpu: {
    async recognize(workflow, save) {
      f.calls.push('recognize');
      await save({ phase: 'admission_pending', batchId: workflow.workflowId });
      const [source] = workflow.files;
      return { files: [{ mediaPath: source.mediaPath, draft: draftFor(source.mediaPath) }] };
    },
    async reconcile(workflow) {
      reconciliations.push([workflow.workflowId, workflow.routeState.sessionId, workflow.files[0].status]);
      return verdict === 'unconfirmed' ? { unconfirmed: true } : null;
    },
  } } });
  const claimKey = claimKeyFor(mediaPath);
  const draft = draftFor(mediaPath);
  await f.store.withLock(holderId, ({ write }) => write({
    workflowId: holderId, sessionId: oldSession, compute: 'gpu', targetLanguage: 'ru',
    recognized: false, status: 'recognizing', tokenKey: 'b'.repeat(64), mediaClaimVersion: 1,
    files: [{ mediaPath, sourceRevision: 'e'.repeat(64), streamIndex: 1, sourceLanguage: 'en',
      status: 'recognizing', draftId, nextOffset: 0, accepted: [], pageSize: 2, draft }],
    routeState: { schema: 1, kind: 'gpu', phase: 'admission_pending', batchId: holderId, sessionId: oldSession,
      provider: 'strata', model: 'qwen3.8-flash-next-unsloth-ud-q4_k_xl',
      binding: { instanceId: '22d381db-167b-413f-b1d7-4db9836dce20' }, plan: {}, planDigest: 'a'.repeat(64) },
  }));
  await f.store.withLock(claimKey, ({ write }) => write({ workflowId: holderId, owner: {
    bootId: 'boot-previous', processStartedAt: 1, ownerPid: 1234567, sessionId: oldSession,
    claimedAt: '2026-12-04T20:20:34.000Z' } }));

  // A broker record or batch journal that still exists keeps the claim while work may exist.
  verdict = 'active';
  const blocked = await f.create().start(request('gpu'), { sessionID: 'ses_replacement_owner' });
  assert.equal(blocked.error?.code, 'media_workflow_active');
  assert.equal((await f.store.withLock(claimKey, ({ read }) => read())).workflowId, holderId);
  assert.equal((await f.store.read(holderId)).recognized, false);
  assert.deepEqual(f.calls, []);

  verdict = 'unconfirmed';
  assert.equal((await f.create().start(request('gpu'), { sessionID: 'ses_replacement_owner' })).error.code, 'media_workflow_active');
  const started = await f.create().start(request('gpu'), { sessionID: 'ses_new_attempt' });
  assert.notEqual(started.workflowId, holderId);
  assert.equal(started.files[0].status, 'awaitingTranslation');
  assert.deepEqual(f.calls, ['recognize']);
  const holder = await f.store.read(holderId);
  assert.equal(holder.recognized, true);
  assert.equal(holder.status, 'needsReview');
  assert.equal(holder.routeState.phase, 'settled');
  assert.equal(holder.files[0].status, 'needsReview');
  assert.equal(holder.files[0].error.code, 'gpu_admission_unconfirmed');
  assert.equal(holder.files[0].error.retryable, true);
  assert.equal(holder.files[0].draftId, draftId);
  assert.deepEqual(holder.files[0].draft.revision, draft.revision);
  assert.deepEqual(holder.files[0].draft.sourceCues, draft.sourceCues);
  assert.equal((await f.store.withLock(claimKey, ({ read }) => read())).workflowId, started.workflowId);
  assert.deepEqual(f.calls, ['recognize']);
  assert.ok(reconciliations.length >= 2);
  assert.ok(reconciliations.every(([id, session, status]) =>
    id === holderId && session === oldSession && status === 'recognizing'));
});

test('an admission pending with a batch journal or broker record keeps its source claimed', async t => {
  const [mediaPath] = request('gpu').mediaPaths;
  const holderId = 'c0d89309-7cac-4e8d-aec8-24e7e5ea465b';
  const oldSession = 'ses_old_dead';
  const identity = { bootId: 'boot-current', processStartedAt: 4242, ownerPid: process.pid };
  const f = await fixture(t, { identity, routes: { gpu: {
    async recognize() { throw Error('Recognition must not start while the batch may exist'); },
    async reconcile() { return null; },
  } } });
  const claimKey = claimKeyFor(mediaPath);
  await f.store.withLock(holderId, ({ write }) => write({
    workflowId: holderId, sessionId: oldSession, compute: 'gpu', targetLanguage: 'ru',
    recognized: false, status: 'recognizing', tokenKey: 'b'.repeat(64), mediaClaimVersion: 1,
    files: [{ mediaPath, sourceRevision: 'e'.repeat(64), streamIndex: 1, sourceLanguage: 'en', status: 'recognizing' }],
    routeState: { schema: 1, kind: 'gpu', phase: 'admission_pending', batchId: holderId, sessionId: oldSession,
      provider: 'strata', model: 'qwen3.8-flash-next-unsloth-ud-q4_k_xl',
      binding: { instanceId: '22d381db-167b-413f-b1d7-4db9836dce20' }, plan: {}, planDigest: 'a'.repeat(64) },
  }));
  await f.store.withLock(claimKey, ({ write }) => write({ workflowId: holderId, owner: {
    bootId: 'boot-previous', processStartedAt: 1, ownerPid: 1234567, sessionId: oldSession,
    claimedAt: '2026-12-04T20:20:34.000Z' } }));

  const blocked = await f.create().start(request('gpu'), { sessionID: 'ses_replacement_owner' });
  assert.equal(blocked.error?.code, 'media_workflow_active');
  assert.equal((await f.store.withLock(claimKey, ({ read }) => read())).workflowId, holderId);
  const holder = await f.store.read(holderId);
  assert.equal(holder.recognized, false);
  assert.equal(holder.files[0].status, 'recognizing');
  assert.equal(holder.files[0].error, undefined);
  assert.deepEqual(f.calls, []);
});

test('startup cleanup releases a stale unconfirmed admission but keeps its draft', async t => {
  const [mediaPath] = request('gpu').mediaPaths;
  const holderId = 'c0d89309-7cac-4e8d-aec8-24e7e5ea465b';
  const oldSession = 'ses_old_dead';
  const draftId = '7ee351af-1263-4adf-8494-4d19d238d7b4';
  const identity = { bootId: 'boot-current', processStartedAt: 4242, ownerPid: process.pid };
  const reconciliations = [];
  const f = await fixture(t, { identity, routes: { gpu: {
    async recognize() { throw Error('Recognition must not start during startup cleanup'); },
    async reconcile(workflow) { reconciliations.push(workflow.workflowId); return { unconfirmed: true }; },
  } } });
  const claimKey = claimKeyFor(mediaPath);
  const draft = draftFor(mediaPath);
  await f.store.withLock(holderId, ({ write }) => write({
    workflowId: holderId, sessionId: oldSession, compute: 'gpu', targetLanguage: 'ru',
    recognized: false, status: 'recognizing', tokenKey: 'b'.repeat(64), mediaClaimVersion: 1,
    files: [{ mediaPath, sourceRevision: 'e'.repeat(64), streamIndex: 1, sourceLanguage: 'en',
      status: 'recognizing', draftId, nextOffset: 0, accepted: [], pageSize: 2, draft }],
    routeState: { schema: 1, kind: 'gpu', phase: 'admission_pending', batchId: holderId, sessionId: oldSession,
      provider: 'strata', model: 'qwen3.8-flash-next-unsloth-ud-q4_k_xl',
      binding: { instanceId: '22d381db-167b-413f-b1d7-4db9836dce20' }, plan: {}, planDigest: 'a'.repeat(64) },
  }));
  await f.store.withLock(claimKey, ({ write }) => write({ workflowId: holderId, owner: {
    bootId: 'boot-previous', processStartedAt: 1, ownerPid: 1234567, sessionId: oldSession,
    claimedAt: '2026-12-04T20:20:34.000Z' } }));

  await f.create().recoverClaims();
  assert.equal(await f.store.withLock(claimKey, ({ read }) => read()), null);
  const holder = await f.store.read(holderId);
  assert.equal(holder.files[0].status, 'needsReview');
  assert.equal(holder.files[0].error.code, 'gpu_admission_unconfirmed');
  assert.equal(holder.files[0].draftId, draftId);
  assert.deepEqual(holder.files[0].draft.sourceCues, draft.sourceCues);
  assert.deepEqual(reconciliations, [holderId]);
  assert.deepEqual(f.calls, []);
});

test('339: live batch at offset 48, lost response, two claimants, pause and stale writes', async t => {
  const sourceCues = Array.from({ length: 50 }, (_, i) => ({ ...source[0],
    cueId: `d41fc354-14cb-4852-9ae9-${String(i).padStart(12, '0')}` }));
  let changed = false;
  const f = await fixture(t, { sourceCues, async verifySource() { if (changed) throw Error('source changed'); } });
  const [mediaPath] = request('gpu').mediaPaths;
  const { workflowId, files } = await f.create().start({ ...request('gpu'), mediaPaths: [mediaPath, 'S:/course/b.mp4'] }, owner);
  const ref = { workflowId, draftId: files[0].draftId };
  const find = () => f.create().status({ action: 'find', mediaPath }, another);
  const initial = await find();
  await f.store.withLock(workflowId, async () => {
    assert.equal((await find()).version, initial.version);
    assert.equal((await f.create().status({ workflowId, action:'resume', expectedVersion:initial.version }, another)).status, 'busy');
  });
  for (const offset of [0, 16, 32]) {
    const page = await f.create().read({ ...ref, offset }, owner);
    await f.create().submit({ ...ref, offset, pageToken: page.pageToken,
      translations: page.cues.map(({ number }) => ({ number, text: 'Текст' })) }, owner);
  }
  const found = await find();
  assert.equal(found.files[0].nextOffset, 48);
  assert.equal(found.files[0].lastAcceptedOffset, 32);
  const late = await f.create().read({ ...ref, offset: 48 }, owner);
  assert.equal(found.holder, owner.sessionID);
  assert.notEqual(initial.version, found.version);
  const resume = { workflowId, action: 'resume', expectedVersion: found.version };
  await assert.rejects(f.create().status({ ...resume, expectedVersion: initial.version }, another), /version/);
  changed = true;
  await assert.rejects(f.create().status(resume, another), /source changed/);
  changed = false;
  const racers = [another, { sessionID: 'ses_three' }];
  const results = await Promise.allSettled(racers.map(ctx => f.create().status(resume, ctx)));
  const winners = results.filter(r => r.value?.version);
  assert.equal(winners.length, 1);
  const winner = racers.find(c => c.sessionID === winners[0].value.holder);
  for (const file of files) assert.equal((await f.store.read(claimKeyFor(file.mediaPath))).owner.sessionId, winner.sessionID);
  await assert.rejects(f.create().submit({ ...ref, offset: 48 }, owner), /not available/);
  const paused = await f.create().status({ workflowId, action: 'pause', expectedVersion: winners[0].value.version }, winner);
  assert.equal((await find()).paused, true);
  await assert.rejects(f.create().read({ ...ref, offset: 48 }, winner), /paused/);
  await f.create().status({ ...resume, expectedVersion: paused.version }, owner);
  await assert.rejects(f.create().submit({ ...ref, offset: 48, pageToken: late.pageToken,
    translations: late.cues.map(({number}) => ({number, text: 'Поздно'})) }, owner), /token/i);
  assert.equal((await f.store.read(workflowId)).files[0].accepted.length, 3);
  assert.deepEqual(f.calls, ['gpu']);
});

test('339: crash before admission requires explicit resume, then polls the new owner only', async t => {
  let starts = 0;
  const f = await fixture(t, {routes:{gpu:{async recognize(workflow, save, ctx) {
    if (!workflow.routeState) {
      await ctx.verifyRequestedModel();
      starts++;
      await save({batchId:workflow.workflowId, sessionId:workflow.sessionId, phase:'admission_pending'});
    }
    return {pending:true};
  }}}});
  const { workflowId } = await f.create().start(request('gpu'), owner);
  await f.store.withLock(workflowId, async ({read,write}) => {
    const w = await read();
    await write({...w,status:'recognizing',error:undefined,routeState:null});
  });
  const ctx = {...another, async verifyRequestedModel() {}};
  const resume = async () => f.create().status({workflowId,action:'resume',
    expectedVersion:(await f.create().status({workflowId,action:'find'},ctx)).version},ctx);
  await f.create().recoverClaims();
  assert.equal((await resume()).status, 'recognizing');
  assert.equal((await f.store.read(workflowId)).routeState.sessionId, another.sessionID);
  assert.equal((await resume()).status, 'recognizing');
  assert.equal(starts,1);
});

test('339: reboot preserves refused admission for explicit resume under a new owner', async t => {
  let attempts=0;
  const f=await fixture(t,{routes:{gpu:{
    async reconcile(_,proof) { assert.equal(proof,true); return {unconfirmed:true}; },
    async recognize(w,save,ctx) {
      const state={batchId:w.workflowId,phase:'admission_pending',sessionId:w.sessionId};
      if (!w.routeState) {
        await save(state);
        await save({...state,startFailure:{code:'gpu_acquire_refused',leaseCreated:false,jobId:w.workflowId}});
        return {blocked:true};
      }
      if (ctx.retryAcquire) { attempts++; await save(state); }
      return {pending:true};
    },
  }}});
  const {workflowId}=await f.create().start(request('gpu'),owner);
  const key=claimKeyFor(request('gpu').mediaPaths[0]);
  await f.store.withLock(key,async ({read,write})=>{
    const claim=await read();
    claim.owner.bootId='previous';
    await write(claim);
  });
  await f.create().recoverClaims();
  assert.equal((await f.store.read(workflowId)).routeState.startFailure.leaseCreated,false);
  const {version}=await f.create().status({workflowId,action:'find'},another);
  await f.create().status({workflowId,action:'resume',expectedVersion:version},another);
  await f.create().status({workflowId},another);
  assert.equal(attempts,1);
  const current=await f.store.read(workflowId);
  assert.equal(current.routeState.sessionId,another.sessionID);
  assert.equal(current.adoptedFromSessionId,undefined);
});

test('339: transfer polls a pending admission, fences its delayed writer and rejects a foreign owner', async t => {
  let late, starts = 0;
  const f = await fixture(t, { routes: { gpu: { async recognize(workflow, save, context) {
    if (!workflow.routeState) {
      starts++;
      late = save;
      await save({ phase: 'admission_pending', batchId: workflow.workflowId, sessionId: owner.sessionID });
      return { pending: true };
    }
    assert.equal(context.reconcileOnly, true);
    assert.equal(workflow.routeState.sessionId, owner.sessionID);
    return { files: workflow.files.map(({mediaPath}) => ({mediaPath, draft: draftFor(mediaPath)})) };
  } } } });
  const { workflowId } = await f.create().start(request('gpu'), owner);
  const find = () => f.create().status({ action: 'find', workflowId }, another);
  const resumed = await f.create().status({ action: 'resume', workflowId, expectedVersion: (await find()).version }, another);
  assert.equal(resumed.status, 'awaitingTranslation');
  await assert.rejects(late({ phase: 'settled' }), /expired/);
  assert.equal((await find()).version, resumed.version);
  await f.store.withLock(workflowId, async ({read, write}) => {
    const saved = await read();
    saved.routeState.sessionId = 'ses_foreign';
    await write(saved);
  });
  await assert.rejects(f.create().status({ action: 'resume', workflowId, expectedVersion: (await find()).version }, owner), /another owner/);
  assert.equal(starts, 1);
});

test('339: review transfer, lost confirm and redo retain old SRT and require correction', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'llplayer-redo-')));
  t.after(() => rm(root, {recursive:true, force:true}));
  const mediaPath = join(root, 'lesson.mp4');
  await writeFile(mediaPath, 'fixture');
  let publishes = 0;
  const f = await fixture(t, { async publishReviewed(input) { publishes++; return publishReviewedSrt(input); },
    finishReviewed: finishReviewedSrt, verifyPublished: undefined });
  const { workflowId, files: [{ draftId }] } = await f.create().start({ ...request('cpu'), mediaPaths:[mediaPath] }, owner);
  const command = async (action, ctx, args = {}) => {
    const { version } = await f.create().status({ workflowId, action: 'find' }, ctx);
    return f.create().status({ workflowId, action, expectedVersion: version, ...args }, ctx);
  };
  async function translate(id, ctx) {
    const ref = { workflowId, draftId: id, offset: 0 };
    const { pageToken } = await f.create().read(ref, ctx);
    await f.create().submit({ ...ref, pageToken, translations: [{ number: 1, text: id === draftId ? 'Раз' : 'Один' }, { number: 2, text: 'Два' }] }, ctx);
    const { revision } = await f.create().review(ref, ctx);
    return { workflowId, draftId: id, expectedRevision: revision };
  }
  const approval = await translate(draftId, owner);
  const competitor = await f.create().start({...request('cpu'),mediaPaths:[mediaPath]}, another);
  assert.equal(competitor.error.code, 'media_workflow_active');
  await command('resume', another);
  await assert.rejects(f.create().confirm(approval, owner), /not available/);
  const back = await command('resume', owner);
  await assert.rejects(f.create().confirm(approval, owner), /revision/);
  const edit = { ...approval, expectedRevision:back.files[0].reviewRevision,
    changes:[{kind:'update',cueId:source[0].cueId,text:'Поздно'}] };
  await command('pause', owner);
  const current = await command('resume', owner);
  await assert.rejects(f.create().edit(edit, owner), /revision/);
  await assert.rejects(f.create().confirm({...approval,expectedRevision:edit.expectedRevision},owner), /revision/);
  await f.create().confirm({...approval,expectedRevision:current.files[0].reviewRevision},owner);
  await f.create().recoverClaims();
  assert.equal((await f.create().status({workflowId:competitor.workflowId},another)).error.code,'media_workflow_active');
  assert.equal((await f.create().start({...request('cpu'),mediaPaths:[mediaPath]},another)).error.code,'media_workflow_active');
  assert.equal((await f.create().status({workflowId:competitor.workflowId,action:'find'},another)).workflowId,workflowId);
  const done = await command('resume', another);
  assert.equal((await f.create().confirm({...approval,expectedRevision:done.files[0].reviewRevision},another)).status,'completed');
  const { path, sha256 } = done.files[0].output;
  const old = await readFile(path);
  const redo = await command('redo', another, { draftId });
  assert.deepEqual(redo.files[0].output, done.files[0].output);
  assert.equal((await f.store.read(workflowId)).files[0].history[0].draftId, draftId);
  assert.notEqual(redo.files[0].draftId, draftId);
  const next = await translate(redo.files[0].draftId, another);
  await assert.rejects(f.create().confirm(next, another), /correction/);
  await assert.rejects(f.create().correct({ ...next, expectedOutputSha256: '0'.repeat(64) }, another), /SHA-256/);
  assert.deepEqual(await readFile(path), old);
  assert.equal(publishes, 1);
  const corrected = await f.create().correct({ ...next, expectedOutputSha256: sha256 }, another);
  assert.equal(corrected.files[0].output.previousSha256, sha256);
  assert.notDeepEqual(await readFile(path), old);
  assert.equal(publishes, 2);
  assert.deepEqual(f.calls, ['cpu']);
});

test('a live owner session keeps the media conflict instead of adopting its draft', async t => {
  const [mediaPath] = request('gpu').mediaPaths;
  const holderId = 'c0d89309-7cac-4e8d-aec8-24e7e5ea465b';
  const liveSession = 'ses_live_owner';
  const identity = { bootId: 'boot-current', processStartedAt: 4242, ownerPid: process.pid };
  const f = await fixture(t, { identity });
  const claimKey = claimKeyFor(mediaPath);
  const draftId = '7ee351af-1263-4adf-8494-4d19d238d7b4';
  await f.store.withLock(holderId, ({ write }) => write({
    workflowId: holderId, sessionId: liveSession, compute: 'gpu', targetLanguage: 'ru', purpose: 'final',
    recognized: true, status: 'awaitingTranslation', mediaClaimVersion: 1, tokenKey: 'b'.repeat(64),
    files: [{ mediaPath, sourceRevision: 'e'.repeat(64), streamIndex: 1, sourceLanguage: 'en',
      status: 'awaitingTranslation', draftId, nextOffset: 0, accepted: [], pageSize: 2,
      draft: draftFor(mediaPath) }],
    routeState: { schema: 1, kind: 'gpu', phase: 'settled', batchId: holderId, sessionId: liveSession },
  }));
  await f.store.withLock(claimKey, ({ write }) => write({ workflowId: holderId, owner: {
    bootId: identity.bootId, processStartedAt: identity.processStartedAt, ownerPid: identity.ownerPid,
    sessionId: liveSession, claimedAt: new Date().toISOString() } }));

  const blocked = await f.create().start(request('gpu'), { sessionID: 'ses_other_owner' });
  assert.equal(blocked.error?.code, 'media_workflow_active');
  assert.equal((await f.store.read(holderId)).sessionId, liveSession);
  assert.equal((await f.store.withLock(claimKey, ({ read }) => read())).workflowId, holderId);
  assert.deepEqual(f.calls, []);
});

test('startup cleanup releases stale settled claims but keeps a draft-bearing workflow', async t => {
  const [mediaPath] = request('gpu').mediaPaths;
  const legacyPath = 'S:/course/next.mp4';
  const identity = { bootId: 'boot-current', processStartedAt: 4242, ownerPid: process.pid };
  const f = await fixture(t, { identity });
  const settledId = 'c0d89309-7cac-4e8d-aec8-24e7e5ea465b';
  const draftId = '7ee351af-1263-4adf-8494-4d19d238d7b4';
  const draftHolderId = 'c1d89309-7cac-4e8d-aec8-24e7e5ea465b';
  const staleOwner = { bootId: 'boot-previous', processStartedAt: 1, ownerPid: 7654321,
    sessionId: 'ses_old_dead', claimedAt: '2026-12-04T20:20:34.000Z' };
  await f.store.withLock(settledId, ({ write }) => write({
    workflowId: settledId, sessionId: 'ses_old_dead', compute: 'gpu', targetLanguage: 'ru',
    recognized: true, status: 'needsReview', tokenKey: 'b'.repeat(64), mediaClaimVersion: 1,
    files: [{ mediaPath, sourceRevision: 'e'.repeat(64), status: 'needsReview',
      error: { code: 'gpu_recognition_not_completed', message: 'retry' } }],
  }));
  await f.store.withLock(draftHolderId, ({ write }) => write({
    workflowId: draftHolderId, sessionId: 'ses_old_dead', compute: 'gpu', targetLanguage: 'ru',
    recognized: true, status: 'awaitingTranslation', tokenKey: 'b'.repeat(64), mediaClaimVersion: 1,
    files: [{ mediaPath: legacyPath, sourceRevision: 'e'.repeat(64), streamIndex: 1, sourceLanguage: 'en',
      status: 'awaitingTranslation', draftId, nextOffset: 0, accepted: [], pageSize: 2,
      draft: draftFor(legacyPath) }],
  }));
  const settledKey = claimKeyFor(mediaPath);
  const draftKey = claimKeyFor(legacyPath);
  await f.store.withLock(settledKey, ({ write }) => write({ workflowId: settledId, owner: staleOwner }));
  await f.store.withLock(draftKey, ({ write }) => write({ workflowId: draftHolderId, owner: staleOwner }));

  await f.create().recoverClaims();
  assert.equal(await f.store.withLock(settledKey, ({ read }) => read()), null);
  assert.equal((await f.store.withLock(draftKey, ({ read }) => read())).workflowId, draftHolderId);
  assert.equal((await f.store.read(draftHolderId)).files[0].draftId, draftId);
  assert.deepEqual(f.calls, []);
});

test('verbose source gets a stable smaller page below the tool output budget', async t => {
  const sourceCues = Array.from({ length: 8 }, (_, index) => ({ ...source[0],
    cueId: 'd41fc354-14cb-4852-9ae9-1697317d9ac' + index, text: 'подробный текст '.repeat(115),
  }));
  const f = await fixture(t, { sourceCues });
  const { workflowId, files: [{ draftId }] } = await f.create().start(request('cpu'), owner);
  const args = { workflowId, draftId, offset: 0 };
  const page = await f.create().read(args, owner);
  assert.ok(page.nextOffset > 0 && page.nextOffset < sourceCues.length);
  assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 12_000);
  assert.deepEqual(await f.create().read(args, owner), page);
});

test('a course glossary beside the media corrects the ASR source, blocks a forbidden term and requires the agreed renderings', async t => {
  const glossary = { asr: [{ from: 'cursor to select it', to: 'Cursor to Selected' }], terms: [
    { en: 'mech', ru: ['\\bмех'], wrong: ['\\bмеч'] },
    { en: 'damped track|dumped track', as: 'Damped Track' },
    { wrong: ['в секунду'], note: 'in a second → сейчас, через секунду' } ] };
  const { b, f, page, ref, sourceCues, expectedRevision } = await glossaryReview(t, glossary, [
    ['Rig the mech now.', 'Риггить этого меча сейчас.'],
    ['Press shift S, cursor to select it.', 'Нажми Shift S, курсор к выделению.'],
    ['Add a dumped track.', 'Добавь демпферную дорожку.'],
    ['Fix it in a second.', 'Исправим это в секунду.'],
    ['Move the mech arm.', 'Передвинь руку робота.'],
  ]);
  assert.equal(page.cues[1].text, 'Press shift S, Cursor to Selected.');
  const args = { ...ref, expectedRevision };
  const first = await b.review(args, owner);
  assert.deepEqual(first.cues[2].terms, ['damped track: оставить «Damped Track»']);
  const audit = await b.review({ ...args, preflight: true }, owner);
  assert.deepEqual(audit.issues.map(({ issue, offset, checks, wrong }) => [issue, offset, checks, wrong]), [
    ['term_wrong', 0, ['term_wrong'], 'меч'], ['editorial_check', 2, ['terminology'], undefined],
    ['editorial_check', 3, ['russian'], undefined], ['editorial_check', 4, ['terminology'], undefined]]);
  assert.deepEqual(audit.issues[1].terms, ['damped track: оставить «Damped Track»']);
  assert.deepEqual(audit.issues[2].terms, ['не писать «в секунду»: in a second → сейчас, через секунду']);
  assert.deepEqual(audit.issues[3].terms, ['mech → мех']);
  await assert.rejects(b.confirm(args, owner), { code: 'subtitle_quality_review_required' });
  const edited = await b.edit({ ...args, changes: [
    { kind: 'update', cueId: sourceCues[0].cueId, text: 'Риггить этого меха сейчас.' },
    { kind: 'update', cueId: sourceCues[2].cueId, text: 'Добавь Damped Track.' },
    { kind: 'update', cueId: sourceCues[3].cueId, text: 'Исправим это сейчас.' },
    { kind: 'update', cueId: sourceCues[4].cueId, text: 'Передвинь руку меха.' } ] }, owner);
  const current = { ...ref, offset: 0, expectedRevision: edited.files[0].reviewRevision };
  await b.review(current, owner);
  assert.equal((await b.review({ ...current, preflight: true }, owner)).ready, true);
  assert.equal((await b.confirm(current, owner)).status, 'completed');
  assert.deepEqual(f.calls.find(call => call[0] === 'publish reviewed')[1].map(cue => cue.text), [
    'Риггить этого меха сейчас.', 'Нажми Shift S, курсор к выделению.', 'Добавь Damped Track.', 'Исправим это сейчас.', 'Передвинь руку меха.']);
});

test('an invalid glossary beside the media stops admission before any recognition', async t => {
  for (const [glossary, code] of [['{ not json', 'glossary_invalid'], ['{"terms":"x"}', 'glossary_invalid'],
    ['{"terms":[{"en":"("}]}', 'glossary_invalid'], ['{"microCues":3}', 'glossary_invalid']]) {
    const { f, start } = await glossaryReview(t, glossary, [['One.', 'Один.']], { admit: false });
    const state = await start();
    assert.equal(state.files[0].status, 'needsReview');
    assert.equal(state.files[0].error.code, code);
    assert.match(state.files[0].error.message, /llplayer-glossary\.json/);
    assert.deepEqual(f.calls, []);
  }
});

test('shortcut spellings compare as one key and the SRT writes them canonically', () => {
  assert.equal(canonicalHotkeys('Нажми Alt and R, затем Control K и ctrl и p'), 'Нажми Alt+R, затем Ctrl+K и Ctrl+P');
  assert.equal(canonicalHotkeys('Shift Select вершину, Alt-клик, Control Shift and Numpad 7'),
    'Shift Select вершину, Alt-клик, Ctrl+Shift+Numpad7');
  const checks = (sourceText, text) => reviewChecks({ text, start: 0, end: 4000, sourceText });
  assert.deepEqual(checks('Press alt and R.', 'Нажми Alt and R.'), []);
  assert.ok(checks('Press alt and R.', 'Нажми Alt и F.').includes('shortcut'));
  assert.ok(!checks('Press Ctrl+Shift+C.', 'Нажми control shift C.').includes('shortcut'));
  assert.match(reviewedSrt([{ cueId: 'd41fc354-14cb-4852-9ae9-1697317d9ac0', start: 0, end: 1000, text: 'Нажми Alt and R.' }]).toString(), /Нажми Alt\+R\./);
});

test('micro cues join a contiguous neighbour in the published SRT and a stray lead-in stays for review', async t => {
  const { b, f, ref, sourceCues, expectedRevision } = await glossaryReview(t, { microCues: 15 }, [
    ['It should move', 'Оно должно двигаться', 0, 4000],
    ['itself.', 'само.', 4000, 4600],
    ['Okay, at the end we automate the damper.', 'Хорошо, в конце автоматизируем дампер.', 8000, 13000],
    ['Fine,', 'Хорошо,', 14000, 16000],
    ['Rotate it.', 'Поверни его.', 20000, 24000],
    ['So,', 'Итак,', 26000, 27500],
    ['we select the bone.', 'выделим кость.', 27500, 31500],
  ]);
  const args = { ...ref, offset: 0, expectedRevision };
  await b.review(args, owner);
  const audit = await b.review({ ...args, preflight: true }, owner);
  assert.deepEqual(audit.issues.map(({ issue, offset, checks }) => [issue, offset, checks]), [['editorial_check', 3, ['micro_cue']]]);
  const edited = await b.edit({ ...args, changes: [{ kind: 'update', cueId: sourceCues[3].cueId, text: 'Хорошо.' }] }, owner);
  const current = { ...ref, offset: 0, expectedRevision: edited.files[0].reviewRevision };
  await b.review(current, owner);
  assert.equal((await b.review({ ...current, preflight: true }, owner)).ready, true);
  const done = await b.confirm(current, owner);
  assert.equal(done.files[0].output.cueCount, 5);
  assert.equal(done.files[0].reviewCueCount, 7);
  const published = f.calls.find(call => call[0] === 'publish reviewed')[1];
  assert.deepEqual(published.map(({ text, start, end }) => [text, start, end]), [
    ['Оно должно двигаться само.', 0, 4600], ['Хорошо, в конце автоматизируем дампер.', 8000, 13000], ['Хорошо.', 14000, 16000],
    ['Поверни его.', 20000, 24000], ['Итак, выделим кость.', 26000, 31500]]);
  assert.deepEqual(mergeMicroCues(published, 15), published);
});

test('a phrase echoed at the join of two reviewed cues calls for review; a shared term or a Latin menu path does not', async t => {
  const { b, ref, expectedRevision } = await translatedReview(t, [
    ['Set it at the pivot point.', 'Поставь в позиции точки поворота.'],
    ['The pivot point, so I will…', 'Точки поворота, поэтому я…'],
    ['Select the armature bone.', 'Выдели кость арматуры.'],
    ['The armature is ready.', 'Арматура готова.'],
    ['Now again to View, Align View.', 'Теперь снова перейду в View → Align View.'],
    ['Align View to Active, Bottom. And again', 'Align View to Active → Bottom. И снова это выравнивает'],
  ]);
  const current = { ...ref, offset: 0, expectedRevision };
  const first = await b.review(current, owner);
  assert.ok(first.cues[0].checks.includes('check_repetition'));
  assert.ok(!first.cues[2].checks?.includes('check_repetition'));
  assert.ok(!first.cues[4].checks?.includes('check_repetition'));
  const audit = await b.review({ ...current, preflight: true }, owner);
  assert.deepEqual(audit.issues.map(({ issue, offset, checks }) => [issue, offset, checks]), [['editorial_check', 0, ['check_repetition']]]);
});

test('a cue that runs into its neighbour is refused on insert and blocks confirmation until retimed', async t => {
  const { b, ref, sourceCues, expectedRevision } = await translatedReview(t, [
    ['First thought.', 'Первая мысль.'], ['Second thought.', 'Вторая мысль.'], ['Third thought.', 'Третья мысль.']]);
  await assert.rejects(b.edit({ ...ref, expectedRevision, changes: [
    { kind: 'insert', afterCueId: sourceCues[0].cueId, start: 5000, end: 8000, text: 'Пропущенная реплика.' }] }, owner),
  { code: 'subtitle_quality_review_required' });
  const edited = await b.edit({ ...ref, expectedRevision, changes: [{ kind: 'update', cueId: sourceCues[0].cueId, end: 7000 }] }, owner);
  const current = { ...ref, offset: 0, expectedRevision: edited.files[0].reviewRevision };
  await b.review(current, owner);
  const audit = await b.review({ ...current, preflight: true }, owner);
  assert.ok(audit.issues.some(x => x.issue === 'overlap' && x.offset === 0 && x.cueId === sourceCues[0].cueId));
  await assert.rejects(b.confirm(current, owner), { code: 'subtitle_quality_review_required' });
  const fixed = await b.edit({ ...current, changes: [{ kind: 'update', cueId: sourceCues[0].cueId, end: 6000 }] }, owner);
  const done = { ...ref, offset: 0, expectedRevision: fixed.files[0].reviewRevision };
  await b.review(done, owner);
  assert.equal((await b.review({ ...done, preflight: true }, owner)).ready, true);
});

test('source srt: status reports the saved original SRT before any page is read', async t => {
  const saves = [];
  const f = await sourceSrtFixture(t, { async saveSourceSrt(input) { saves.push(input); return publishSourceSrt(input); } });
  const started = await f.create().start({ ...request('cpu'), mediaPaths: [f.mediaPath] }, owner);
  assert.equal(started.status, 'awaitingTranslation');
  const bytes = await readFile(f.sourcePath);
  assert.equal(bytes.toString('utf8'),
    '\ufeff1\r\n00:00:00,000 --> 00:00:01,000\r\none\r\n\r\n2\r\n00:00:01,000 --> 00:00:02,000\r\ntwo\r\n');
  const sourceSrt = { path: f.sourcePath, state: 'saved', sha256: sha256(bytes), cueCount: 2, ...tagged };
  assert.deepEqual(started.files[0].sourceSrt, sourceSrt);
  assert.deepEqual(saves, [{ mediaPath: f.mediaPath, language: 'en', sourceCues: source }]);
  const status = await f.create().status({ workflowId: started.workflowId }, owner);
  assert.equal(status.status, 'awaitingTranslation');
  assert.deepEqual(status.files[0].sourceSrt, sourceSrt);
  const page = await f.create().read({ workflowId: started.workflowId, draftId: started.files[0].draftId, offset: 0 }, owner);
  assert.deepEqual(page.cues.map(cue => cue.text), ['one', 'two']);
});

test('source srt: never publish the old speech beside a replaced video', async t => {
  const media = await sourceSrtFixture(t);
  const access = createMediaAccess({ roots: [dirname(media.mediaPath)], ffprobe: 'fixture', defaultSourceLanguage: 'en',
    async runProbe() { return { stdout: JSON.stringify({ streams: [{ index: 1 }] }) }; } });
  const f = await sourceSrtFixture(t, { mediaPath: media.mediaPath, ...access,
    routes: { gpu: { async recognize({ files: [{ mediaPath }] }) {
      await writeFile(mediaPath, 'replacement video');
      return { files: [{ mediaPath, detectedSourceLanguage: 'de', draft: draftFor(mediaPath) }] };
    } } } });
  const result = await f.create().start({ ...request('gpu'), mediaPaths: [f.mediaPath] }, owner);
  assert.equal(result.status, 'awaitingTranslation');
  assert.deepEqual(result.files[0].sourceSrt, { state: 'failed', error: 'source_changed', language: 'de', languageDetected: true });
  assert.deepEqual(await readdir(dirname(f.mediaPath)), ['lesson.mp4']);
});

test('source srt: preserve raw words while glossary aliases leave corrected terms intact', async t => {
  const text = 'Press Control P. Cursor to select it, Cursor to Selected. Control a bone. Amateurish.';
  const f = await sourceSrtFixture(t, { sourceCues: [{ ...source[0], text }] });
  await writeFile(join(dirname(f.mediaPath), 'llplayer-glossary.json'), JSON.stringify({ asr: [
    { from: 'cursor to select it', to: 'Cursor to Selected' },
    { from: 'cursor to select', to: 'Cursor to Selected' },
    { from: 'amateur', to: 'armature' },
  ] }));
  const b = f.create();
  const { workflowId, files: [{ draftId }] } = await b.start({ ...request('gpu'), mediaPaths: [f.mediaPath] }, owner);
  assert.equal((await readFile(f.sourcePath, 'utf8')).split('\r\n')[2], text);
  const view = await b.read({ workflowId, draftId, offset: 0 }, owner);
  assert.equal(view.cues[0].text, 'Press Control P. Cursor to Selected, Cursor to Selected. Control a bone. Amateurish.');
});

for (const expand of [false, true]) {
  test(`source srt: preserve the transcript when ${expand ? 'a glossary expansion' : 'a cue'} cannot fit a page`, async t => {
    const long = 'x'.repeat(12_500);
    const text = expand ? 'expand' : long;
    const f = await sourceSrtFixture(t, { sourceCues: [{ ...source[0], text }] });
    if (expand) await writeFile(join(dirname(f.mediaPath), 'llplayer-glossary.json'),
      JSON.stringify({ asr: [{ from: text, to: long }] }));
    const result = await f.create().start({ ...request('gpu'), mediaPaths: [f.mediaPath] }, owner);
    assert.equal(result.files[0].status, 'needsReview');
    assert.equal(result.files[0].error.code, 'source_page_too_large');
    assert.equal(result.files[0].sourceSrt?.state, 'saved');
    assert.equal((await readFile(f.sourcePath, 'utf8')).split('\r\n')[2], text);
  });
}

test('source srt: redo retries a failed save without opening an oversized translation page', async t => {
  let attempts = 0;
  const f = await sourceSrtFixture(t, { sourceCues: [{ ...source[0], text: 'x'.repeat(12_500) }],
    async saveSourceSrt(input) {
      if (++attempts === 1) throw Object.assign(Error('disk full'), { code: 'ENOSPC' });
      return publishSourceSrt(input);
    } });
  const { workflowId, files: [file] } = await f.create().start({ ...request('cpu'), mediaPaths: [f.mediaPath] }, owner);
  assert.equal(file.sourceSrt.error, 'enospc');
  const { version } = await f.create().status({ workflowId, action: 'find' }, owner);
  const result = await f.create().status({ workflowId, draftId: file.draftId, action: 'redo', expectedVersion: version }, owner);
  assert.equal(result.files[0].sourceSrt.state, 'saved');
  assert.equal(result.files[0].sourceSrt.sha256, sha256(await readFile(f.sourcePath)));
  assert.equal(result.files[0].status, 'needsReview');
  assert.equal(result.files[0].error.code, 'source_page_too_large');
  assert.equal(attempts, 2);
  assert.deepEqual(f.calls, ['cpu']);
});

test('source srt: save each CPU result once while the next file is still running', async t => {
  let pending = true;
  const calls = [];
  const ids = ['03818416-0834-4d06-9db7-6aad30f9ecfc', '1a8da4cb-4558-4041-9ae4-2dbb08e0c5ad'];
  const cpu = createCpuRoute({
    async connect() { return { identity: 'test-cpu', instanceId: ids[0], omissionsSupported: true, call() {} }; },
    async checkMedia() {},
    createClient: () => ({
      probe: async input => input,
      recognitionRequest: (input, { requestId }) => ({ input, requestId }),
      async attachRecognition({ request, jobId }, persist) {
        if (!jobId) {
          jobId = ids[Number(request.input.mediaPath.endsWith('second.mp4'))];
          await persist({ request, jobId });
        }
        if (jobId === ids[1] && pending) return { jobId, status: 'running' };
        return { jobId, status: 'awaitingTranslation', value: { documentId: jobId, revision: 'a'.repeat(64),
          totalCount: source.length, targetLanguage: 'ru',
          omissionDetection: { enabled: true, status: 'analyzed', applied: true, totalCount: 0 } } };
      },
      async readDraft({ jobId, revision }) {
        return { documentId: jobId, revision, totalCount: source.length, targetLanguage: 'ru', sourceLanguage: 'de', cues: source };
      },
    }),
  });
  const f = await sourceSrtFixture(t, { routes: { cpu }, sourceLanguageTagged: false,
    async saveSourceSrt(input) { calls.push(input.mediaPath); return publishSourceSrt(input); } });
  const second = join(dirname(f.mediaPath), 'second.mp4');
  await writeFile(second, 'another video');
  const context = { ...owner, async verifyRequestedModel() {} };
  const mediaPaths = [f.mediaPath, second];
  const first = await f.create().start({ ...request('cpu'), mediaPaths }, context);
  assert.equal(first.status, 'recognizing');
  assert.equal(first.files[0].sourceSrt?.state, 'saved');
  assert.equal(first.files[0].sourceSrt.language, 'de');
  assert.equal(first.files[1].sourceSrt, undefined);
  assert.deepEqual(calls, [f.mediaPath]);
  pending = false;
  const done = await f.create().status({ workflowId: first.workflowId }, context);
  assert.equal(done.status, 'awaitingTranslation');
  assert.deepEqual(done.files[0].sourceSrt, first.files[0].sourceSrt);
  assert.equal(done.files[1].sourceSrt.state, 'saved');
  assert.deepEqual(calls, mediaPaths);
});

test('source srt: a Russian source is skipped instead of colliding with the ru.srt output', async t => {
  const f = await sourceSrtFixture(t, { sourceLanguage: 'ru' });
  const started = await f.create().start({ ...request('cpu'), mediaPaths: [f.mediaPath] }, owner);
  assert.equal(started.status, 'awaitingTranslation');
  assert.deepEqual(started.files[0].sourceSrt, { state: 'skipped', reason: 'same_as_target',
    language: 'ru', languageDetected: false });
  assert.deepEqual((await readdir(dirname(f.mediaPath))).sort(), ['lesson.mp4']);
});

test('source srt: an unknown source language is skipped', async t => {
  // A pre-upgrade journal file carries no source language.
  const f = await sourceSrtFixture(t, {
    async inspectMedia(path) { return { mediaPath: path, sourceRevision: 'e'.repeat(64), streamIndex: 1 }; } });
  const started = await f.create().start({ ...request('cpu'), mediaPaths: [f.mediaPath] }, owner);
  assert.equal(started.status, 'awaitingTranslation');
  assert.deepEqual(started.files[0].sourceSrt, { state: 'skipped', reason: 'source_language_unknown', languageDetected: false });
  assert.deepEqual((await readdir(dirname(f.mediaPath))).sort(), ['lesson.mp4']);
});

test('source srt: a saver failure does not block translation', async t => {
  const f = await sourceSrtFixture(t, { async saveSourceSrt() { throw Object.assign(Error('denied'), { code: 'EACCES' }); } });
  const started = await f.create().start({ ...request('cpu'), mediaPaths: [f.mediaPath] }, owner);
  assert.equal(started.status, 'awaitingTranslation');
  assert.equal(started.files[0].status, 'awaitingTranslation');
  assert.deepEqual(started.files[0].sourceSrt, { state: 'failed', error: 'eacces', ...tagged });
  const ref = { workflowId: started.workflowId, draftId: started.files[0].draftId, offset: 0 };
  const { pageToken } = await f.create().read(ref, owner);
  const waiting = await f.create().submit({ ...ref, pageToken,
    translations: [{ number: 1, text: 'Первый' }, { number: 2, text: 'Второй' }],
  }, owner);
  assert.equal(waiting.status, 'awaitingReview');
  assert.deepEqual(waiting.files[0].sourceSrt, { state: 'failed', error: 'eacces', ...tagged });
});

test('source srt: a repeated recognition keeps a differing existing file', async t => {
  const first = await sourceSrtFixture(t);
  const started = await first.create().start({ ...request('cpu'), mediaPaths: [first.mediaPath] }, owner);
  assert.equal(started.files[0].sourceSrt.state, 'saved');
  const kept = await readFile(first.sourcePath);
  // A lost or cleaned journal recognizes the same media again with another draft.
  const second = await sourceSrtFixture(t, { mediaPath: first.mediaPath,
    sourceCues: [{ ...source[0], text: 'different words' }, source[1]] });
  const again = await second.create().start({ ...request('cpu'), mediaPaths: [first.mediaPath] }, another);
  assert.equal(again.status, 'awaitingTranslation');
  assert.deepEqual(again.files[0].sourceSrt, { path: first.sourcePath, state: 'exists', sha256: sha256(kept), ...tagged });
  assert.deepEqual(await readFile(first.sourcePath), kept);
  assert.deepEqual((await readdir(dirname(first.mediaPath))).sort(), ['lesson.en.srt', 'lesson.mp4']);
});

test('source srt: redo repeats a failed original SRT save and not a saved one', async t => {
  let failing = true;
  let saves = 0;
  const f = await sourceSrtFixture(t, { async saveSourceSrt(input) {
    saves++;
    if (failing) throw Object.assign(Error('The disk is full'), { code: 'ENOSPC' });
    return publishSourceSrt(input);
  } });
  const started = await f.create().start({ ...request('cpu'), mediaPaths: [f.mediaPath] }, owner);
  assert.deepEqual(started.files[0].sourceSrt, { state: 'failed', error: 'enospc', ...tagged });
  await assert.rejects(readFile(f.sourcePath), { code: 'ENOENT' });
  failing = false;
  const { version } = await f.create().status({ action: 'find', workflowId: started.workflowId }, owner);
  const redone = await f.create().status({ workflowId: started.workflowId, draftId: started.files[0].draftId,
    action: 'redo', expectedVersion: version }, owner);
  assert.equal(redone.status, 'awaitingTranslation');
  assert.equal(redone.files[0].sourceSrt.state, 'saved');
  assert.equal(redone.files[0].sourceSrt.path, f.sourcePath);
  assert.equal(sha256(await readFile(f.sourcePath)), redone.files[0].sourceSrt.sha256);
  const [file] = (await f.store.read(started.workflowId)).files;
  assert.notEqual(file.draftId, started.files[0].draftId);
  assert.deepEqual(file.history.at(-1).sourceSrt, { state: 'failed', error: 'enospc', ...tagged });
  const again = await f.create().status({ workflowId: started.workflowId, draftId: file.draftId,
    action: 'redo', expectedVersion: redone.version }, owner);
  assert.deepEqual(again.files[0].sourceSrt, redone.files[0].sourceSrt);
  assert.equal(saves, 2);
});

test('source srt: adopting a finished foreign recognition saves the original SRT and keeps the draft on a saver failure', async t => {
  const holderId = 'c0d89309-7cac-4e8d-aec8-24e7e5ea465b';
  const oldSession = 'ses_old_dead';
  for (const failing of [false, true]) {
    let recognitions = 0;
    const f = await sourceSrtFixture(t, {
      identity: { bootId: 'boot-current', processStartedAt: 4242, ownerPid: process.pid },
      async saveSourceSrt(input) {
        if (failing) throw Object.assign(Error('The disk is full'), { code: 'ENOSPC' });
        return publishSourceSrt(input);
      },
      routes: { gpu: {
        async recognize() { recognitions++; throw Error('Recognition must not start while the admission is reconciled'); },
        async reconcile(holder) {
          const { mediaPath } = holder.files[0];
          return { settlement: { files: [{ mediaPath, status: 'awaitingTranslation', cueCount: source.length }] },
            async readReady() { return { files: [{ mediaPath, draft: draftFor(mediaPath) }] }; } };
        },
      } },
    });
    await f.store.withLock(holderId, ({ write }) => write({
      workflowId: holderId, sessionId: oldSession, compute: 'gpu', targetLanguage: 'ru',
      recognized: false, status: 'recognizing', tokenKey: 'b'.repeat(64), mediaClaimVersion: 1,
      files: [{ mediaPath: f.mediaPath, sourceRevision: 'e'.repeat(64), streamIndex: 1,
        sourceLanguage: 'en', status: 'recognizing' }],
      routeState: { schema: 1, kind: 'gpu', phase: 'admission_pending', batchId: holderId, sessionId: oldSession,
        provider: 'strata', model: 'qwen3.8-flash-next-unsloth-ud-q4_k_xl',
        binding: { instanceId: '22d381db-167b-413f-b1d7-4db9836dce20' }, plan: {}, planDigest: 'a'.repeat(64) },
    }));
    const claimKey = claimKeyFor(f.mediaPath);
    await f.store.withLock(claimKey, ({ write }) => write({ workflowId: holderId, owner: {
      bootId: 'boot-previous', processStartedAt: 1, ownerPid: 1234567, sessionId: oldSession,
      claimedAt: '2026-12-04T20:20:34.000Z' } }));

    const blocked = await f.create().start({ ...request('gpu'), mediaPaths: [f.mediaPath] }, { sessionID: 'ses_replacement_owner' });
    assert.equal(blocked.error?.code, 'media_workflow_active');
    const holder = await f.store.read(holderId);
    assert.equal(holder.recognized, true);
    assert.equal(holder.status, 'awaitingTranslation');
    assert.equal(holder.routeState.phase, 'settled');
    assert.equal(holder.files[0].status, 'awaitingTranslation');
    assert.ok(holder.files[0].draftId);
    assert.equal((await f.store.withLock(claimKey, ({ read }) => read())).workflowId, holderId);
    assert.equal(recognitions, 0);
    // A GPU holder saved before the tag flag names its file by the tag or profile language, as before.
    assert.equal(holder.files[0].sourceLanguageTagged, undefined);
    assert.equal(holder.files[0].detectedSourceLanguage, undefined);
    if (failing) assert.deepEqual(holder.files[0].sourceSrt, { state: 'failed', error: 'enospc', ...tagged });
    else assert.deepEqual(holder.files[0].sourceSrt, { path: f.sourcePath, state: 'saved',
      sha256: sha256(await readFile(f.sourcePath)), cueCount: source.length, ...tagged });
  }
});

test('source srt: a directory at the target path fails the save and is left untouched', async t => {
  const f = await sourceSrtFixture(t);
  await mkdir(join(f.sourcePath, 'nested'), { recursive: true });
  const inside = join(f.sourcePath, 'keep.txt');
  await writeFile(inside, 'user data');
  const started = await f.create().start({ ...request('cpu'), mediaPaths: [f.mediaPath] }, owner);
  assert.equal(started.files[0].status, 'awaitingTranslation');
  assert.deepEqual(started.files[0].sourceSrt, { state: 'failed', error: 'source_srt_failed', ...tagged });
  assert.equal(await readFile(inside, 'utf8'), 'user data');
  assert.deepEqual((await readdir(f.sourcePath)).sort(), ['keep.txt', 'nested']);
  assert.deepEqual((await readdir(dirname(f.mediaPath))).sort(), ['lesson.en.srt', 'lesson.mp4']);
});

test('source srt: a saver error without a code is reported as source_srt_failed', async t => {
  const f = await sourceSrtFixture(t, { async saveSourceSrt() { throw Error('No code here'); } });
  const started = await f.create().start({ ...request('cpu'), mediaPaths: [f.mediaPath] }, owner);
  assert.equal(started.files[0].status, 'awaitingTranslation');
  assert.deepEqual(started.files[0].sourceSrt, { state: 'failed', error: 'source_srt_failed', ...tagged });
});

test('source srt: two videos in one workflow each get their own original SRT', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'llplayer-bridge-source-srt-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mediaPaths = ['first.mp4', 'second.mp4'].map(name => join(root, name));
  for (const mediaPath of mediaPaths) await writeFile(mediaPath, 'separate test media');
  const f = await sourceSrtFixture(t, { mediaPath: mediaPaths[0] });
  const started = await f.create().start({ ...request('cpu'), mediaPaths }, owner);
  assert.equal(started.status, 'awaitingTranslation');
  const paths = ['first.en.srt', 'second.en.srt'].map(name => join(root, name));
  const expected = Buffer.from('\ufeff1\r\n00:00:00,000 --> 00:00:01,000\r\none\r\n\r\n' +
    '2\r\n00:00:01,000 --> 00:00:02,000\r\ntwo\r\n', 'utf8');
  for (const [index, path] of paths.entries()) {
    const bytes = await readFile(path);
    assert.deepEqual(bytes, expected);
    assert.deepEqual(started.files[index].sourceSrt, { path, state: 'saved', sha256: sha256(bytes), cueCount: 2, ...tagged });
  }
});

test('source srt: redo leaves an identical or skipped original SRT alone', async t => {
  const original = Buffer.from('\ufeff1\r\n00:00:00,000 --> 00:00:01,000\r\none\r\n\r\n' +
    '2\r\n00:00:01,000 --> 00:00:02,000\r\ntwo\r\n', 'utf8');
  for (const { sourceLanguage, present } of [{ sourceLanguage: 'en', present: true }, { sourceLanguage: 'ru' }]) {
    let saves = 0;
    const f = await sourceSrtFixture(t, { sourceLanguage, async saveSourceSrt(input) {
      saves++;
      return publishSourceSrt(input);
    } });
    if (present) await writeFile(f.sourcePath, original);
    const started = await f.create().start({ ...request('cpu'), mediaPaths: [f.mediaPath] }, owner);
    const expected = present ? { path: f.sourcePath, state: 'identical', sha256: sha256(original), cueCount: 2, ...tagged }
      : { state: 'skipped', reason: 'same_as_target', language: 'ru', languageDetected: false };
    assert.deepEqual(started.files[0].sourceSrt, expected);
    const calls = saves;
    const { version } = await f.create().status({ action: 'find', workflowId: started.workflowId }, owner);
    const redone = await f.create().status({ workflowId: started.workflowId, draftId: started.files[0].draftId,
      action: 'redo', expectedVersion: version }, owner);
    assert.equal(redone.files[0].status, 'awaitingTranslation');
    assert.deepEqual(redone.files[0].sourceSrt, expected);
    assert.equal(saves, calls);
  }
});

test('source srt: redo leaves the original SRT alone when the media claim is refused', async t => {
  let saves = 0;
  const f = await sourceSrtFixture(t, { async saveSourceSrt(input) {
    saves++;
    if (saves === 1) throw Object.assign(Error('The disk is full'), { code: 'ENOSPC' });
    return publishSourceSrt(input);
  } });
  const started = await f.create().start({ ...request('cpu'), mediaPaths: [f.mediaPath] }, owner);
  assert.deepEqual(started.files[0].sourceSrt, { state: 'failed', error: 'enospc', ...tagged });
  const { version } = await f.create().status({ action: 'find', workflowId: started.workflowId }, owner);
  // Another workflow now holds the media claim, so redo cannot take the source.
  await f.store.withLock(claimKeyFor(f.mediaPath), ({ write }) => write({ workflowId: '03818416-0834-4d06-9db7-6aad30f9ecfc' }));
  await assert.rejects(f.create().status({ workflowId: started.workflowId, draftId: started.files[0].draftId,
    action: 'redo', expectedVersion: version }, owner), { code: 'media_workflow_active' });
  assert.equal(saves, 1);
  await assert.rejects(readFile(f.sourcePath), { code: 'ENOENT' });
  const [file] = (await f.store.read(started.workflowId)).files;
  assert.deepEqual(file.sourceSrt, { state: 'failed', error: 'enospc', ...tagged });
  assert.equal(file.draftId, started.files[0].draftId);
  assert.equal(file.history, undefined);
});

test('source srt: redo keeps a foreign original SRT and saves it once it is gone', async t => {
  let saves = 0;
  const f = await sourceSrtFixture(t, { async saveSourceSrt(input) { saves++; return publishSourceSrt(input); } });
  await writeFile(f.sourcePath, 'foreign subtitles');
  const started = await f.create().start({ ...request('cpu'), mediaPaths: [f.mediaPath] }, owner);
  const foreign = { path: f.sourcePath, state: 'exists', sha256: sha256('foreign subtitles'), ...tagged };
  assert.deepEqual(started.files[0].sourceSrt, foreign);
  const redo = async previous => {
    const { version } = await f.create().status({ action: 'find', workflowId: started.workflowId }, owner);
    return f.create().status({ workflowId: started.workflowId, draftId: previous.files[0].draftId,
      action: 'redo', expectedVersion: version }, owner);
  };
  const kept = await redo(started);
  assert.deepEqual(kept.files[0].sourceSrt, foreign);
  assert.equal(await readFile(f.sourcePath, 'utf8'), 'foreign subtitles');
  await rm(f.sourcePath);
  const redone = await redo(kept);
  assert.equal(redone.files[0].sourceSrt.state, 'saved');
  assert.equal(sha256(await readFile(f.sourcePath)), redone.files[0].sourceSrt.sha256);
  assert.equal(saves, 3);
  const [file] = (await f.store.read(started.workflowId)).files;
  assert.deepEqual(file.history.map(entry => entry.sourceSrt.state), ['exists', 'exists']);
});

test('source srt: a language detected from speech names the original SRT and is marked as detected', async t => {
  const f = await sourceSrtFixture(t, { sourceLanguageTagged: false, detectedSourceLanguage: 'de' });
  const started = await f.create().start({ ...request('cpu'), mediaPaths: [f.mediaPath] }, owner);
  assert.equal(started.status, 'awaitingTranslation');
  assert.equal(f.sourcePath, join(dirname(f.mediaPath), 'lesson.de.srt'));
  assert.deepEqual(started.files[0].sourceSrt, { path: f.sourcePath, state: 'saved',
    sha256: sha256(await readFile(f.sourcePath)), cueCount: 2, language: 'de', languageDetected: true });
  // The tag flag reaches the file record; the profile language stays its working language.
  const [file] = (await f.store.read(started.workflowId)).files;
  assert.equal(file.sourceLanguage, 'en');
  assert.equal(file.sourceLanguageTagged, false);
  assert.equal(file.detectedSourceLanguage, 'de');
  assert.deepEqual((await readdir(dirname(f.mediaPath))).sort(), ['lesson.de.srt', 'lesson.mp4']);
});

test('source srt: a Russian source detected from speech is skipped instead of colliding with the ru.srt output', async t => {
  const f = await sourceSrtFixture(t, { sourceLanguageTagged: false, detectedSourceLanguage: 'ru' });
  const started = await f.create().start({ ...request('cpu'), mediaPaths: [f.mediaPath] }, owner);
  assert.equal(started.status, 'awaitingTranslation');
  assert.deepEqual(started.files[0].sourceSrt, { state: 'skipped', reason: 'same_as_target',
    language: 'ru', languageDetected: true });
  assert.deepEqual((await readdir(dirname(f.mediaPath))).sort(), ['lesson.mp4']);
});

test('source srt: redo repeats a failed save with the language detected from speech', async t => {
  let failing = true;
  const f = await sourceSrtFixture(t, { sourceLanguageTagged: false, detectedSourceLanguage: 'de',
    async saveSourceSrt(input) {
      if (failing) throw Object.assign(Error('The disk is full'), { code: 'ENOSPC' });
      return publishSourceSrt(input);
    } });
  const started = await f.create().start({ ...request('cpu'), mediaPaths: [f.mediaPath] }, owner);
  assert.deepEqual(started.files[0].sourceSrt, { state: 'failed', error: 'enospc', language: 'de', languageDetected: true });
  failing = false;
  const { version } = await f.create().status({ action: 'find', workflowId: started.workflowId }, owner);
  const redone = await f.create().status({ workflowId: started.workflowId, draftId: started.files[0].draftId,
    action: 'redo', expectedVersion: version }, owner);
  assert.deepEqual(redone.files[0].sourceSrt, { path: f.sourcePath, state: 'saved',
    sha256: sha256(await readFile(f.sourcePath)), cueCount: 2, language: 'de', languageDetected: true });
});

test('source srt: a GPU source without a track tag takes a v3 plan and is named by the language Whisper detected from speech', async t => {
  const dedicated = dedicatedRoute('de');
  for (const [sourceLanguageTagged, language] of [[false, 'de'], [true, 'en']]) {
    const f = await sourceSrtFixture(t, { sourceLanguageTagged, routes: { gpu: dedicated.route } });
    const started = await f.create().start({ ...request('gpu'), mediaPaths: [f.mediaPath] }, dedicated.context);
    assert.equal(started.status, 'awaitingTranslation');
    const { routeState } = await f.store.read(started.workflowId);
    assert.equal(routeState.plan.schema, 3);
    assert.deepEqual(Object.keys(routeState.plan.files[0]), sourceLanguageTagged
      ? ['mediaPath', 'streamIndex', 'sourceLanguage', 'sourceRevision', 'requestId']
      : ['mediaPath', 'streamIndex', 'sourceRevision', 'requestId']);
    const sourcePath = join(dirname(f.mediaPath), 'lesson.' + language + '.srt');
    assert.deepEqual(started.files[0].sourceSrt, { path: sourcePath, state: 'saved',
      sha256: sha256(await readFile(sourcePath)), cueCount: 2, language, languageDetected: !sourceLanguageTagged });
    assert.deepEqual((await readdir(dirname(f.mediaPath))).sort(), ['lesson.' + language + '.srt', 'lesson.mp4']);
  }
});

test('glossary patterns read е and ё alike, and a bare keypad key is written like a modified one', () => {
  assert.equal(canonicalHotkeys('переключай виды numpad 1, numpad 7 и Ctrl+Numpad 7'),
    'переключай виды Numpad 1, Numpad 7 и Ctrl+Numpad7');
  const pair = source.map(cue => ({ cueId: cue.cueId, text: 'Select the edge.' }));
  const review = { revision: 'r', seenCueIds: [], cues: [{ cueId: source[0].cueId, start: 0, end: 4000, text: 'Выбери ребро.' },
    { cueId: source[1].cueId, start: 4000, end: 8000, text: 'Выбери все рёбра.' }] };
  const glossary = { terms: [{ en: 'edge', ru: ['ребр\\w*'], wrong: ['кра[йяе]\\w*'] }] };
  const rowAt = reviewRows(review, pair, [], glossary);
  assert.equal(rowAt(0).checks, undefined);
  assert.equal(rowAt(1).checks, undefined);
  review.cues[1].text = 'Выбери все края.';
  assert.deepEqual(rowAt(1).blocks.map(block => block.issue), ['term_wrong']);
});

test('an English verb or phrase left in Russian speech calls for review; capitalised labels stay', () => {
  const checks = (text, sourceText = 'So we are freestyling now.') => reviewChecks({ text, start: 0, end: 4000, sourceText });
  assert.ok(checks('Я freestyling сейчас.').includes('mixed_english'));
  assert.ok(checks('Получаем деталь like this.').includes('mixed_english'));
  assert.ok(checks('Здесь bounding box.').includes('mixed_english'));
  assert.ok(!checks('Запусти Filleting и Trim.', 'Run Filleting and Trim.').includes('mixed_english'));
  assert.ok(!checks('Давай сделаем fillet и chamfer.', 'Let us fillet and chamfer.').includes('mixed_english'));
});
