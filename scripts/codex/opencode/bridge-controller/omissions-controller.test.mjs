import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { createBridgeController } from './controller.mjs';

const owner = { sessionID: 'ses_omissions' };
const mediaPath = resolve('omissions-test.mp4');
const input = { compute: 'cpu', mediaPaths: [mediaPath], targetLanguage: 'ru', purpose: 'test' };
const sourceCues = [{ cueId: '46a4ed20-9f99-4bc1-86cb-30a12c091d01', start: '00:00:00.000', end: '00:00:01.000', text: 'source A' }];
const check = enabled => ({ enabled, applied: enabled, mode: enabled ? 'full' : 'off',
  status: enabled ? 'analyzed' : 'disabled', totalCount: enabled ? 1 : 0 });

const candidate = (startMs, kind = 'gap') => ({ text: 'extra proposed words', startMs, endMs: startMs+500, kind });
function fixture(candidates = [candidate(0)], readProbe) {
  const saved = new Map();
  const starts = [];
  const reads = [];
  const record = key => ({ read: () => store.read(key), write: async value => saved.set(key, structuredClone(value)) });
  const store = {
    async read(key) { return structuredClone(saved.get(key)); },
    async withLock(key, work) { return work(record(key)); },
    async withLocks(keys, work) { return work(new Map(keys.map(key => [key, record(key)]))); },
    async *legacyWorkflows() {},
  };
  const publications = [];
  const summary = enabled => ({...check(enabled), totalCount: enabled ? candidates.length : 0});
  const api = createBridgeController({ store, readProbe,
    async inspectMedia(path) { return { mediaPath: path, sourceRevision: 'a'.repeat(64), streamIndex: 1 }; },
    async verifySource() {}, async finishReviewed() {}, async verifyPublished() {},
    async publishReviewed({expectedPath,cues}) {
      publications.push(cues);
      return {path:expectedPath,sha256:'b'.repeat(64),cueCount:cues.length};
    },
    routes: { cpu: {
      async recognize(workflow) {
        starts.push(workflow.detectAsrOmissions);
        const [{ mediaPath }] = workflow.files;
        return { files: [{ mediaPath, omissionDetection: summary(workflow.detectAsrOmissions),
          draft: { mediaPath, targetLanguage: 'ru', jobId: '9cc19412-993c-4ae2-a99d-b799570afcc2',
            documentId: '2435db1d-df54-482f-90b4-bba92ab37f5b', revision: 'b'.repeat(64), totalCount: 1, sourceCues } }] };
      },
      async readOmissions(file, workflow, context, options) {
        reads.push([file.draft.jobId, context.sessionID, options]);
        const end = options.offset + options.limit;
        return { jobId: file.draft.jobId, omissionDetection: summary(workflow.detectAsrOmissions),
          candidates: workflow.detectAsrOmissions ? candidates.slice(options.offset,end) : [],
          nextOffset: end<candidates.length ? end : null };
      },
    } },
  });
  return { api, saved, starts, reads, publications };
}

test('omission checking defaults on and the same default is exactly replayed; off is a separate job', async () => {
  const { api, starts } = fixture();
  const on = await api.start(input, owner);
  assert.deepEqual(await api.start({ ...input, detectAsrOmissions: true }, owner), on);
  const off = await api.start({ ...input, mediaPaths: [resolve('omissions-off-test.mp4')], detectAsrOmissions: false }, owner);
  assert.deepEqual(starts, [true, false]);
  assert.notEqual(off.workflowId, on.workflowId);
  assert.deepEqual(on.files[0].omissionDetection, check(true));
  assert.deepEqual(off.files[0].omissionDetection, check(false));
  await assert.rejects(api.start({ ...input, detectAsrOmissions: null }, owner), /omission/i);
});

test('omissions are read only by the owning session and remain separate from the source page', async () => {
  const { api, reads, saved } = fixture();
  const { workflowId, files: [{draftId}] } = await api.start(input, owner);
  const ref = { workflowId, draftId };
  const before = structuredClone(saved.get(workflowId));
  const page = await api.read({ ...ref, offset: 0 }, owner);
  assert.equal(page.cues[0].text, 'source A');
  assert.equal(JSON.stringify(page).includes('extra proposed words'), false);
  await assert.rejects(api.omissions(ref, { sessionID: 'ses_outsider' }), /not available/);
  const candidates = await api.omissions(ref, owner);
  assert.equal(candidates.candidates[0].text, 'extra proposed words');
  assert.deepEqual(reads, [['9cc19412-993c-4ae2-a99d-b799570afcc2', owner.sessionID, {offset:0, limit:32}]]);
  const after = structuredClone(saved.get(workflowId));
  delete after.files[0].speech;
  assert.deepEqual(after, before);
  assert.deepEqual(await api.read({ ...ref, offset: 0 }, owner), page);
});

async function translated(api, args = input) {
  const {workflowId,files:[{draftId}]} = await api.start(args,owner);
  const ref = {workflowId,draftId,offset:0};
  const {submit}=await api.read(ref,owner);
  submit.translations[0].text='Сдвинь деталь.';
  const result=await api.submit(submit,owner);
  await api.review(ref,owner);
  return {...ref,expectedRevision:result.files[0].reviewRevision};
}

test('a summary, a skipped page, a covered label and reading proposals cannot certify missing speech',async()=>{
  const {api,publications}=fixture([candidate(0,'covered'),candidate(1400)]);
  const ref=await translated(api);
  const pending=issue=>e=>e.code==='subtitle_quality_review_required'&&e.details.issues.some(x=>x.issue===issue);
  await assert.rejects(api.confirm(ref,owner),pending('omissions_unread'));
  await assert.rejects(api.omissions({...ref,offset:1},owner),/offset/i);
  await api.omissions({...ref,limit:1},owner);
  const partial=await api.review({...ref,preflight:true},owner);
  assert.equal(partial.issues[0].offset,1);
  await api.omissions({...ref,offset:1},owner);
  await assert.rejects(api.confirm(ref,owner),pending('speech_check'));
  const match={id:'asr:0',cueId:sourceCues[0].cueId,quote:'Сдвинь деталь.'};
  const decide=decisions=>api.review({...ref,preflight:true,decisions},owner);
  await assert.rejects(decide([{...match,quote:'Случайная строка.'}]),/quote/);
  await assert.rejects(decide([match,match]),/duplicate/i);
  assert.equal((await decide([match])).issueCount,1);
  await assert.rejects(decide([{...match,id:'asr:1'}]),/receipt|overlap/i);
  await assert.rejects(api.confirm(ref,owner),pending('speech_check'));
  assert.equal(publications.length,0);
});

test('probe is read-only, scoped by the pending ID, exact revision and owner; decisions must cite the selected words',async()=>{
  const receiptId='958addec-19f6-4c34-91fd-f2485078a1ed';
  const calls=[];
  const words=[{startMs:105,endMs:312,text:'alright?'},{startMs:320,endMs:500,text:'So,'}];
  const {api,saved}=fixture([candidate(0)],async(file,id,a,b,purpose)=>{
    calls.push([id,a,b,purpose]);
    return {speech:true,wordTiming:'words',words,sha256:'e'.repeat(64)};
  });
  const ref=await translated(api);
  await api.omissions(ref,owner);
  const before=structuredClone(saved.get(ref.workflowId));
  const probe={id:'asr:0',receiptId};
  const input={...ref,preflight:true,probe};
  await assert.rejects(api.review(input,{sessionID:'ses_another'}),/not available/);
  await assert.rejects(api.review({...input,expectedRevision:'1'.repeat(64)},owner),/revision/i);
  await assert.rejects(api.review({...input,probe:{...probe,id:'asr:1'}},owner),/speech|unknown/i);
  await assert.rejects(api.review({...input,decisions:[probe]},owner),/probe/i);
  await assert.rejects(api.review({...input,preflight:false},owner),/probe/i);
  assert.equal(calls.length,0);
  const preview=await api.review(input,owner);
  assert.deepEqual(calls,[[receiptId,0,500,'test']]);
  assert.deepEqual(preview.words,words);
  assert.equal(preview.sourceQuote,'alright? So,');
  assert.equal(preview.maxChars,17);
  assert.equal(preview.nextWordOffset,null);
  assert.deepEqual(saved.get(ref.workflowId),before);
  const decide=sourceQuote=>api.review({...ref,preflight:true,decisions:[{...probe,sourceQuote,
    cueId:sourceCues[0].cueId,quote:'Сдвинь деталь.'}]},owner);
  await assert.rejects(decide('first, alright? So, move'),/sourceQuote/);
  await assert.rejects(decide(undefined),/sourceQuote/);
  assert.equal((await decide(preview.sourceQuote)).ready,true);
  delete saved.get(ref.workflowId).files[0].review.decisions[0].sourceQuote;
  assert.equal((await api.review({...ref,preflight:true},owner)).ready,false);
});

test('covered cannot waive CPU evidence when an insertion supplies the speech',async()=>{
  const {api}=fixture([candidate(1250,'covered')]);
  const ref=await translated(api);
  await api.omissions(ref,owner);
  const edit=await api.edit({...ref,changes:[{kind:'insert',afterCueId:sourceCues[0].cueId,
    start:1250,end:1750,text:'А теперь…'}]},owner);
  const current={...ref,expectedRevision:edit.files[0].reviewRevision};
  const {cues}=await api.review(current,owner);
  const check={...current,preflight:true};
  assert.equal((await api.review(check,owner)).issues[0].receiptRequired,true);
  await assert.rejects(api.review({...check,decisions:[{id:'asr:0',cueId:cues[1].cueId,quote:cues[1].text}]},owner),/receipt/i);
});

test('a long gap pages every word, keeping the same bounded source quote without reading subtitles',async()=>{
  const words=Array.from({length:130},(_,i)=>({startMs:1000+i*80,endMs:1070+i*80,text:`word${i}`}));
  const {api,saved}=fixture([],async()=>({speech:true,wordTiming:'words',words}));
  const ref=await translated(api);
  const f=saved.get(ref.workflowId).files[0];
  f.durationMs=12000;
  f.review.seenCueIds=[];
  const input={...ref,preflight:true};
  const probe={id:'gap:1000',receiptId:'958addec-19f6-4c34-91fd-f2485078a1ed'};
  const received=[];
  let quote,wordOffset=0;
  do {
    const result=await api.review({...input,probe:{...probe,wordOffset}},owner);
    quote ??= result.sourceQuote;
    assert.equal(result.sourceQuote,quote);
    assert.ok(result.words.length>0 && result.words.length<=64 && Buffer.byteLength(JSON.stringify(result))<=12000);
    received.push(...result.words);
    wordOffset=result.nextWordOffset;
  } while(wordOffset!==null);
  assert.ok(quote.length<=180 && quote.startsWith('word0 word1 '));
  assert.deepEqual(received,words);
  assert.equal((await api.review(input,owner)).read,0);
  await assert.rejects(api.review({...input,probe:{...probe,wordOffset:130}},owner),/wordOffset/);
});

test('a cue overlapping only the silent context cannot account for the words of a long gap',async()=>{
  const words=[{startMs:2200,endMs:2480,text:'now'}];
  const {api}=fixture([{...candidate(0),endMs:2500}],async()=>({speech:true,wordTiming:'words',words,intervals:[[2200,2480]]}));
  const ref=await translated(api);
  await api.omissions(ref,owner);
  const change=await api.edit({...ref,changes:[{kind:'insert',afterCueId:sourceCues[0].cueId,
    start:2100,end:2500,text:'Теперь.'}]},owner);
  const current={...ref,expectedRevision:change.files[0].reviewRevision};
  const {cues}=await api.review(current,owner);
  const decide=c=>api.review({...current,preflight:true,decisions:[{id:'asr:0',cueId:c.cueId,quote:c.text,
    receiptId:'958addec-19f6-4c34-91fd-f2485078a1ed',sourceQuote:'now'}]},owner);
  await assert.rejects(decide(cues[0]),/word/i);
  assert.equal((await decide(cues[1])).ready,true);
});

test('an interval without usable word timing cannot be passed off as a spoken quote or as silence',async()=>{
  for(const wordTiming of ['missing','edge']){
    const {api}=fixture([candidate(0)],async()=>({speech:true,wordTiming,words:[]}));
    const ref=await translated(api);
    await api.omissions(ref,owner);
    const probe={id:'asr:0',receiptId:'958addec-19f6-4c34-91fd-f2485078a1ed'};
    const args={...ref,preflight:true};
    assert.equal((await api.review({...args,probe},owner)).wordTiming,wordTiming);
    await assert.rejects(api.review({...args,decisions:[{...probe,noSpeech:true}]},owner),/contains speech/);
    await assert.rejects(api.review({...args,decisions:[{...probe,quote:'Сдвинь деталь.',cueId:sourceCues[0].cueId}]},owner),/word/i);
  }
  // Silence needs an empty repeat: unreliable word times withhold it even without a word inside.
  const {api}=fixture([candidate(0)],async()=>({speech:false,wordTiming:'missing',words:[]}));
  const ref=await translated(api);
  await api.omissions(ref,owner);
  const probe={id:'asr:0',receiptId:'958addec-19f6-4c34-91fd-f2485078a1ed'};
  const args={...ref,preflight:true};
  assert.equal((await api.review({...args,probe},owner)).wordTiming,'missing');
  await assert.rejects(api.review({...args,decisions:[{...probe,noSpeech:true}]},owner),/conflicts/);
});

test('a confirmed gap requires a verified window and the actual restored text in the current revision', async () => {
  const seen = [];
  const receiptId='958addec-19f6-4c34-91fd-f2485078a1ed';
  const {api,publications} = fixture([candidate(1400)], async (file,id,a,b) => {
    seen.push([id,a,b]);
    return {speech:true,sha256:'e'.repeat(64),wordTiming:'words',words:[{startMs:a,endMs:b,text:'sideways'}]};
  });
  const ref=await translated(api);
  await api.omissions(ref,owner);
  const decision={id:'asr:0',cueId:sourceCues[0].cueId,quote:'Сдвинь деталь.',receiptId,sourceQuote:'sideways'};
  const decide=(r,d)=>api.review({...r,preflight:true,decisions:[d]},owner);
  await assert.rejects(decide(ref,decision),/overlap/);
  await assert.rejects(decide(ref,{id:'asr:0',receiptId,noSpeech:true}),/contains speech/);
  const edit=await api.edit({...ref,changes:[{kind:'insert',afterCueId:decision.cueId,start:1400,end:1900,text:'Вбок.'}]},owner);
  const updated={...ref,expectedRevision:edit.files[0].reviewRevision};
  await assert.rejects(decide(ref,decision),/revision/);
  const {cues}=await api.review(updated,owner);
  const match={...decision,cueId:cues[1].cueId,quote:cues[1].text};
  await assert.rejects(decide(updated,{...match,receiptId:undefined}),/receipt/);
  const ok=await decide(updated,match);
  assert.equal(ok.ready,true);
  assert.deepEqual(seen.at(-1),[receiptId,1400,1900]);
  const redo=await api.edit({...updated,changes:[{kind:'update',cueId:match.cueId,text:'Вправо.'}]},owner);
  const last={...ref,expectedRevision:redo.files[0].reviewRevision};
  await api.review(last,owner);
  await assert.rejects(api.confirm(last,owner),{code:'subtitle_quality_review_required'});
  await decide(last,{...match,quote:'Вправо.'});
  const ready=await api.confirm(last,owner);
  assert.equal(ready.files[0].quality.resolved,1);
  assert.equal(ready.files[0].quality.revision,last.expectedRevision);
  assert.equal((await api.confirm(last,owner)).status,'completed');
  assert.equal(publications.length,1);
});

test('no proposals cannot hide a long gap, and a verified silent interval needs no fake subtitle', async () => {
  const {api}=fixture([],async()=>({speech:false,wordTiming:'empty',sha256:'d'.repeat(64)}));
  const ref=await translated(api);
  const edit=await api.edit({...ref,changes:[{kind:'insert',start:11000,end:12000,text:'Далее.',afterCueId:sourceCues[0].cueId}]},owner);
  const current={...ref,expectedRevision:edit.files[0].reviewRevision};
  await api.review(current,owner);
  const check=await api.review({...current,preflight:true},owner);
  assert.equal(check.ready,false);
  assert.equal(check.issues[0].kind,'timelineGap');
  const result=await api.review({...current,preflight:true,decisions:[{id:check.issues[0].id,
    receiptId:'958addec-19f6-4c34-91fd-f2485078a1ed',noSpeech:true}]},owner);
  assert.equal(result.ready,true);
  assert.equal((await api.confirm(current,owner)).files[0].output.cueCount,2);
});

test('explicit omission opt-out is recorded, not misreported as a completed analysis',async()=>{
  const {api,reads}=fixture();
  const ref=await translated(api,{...input,detectAsrOmissions:false});
  assert.equal((await api.confirm(ref,owner)).files[0].quality.detection,'disabled');
  assert.equal(reads.length,0);
});

test('removing every subtitle cannot hide an unverified speech interval',async()=>{
  const {api,publications}=fixture([candidate(1000)]);
  const ref=await translated(api);
  const empty=await api.edit({...ref,changes:[{kind:'remove',cueId:sourceCues[0].cueId}]},owner);
  const current={...ref,expectedRevision:empty.files[0].reviewRevision};
  await assert.rejects(api.confirm(current,owner),{code:'subtitle_quality_review_required'});
  await api.omissions(ref,owner);
  await assert.rejects(api.confirm(current,owner),{code:'subtitle_quality_review_required'});
  assert.equal(publications.length,0);
});

test('a candidate that changed on a repeated host read does not advance the saved cursor',async()=>{
  const rows=[candidate(0,'covered'),candidate(1000)];
  const {api,publications}=fixture(rows);
  const ref=await translated(api);
  await api.omissions({...ref,limit:1},owner);
  rows[0]={...rows[0],text:'different source'};
  await assert.rejects(api.omissions(ref,owner),/changed/);
  const report=await api.review({...ref,preflight:true},owner);
  assert.equal(report.reviewedCandidates,1);
  assert.equal(report.ready,false);
  assert.equal(publications.length,0);
});

test('preflight can page through open issues without recording decisions or changing text coverage',async()=>{
  const {api}=fixture(Array.from({length:9},(_,i)=>candidate(1000*i)));
  const ref=await translated(api);
  await api.omissions(ref,owner);
  const first=await api.review({...ref,preflight:true},owner);
  assert.equal(first.issues.length,8);
  assert.equal(first.nextOffset,8);
  const tail=await api.review({...ref,preflight:true,offset:first.nextOffset},owner);
  assert.equal(tail.nextOffset,null);
  assert.equal(tail.issues[0].id,'asr:8');
  assert.equal(tail.ready,false);
  assert.equal(tail.resolved,0);
  await assert.rejects(api.review({...ref,preflight:true,offset:99},owner),/offset/);
  await assert.rejects(api.review({...ref,preflight:true}, {sessionID:'ses_outsider'}),/not available/);
});

test('short ASR boundary drift is tolerated, a missing phrase is not',async()=>{
  const run=async intervals=>{
    const {api}=fixture([{...candidate(0),endMs:1800}],async()=>({speech:true,intervals,sha256:'a'.repeat(64),
      wordTiming:'words',words:intervals.map(([startMs,endMs],i)=>({startMs,endMs,text:i?'it':'Move'}))}));
    const ref=await translated(api);
    await api.omissions(ref,owner);
    return api.review({...ref,preflight:true,decisions:[{id:'asr:0',cueId:sourceCues[0].cueId,quote:'Сдвинь деталь.',
      sourceQuote:'Move it',receiptId:'958addec-19f6-4c34-91fd-f2485078a1ed'}]},owner);
  };
  assert.equal((await run([[0,950],[1000,1240]])).ready,true);
  await assert.rejects(run([[0,950],[1340,1760]]),/coverage/);
});

test('a real pause in the source still needs a probe after a timing edit spans it',async()=>{
  const {api,saved}=fixture([]);
  const ref=await translated(api);
  saved.get(ref.workflowId).files[0].durationMs=12000;
  const edited=await api.edit({...ref,changes:[{kind:'update',cueId:sourceCues[0].cueId,end:12000}]},owner);
  const current={...ref,expectedRevision:edited.files[0].reviewRevision};
  await api.review(current,owner);
  const report=await api.review({...current,preflight:true},owner);
  assert.equal(report.ready,false);
  assert.equal(report.issues[0].kind,'timelineGap');
  assert.equal(report.issues[0].startMs,1000);
});

test('a short deleted source cue with no replacement still needs a checked window',async()=>{
  const {api}=fixture([],async()=>({speech:true,sha256:'d'.repeat(64)}));
  const ref=await translated(api);
  const changed=await api.edit({...ref,changes:[
    {kind:'remove',cueId:sourceCues[0].cueId},
    {kind:'insert',start:1200,end:2000,text:'Дальше.'}
  ]},owner);
  const current={...ref,expectedRevision:changed.files[0].reviewRevision};
  await api.review(current,owner);
  const result=await api.review({...current,preflight:true},owner);
  assert.equal(result.ready,false);
  assert.equal(result.issues[0].kind,'removedSource');
  assert.equal(result.issues[0].startMs,0);
  await assert.rejects(api.review({...current,preflight:true,decisions:[{id:result.issues[0].id,
    receiptId:'958addec-19f6-4c34-91fd-f2485078a1ed',noSpeech:true}]},owner),/contains speech/);
  await assert.rejects(api.confirm(current,owner),{code:'subtitle_quality_review_required'});
});
