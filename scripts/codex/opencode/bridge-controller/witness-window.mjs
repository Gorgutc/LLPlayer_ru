import { readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { checkedBinding, chooseWindow, sha } from './witness-policy.mjs';

function requireResult(ok,message) {
  if (!ok) throw Object.assign(Error(message), {code:'witness_invalid_result'});
}

// Hash the data chunk, not RIFF metadata or a duration rounded by the adapter.
export function windowPcm(wav) {
  const tag = at => wav.toString('ascii',at,at+4);
  requireResult(tag(0)==='RIFF' && tag(8)==='WAVE' && wav.readUInt32LE(4)+8===wav.length,'Invalid CPU WAV');
  let format = false, pcm;
  for (let at=12; at+8<=wav.length;) {
    const length=wav.readUInt32LE(at+4), start=at+8;
    requireResult(start+length<=wav.length,'Truncated CPU WAV');
    if (tag(at)==='fmt ') {
      requireResult(!format && length>=16 && wav.readUInt16LE(start)===1 && wav.readUInt16LE(start+2)===1 &&
        wav.readUInt32LE(start+4)===16000 && wav.readUInt16LE(start+12)===2 && wav.readUInt16LE(start+14)===16,
      'Expected mono PCM16 at 16 kHz');
      format=true;
    } else if (tag(at)==='data') {
      requireResult(format && !pcm && length>0 && !(length%2) && length<=120*32000,'Invalid CPU PCM');
      pcm=wav.subarray(start,start+length);
    }
    at=start+length+(length%2);
  }
  requireResult(pcm,'Missing CPU PCM');
  return pcm;
}

// Some aligners omit punctuation, and sometimes whole words. Only attach punctuation.
export function alignWitness(raw, seconds) {
  const {text,words,aligned,complete} = raw;
  requireResult(complete===true && typeof text==='string' && text.length<=65536 && !text.includes('\0') &&
    Array.isArray(words) && words.length<=8000 && typeof aligned==='boolean','Incomplete CPU witness output');
  if (!text.trim() && !words.length) return {alignment:'empty',words:[]};
  const missing = {alignment:'missing',words:[]};
  if (!aligned || !words.length) return missing;
  const timed=[];
  let offset=0;
  for (const item of words) {
    const {start,end}=item;
    const token=typeof item.text==='string' && item.text.trim();
    if (!token || !Number.isFinite(start) || !Number.isFinite(end) || start<0 || end>seconds+0.001 ||
        Math.round(end*1000)<=Math.round(start*1000) || start<(timed.at(-1)?.start ?? 0)) return missing;
    const index=text.indexOf(token,offset);
    if (index<0) return missing;
    const gap=text.slice(offset,index);
    if (/[\p{L}\p{N}\p{M}]/u.test(gap)) return missing;
    if (timed.length) timed.at(-1).word+=gap.trimEnd();
    timed.push({start,end,word:timed.length ? token : gap.trimStart()+token,join:!/\s/u.test(gap)});
    offset=index+token.length;
  }
  const tail=text.slice(offset);
  if (/[\p{L}\p{N}\p{M}]/u.test(tail)) return missing;
  timed.at(-1).word+=tail.trimEnd();
  if (timed.some(w=>w.word.length>180)) return missing;
  return {alignment:'words',words:timed};
}

export async function runWitness({settings, witness, source, pcm, run, signal}) {
  const {engine,role,scope}=witness;
  const {language,windowStartSeconds:from,windowEndSeconds:to,outputDirectory:cwd}=source;
  const pcmSha256=sha(pcm);
  requireResult(engine.device==='cpu' && engine.roles.includes(role) && engine.languages.includes(language) &&
    ['speech_check','cue'].includes(scope) && Math.round((to-from)*1000)<=engine.maxMs &&
    Math.abs(pcm.length/2-(to-from)*16000)<=16 && witness.pcmSha256===pcmSha256,
  'Incompatible CPU witness, window or PCM');
  const binding=await checkedBinding(settings,engine,signal);
  const args=[binding.adapter,engine.family,language,...binding.bundles.map(b=>b.root)];
  if (engine.runtime==='python') args.unshift('-I','-B','-X','utf8');
  const {SystemRoot,WINDIR}=process.env;
  const env={SystemRoot,WINDIR,PATH:dirname(binding.program),TEMP:cwd,TMP:cwd,HOME:cwd,USERPROFILE:cwd,
    LOCALAPPDATA:cwd,APPDATA:cwd,HF_HOME:cwd,HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1',
    HF_HUB_DISABLE_TELEMETRY:'1',CUDA_VISIBLE_DEVICES:'-1',TOKENIZERS_PARALLELISM:'false'};
  const {stdout}=await run(binding.program,args,{cwd,env,signal,shell:false,windowsHide:true,
    timeout:480_000,maxBuffer:2*1024*1024,encoding:'utf8'});
  const raw=JSON.parse(stdout);
  requireResult(raw.device==='cpu' && raw.pcmSha256===pcmSha256 && raw.samples===pcm.length/2 &&
    (raw.language===null || typeof raw.language==='string' && /^[a-z]{2}$/.test(raw.language)) &&
    [raw.loadMs,raw.computeMs].every(v=>Number.isFinite(v) && v>=0) &&
    Number.isSafeInteger(raw.peakBytes) && raw.peakBytes>0,'CPU witness input or measurements do not match');
  const {alignment}=alignWitness(raw,pcm.length/32000);
  await writeFile(source.rawJsonPath,stdout,{flag:'wx'});
  return {...source,version:2,pass:3,role,scope,engine:engine.id,model:engine.model,device:engine.device,
    adapterSha256:engine.adapterSha256,bindingSha256:engine.bindingSha256,weightsSha256:engine.weightsSha256,
    pcmSha256,samples:raw.samples,rawJsonSha256:sha(stdout),alignment,text:raw.text,detectedLanguage:raw.language,
    peakBytes:raw.peakBytes,loadMs:raw.loadMs,computeMs:raw.computeMs};
}

export async function pcmFor(path) {
  return windowPcm(await readFile(path));
}

function view(row) {
  const {key,scope,startMs,endMs,fromMs,toMs,pass,engine,model,role,reason,device,status,code,receiptId,
    text,alignment,elapsedMs,peakBytes}=row;
  return {key,scope,startMs,endMs,fromMs,toMs,pass,engine,model,role,reason,device,status,code,receiptId,
    attemptId:row.attemptId,retryable:row.retryable,
    text,alignment,elapsedMs,peakBytes,...(pass===4 && {receiptSha256:row.receiptSha256})};
}

async function preparedWindow({file,history,same,target,previous,reason,role,readGpuWitness,purpose,witnessPlan,save}) {
  const {asr,draftId}=file;
  const prior=history.find(row=>same(row) && row.pass===4 && row.role===role && row.after===previous.receiptId);
  const {gpu}=asr;
  const row={draftId,...target,fromMs:previous.fromMs,toMs:previous.toMs,role,reason,device:'cuda',pass:4,
    engine:gpu?.engine,model:gpu?.model,after:previous.receiptId,status:'skipped'};
  if (prior && prior.status!=='done') return view(prior);
  if (!file.gpuReceipt || !asr.gpuReady || !gpu) row.code=asr.gpuSkip ?? 'witness_not_prepared';
  else if (!witnessPlan.gpu?.engines[gpu.engine]?.roles.includes(role)) row.code='witness_role_unsupported';
  else {
    const proof=await readGpuWitness(file,purpose,target);
    if (!proof.covered) row.code='witness_not_prepared';
    else if (proof.alignment!=='words') row.code='witness_no_word_times';
    else Object.assign(row,{status:'done',text:proof.text,alignment:proof.alignment,receiptSha256:proof.receiptSha256,
      peakBytes:proof.peakBytes});
  }
  if (prior) {
    requireResult(prior.receiptSha256===row.receiptSha256 && prior.text===row.text,'Prepared GPU evidence changed');
    return view(prior);
  }
  if (row.status==='done') asr.gpuUsed=(asr.gpuUsed??0)+1;
  else if (row.code!=='witness_role_unsupported') asr.lateGpu=(asr.lateGpu??0)+1;
  const {text,...last}=view(row);
  asr.last=last;
  history.push(row);
  asr.windows=history.length;
  await save();
  return view(row);
}

// Called inside the existing owner/revision lock. Journal the intent before spawning anything.
export async function reviewWindow({file,workflow,target,recheck,runRecheck,readProbe,readGpuWitness,signal,save}) {
  const {startMs,endMs,scope,key}=target;
  const {after,reason}=recheck;
  const {draftId,asr}=file;
  const {purpose,witnessPlan}=workflow;
  requireResult(recheck.prepared===undefined || (recheck.prepared===true && after!==undefined &&
    recheck.retry===undefined && witnessPlan.request?.mode!=='single' && workflow.compute==='gpu'),
  'Prepared GPU evidence requires a prior CPU receipt and a compatible mode');
  const pad=Math.min(4000,Math.floor((120000-endMs+startMs)/2));
  const fromMs=Math.max(0,startMs-pad), toMs=Math.min(file.durationMs ?? endMs,endMs+pad);
  requireResult(pad>=0 && toMs>=endMs && startMs>=0 && endMs>startMs,'Invalid CPU recheck interval');
  file.asrChecks ??= [];
  const history=file.asrChecks;
  const same=row=>row.draftId===draftId && row.scope===scope && row.key===key &&
    row.startMs===startMs && row.endMs===endMs && row.fromMs===fromMs && row.toMs===toMs;
  let choice,previous;
  if (after!==undefined) {
    previous=history.find(row=>same(row) && row.receiptId===after && row.status==='done');
    requireResult(previous && (previous.pass===2 || previous.role==='speech' || recheck.prepared && previous.pass===3),
      'Provide the previous Whisper or speech receipt for this interval');
    const proof=await readProbe(file,after,startMs,endMs,purpose,target);
    const ask=confirmed=>chooseWindow(witnessPlan,asr,{open:true,reason,windowMs:toMs-fromMs,confirmed});
    choice=ask(proof.speech && proof.wordTiming==='words');
    // Speech without word times still confirms the doubt when the next witness brings its own.
    const timed=proof.speech && choice.role==='speech' ? ask(true) : undefined;
    if (timed && timed.role!=='speech' && (timed.engine || recheck.prepared && asr.gpu &&
      witnessPlan.gpu?.engines?.[asr.gpu.engine]?.roles.includes(timed.role))) choice=timed;
    if (recheck.prepared) return preparedWindow({file,history,same,target,previous,reason,role:choice.role,
      readGpuWitness,purpose,witnessPlan,save});
  }
  const pass=previous ? 3 : 2;
  const {engine,role,skip}=choice ?? {};
  const prior=history.findLast(row=>same(row) && row.pass===pass &&
    (pass===2 || (engine ? row.engine===engine.id && (row.role==='speech')===(role==='speech') :
      row.role===role && row.code===skip)));
  if (recheck.retry!==undefined) {
    if (prior && prior.retry===recheck.retry) return view(prior);
    requireResult(prior?.retryable===true && prior.attemptId===recheck.retry && prior.reason===reason &&
      prior.after===after,'Only a known pre-launch failure accepts an explicit retry');
  } else if (prior) return view(prior);
  const row={draftId,...target,fromMs,toMs,reason,role,pass,after,device:'cpu',attemptId:randomUUID(),retry:recheck.retry,
    engine:pass===2 ? 'whisper' : engine?.id,status:skip ? 'skipped' : 'pending',code:skip};
  history.push(row);
  const remember=async () => {
    const {text,...last}=view(row);
    asr.last=last;
    asr.windows=history.length;
    await save();
  };
  await remember();
  if (skip) return view(row);
  const start=performance.now();
  try {
    const args=[file.mediaPath,String(fromMs/1000),String(toMs/1000),asr.language ?? 'auto',String(file.streamIndex)];
    if (purpose==='test') args.push('--test');
    const receipt=await runRecheck(args,{signal,capturePcm:true,expectedSourceSha256:file.sourceRevision,
      expectedProfileSha256:witnessPlan.whisperProfileSha256,
      ...(engine && {witness:{engine,role,scope,pcmSha256:previous.pcmSha256}})});
    requireResult(receipt.sourceSha256===file.sourceRevision && receipt.mediaPath===file.mediaPath &&
      receipt.purpose===purpose && receipt.streamIndex===file.streamIndex &&
      Math.round(receipt.windowStartSeconds*1000)===fromMs && Math.round(receipt.windowEndSeconds*1000)===toMs &&
      (!engine || (receipt.version===2 && receipt.device==='cpu' && receipt.pcmSha256===previous.pcmSha256 &&
        receipt.engine===engine.id && receipt.bindingSha256===engine.bindingSha256 &&
        receipt.model===engine.model && receipt.weightsSha256===engine.weightsSha256 &&
        receipt.adapterSha256===engine.adapterSha256 && receipt.role===role && receipt.scope===scope)),
    'Recheck no longer matches this source or route');
    const {receiptId,receiptSha256,pcmSha256,rawJsonSha256}=receipt;
    Object.assign(row,{status:'done',receiptId,receiptSha256,pcmSha256,rawJsonSha256});
    if (engine) {
      Object.assign(row,{model:engine.model,weightsSha256:engine.weightsSha256,bindingSha256:engine.bindingSha256,
        adapterSha256:engine.adapterSha256,alignment:receipt.alignment,peakBytes:receipt.peakBytes,text:receipt.text});
      if (asr.actual!=='parallel') asr.actual='sequential';
    } else {
      row.model=receipt.nativeArgs[receipt.nativeArgs.indexOf('--model')+1];
      row.text=receipt.segments.map(x=>x.text).join(asr.language==='zh'?'':' ');
    }
  } catch (error) {
    row.status=engine && engine.id!==witnessPlan.request.third ? 'skipped' : 'failed';
    row.code=signal?.aborted ? 'cancelled' : error.killed ? 'timeout' :
      /^witness_[a-z_]+$/.test(error.code) ? error.code : 'cpu_window_failed';
    row.retryable=['witness_profile_changed','witness_missing','witness_binding_changed','witness_memory',
      'witness_hash_mismatch','witness_bindings_unavailable'].includes(row.code);
  }
  row.elapsedMs=Math.round(performance.now()-start);
  await remember();
  return view(row);
}
