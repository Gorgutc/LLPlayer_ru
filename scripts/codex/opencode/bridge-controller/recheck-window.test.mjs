import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import test from 'node:test';
import { recheckWindow } from './project/.opencode/skills/llplayer-subtitles/recheck-window.mjs';
import * as runtime from './runtime.mjs';
import { prepareWitnesses, sha, witnessRequest } from './witness-policy.mjs';
import { createBridgeController } from './controller.mjs';
import { createWorkflowStore } from './journal.mjs';

function wave(seconds) {
  const data = Buffer.alloc(44+seconds*32000);
  data.write('RIFF'); data.writeUInt32LE(data.length-8,4); data.write('WAVEfmt ',8);
  data.writeUInt32LE(16,16); data.writeUInt16LE(1,20); data.writeUInt16LE(1,22);
  data.writeUInt32LE(16000,24); data.writeUInt32LE(32000,28); data.writeUInt16LE(2,32);
  data.writeUInt16LE(16,34); data.write('data',36); data.writeUInt32LE(data.length-44,40);
  data.writeInt16LE(-153,44); data.writeInt16LE(172,data.length-2);
  return data;
}

async function witnessFixture(t, seconds=5, language='en',quiet=false) {
  const f=await fixture(t,Array.isArray(quiet) ? quiet : quiet ? [] : [{start:.2,end:1.6,text:'Hello word.',words:[
    {start:.3,end:.6,word:'Hello'},{start:1,end:1.5,word:'word.'}]}]);
  const root=dirname(f.options.settingsPath), adapter=join(root,'fixture.py'), program=join(root,'python.exe');
  const weights=join(root,'bundle');
  await mkdir(weights);
  for (const path of [program,adapter,join(weights,'model')]) await writeFile(path,'model');
  const hash=sha('model');
  const binding={program,adapter,model:'cohere-transcribe-2.0',programSha256:hash,adapterSha256:hash,bundles:[{root:weights,files:{model:hash}}]};
  const settings=JSON.parse(await readFile(f.options.settingsPath));
  settings.witnessBindings=join(root,'local.json');
  settings.witnessProfile=join(root,'profile.json');
  const profile=JSON.parse(await readFile(new URL('./witness-g0.json',import.meta.url)));
  for (const engine of profile.engines) Object.assign(engine,{minMiB:1,peakBytes:1024});
  await writeFile(settings.witnessProfile,JSON.stringify(profile));
  await writeFile(settings.witnessBindings,JSON.stringify({'cohere-2':binding,
    tinyasr:{...binding,model:'tinyasr-v10+tinylid+silero'},
    qwen3:{...binding,model:'qwen3-asr-1.7b+forcedaligner-0.6b',bundles:[...binding.bundles,...binding.bundles]}}));
  await writeFile(f.options.settingsPath,JSON.stringify(settings));
  const plan=await prepareWitnesses(witnessRequest({scenario:'whisper-cohere'}),settings);
  const engine=plan.engines.find(x=>x.id==='cohere-2');
  const audio=wave(seconds), pcmSha256=sha(audio.subarray(44));
  const witness={engine,role:'words',scope:'speech_check',pcmSha256};
  const observed={pcmSha256,samples:seconds*16000,device:'cpu',complete:true,aligned:true,
    text:'Hello, world!',words:[{start:.3,end:.6,text:'Hello'},{start:1,end:1.5,text:'world'}],
    loadMs:100,computeMs:125,peakBytes:1000,language:null};
  const run=async (path,args,opts) => {
    if (basename(path)==='ffmpeg.exe') return writeFile(args.at(-1),audio);
    if (path!==program) return f.options.run(path,args,opts);
    assert.equal(opts.shell,false);
    assert.equal(opts.windowsHide,true);
    assert.equal(opts.env.CUDA_VISIBLE_DEVICES,'-1');
    assert.equal(opts.env.HF_HUB_OFFLINE,'1');
    assert.equal(opts.env.TRANSFORMERS_OFFLINE,'1');
    assert.equal(opts.env.NODE_OPTIONS,undefined);
    assert.deepEqual(await readFile(join(opts.cwd,'window.wav')),audio);
    assert.ok(!args.includes(f.input));
    return {stdout:JSON.stringify(observed)};
  };
  const recheck=() => recheckWindow([f.input,'0',String(seconds),language,'3'],{...f.options,run,witness});
  return {...f,engine,plan,witness,observed,recheck,run,settings,pcmSha256};
}

test('CPU witness reads every s16 sample, retains the tail beyond 35s and reports only measured timestamps', async t => {
  const f=await witnessFixture(t,41);
  f.observed.words[1]={start:39.70,end:40.50,text:'world'};
  const receipt=await f.recheck();
  assert.equal(receipt.version,2);
  assert.equal(receipt.engine,'cohere-2');
  assert.equal(receipt.pcmSha256,f.pcmSha256);
  assert.equal(receipt.samples,656000);
  assert.equal(receipt.alignment,'words');
  assert.equal(receipt.detectedLanguage,null);
  assert.equal(receipt.weightsSha256,f.engine.weightsSha256);
  assert.equal(receipt.peakBytes,1000);
  assert.equal(receipt.computeMs,125);
  assert.equal(receipt.loadMs,100);
  assert.equal(receipt.text,'Hello, world!');
  assert.equal(receipt.nativeArgs,undefined);
  assert.deepEqual(f.calls.map(x=>basename(x.file)),['ffprobe.exe']);
});

test('adapter output must finish and match the submitted sample count, PCM and CPU', async t => {
  const f=await witnessFixture(t);
  for (const [key,value] of [['complete',false],['samples',79999],['device','cuda'],['pcmSha256',sha('other')]]) {
    const original=f.observed[key];
    f.observed[key]=value;
    await assert.rejects(f.recheck(),{code:'witness_invalid_result'});
    f.observed[key]=original;
  }
  f.witness.pcmSha256=sha('a different second pass');
  await assert.rejects(f.recheck(),/PCM/);
});

test('missing, zero-duration or unaligned words retain the candidate only; an empty witness is not silence', async t => {
  const f=await witnessFixture(t);
  const original=structuredClone(f.observed);
  for (const change of [{aligned:false},{text:'Hello, uncertain world!'},
    {words:[{start:0,end:0,text:'Hello'},original.words[1]]},{words:[]}]) {
    Object.assign(f.observed,original,change);
    const r=await f.recheck();
    assert.equal(r.alignment,'missing');
    assert.equal(r.text, f.observed.text);
  }
  Object.assign(f.observed,{text:'',words:[]});
  assert.equal((await f.recheck()).alignment,'empty');
});

const owner={sessionID:'ses_practice'};
const cueId='d41fc354-14cb-4852-9ae9-1697317d9ac0';
async function reviewedWindow(t,{language='en',witnesses={scenario:'whisper-cohere'},quiet=false,timeout=false}={}) {
  const f=await witnessFixture(t,5,language,quiet);
  const store=createWorkflowStore(f.stateDirectory);
  const sourceRevision=sha(await readFile(f.input));
  const events=[];
  const calls=[];
  const controller=createBridgeController({
    store,witnessSettings:f.settings,readProbe:runtime.createProbeReader(f.stateDirectory),
    async runRecheck(args,options) {
      calls.push(options.witness?.engine?.id ?? 'whisper');
      if (timeout && options.witness) throw Object.assign(Error('test window timed out'),{killed:true});
      return recheckWindow(args,{...options,settingsPath:f.options.settingsPath,run:f.run});
    },
    async inspectMedia(mediaPath) {
      return {mediaPath,sourceRevision,streamIndex:3,sourceLanguage:language,sourceLanguageTagged:true,durationMs:5000};
    },
    async verifySource(){}, async saveSourceSrt() {events.push('original');return {state:'saved',sha256:sha('original')};},
    routes:{cpu:{
      async recognize(workflow) {
        events.push('recognize');
        const [{mediaPath}]=workflow.files;
        return {files:[{mediaPath,omissionDetection:{enabled:true,applied:true,status:'analyzed',totalCount:1},
          draft:{mediaPath,sourceCues:[{cueId,start:'00:00:00.000',end:'00:00:02.000',text:'Hello word.'}],
            totalCount:1,documentId:'255b1603-f8ef-42eb-98d1-575bf170c90f',
            jobId:'236b0432-45f8-48d8-b6cb-24d02d2ba511',revision:'a'.repeat(64),targetLanguage:'ru'}}]};
      },
      async readOmissions(file) {
        return {jobId:file.draft.jobId,omissionDetection:file.omissionDetection,nextOffset:null,
          candidates:[{kind:'gap',startMs:0,endMs:1800,text:'Hello world!'}]};
      },
    }},
  });
  const {workflowId,files:[{draftId}]}=await controller.start({
    mediaPaths:[f.input],targetLanguage:'ru',compute:'cpu',witnesses},owner);
  assert.ok(draftId);
  const ref={workflowId,draftId,offset:0};
  await controller.omissions(ref,owner);
  const {submit}=await controller.read(ref,owner);
  submit.translations[0].text='Привет, мир!';
  const status=await controller.submit(submit,owner);
  await controller.review(ref,owner);
  const check={...ref,expectedRevision:status.files[0].reviewRevision,preflight:true};
  const review=(args,ctx=owner)=>controller.review({...check,...args},ctx);
  const journal=()=>store.read(workflowId);
  return {...f,events,calls,controller,ref,check,review,journal};
}

async function checked(f, target={id:'asr:0'}, reason='words') {
  const recheck={...target,reason};
  const second=await f.review({recheck});
  assert.equal(second.status,'done');
  return f.review({recheck:{...recheck,after:second.receiptId}});
}

test('ASR: owner requests a CPU witness only after Whisper; one draft, scoped probe and verbatim decision',async t=>{
  const f=await reviewedWindow(t);
  const {review,calls,events}=f;
  const id='asr:0',recheck={id,reason:'words'};
  const before=await f.journal();
  await assert.rejects(review({recheck},{sessionID:'ses_outsider'}),/not available/);
  await assert.rejects(review({recheck,expectedRevision:'b'.repeat(64)}),/revision/);
  await assert.rejects(review({recheck:{...recheck,after:cueId}}),/previous|receipt/i);
  assert.deepEqual(calls,[]);
  const second=await review({recheck});
  assert.equal(second.engine,'whisper');
  const third=await review({recheck:{...recheck,after:second.receiptId}});
  assert.equal(third.engine,'cohere-2');
  assert.equal(third.status,'done');
  assert.equal(third.text,'Hello, world!');
  assert.equal(third.device,'cpu');
  assert.doesNotMatch(JSON.stringify(third),/python\.exe|\.py"|window\.wav|\.json"/);
  assert.equal((await review({recheck:{...recheck,after:second.receiptId}})).receiptId,third.receiptId);
  assert.deepEqual(calls,['whisper','cohere-2']);
  const receiptId=third.receiptId;
  const after=await f.journal();
  assert.deepEqual(after.files[0].draft,before.files[0].draft);
  assert.deepEqual(after.files[0].sourceSrt,before.files[0].sourceSrt);
  assert.deepEqual(after.files[0].review,before.files[0].review);
  const proof=await review({probe:{id,receiptId}});
  assert.equal(proof.sourceQuote,'Hello, world!');
  assert.equal(proof.engine,'cohere-2');
  assert.deepEqual(await f.journal(),after);
  const decision={id,receiptId,cueId,quote:'Привет, мир!'};
  await assert.rejects(review({decisions:[{...decision,sourceQuote:'Hello word.'}]}),/sourceQuote/);
  assert.equal((await review({decisions:[{...decision,sourceQuote:proof.sourceQuote}]})).ready,true);
  await assert.rejects(review({recheck}),/open|resolved/i);
  assert.deepEqual(calls,['whisper','cohere-2']);
  assert.deepEqual(events,['recognize','original']);
});

test('ASR: a term candidate is bound to a source cue and cannot certify a speech_check',async t=>{
  const f=await reviewedWindow(t);
  const result=await checked(f,{cueId},'term');
  assert.equal(result.scope,'cue');
  assert.equal(result.role,'term');
  assert.equal(result.text,'Hello, world!');
  const probe={id:'asr:0',receiptId:result.receiptId};
  await assert.rejects(f.review({probe}),/scope/);
  await assert.rejects(f.review({decisions:[{...probe,cueId,quote:'Привет, мир!',sourceQuote:result.text}]}),/scope/);
  await assert.rejects(f.review({recheck:{reason:'term',cueId,id:'asr:0'}}),/exactly/);
  await assert.rejects(f.review({recheck:{reason:'term',cueId,command:'next'}}),/exactly/);
  assert.equal((await f.review({})).ready,false);
});

test('ASR: Chinese punctuation and joined tokens survive selection and the exact quote',async t=>{
  const f=await reviewedWindow(t,{language:'zh'});
  Object.assign(f.observed,{text:'你好，世界！',words:[
    {text:'你好',start:.2,end:.7},{text:'世',start:.7,end:1.1},{text:'界',start:1.1,end:1.6}]});
  const result=await checked(f);
  assert.equal(result.alignment,'words');
  const probe={id:'asr:0',receiptId:result.receiptId};
  const proof=await f.review({probe});
  assert.equal(proof.sourceQuote,'你好，世界！');
  assert.equal(proof.words[1].join,true);
  assert.equal((await f.review({decisions:[{...probe,cueId,quote:'Привет, мир!',sourceQuote:proof.sourceQuote}]})).ready,true);
});

test('ASR: witness from a different purpose, draft, source, track, interval or configuration is rejected',async t=>{
  const f=await reviewedWindow(t);
  const r=await checked(f);
  const {files:[file]}=await f.journal();
  const read=runtime.createProbeReader(f.stateDirectory);
  const target={scope:'speech_check',key:'asr:0'};
  const probe=({source=file,from=0,to=1800,purpose='final',context=target}={})=>
    read(source,r.receiptId,from,to,purpose,context);
  assert.equal((await probe()).wordTiming,'words');
  for (const change of [{source:{...file,draftId:cueId}},{source:{...file,streamIndex:4}},
    {source:{...file,sourceRevision:'d'.repeat(64)}},{source:{...file,asrChecks:undefined}},
    {from:1},{to:1801},{purpose:'test'},{context:{...target,key:'asr:1'}}]) await assert.rejects(probe(change));
  const folder=join(f.stateDirectory,'asr-recheck',r.receiptId);
  const path=join(folder,'receipt.json'),original=await readFile(path),receipt=JSON.parse(original);
  for (const change of [{purpose:'test'},{version:1},{model:'nano'},{role:'term'},{weightsSha256:'0'.repeat(64)},
    {adapterSha256:sha('substitute')},{device:'gpu'},{windowStartSeconds:1},{engine:'tinyasr'},{pass:2}]) {
    await writeFile(path,JSON.stringify({...receipt,...change}));
    await assert.rejects(probe(),/hash|scope/);
  }
  await writeFile(path,original);
  const wav=join(folder,'window.wav'),pcm=await readFile(wav);
  pcm[46]^=1; await writeFile(wav,pcm);
  await assert.rejects(probe(),/PCM/);
  pcm[46]^=1; await writeFile(wav,pcm);
  await writeFile(join(folder,'window.json'),'{}');
  await assert.rejects(probe(),/hash/);
  await assert.rejects(f.review({decisions:[{id:'asr:0',receiptId:r.receiptId,cueId,
    quote:'Привет, мир!',sourceQuote:'Hello, world!'}]}),/hash/);
});

test('ASR: empty, missing and edge-only witness times cannot prove a quote or noSpeech',async t=>{
  for (const partial of [{text:'',words:[]},{text:'Hello missing world!'},
    {text:'edge',words:[{start:1.7,end:2.1,text:'edge'}]},
    {text:'outside',words:[{start:3,end:4,text:'outside'}]}]) {
    const f=await reviewedWindow(t);
    Object.assign(f.observed,partial);
    const {receiptId}=await checked(f);
    assert.ok(receiptId);
    const probe={id:'asr:0',receiptId};
    await assert.rejects(f.review({probe}),/complete/);
    await assert.rejects(f.review({decisions:[{...probe,noSpeech:true}]}),/complete/);
    assert.equal((await f.review({})).ready,false);
  }
});

test('ASR: single still verifies with Whisper; a failed optional witness cannot erase or restart the job',async t=>{
  const single=await reviewedWindow(t,{witnesses:{mode:'single'}});
  assert.equal((await checked(single)).code,'single');
  assert.deepEqual(single.calls,['whisper']);
  const f=await reviewedWindow(t,{witnesses:{mode:'auto'}});
  const before=await f.journal();
  await writeFile(f.settings.witnessBindings,'{}');
  const run=()=>checked(f,{id:'asr:0'},'term');
  const r=await run();
  assert.equal(r.status,'skipped');
  assert.equal(r.code,'witness_binding_changed');
  assert.equal((await run()).code,r.code);
  assert.deepEqual(f.calls,['whisper','cohere-2']);
  const after=await f.journal();
  assert.equal(after.files[0].asr.last.code,r.code);
  assert.equal((await f.review({})).ready,false);
  assert.deepEqual(after.files[0].draft,before.files[0].draft);
  assert.deepEqual(f.events,['recognize','original']);
});

test('ASR: a presence hint is not a quote; require confirmed speech before selecting short English',async t=>{
  const f=await reviewedWindow(t,{witnesses:{mode:'auto'},quiet:true});
  const presence=await checked(f);
  assert.equal(presence.engine,'tinyasr');
  assert.equal(presence.role,'speech');
  const id='asr:0';
  const proof=await f.review({probe:{id,receiptId:presence.receiptId}});
  assert.equal(proof.speech,true);
  assert.equal(proof.sourceQuote,undefined);
  await assert.rejects(f.review({decisions:[{id,receiptId:presence.receiptId,cueId,
    quote:'Привет, мир!',sourceQuote:'Hello, world!'}]}),/word times/);
  const check=await f.review({recheck:{id,reason:'words',after:presence.receiptId}});
  assert.equal(check.engine,'qwen3');
  assert.deepEqual(f.calls,['whisper','tinyasr','qwen3']);
  const after=await f.controller.status({action:'find',workflowId:f.ref.workflowId},owner);
  assert.equal(after.files[0].asr.last.engine,'qwen3');
  assert.equal(after.files[0].asr.actual,'sequential');
  assert.equal(after.files[0].asr.windows,3);
  assert.deepEqual(f.events,['recognize','original']);
});

test('ASR: noSpeech remains possible only after the mandatory Whisper window; never use a witness for it',async t=>{
  const f=await reviewedWindow(t,{witnesses:{mode:'single'},quiet:true});
  const id='asr:0';
  const {receiptId}=await f.review({recheck:{id,reason:'speech'}});
  const probe=await f.review({probe:{id,receiptId}});
  assert.equal(probe.wordTiming,'empty');
  assert.equal(probe.engine,'whisper');
  assert.equal((await f.review({decisions:[{id,receiptId,noSpeech:true}]})).ready,true);
});

test('ASR: profile drift cannot change the accepted mandatory pass',async t=>{
  const f=await reviewedWindow(t,{witnesses:{mode:'single'}});
  f.profile.FasterWhisper.ExtraArguments='--device cpu --threads 2';
  await writeFile(f.profilePath,JSON.stringify(f.profile));
  const result=await f.review({recheck:{id:'asr:0',reason:'speech'}});
  assert.equal(result.status,'failed');
  assert.equal(result.code,'witness_profile_changed');
  assert.equal((await f.review({})).ready,false);
});

test('ASR: a positive presence check contradicts a silent Whisper window even after transfer',async t=>{
  const f=await reviewedWindow(t,{witnesses:{mode:'auto'},quiet:true});
  const id='asr:0';
  const second=await f.review({recheck:{id,reason:'speech'}});
  const third=await f.review({recheck:{id,reason:'speech',after:second.receiptId}});
  assert.equal(third.status,'done');
  const other={sessionID:'ses_next'};
  const {workflowId}=f.ref;
  const found=await f.controller.status({action:'find',workflowId},other);
  const next=await f.controller.status({action:'resume',workflowId,expectedVersion:found.version},other);
  await assert.rejects(f.review({expectedRevision:next.files[0].reviewRevision,
    decisions:[{id,receiptId:second.receiptId,noSpeech:true}]},other),/conflict|speech/i);
});

test('ASR: incomplete Whisper times cannot turn unaligned speech into silence',async t=>{
  const f=await reviewedWindow(t,{quiet:[{start:0,end:4,text:'Hello world',
    words:[{start:3,end:4,word:'world'}]}]});
  const id='asr:0';
  const second=await f.review({recheck:{id,reason:'speech'}});
  const probe={id,receiptId:second.receiptId};
  assert.equal((await f.review({probe})).wordTiming,'missing');
  await assert.rejects(f.review({decisions:[{...probe,noSpeech:true}]}),/contains speech|incomplete/);
  assert.equal((await f.review({})).ready,false);
});

test('ASR: speech in context alone does not contradict silence in the checked interval',async t=>{
  const f=await reviewedWindow(t,{witnesses:{mode:'auto'},quiet:true});
  Object.assign(f.observed,{text:'Outside.',words:[{start:3,end:4,text:'Outside'}]});
  const id='asr:0';
  const second=await f.review({recheck:{id,reason:'speech'}});
  const other=await f.review({recheck:{id,reason:'speech',after:second.receiptId}});
  assert.equal(other.engine,'tinyasr');
  await assert.rejects(f.review({probe:{id,receiptId:other.receiptId}}),/complete/);
  const closed=await f.review({decisions:[{id,receiptId:second.receiptId,noSpeech:true}]});
  assert.equal(closed.ready,true);
});

test('ASR: the whisper-cohere pair asks the profile presence engine; speech without word times goes straight to Cohere',async t=>{
  const id='asr:0';
  const quiet=await reviewedWindow(t,{quiet:true});
  const repeat=await quiet.review({recheck:{id,reason:'speech'}});
  assert.equal(repeat.engine,'whisper');
  const presence=await quiet.review({recheck:{id,reason:'speech',after:repeat.receiptId}});
  assert.equal(presence.engine,'tinyasr');
  assert.equal(presence.status,'done');
  const words=await quiet.review({recheck:{id,reason:'words',after:presence.receiptId}});
  assert.equal(words.engine,'cohere-2');
  assert.equal(words.status,'done');
  assert.deepEqual(quiet.calls,['whisper','tinyasr','cohere-2']);
  const f=await reviewedWindow(t,{quiet:[{start:0,end:4,text:'Hello world'}]});
  const second=await f.review({recheck:{id,reason:'words'}});
  const third=await f.review({recheck:{id,reason:'words',after:second.receiptId}});
  assert.equal(third.engine,'cohere-2');
  assert.equal(third.role,'short');
  assert.equal(third.status,'done');
  assert.deepEqual(f.calls,['whisper','cohere-2']);
  const asked=await f.review({recheck:{id,reason:'speech',after:second.receiptId}});
  assert.equal(asked.engine,'tinyasr');
  assert.deepEqual(f.calls,['whisper','cohere-2','tinyasr']);
  // A failed profile fallback is a skipped optional check, not a failed explicit request.
  await writeFile(quiet.settings.witnessBindings,'{}');
  const cueRepeat=await quiet.review({recheck:{cueId,reason:'speech'}});
  const fallen=await quiet.review({recheck:{cueId,reason:'speech',after:cueRepeat.receiptId}});
  assert.equal(fallen.engine,'tinyasr');
  assert.equal(fallen.status,'skipped');
  assert.equal(fallen.code,'witness_binding_changed');
  assert.equal(fallen.retryable,true);
});

test('ASR: a zero-length word leaves the check without word times instead of voiding it, and the third pass still runs',async t=>{
  const f=await reviewedWindow(t,{quiet:[{start:0,end:2,text:'Hello world',words:[
    {start:.3,end:.8,word:'Hello'},{start:1,end:1,word:'world'}]}]});
  const id='asr:0';
  const second=await f.review({recheck:{id,reason:'words'}});
  assert.equal(second.status,'done');
  const proof=await f.review({probe:{id,receiptId:second.receiptId}});
  assert.equal(proof.speech,true);
  assert.equal(proof.wordTiming,'missing');
  const third=await f.review({recheck:{id,reason:'words',after:second.receiptId}});
  assert.equal(third.engine,'cohere-2');
  assert.equal(third.status,'done');
  const cue=await f.review({recheck:{cueId,reason:'term'}});
  assert.equal(cue.status,'done');
  const term=await f.review({recheck:{cueId,reason:'term',after:cue.receiptId}});
  assert.equal(term.engine,'cohere-2');
  assert.equal(term.role,'term');
  assert.equal(term.status,'done');
  assert.deepEqual(f.calls,['whisper','cohere-2','whisper','cohere-2']);
  // The same defect outside the checked interval does not withhold silence from a pause.
  const away=await reviewedWindow(t,{quiet:[{start:3,end:3.2,text:'x',words:[{start:3,end:3,word:'x'}]}]});
  const repeat=await away.review({recheck:{id,reason:'speech'}});
  const quiet=await away.review({probe:{id,receiptId:repeat.receiptId}});
  assert.equal(quiet.speech,false);
  assert.equal(quiet.wordTiming,'empty');
  assert.equal((await away.review({decisions:[{id,receiptId:repeat.receiptId,noSpeech:true}]})).ready,true);
});

test('ASR: timeout stays unresolved; a repeated request cannot start another process',async t=>{
  const f=await reviewedWindow(t,{timeout:true});
  const result=await checked(f);
  assert.equal(result.code,'timeout');
  assert.equal(result.retryable,false);
  assert.equal((await checked(f)).attemptId,result.attemptId);
  assert.equal((await f.review({})).ready,false);
  assert.deepEqual(f.calls,['whisper','cohere-2']);
});

test('ASR: redo retains previous evidence only in history, not in find for the new draft',async t=>{
  const f=await reviewedWindow(t);
  const old=await checked(f);
  const {workflowId,draftId}=f.ref;
  const first=await f.controller.status({action:'find',workflowId},owner);
  const redo=await f.controller.status({action:'redo',workflowId,draftId,expectedVersion:first.version},owner);
  const found=await f.controller.status({action:'find',workflowId},owner);
  assert.notEqual(redo.files[0].draftId,draftId);
  assert.equal(found.files[0].asr.last,undefined);
  assert.equal(found.files[0].asr.windows,undefined);
  assert.equal(found.files[0].asr.actual,'single');
  const [file]=(await f.journal()).files;
  assert.equal(file.asrChecks,undefined);
  assert.equal(file.history.at(-1).asr.last.receiptId,old.receiptId);
  assert.deepEqual(f.events,['recognize','original']);
});

test('ASR: retry only a known failed check by its attempt ID after the original profile is restored',async t=>{
  const f=await reviewedWindow(t);
  const profile=await readFile(f.profilePath);
  await writeFile(f.profilePath,'{}');
  const recheck={id:'asr:0',reason:'words'};
  const failed=await f.review({recheck});
  assert.equal(failed.status,'failed');
  assert.ok(failed.attemptId);
  await writeFile(f.profilePath,profile);
  assert.equal((await f.review({recheck})).status,'failed');
  await assert.rejects(f.review({recheck:{...recheck,retry:cueId}}),/retry/);
  const retry={...recheck,retry:failed.attemptId};
  const done=await f.review({recheck:retry});
  assert.equal(done.status,'done');
  assert.equal((await f.review({recheck:retry})).receiptId,done.receiptId);
  assert.equal((await f.review({recheck})).receiptId,done.receiptId);
  assert.deepEqual(f.calls,['whisper','whisper']);
  assert.deepEqual(f.events,['recognize','original']);
});

test('ASR: an interrupted attempt stays pending; no implicit or explicit duplicate launch',async t=>{
  const f=await reviewedWindow(t);
  const recheck={id:'asr:0',reason:'words'};
  const store=createWorkflowStore(f.stateDirectory);
  const record=await f.journal();
  const attemptId='a0000241-1487-4bda-9b72-6728d18593a0';
  record.files[0].asrChecks=[{attemptId,pass:2,draftId:f.ref.draftId,scope:'speech_check',key:'asr:0',
    startMs:0,endMs:1800,fromMs:0,toMs:5000,engine:'whisper',reason:'words',device:'cpu',status:'pending'}];
  await store.withLock(f.ref.workflowId,({write})=>write(record));
  assert.equal((await f.review({recheck})).status,'pending');
  await assert.rejects(f.review({recheck:{...recheck,retry:attemptId}}),/retry/);
  assert.deepEqual(f.calls,[]);
});

async function fixture(t, segments = [{ start: 1.25, end: 2.5, text: ' recovered words ' }]) {
  const root = await mkdtemp(join(tmpdir(), 'llplayer-recheck-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mediaRoot = join(root, 'originals');
  const testRoot = join(mediaRoot, 'probes');
  const modelRoot = join(root, 'models');
  const cpu = join(root, 'cpu');
  const stateDirectory = join(root, 'state');
  const model = join(modelRoot, 'faster-whisper-large-v3');
  for (const path of [testRoot, model, cpu, stateDirectory]) await mkdir(path, { recursive: true });
  const input = join(mediaRoot, 'lesson.wav');
  const testInput = join(testRoot, 'probe.wav');
  const unrelated = join(root, 'unrelated.wav');
  const ffprobe = join(root, 'ffprobe.exe');
  const ffmpeg = join(root, 'ffmpeg.exe');
  const engine = join(root, 'faster-whisper-xxl.exe');
  for (const path of [input, testInput, unrelated, ffmpeg, ffprobe, engine,
    ...['config.json', 'model.bin', 'preprocessor_config.json', 'tokenizer.json', 'vocabulary.json']
      .map(name => join(model, name))]) await writeFile(path, 'fixture');
  const settingsPath = join(root, 'runtime-settings.json');
  await writeFile(settingsPath, JSON.stringify({
    stateDirectory, mediaRoots: [mediaRoot], testMediaRoots: [testRoot], ffprobe, cpu: { configDirectory: cpu },
  }));
  const profilePath = join(cpu, 'LLPlayer.Recognition.json');
  const profile = {
    ASREngine: 'FasterWhisper',
    Whisper: { Translate: false, LanguageDetection: true },
    FasterWhisper: {
      UseManualEngine: true, ManualEnginePath: engine, UseManualModel: true, ManualModelDir: modelRoot,
      Model: 'large-v3', AntiHallucination: true, Prompt: '',
      ExtraArguments: '--device cpu --compute_type float32 --threads 16 --hallucination_silence_threshold 3',
    },
  };
  await writeFile(profilePath, JSON.stringify(profile));
  const calls = [];
  const run = async (file, args, options) => {
    calls.push({ file, args, options });
    if (relative(file, ffprobe) === '') return { stdout: JSON.stringify({
      format: { duration: '45.5' }, streams: [{ index: 3 }, { index: 8, disposition: { default: 1 } }],
    }) };
    if (relative(file, ffmpeg) === '') {
      await writeFile(args.at(-1), 'derived PCM');
      return { stdout: '' };
    }
    assert.equal(relative(file, engine), '');
    const outputDir = args[args.indexOf('--output_dir') + 1];
    await writeFile(join(outputDir, 'window.json'), JSON.stringify({
      language: 'en', segments,
    }));
    return { stdout: '' };
  };
  const options = { settingsPath, run };
  return { input, testInput, unrelated, calls, options, profilePath, profile, stateDirectory };
}

test('isolates the CPU prompt override and reports only absolute-time candidates', async t => {
  const f = await fixture(t);
  const before = await readFile(f.profilePath);
  const result = await recheckWindow([f.input, '7.25', '20', 'en', '3'], f.options);
  const [, extract, native] = f.calls;
  assert.deepEqual(extract.args.slice(extract.args.indexOf('-map'), extract.args.indexOf('-map') + 2), ['-map', '0:3']);
  assert.deepEqual(native.args.slice(native.args.indexOf('--initial_prompt'), native.args.indexOf('--initial_prompt') + 2),
    ['--initial_prompt', 'None']);
  assert.equal(native.args.filter(arg => arg === '--initial_prompt').length, 1);
  for (const [flag, value] of [['--device', 'cpu'], ['--threads', '16'],
    ['--no_speech_threshold', '0.4'], ['--hallucination_silence_threshold', '3']]) {
    assert.equal(native.args[native.args.indexOf(flag) + 1], value);
  }
  assert.equal(native.options.env.HF_HUB_OFFLINE, '1');
  assert.equal(native.options.env.TRANSFORMERS_OFFLINE, '1');
  assert.equal(native.options.shell, false);
  assert.equal(result.kind, 'recognition-candidate');
  assert.equal(result.streamIndex, 3);
  assert.deepEqual(result.segments, [{ startSeconds: 8.5, endSeconds: 9.75, text: 'recovered words' }]);
  assert.equal(basename(dirname(result.receiptPath)), basename(result.outputDirectory));
  assert.deepEqual((await readdir(result.outputDirectory)).sort(), ['receipt.json', 'window.json', 'window.wav']);
  assert.deepEqual(await readFile(f.profilePath), before);
  assert.equal(await readFile(f.input, 'utf8'), 'fixture');
});

test('uses the default track, omits explicit language for auto, and does not publish', async t => {
  const f = await fixture(t);
  const result = await recheckWindow([f.input, '0', '10', 'auto'], f.options);
  assert.equal(result.streamIndex, 8);
  assert.ok(!f.calls.at(-1).args.includes('--language'));
  assert.equal(f.calls.at(-1).args[f.calls.at(-1).args.indexOf('--output_format') + 1], 'json');
});

test('probe evidence is bound to the source, track, time, on-disk bytes and a local receipt UUID', async t => {
  const f=await fixture(t);
  const receipt=await recheckWindow([f.input,'7.25','20','en','3'],f.options);
  const id=basename(receipt.outputDirectory);
  assert.equal(receipt.receiptId,id);
  const read=runtime.createProbeReader(f.stateDirectory);
  const file={mediaPath:f.input,sourceRevision:receipt.sourceSha256,streamIndex:3};
  assert.equal((await read(file,id,8500,9750)).speech,true);
  assert.equal((await read(file,id,10000,14000)).speech,false);
  await assert.rejects(read(file,'../'+id,8500,9750),/receipt/i);
  await assert.rejects(read(file,id,7000,9750),/window/i);
  await assert.rejects(read({...file,streamIndex:8},id,8500,9750),/source|track/i);
  await assert.rejects(read({...file,sourceRevision:'f'.repeat(64)},id,8500,9750),/source/i);
  await assert.rejects(read({...file,mediaPath:f.unrelated},id,8500,9750),/source/i);
  await writeFile(receipt.rawJsonPath,'{"segments":[]}');
  await assert.rejects(read(file,id,8500,9750),/hash|changed/i);
});

test('extracts only the words of a gap, clipping times and assigning a shared midpoint once', async t => {
  const f=await fixture(t,[{start:0,end:5,text:'Check the light first, alright? So, move it.',words:[
    {start:1,end:2.06,word:' first,'}, {start:2.22,end:2.44,word:' alright?'},
    {start:2.56,end:2.92,word:' So,'}, {start:3,end:3.42,word:' move'}]}]);
  const r=await recheckWindow([f.input,'5.25','10.25','en','3'],f.options);
  const read=runtime.createProbeReader(f.stateDirectory);
  const probe=(a,b)=>read({mediaPath:f.input,streamIndex:3,sourceRevision:r.sourceSha256},r.receiptId,a,b);
  const gap=await probe(7349,8129);
  assert.deepEqual(gap.words,[{startMs:7470,endMs:7690,text:'alright?'},{startMs:7810,endMs:8129,text:'So,'}]);
  assert.deepEqual((await probe(7349,7990)).words.map(w=>w.text),['alright?']);
  assert.deepEqual((await probe(7990,8250)).words,[{startMs:7990,endMs:8170,text:'So,'}]);
  const edge=await probe(8129,8250);
  assert.equal(edge.speech,false);
  assert.equal(edge.wordTiming,'empty');
  assert.deepEqual(edge.words,[]);
  assert.equal((await probe(7310,7470)).speech,false);
});

test('a word that only touches the interval edge is the neighbour cue onset drift, not speech inside a pause', async t=>{
  // Lesson 17: the repeat put "Let's" 180 ms before the next cue; the 9.7 s pause itself holds no word.
  const f=await fixture(t,[{start:4,end:4.95,text:"Let's rest.",words:[
    {start:4,end:4.45,word:"Let's"},{start:4.7,end:4.95,word:'rest.'}]}]);
  const r=await recheckWindow([f.input,'5.25','10.25','en','3'],f.options);
  const read=runtime.createProbeReader(f.stateDirectory);
  const probe=(a,b)=>read({mediaPath:f.input,streamIndex:3,sourceRevision:r.sourceSha256},r.receiptId,a,b);
  for (const end of [9430,9450,9475]) {
    const pause=await probe(8000,end);
    assert.equal(pause.speech,false);
    assert.equal(pause.wordTiming,'empty');
  }
  const onset=await probe(8000,9476);
  assert.equal(onset.wordTiming,'words');
  assert.deepEqual(onset.words.map(w=>w.text),["Let's"]);
  // A long timed word follows the same rule: only its midpoint decides.
  const g=await fixture(t,[{start:4.35,end:5.15,text:"Let's",words:[{start:4.35,end:5.15,word:"Let's"}]}]);
  const s=await recheckWindow([g.input,'5.25','10.25','en','3'],g.options);
  const readG=async(a,b)=>runtime.createProbeReader(g.stateDirectory)(
    {mediaPath:g.input,streamIndex:3,sourceRevision:s.sourceSha256},s.receiptId,a,b);
  assert.equal((await readG(8000,9930)).speech,false);
  assert.equal((await readG(8000,10001)).wordTiming,'words');
  // A word that covers the whole interval is speech inside it wherever its midpoint lies.
  const covered=await readG(9600,9700);
  assert.equal(covered.speech,true);
  assert.deepEqual(covered.words,[{startMs:9600,endMs:9700,text:"Let's"}]);
  // A segment without word times stays conservative: any overlap is speech that cannot be quoted.
  const h=await fixture(t,[{start:4.25,end:5.2,text:'Okay, rest.'}]);
  const u=await recheckWindow([h.input,'5.25','10.25','en','3'],h.options);
  const untimed=await runtime.createProbeReader(h.stateDirectory)(
    {mediaPath:h.input,streamIndex:3,sourceRevision:u.sourceSha256},u.receiptId,8000,9730);
  assert.equal(untimed.speech,true);
  assert.equal(untimed.wordTiming,'missing');
  assert.deepEqual((await probe(9300,10250)).words.map(w=>w.text),["Let's",'rest.']);
});

test('only the neighbour cues boundary words inside a pause are not missed speech, whichever engine hears them there', async t=>{
  // Lesson 17 again: TinyASR and Cohere both placed the previous cue's last word about 400 ms into the pause.
  const run = async words => {
    const f=await fixture(t,[{start:words[0].start,end:words.at(-1).end,text:words.map(w=>w.word).join(' '),words}]);
    const r=await recheckWindow([f.input,'5.25','10.25','en','3'],f.options);
    const file={mediaPath:f.input,streamIndex:3,sourceRevision:r.sourceSha256,draft:{sourceCues:[
      {cueId:'a',start:'00:00:06.640',end:'00:00:08.000',text:'not make it smaller.'},
      {cueId:'b',start:'00:00:09.730',end:'00:00:11.000',text:"Let's try to loft these."}]}};
    return {r,file,read:runtime.createProbeReader(f.stateDirectory)};
  };
  const gap={scope:'speech_check',key:'gap:8000'}, removed={scope:'speech_check',key:'removed:1'};
  const bleed=await run([{start:2.8,end:3.2,word:'smaller.'},{start:4,end:4.45,word:"Let's"}]);
  const pause=await bleed.read(bleed.file,bleed.r.receiptId,8000,9730,'final',gap);
  assert.equal(pause.speech,false);
  assert.equal(pause.wordTiming,'empty');
  // The same words under another item (a removed cue, a detector candidate) stay speech of its own.
  assert.equal((await bleed.read(bleed.file,bleed.r.receiptId,8000,9730,'final',removed)).speech,true);
  // Without the source cues the same words stay speech: the attribution needs the neighbours.
  assert.equal((await bleed.read({...bleed.file,draft:undefined},bleed.r.receiptId,8000,9730,'final',gap)).speech,true);
  // A word of its own inside the interval keeps every word, boundary words included.
  const own=await run([{start:2.8,end:3.2,word:'smaller.'},{start:3.3,end:3.6,word:'Hello'}]);
  const mixed=await own.read(own.file,own.r.receiptId,8000,9730,'final',gap);
  assert.equal(mixed.speech,true);
  assert.deepEqual(mixed.words.map(w=>w.text),['smaller.','Hello']);
});

test('an untimed segment is neither scoped words nor silence; malformed word evidence is rejected', async t => {
  for(const words of [undefined,[],[{start:1.25,end:2.5}], [{start:1.5,end:1.1,word:'broken'}]]) {
    const f=await fixture(t,[{start:1.25,end:2.5,text:'Context with no reliable words.',words}]);
    const r=await recheckWindow([f.input,'0','10','en','3'],f.options);
    const read=runtime.createProbeReader(f.stateDirectory);
    const probe=read({mediaPath:f.input,streamIndex:3,sourceRevision:r.sourceSha256},r.receiptId,1300,1800);
    if(words?.length) await assert.rejects(probe,/word|timestamp/i);
    else {
      const proof=await probe;
      assert.equal(proof.speech,true);
      assert.equal(proof.wordTiming,'missing');
      assert.deepEqual(proof.words,[]);
    }
  }
});

test('the explicit test window is limited to configured test media', async t => {
  const f=await fixture(t);
  await assert.rejects(recheckWindow([f.input,'0','10','en','--test'],f.options));
  await assert.rejects(recheckWindow([f.unrelated,'0','10','en','--test'],f.options));
  assert.equal(f.calls.length,0);
  const receipt=await recheckWindow([f.testInput,'0','10','en','3','--test'],f.options);
  assert.equal(receipt.purpose,'test');
  assert.equal(receipt.streamIndex,3);
  const read=runtime.createProbeReader(f.stateDirectory);
  const file={mediaPath:f.testInput,sourceRevision:receipt.sourceSha256,streamIndex:3};
  assert.equal((await read(file,receipt.receiptId,0,10000,'test')).speech,true);
  await assert.rejects(read(file,receipt.receiptId,0,10000,'final'),/purpose/);
});

test('rejects out-of-policy input before processing', async t => {
  const f = await fixture(t);
  for (const argv of [
    [f.input, '0', '121', 'en'], [f.input, '5', '5', 'en'], [f.input, '0', '5', 'English'],
    [f.input, '0', '50', 'en'], [f.input, '0', '5', 'en', '6'], [f.input, '-1', '5', 'en'],
    [f.unrelated, '0', '5', 'en'], [f.testInput, '0', '5', 'en'],
  ]) await assert.rejects(recheckWindow(argv, f.options));
  assert.ok(f.calls.every(call => basename(call.file) === 'ffprobe.exe'));
  assert.deepEqual(await readdir(f.stateDirectory), []);
});

test('rejects unfamiliar CPU profile flags without launching native commands', async t => {
  const f = await fixture(t);
  f.profile.FasterWhisper.ExtraArguments += ' --output_dir unexpected';
  await writeFile(f.profilePath, JSON.stringify(f.profile));
  await assert.rejects(recheckWindow([f.input, '0', '5', 'en'], f.options), /profile/i);
  assert.deepEqual(f.calls, []);
});
