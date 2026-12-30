// One process owns the WASM instance. No WASI, file, network or device imports.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { sha } from './witness-policy.mjs';
import { windowPcm } from './witness-window.mjs';

const start=performance.now();
const [family,language,root]=process.argv.slice(2);
assert.ok(family==='tinyasr' && ['en','ru','zh'].includes(language));
const pcm=windowPcm(readFileSync('window.wav'));
const audio=Buffer.alloc(pcm.length*2);
for (let i=0;i<pcm.length;i+=2) audio.writeFloatLE(pcm.readInt16LE(i)/32768,i*2);
const wasm=new WebAssembly.Module(readFileSync(join(root,'tinyasr.wasm')));
assert.deepEqual(WebAssembly.Module.imports(wasm),[{module:'env',name:'now',kind:'function'}]);
const x=new WebAssembly.Instance(wasm,{env:{now:()=>performance.now()/1000}}).exports;
const memory=()=>Buffer.from(x.memory.buffer);
function put(bytes) {
  const ptr=x.tinyasr_alloc(bytes.length);
  assert.ok(ptr);
  memory().set(bytes,ptr);
  return [ptr,bytes.length];
}
function string(ptr) {
  const bytes=memory(), end=bytes.indexOf(0,ptr);
  assert.ok(ptr>0 && end>=ptr);
  return bytes.toString('utf8',ptr,end);
}
const packed=name=>put(gunzipSync(readFileSync(join(root,`${name}.gz`)),{maxOutputLength:80*1024*1024}));
const vad=packed('silero_vad.onnx'), lid=packed('tinylid.bin'), error=put(Buffer.alloc(512));
const detector=x.tinylid_load(...lid);
assert.ok(detector);
x.tinyasr_dealloc(...lid);
assert.equal(x.tinylid_set_vad(detector,...vad),0);
const code=language==='zh' ? 'zh-Hans' : language;
const weights=packed(language==='zh'?'zh.tzf':'en-ru-uk.tzf');
const model=x.tinyasr_load(...weights,...vad,...error);
x.tinyasr_dealloc(...weights);
assert.ok(model,string(error[0]));
const file=x.tinyasr_file_new(model,put(Buffer.from(`${code}\0`))[0],4,...error);
assert.ok(file,string(error[0]));
assert.equal(string(x.tinyasr_file_lang(file)),code);
const ready=performance.now();
const buf=put(audio), choices=put(Buffer.from('en,ru,zh-Hans\0')), detected=put(Buffer.alloc(32)), p=put(Buffer.alloc(4));
const found=x.tinylid_detect(detector,buf[0],audio.length/4,choices[0],...detected,p[0]);
assert.ok(found===0 || found===1);
const words=[];
function drain() {
  for (let ptr=x.tinyasr_file_next(file); ptr; ptr=x.tinyasr_file_next(file))
    words.push(...JSON.parse(string(ptr)));
}
for (let i=0; i<audio.length; i+=320000) {
  x.tinyasr_file_push(file,buf[0]+i,Math.min(320000,audio.length-i)/4);
  drain();
}
x.tinyasr_file_finish(file);
drain();
const text=words.map((word,i)=>(i && !word.join ? ' ' : '')+word.text).join('');
console.log(JSON.stringify({device:'cpu',samples:pcm.length/2,pcmSha256:sha(pcm),text,words,
  complete:true,aligned:true,language:found ? string(detected[0]).split('-')[0] : null,
  loadMs:ready-start,computeMs:performance.now()-ready,peakBytes:process.resourceUsage().maxRSS*1024}));
