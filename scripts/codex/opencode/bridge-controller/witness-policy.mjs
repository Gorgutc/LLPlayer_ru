import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { freemem } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';

const id = /^[a-z][a-z0-9-]{0,47}$/;
const digest = /^[a-f0-9]{64}$/;
const lang = /^[a-z]{2}$/;
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const fingerprint = data => sha(JSON.stringify(data));
const local = path => typeof path === 'string' && isAbsolute(path) && !/^(?:\\\\|\/\/)/.test(path);
const parse = raw => JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
const read = async path => parse(await readFile(path));

function need(ok, message = 'Invalid witness policy', code = 'witness_invalid') {
  if (!ok) throw Object.assign(Error(message), {code});
}

// The command supplies a preset. Only structured, explicit overrides may change it.
export function witnessRequest(value) {
  if (value === undefined) return;
  need(object(value) && Object.keys(value).every(k =>
    ['scenario','mode','primary','second','third','fourth','language'].includes(k)));
  const {scenario, primary, second, third, fourth, language} = value;
  need(scenario === undefined || scenario === 'whisper-cohere');
  const mode = value.mode === undefined ? (scenario ? 'sequential' : 'auto') : value.mode;
  need(['auto','single','sequential','parallel'].includes(mode));
  for (const engine of [primary, second, third, fourth]) need(engine === undefined || matches(id, engine));
  need(language === undefined || matches(lang, language));
  need(!primary || primary === 'whisper', 'Only Whisper can create a draft', 'witness_primary_unavailable');
  need(!second || second === 'whisper', 'The mandatory CPU window requires Whisper', 'witness_second_unavailable');
  need(mode !== 'single' || !(third || fourth), 'Single mode conflicts with an additional engine');
  const selected = third ?? (scenario && mode === 'sequential' ? 'cohere-2' : undefined);
  const gpu = fourth ?? (scenario && mode === 'parallel' ? 'cohere-2' : undefined);
  return { mode, primary:'whisper', second:'whisper', ...(selected && {third:selected}),
    ...(gpu && {fourth:gpu}), ...(language && {language}) };
}

async function bindings(settings) {
  if (settings.witnessBindings === undefined) return {};
  need(local(settings.witnessBindings));
  const data = await read(settings.witnessBindings).catch(() => null);
  need(object(data), 'Witness bindings unavailable', 'witness_bindings_unavailable');
  return data;
}

function pin(engine, binding) {
  need(object(binding) && binding.model===engine.model && local(binding.program) && local(binding.adapter) &&
    matches(digest,binding.programSha256) && matches(digest,binding.adapterSha256) &&
    Array.isArray(binding.bundles) && binding.bundles.length === engine.bundles, 'Incomplete adapter binding');
  for (const bundle of binding.bundles) {
    need(local(bundle?.root) && object(bundle.files) && Object.keys(bundle.files).length &&
      Object.entries(bundle.files).every(([name, hash]) => matches(digest,hash) &&
        name.split('/').every(part => part && part !== '.' && part !== '..' && !/[\\:\0]/.test(part))),
    'Invalid local weight manifest');
  }
  return {bindingSha256:fingerprint(binding), adapterSha256:binding.adapterSha256,
    weightsSha256:fingerprint(binding.bundles.map(b => b.files))};
}

async function verifyFile(path, expected, signal) {
  const hash = createHash('sha256');
  need(relative(path,await realpath(path)) === '' && (await stat(path)).isFile(), 'Invalid local file');
  for await (const bytes of createReadStream(path, {signal,highWaterMark:1024*1024})) hash.update(bytes);
  need(hash.digest('hex') === expected, 'CPU witness file hash changed', 'witness_hash_mismatch');
}

// Model loaders also discover optional files (including executable model code).
async function verifyBundle({root,files}, signal) {
  need(relative(root,await realpath(root)) === '', 'Invalid weight directory');
  const remaining = new Set(Object.keys(files));
  async function visit(prefix) {
    for (const entry of await readdir(join(root,prefix), {withFileTypes:true})) {
      const name = prefix + entry.name;
      if (entry.isDirectory() && name === '.cache') continue;
      if (entry.isDirectory()) await visit(`${name}/`);
      else {
        need(entry.isFile() && remaining.delete(name), 'Unlisted weight file', 'witness_hash_mismatch');
        await verifyFile(join(root,name),files[name],signal);
      }
    }
  }
  await visit('');
  need(!remaining.size, 'Missing CPU witness weights', 'witness_missing');
}

export async function checkedBinding(settings, engine, signal) {
  need(engine?.bindingSha256, 'No enabled CPU adapter', 'witness_disabled');
  const available = await bindings(settings);
  const binding = Object.hasOwn(available,engine.id) && available[engine.id];
  need(binding && pin(engine,binding).bindingSha256 === engine.bindingSha256,
    'Accepted CPU adapter changed or was removed', 'witness_binding_changed');
  need(freemem() >= engine.minMiB * 1048576, 'Insufficient memory for CPU witness', 'witness_memory');
  try {
    await verifyFile(binding.program,binding.programSha256,signal);
    await verifyFile(binding.adapter,binding.adapterSha256,signal);
    for (const bundle of binding.bundles) await verifyBundle(bundle,signal);
  } catch (error) {
    signal?.throwIfAborted();
    if (error.code?.startsWith('witness_')) throw error;
    need(false, 'Missing or unreadable CPU witness file', 'witness_missing');
  }
  return binding;
}

export function validGpuChoice(w) {
  return object(w) && Object.keys(w).sort().join(',')==='coverage,durationMs,engine,mode,model,profileSha256,required' &&
    matches(id,w.engine) && w.engine!=='whisper' && matches(/^[a-z0-9][a-z0-9.+-]{0,95}$/,w.model) &&
    matches(digest,w.profileSha256) && typeof w.required==='boolean' &&
    Number.isSafeInteger(w.durationMs) && w.durationMs>0 &&
    (w.mode==='sequential' && ['full','omissions'].includes(w.coverage) || w.mode==='parallel' && w.coverage==='full');
}

// Retain only the approved capabilities and the digest. Executable paths stay with the worker.
async function gpuCatalog(request,settings,compute) {
  const required=request.mode==='parallel' || Boolean(request.fourth);
  const file=compute==='gpu' && settings.gpuWitnessProfile;
  const unavailable=request.mode==='parallel'?'witness_parallel_unavailable':'witness_gpu_unavailable';
  if (!file && !required) return;
  try {
    need(local(file));
    const bytes=await readFile(file);
    need(bytes.length<=65536);
    const profile=parse(bytes);
    need(profile?.schema===1 && object(profile.engines) && object(profile.rules));
    const engines={};
    for (const [key,e] of Object.entries(profile.engines)) {
      need(matches(id,key) && key!=='whisper' && matches(/^[a-z0-9][a-z0-9.+-]{0,95}$/,e.model) &&
        Array.isArray(e.languages) && e.languages.length && e.languages.every(code=>matches(lang,code)) &&
        Array.isArray(e.roles) && e.roles.length && e.roles.every(r=>['term','words','short'].includes(r)) &&
        [e.maxTotalMs,e.reserveMiB,e.peakMiB,e.timeoutMs].every(n=>Number.isSafeInteger(n) && n>0) &&
        e.maxTotalMs<=128*120000 && e.timeoutMs<=21600000 && ['omissions','full'].includes(e.coverage));
      const pair=Boolean(e.pair?.primaryModel && matches(digest,e.pair.evidenceSha256) &&
        Number.isSafeInteger(e.pair.observedMiB) && e.pair.observedMiB>=e.peakMiB);
      engines[key]={model:e.model,languages:e.languages,roles:e.roles,maxTotalMs:e.maxTotalMs,coverage:e.coverage,
        pair,autoParallel:pair && e.autoParallel===true};
    }
    for (const [language,key] of Object.entries(profile.rules))
      need(matches(lang,language) && matches(id,key) && Object.hasOwn(engines,key) && engines[key].languages.includes(language));
    need(!request.fourth || Object.hasOwn(engines,request.fourth));
    return {profileSha256:sha(bytes),rules:profile.rules,engines};
  } catch {
    need(!required,'No approved GPU witness profile for the requested mode',unavailable);
    return {unavailable};
  }
}

function gpuChoice(plan,language,durationMs) {
  const {gpu,request}=plan;
  if (!gpu) return {};
  const required=request.mode==='parallel' || Boolean(request.fourth);
  const skip=code=>{
    need(!required,'The requested GPU witness is not available for this source',code);
    return {gpuSkip:code};
  };
  if (gpu.unavailable || !language) return skip(gpu.unavailable ?? 'language_unknown');
  const engine=request.fourth ?? gpu.rules[language];
  if (!request.fourth && plan.gpuPreset && engine!==plan.gpuPreset) return skip('witness_preset_unavailable');
  const e=engine && Object.hasOwn(gpu.engines,engine) ? gpu.engines[engine] : undefined;
  if (!e?.languages.includes(language)) return skip('witness_language_unsupported');
  const parallel=request.mode==='parallel' || request.mode==='auto' && !request.fourth && e.autoParallel;
  if (parallel && !e.pair) return skip('witness_parallel_unavailable');
  const mode=parallel?'parallel':'sequential';
  const coverage=parallel?'full':e.coverage;
  if (!Number.isSafeInteger(durationMs) || durationMs<=0 || coverage==='full' && durationMs>e.maxTotalMs)
    return skip('witness_window_too_long');
  return {gpu:{engine,model:e.model,mode,coverage,required,durationMs,profileSha256:gpu.profileSha256}};
}

export async function prepareWitnesses(request, settings = {}, signal, compute, scenario) {
  if (!request) return;
  const config=settings.cpu?.configDirectory;
  let whisperProfileSha256;
  if (config) {
    // A missing or partially written profile could never match the restored file on resume.
    const current=await readFile(join(config,'LLPlayer.Recognition.json'))
      .then(raw=>({raw,profile:parse(raw)})).catch(()=>null);
    need(object(current?.profile),'Cannot read the mandatory CPU Whisper profile','witness_profile_unavailable');
    whisperProfileSha256=sha(current.raw);
  }
  if (request.mode === 'single') return {request,whisperProfileSha256,engines:[],revision:'single'};
  const path = settings.witnessProfile;
  need(path === undefined || local(path));
  const profile = await read(path ?? new URL('./witness-g0.json',import.meta.url)).catch(() => null);
  need(object(profile) && typeof profile.revision === 'string' && profile.revision && profile.evidence &&
    Number.isInteger(profile.shortMs) && profile.shortMs > 0 && profile.shortMs <= 120000 &&
    object(profile.rules) && Array.isArray(profile.engines), 'Invalid CPU witness profile');
  const available = await bindings(settings).catch(error => {
    if (request.third) throw error;
    return null;
  });
  const engines = [];
  for (const entry of profile.engines) {
    const {id:key,family,model,roles,languages,device,timing,join,maxMs,peakBytes,minMiB,runtime,bundles} = entry;
    need(matches(id,key) && key !== 'whisper' && !engines.some(e => e.id === key) && matches(id,family) &&
      matches(/^[a-z0-9][a-z0-9.+-]{0,95}$/,model) && Array.isArray(languages) && languages.length &&
      languages.every(code => matches(lang,code)) && Array.isArray(roles) && roles.length &&
      roles.every(r => ['words','term','short','speech','language'].includes(r)) &&
      device === 'cpu' && timing === 'seconds' && join === 'source' && ['python','node'].includes(runtime) &&
      [maxMs,peakBytes,minMiB,bundles].every(x => Number.isSafeInteger(x) && x > 0) &&
      maxMs <= 120000 && peakBytes <= minMiB*1048576, 'Invalid CPU adapter capabilities');
    const engine = {id:key,family,model,roles,languages,device,timing,join,maxMs,peakBytes,minMiB,runtime,bundles};
    if (!available) engine.unavailable='witness_bindings_unavailable';
    else if (Object.hasOwn(available,key)) {
      try { Object.assign(engine,pin(engine,available[key])); }
      catch (error) {
        if (request.third===key) throw error;
        engine.unavailable='witness_invalid';
      }
    }
    engines.push(engine);
  }
  if (request.third) {
    const explicit = engines.find(e => e.id === request.third);
    need(explicit, 'Unknown CPU witness', 'witness_unknown');
    need(!request.language || explicit.languages.includes(request.language),
      'CPU witness does not support the requested language', 'witness_language_unsupported');
    await checkedBinding(settings,explicit,signal);
  }
  const gpu=await gpuCatalog(request,settings,compute);
  return {request, whisperProfileSha256, revision:profile.revision, profileSha256:fingerprint(profile), ...(gpu && {gpu}),
    ...(gpu && scenario==='whisper-cohere' && request.mode==='sequential' && {gpuPreset:'cohere-2'}),
    shortMs:profile.shortMs, rules:profile.rules, engines};
}

export function fileRoute(plan, file, recognized = false) {
  const {request,engines} = plan;
  const tagged = file.sourceLanguageTagged === true && matches(lang,file.sourceLanguage);
  const language = tagged ? file.sourceLanguage :
    matches(lang,file.detectedSourceLanguage) ? file.detectedSourceLanguage : null;
  const origin = tagged ? 'track' : language ? 'whisper' : null;
  const selected = engines.filter(e => !request.third || e.id === request.third);
  const compatible = selected.filter(e => !language || e.languages.includes(language));
  // An explicit third pass changes only the roles it can serve; the profile keeps the rest.
  const explicit = engines.find(e => e.id === request.third);
  const retained = explicit && language
    ? Object.entries(plan.rules[language] ?? {}).filter(([role]) => !explicit.roles.includes(role)).map(([,id]) => id)
    : [];
  const allowed = language ? engines.filter(e => e.bindingSha256 && e.languages.includes(language) &&
    (compatible.includes(e) || retained.includes(e.id))).map(e => e.id) : [];
  const conflict = language && request.language && language !== request.language;
  let reason;
  if (conflict) reason = 'witness_language_mismatch';
  else if (!language) reason = 'language_unknown';
  else if (request.mode !== 'single' && !compatible.length) reason = 'witness_language_unsupported';
  else if (request.mode !== 'single' && !allowed.length) reason = 'witness_disabled';
  const blocked = Boolean(conflict || (request.third && language && !compatible.length) ||
    (recognized && !language && (request.language || request.third)));
  if (!recognized && blocked) need(false, 'Requested ASR does not match the audio track',reason);
  const extra=recognized && file.asr ? { ...(file.asr.gpu && {gpu:file.asr.gpu}),
    ...(file.asr.gpuSkip && {gpuSkip:file.asr.gpuSkip}) } : gpuChoice(plan,tagged?language:null,file.durationMs);
  return {language,origin,allowed,reason,blocked,actual:recognized ? 'single' : null,...extra};
}

export function chooseWindow(plan, route, {open,reason,confirmed,windowMs}) {
  need(['term','words','speech'].includes(reason) && typeof confirmed === 'boolean' &&
    typeof open === 'boolean' && Number.isSafeInteger(windowMs) && windowMs > 0 && windowMs <= 120000);
  if (!open || plan.request.mode === 'single') return {skip:open ? 'single' : 'resolved'};
  if (route.blocked || !route.language) return {skip:route.reason};
  const role = !confirmed || reason === 'speech' ? 'speech' :
    reason === 'term' ? 'term' : windowMs <= plan.shortMs ? 'short' : 'words';
  const explicit = plan.engines.find(e => e.id === plan.request.third);
  const key = explicit?.roles.includes(role) ? explicit.id : plan.rules[route.language]?.[role];
  const engine = explicit?.id === key ? explicit : plan.engines.find(e => e.id === key);
  if (!engine) return {role,skip:route.reason ?? 'no_rule'};
  if (!route.allowed.includes(key)) return {role,skip:engine.unavailable ??
    (engine.bindingSha256 ? 'witness_language_unsupported' : 'witness_disabled')};
  if (!engine.roles.includes(role)) return {role,skip:'witness_role_unsupported'};
  if (windowMs > engine.maxMs) return {role,skip:'witness_window_too_long'};
  return {role,engine};
}
