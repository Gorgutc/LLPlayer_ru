import assert from 'node:assert/strict';
import {mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {prepareWitnesses,sha,witnessRequest,fileRoute} from './witness-policy.mjs';
import {reviewWindow} from './witness-window.mjs';
import {createBridgeController} from './controller.mjs';
import {createGpuRoute} from './gpu-route.mjs';
import {createWorkflowStore} from './journal.mjs';
import {resolveItems} from './quality.mjs';
import * as runtime from './runtime.mjs';
import {randomUUID} from 'node:crypto';

async function fixture(t) {
  const home=await realpath(await mkdtemp(join(tmpdir(),'gpu-policy-')));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const gpuWitnessProfile=join(home,'LLPlayer.Witnesses.json');
  const engine={model:'cohere-transcribe-2.0',family:'cohere',languages:['en','zh'],roles:['term','short','words'],
    maxTotalMs:1800000,peakMiB:9000,reserveMiB:2048,timeoutMs:60000,coverage:'omissions',
    pair:{primaryModel:'large-v3',observedMiB:13785,evidenceSha256:'e'.repeat(64)}};
  const data={schema:1,engines:{'cohere-2':engine},rules:{en:'cohere-2',zh:'cohere-2'}};
  const commit=()=>writeFile(gpuWitnessProfile,JSON.stringify(data));
  await commit();
  const plan=(input,compute='gpu')=>prepareWitnesses(witnessRequest(input),{gpuWitnessProfile},undefined,compute);
  const file={mediaPath:'file',sourceLanguageTagged:true,sourceLanguage:'en',durationMs:7440};
  return {plan,data,file,engine,commit,gpuWitnessProfile};
}

test('GPU witnesses: new assignments pin per-file policy, never infer a language or change past choices',async t=>{
  const {plan,file,engine,commit,gpuWitnessProfile}=await fixture(t);
  const accepted=await plan({mode:'auto'});
  const original=fileRoute(accepted,file);
  assert.deepEqual(original.gpu,{engine:'cohere-2',model:engine.model,mode:'sequential',coverage:'omissions',durationMs:7440,
    profileSha256:sha(await readFile(gpuWitnessProfile)),required:false});
  assert.equal(fileRoute(accepted,{...file,sourceLanguage:'ru'}).gpu,undefined);
  assert.equal(fileRoute(accepted,{...file,sourceLanguageTagged:false}).gpu,undefined);
  assert.equal(fileRoute(accepted,{...file,sourceLanguageTagged:false,detectedSourceLanguage:'en'},true).gpu,undefined);
  assert.equal(fileRoute(await plan({mode:'auto'},'cpu'),file).gpu,undefined);
  assert.equal(fileRoute(await plan({mode:'single'}),file).gpu,undefined);
  engine.coverage='full';await commit();
  assert.deepEqual(fileRoute(accepted,file).gpu,original.gpu);
  assert.equal(fileRoute(await plan({mode:'sequential',fourth:'cohere-2'}),file).gpu.coverage,'full');
  assert.equal(JSON.stringify(accepted).includes(gpuWitnessProfile),false);
});

test('GPU witnesses: only an approved schema 4 start may outlive the one-hour client default',async t=>{
  const config=await fixture(t);
  for (const mode of ['single','sequential','parallel']) {
    const policy=await config.plan({mode});
    const files=Array.from({length:6},(_,i)=>{
      const source={...config.file,mediaPath:join(tmpdir(),`course-${i}.mkv`),durationMs:720000,
        streamIndex:0,sourceRevision:sha(`source ${i}`)};
      return {...source,asr:fileRoute(policy,source)};
    });
    const sessionId='ses_LongBatch';
    const flow={workflowId:randomUUID(),sessionId,compute:'gpu',purpose:'test',detectAsrOmissions:true,
      targetLanguage:'ru',files,witnessPlan:policy};
    const ctx={verifyRequestedModel:async()=>{},nativeRoute:{provider:'strata',model:'test',sessionId}};
    const calls=[];
    const route=createGpuRoute({resolveLocalRoute:c=>c.nativeRoute,
      provision:async ({batchId,files,detectAsrOmissions,purpose,targetLanguage})=>({
        binding:{instanceId:randomUUID()},plan:{schema:purpose?4:3,batchId,files,purpose,targetLanguage,detectAsrOmissions}}),
      broker:{run:async binding=>{calls.push(binding);throw Error('lost acknowledgement');},status:async()=>null},
      readBrokerJournal:assert.fail,connectDraft:assert.fail});
    const run=()=>route.recognize(flow,state=>{flow.routeState=state;},ctx);
    await assert.rejects(run(),{code:'gpu_settlement_unconfirmed'});
    assert.equal((await run()).pending,true);
    assert.equal(calls.length,1);
    assert.equal(calls[0].preemptible,false);
    assert.equal(calls[0].deadlineMs,mode==='single'?undefined:6*3600_000);
    assert.equal(Object.hasOwn(flow.routeState.plan,'deadlineMs'),false);
  }
});

test('GPU witnesses: require an approved pair and compatible track before explicit parallel work',async t=>{
  const {plan,file,engine,commit}=await fixture(t);
  const pair={mode:'parallel',fourth:'cohere-2'};
  await assert.rejects(plan(pair,'cpu'),/GPU|parallel/i);
  const allowed=await plan(pair);
  const result=fileRoute(allowed,file);
  assert.equal(result.gpu.mode,'parallel');
  assert.equal(result.gpu.coverage,'full');
  assert.equal(result.gpu.required,true);
  for (const bad of [{sourceLanguage:'ru'},{sourceLanguageTagged:false},{durationMs:1800001}])
    assert.throws(()=>fileRoute(allowed,{...file,...bad}),/witness|GPU|language/i);
  delete engine.pair;await commit();
  const denied=await plan(pair);
  assert.throws(()=>fileRoute(denied,file),{code:'witness_parallel_unavailable'});
  const auto=await plan({mode:'auto'});
  assert.equal(fileRoute(auto,file).gpu.mode,'sequential');
  assert.throws(()=>witnessRequest({mode:'single',fourth:'cohere-2'}),/single/i);
});

test('GPU witnesses: overriding only the CPU pass must leave the GPU rule intact',async t=>{
  const {plan,file}=await fixture(t);
  const scheduled=await plan({mode:'sequential'});
  const changed={...scheduled,request:witnessRequest({mode:'sequential',third:'qwen3'})};
  assert.deepEqual(fileRoute(changed,file).gpu,fileRoute(scheduled,file).gpu);
  const other={...scheduled,gpuPreset:'cohere-2',gpu:{...scheduled.gpu,rules:{en:'other'}}};
  assert.equal(fileRoute(other,file).gpuSkip,'witness_preset_unavailable');
});

test('GPU witnesses: disabling omissions never re-enables the prepared pass when accepting the draft',async t=>{
  const {gpuWitnessProfile,file}=await fixture(t);
  const root=join(gpuWitnessProfile,'..'),mediaPath=join(root,'test.mkv');
  let starts=0;
  const controller=createBridgeController({store:createWorkflowStore(root),witnessSettings:{gpuWitnessProfile},
    inspectMedia:async()=>({...file,mediaPath,streamIndex:0,sourceRevision:sha('input')}),
    verifySource:async()=>{},routes:{gpu:{recognize:async w=>{
      starts++;
      assert.equal(w.files[0].asr.gpu,undefined);
      return {files:[{mediaPath,draft:{mediaPath,jobId:randomUUID(),documentId:randomUUID(),revision:sha('draft'),
        targetLanguage:'ru',totalCount:1,sourceCues:[{cueId:randomUUID(),start:'00:00:00.000',end:'00:00:01.200',text:'Word.'}]}}]};
    }}}});
  const args={mediaPaths:[mediaPath],purpose:'test',targetLanguage:'ru',compute:'gpu',detectAsrOmissions:false};
  const ctx={sessionID:'ses_NoOmissions'};
  await assert.rejects(controller.start({...args,witnesses:{fourth:'cohere-2'}},ctx),/requires omission/);
  assert.equal(starts,0);
  const result=await controller.start({...args,witnesses:{}},ctx);
  assert.equal(result.status,'awaitingTranslation');
  assert.equal(starts,1);
  assert.equal(result.files[0].asr.gpu,undefined);
  assert.equal(result.files[0].asr.gpuSkip,'witness_omissions_disabled');
});

test('GPU witnesses: prepared speech prevents a silence decision and incomplete words remain open',async()=>{
  const cueId=randomUUID();
  const cue={cueId,start:'00:00:00.000',end:'00:00:01.200',text:'Word.'};
  const file={durationMs:1200,draftId:randomUUID(),gpuReceipt:{},draft:{sourceCues:[cue]},
    review:{seenCueIds:[cueId],cues:[{cueId,start:0,end:1200,text:'Слово.'}],revision:sha('r')},
    accepted:[{offset:0,cues:[{cueId,text:'Слово.'}]}],speech:[{kind:'gap',startMs:0,endMs:1000}],
    omissionDetection:{enabled:true,applied:true,status:'analyzed',totalCount:1}};
  const decide=(evidence,probe=async()=>({speech:false,pass:2,wordTiming:'empty'}))=>
    resolveItems(file,true,[{id:'asr:0',receiptId:randomUUID(),noSpeech:true}],probe,'test',async()=>evidence);
  await assert.rejects(decide({speech:true,alignment:'words'}),/prepared GPU/);
  await assert.rejects(decide({speech:false,alignment:'missing'}),/incomplete/);
  // Silence needs a repeat that is empty, not one whose word times are unreliable.
  await assert.rejects(decide({speech:false,alignment:'empty'},async()=>({speech:false,pass:2,wordTiming:'missing'})),/conflicts/);
  assert.equal(file.review.decisions,undefined);
  await decide({speech:false,alignment:'empty'});
  assert.equal(file.review.decisions[0].noSpeech,true);
});

test('GPU witnesses: read only settled, scoped evidence after the mandatory check, never acquire on review',async t=>{
  const {plan,file,gpuWitnessProfile}=await fixture(t);
  const witnessPlan=await plan({mode:'parallel'});
  const stateDirectory=join(gpuWitnessProfile,'..');
  const settings=join(stateDirectory,'settings.json');
  await writeFile(settings,JSON.stringify({stateDirectory}));
  const requestId=randomUUID(),instanceId=randomUUID(),batchId=randomUUID(),jobId=randomUUID(),draftId=randomUUID();
  const path=join(stateDirectory,`witness-${requestId}.json`);
  const identity={batchId,ownerSessionId:'ses_asr',planDigest:'c'.repeat(64),leaseId:'a'.repeat(64)};
  const asr={...fileRoute(witnessPlan,file,true),gpuReady:true,actual:'parallel'};
  const target={scope:'speech_check',key:'asr:0',startMs:800,endMs:1350};
  const draft={jobId,revision:'b'.repeat(64),documentId:randomUUID()};
  const key=randomUUID(),prior={...target,pass:2,engine:'whisper',draftId,receiptId:key,status:'done',fromMs:0,toMs:5350};
  Object.assign(file,{draft,asr,draftId,sourceRevision:sha('media'),streamIndex:2,asrChecks:[prior],
    routeBinding:{batchId,instanceId,requestId,jobId},gpuReceipt:{...identity,draftId}});
  const chunk={startMs:0,endMs:7440,samples:119040,pcmSha256:sha('pcm'),text:'One two.',
    words:[{text:'One',start:.1,end:.5},{text:'two',start:1,end:1.4}],complete:true,aligned:true};
  const payload={version:2,pass:4,device:'cuda',identity,instanceId,jobId,documentId:draft.documentId,
    draftRevision:draft.revision,purpose:'test',requestId,streamIndex:2,sourceRevision:file.sourceRevision,
    language:'en',selection:asr.gpu,weightsSha256:'a'.repeat(64),adapterSha256:'d'.repeat(64),remaining:0,chunks:[chunk]};
  async function set(obj){const raw=JSON.stringify(obj);await writeFile(path,raw);file.gpuReceipt.sha256=sha(raw);}
  await set(payload);
  const reader=runtime.createGpuWitnessReader(settings);
  const proof=()=>reader(file,'test',target);
  const good=await proof();
  assert.equal(good.text,'two.');
  assert.equal(good.speech,true);
  for(const [language,a,b,expected] of [['en','Hello','world.','Hello world.'],['zh','你好','世界。','你好世界。']]){
    asr.language=language;
    const chunks=[{...chunk,startMs:0,endMs:1100,samples:17600,text:a,words:[{text:a,start:.8,end:1.1}]},
      {...chunk,startMs:1100,endMs:2100,samples:16000,text:b,words:[{text:b,start:0,end:.2}]}];
    await set({...payload,chunks,language});
    assert.equal((await proof()).text,expected);
  }
  asr.language='en';
  // Only a 150 ms tail of "two." reaches the checked 800–1350 ms: the neighbour cue's onset, not speech inside.
  await set({...payload,chunks:[{...chunk,words:[{text:'One',start:.1,end:.5},{text:'two.',start:1.2,end:1.6}]}]});
  assert.equal((await proof()).speech,false);
  // The next cue's own first word heard a little early is not speech inside the checked interval either.
  await set(payload);
  // The next cue's own first word heard a little early is not speech inside a timeline gap; under any
  // other item the same word stays speech.
  file.draft.sourceCues=[{cueId:randomUUID(),start:'00:00:01.350',end:'00:00:01.600',text:'two.'}];
  assert.equal((await reader(file,'test',{...target,kind:'timelineGap'})).speech,false);
  assert.equal((await proof()).speech,true);
  delete file.draft.sourceCues;
  assert.equal((await proof()).speech,true);
  for(const changed of [{device:'cpu'},{remaining:1},{streamIndex:1},{jobId:randomUUID()},{purpose:'final'},
    {identity:{...identity,ownerSessionId:'ses_other'}},{selection:{...asr.gpu,engine:'other'}},{language:'ru'},
    {identity:{...identity,planDigest:sha('changed')}},{sourceRevision:sha('other')},{requestId:randomUUID()}]){
    await set({...payload,...changed});await assert.rejects(proof());
  }
  await set(payload);
  await writeFile(path,'{}');await assert.rejects(proof());
  await set(payload);
  let saves=0;
  const ask=after=>reviewWindow({file,target,workflow:{witnessPlan,purpose:'test',compute:'gpu'},recheck:{reason:'term',prepared:true,after},
    runRecheck:assert.fail,readProbe:async()=>({speech:true,wordTiming:'words'}),readGpuWitness:reader,save:async()=>{saves++;}});
  await assert.rejects(ask(undefined));
  assert.equal(asr.gpuUsed,undefined);
  const result=await ask(key);
  assert.equal(result.pass,4);assert.equal(result.device,'cuda');assert.equal(result.text,'two.');
  assert.equal(result.receiptId,undefined);
  assert.equal(asr.gpuUsed,1);
  assert.deepEqual(await ask(key),result);
  assert.equal(saves,1);
  // Speech without word times still reaches the prepared words instead of a role refusal.
  const partial=await reviewWindow({file,target,workflow:{witnessPlan,purpose:'test',compute:'gpu'},recheck:{reason:'term',prepared:true,after:key},
    runRecheck:assert.fail,readProbe:async()=>({speech:true,wordTiming:'missing'}),readGpuWitness:reader,save:async()=>{saves++;}});
  assert.equal(partial.status,'done');assert.equal(partial.pass,4);assert.equal(partial.text,'two.');
  delete file.gpuReceipt;delete asr.gpuReady;file.asrChecks=[prior];
  const missing=await ask(key);
  assert.equal(missing.code,'witness_not_prepared');
  assert.equal(asr.lateGpu,1);
  assert.equal((await ask(key)).code,missing.code);
  assert.equal(asr.lateGpu,1);
});
