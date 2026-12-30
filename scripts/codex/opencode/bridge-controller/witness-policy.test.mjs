import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkedBinding, chooseWindow, fileRoute, prepareWitnesses, sha, witnessRequest } from './witness-policy.mjs';

async function catalog(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(),'witness catalog ')));
  t.after(() => rm(root,{recursive:true,force:true}));
  const dir = join(root,'weights');
  await mkdir(dir);
  const program = join(root,'cpu.exe'), adapter = join(root,'reader.py'), weight = join(dir,'input.bin');
  for (const path of [program,adapter,weight]) await writeFile(path,'pinned');
  const hash = sha('pinned');
  const binding = {program,programSha256:hash,adapter,adapterSha256:hash,bundles:[{root:dir,files:{'input.bin':hash}}]};
  const settings = {witnessBindings:join(root,'local.json'),witnessProfile:join(root,'profile.json')};
  const profile = JSON.parse(await readFile(new URL('./witness-g0.json',import.meta.url)));
  const available = {};
  for (const engine of profile.engines) {
    engine.peakBytes = 128;
    engine.minMiB = 1;
    available[engine.id] = {...structuredClone(binding),model:engine.model};
  }
  available.qwen3.bundles.push({root:dir,files:{'input.bin':hash}});
  async function save() {
    await writeFile(settings.witnessBindings,JSON.stringify(available));
    await writeFile(settings.witnessProfile,JSON.stringify(profile));
  }
  const plan = value => prepareWitnesses(witnessRequest(value),settings);
  await save();
  return {settings,profile,available,plan,save,weight,adapter,root};
}

test('an enabled external CPU adapter is pinned without exposing its paths; removal invalidates execution', async t => {
  const f = await catalog(t);
  const entry = {...f.profile.engines[0],id:'example',model:'demo-1',languages:['fr'],roles:['term']};
  f.profile.engines.push(entry);
  f.available.example = {...f.available['cohere-2'],model:entry.model};
  f.profile.rules.fr = {term:'example'};
  await f.save();
  const plan = await f.plan({third:'example'});
  await assert.rejects(f.plan({third:'example',language:'en'}),{code:'witness_language_unsupported'});
  assert.equal(JSON.stringify(plan).includes('cpu.exe'),false);
  const engine = plan.engines.find(e => e.id === 'example');
  assert.equal(engine.adapterSha256,sha('pinned'));
  const route = fileRoute(plan,{detectedSourceLanguage:'fr'},true);
  const select = reason => chooseWindow(plan,route,{open:true,confirmed:true,reason,windowMs:7000});
  assert.equal(select('term').engine.id,'example');
  assert.equal(select('words').skip,'no_rule');
  assert.throws(() => fileRoute(plan,{sourceLanguage:'en',sourceLanguageTagged:true}),{code:'witness_language_unsupported'});
  delete f.available.example;
  await f.save();
  await assert.rejects(checkedBinding(f.settings,engine),{code:'witness_binding_changed'});
  await assert.rejects(f.plan({third:'example'}),{code:'witness_disabled'});
  f.profile.engines.pop();
  delete f.profile.rules.fr;
  await f.save();
  await assert.rejects(f.plan({third:'example'}),{code:'witness_unknown'});
});

test('G0 uses the actual track and question, never the translation target or a silent downgrade', async t => {
  const f = await catalog(t);
  const plan = await f.plan({mode:'auto'});
  const choose = (lang, reason, ms=6000, confirmed=true, open=true) => {
    const file = {sourceLanguage:'ru',sourceLanguageTagged:false,detectedSourceLanguage:lang};
    const result = chooseWindow(plan,fileRoute(plan,file,true),{reason,windowMs:ms,confirmed,open});
    return result.engine?.id ?? result.skip;
  };
  assert.equal(choose(null,'term'),'language_unknown');
  assert.equal(choose('fr','words'),'witness_language_unsupported');
  assert.equal(choose('en','term'),'cohere-2');
  assert.equal(choose('en','words',11000),'qwen3');
  assert.equal(choose('en','words',11001),'cohere-2');
  assert.equal(choose('en','words',5000,false),'tinyasr');
  assert.equal(choose('en','speech'),'tinyasr');
  assert.equal(choose('ru','term'),'gigaam');
  assert.equal(choose('zh','words'),'cohere-2');
  assert.equal(choose('en','term',2000,true,false),'resolved');
  delete plan.engines.find(e => e.id === 'cohere-2').bindingSha256;
  assert.equal(choose('en','term'),'witness_disabled');
});

test('a direct request wins over a preset for the specified pass only', async t => {
  const f = await catalog(t);
  const scenario = 'whisper-cohere';
  const select = async overrides => {
    const plan = await f.plan({scenario,...overrides});
    const route = fileRoute(plan,{detectedSourceLanguage:'en'},true);
    const result = chooseWindow(plan,route,{open:true,reason:'words',windowMs:4000,confirmed:true});
    return [plan.request.mode,plan.request.primary,plan.request.second,result.engine?.id ?? result.skip];
  };
  assert.deepEqual(await select({}),['sequential','whisper','whisper','cohere-2']);
  assert.deepEqual(await select({mode:'single'}),['single','whisper','whisper','single']);
  assert.deepEqual(await select({third:'cohere-nano'}),['sequential','whisper','whisper','cohere-nano']);
  assert.deepEqual(await select({mode:'auto'}),['auto','whisper','whisper','qwen3']);
  assert.throws(() => witnessRequest({mode:'single',third:'qwen3'}),/conflicts/);
});

test('an explicit third pass serves only the roles it supports; the profile keeps presence and the rest', async t => {
  const f = await catalog(t);
  const pick = async (third, {language='en', ms=6000}={}) => {
    const plan = await f.plan(third ? {scenario:'whisper-cohere',third} : {mode:'auto'});
    const route = fileRoute(plan,{detectedSourceLanguage:language},true);
    const select = (reason, confirmed=true, length=ms) => {
      const out = chooseWindow(plan,route,{open:true,reason,windowMs:length,confirmed});
      return `${out.role}:${out.engine?.id ?? out.skip}`;
    };
    return {route, plan, select};
  };
  const pair = await pick('cohere-2');
  assert.deepEqual(pair.route.allowed,['cohere-2','tinyasr']);
  assert.equal(pair.select('term'),'term:cohere-2');
  assert.equal(pair.select('words'),'short:cohere-2');
  assert.equal(pair.select('words',true,12000),'words:cohere-2');
  assert.equal(pair.select('words',false),'speech:tinyasr');
  assert.equal(pair.select('speech'),'speech:tinyasr');
  const auto = await pick(undefined);
  assert.equal(auto.select('words',true,11000),'short:qwen3');
  assert.equal(auto.select('words',true,11001),'words:cohere-2');
  assert.equal(auto.select('words',false),'speech:tinyasr');
  const single = await f.plan({scenario:'whisper-cohere',mode:'single'});
  assert.deepEqual(single.engines,[]);
  assert.equal(chooseWindow(single,fileRoute(single,{detectedSourceLanguage:'en'},true),
    {open:true,reason:'speech',windowMs:6000,confirmed:false}).skip,'single');
  // The explicit engine still has to match the track language; a missing profile rule stays visible.
  assert.throws(() => fileRoute(pair.plan,{detectedSourceLanguage:'ru'}),{code:'witness_language_unsupported'});
  f.profile.rules.en.speech = 'cohere-2';
  await f.save();
  assert.equal((await pick('cohere-2')).select('speech'),'speech:witness_role_unsupported');
});

test('check every pinned file, including code and the separate alignment bundle, before execution', async t => {
  const f = await catalog(t);
  const start = () => f.plan({third:'qwen3'});
  await start();
  const align = f.available.qwen3.bundles[1];
  align.files['input.bin'] = sha('other');
  await f.save();
  await assert.rejects(start(),{code:'witness_hash_mismatch'});
  align.files['input.bin'] = sha('pinned');
  await f.save();
  await writeFile(join(f.root,'weights','unexpected.py'),'untrusted');
  await assert.rejects(start(),{code:'witness_hash_mismatch'});
  await rm(join(f.root,'weights','unexpected.py'));
  await writeFile(f.adapter,'changed');
  await assert.rejects(start(),{code:'witness_hash_mismatch'});
  await writeFile(f.adapter,'pinned');
  await rm(f.weight);
  await assert.rejects(start(),{code:'witness_missing'});
});

test('no command, URL, host arguments, paths or inherited names from model-facing inputs', async t => {
  const f = await catalog(t);
  for (const value of [null,[],{args:[]},{program:'cpu.exe'},{third:'file:///x'},{third:'../reader'},
    {third:['cohere-2']},{third:'x --arg'},{mode:null},{language:'english'},{third:'__proto__'}])
    await assert.rejects(async () => f.plan(value),{code:'witness_invalid'});
  await assert.rejects(f.plan({third:'constructor'}),{code:'witness_unknown'});
  const b = f.available['cohere-2'];
  b.bundles[0].files = {'../cpu.exe':sha('pinned')};
  await f.save();
  await assert.rejects(f.plan({third:'cohere-2'}),{code:'witness_invalid'});
});
