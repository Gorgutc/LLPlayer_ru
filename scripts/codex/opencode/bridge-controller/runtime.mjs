import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createBridgeController } from './controller.mjs';
import { createOrdinaryConnection, createCpuRoute } from './cpu-route.mjs';
import { createGpuRoute, createGpuDraftConnector } from './gpu-route.mjs';
import { createGpuProvision } from './gpu-provision.mjs';
import { createWorkflowStore } from './journal.mjs';
import { publishTranslation } from './publish.mjs';
import { publishSourceSrt } from './review-publication.mjs';
import { milliseconds } from './review.mjs';
import { sha } from './witness-policy.mjs';
import { alignWitness, windowPcm } from './witness-window.mjs';

const execute = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const nativeOrigin = 'http://127.0.0.1:1236';
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const spoken = text => text.normalize('NFC').replace(/[^\p{L}\p{N}\p{M}]/gu,'');
const languageAliases = { eng:'en', rus:'ru', zho:'zh', chi:'zh', jpn:'ja', kor:'ko',
  deu:'de', ger:'de', fra:'fr', fre:'fr', spa:'es', ita:'it', por:'pt', ukr:'uk', pol:'pl', hin:'hi' };

// The previous cue's last word and the next cue's first word bleed across a pause edge by a few
// hundred milliseconds. Whichever engine hears them inside the interval, no speech was missed there.
const token = text => typeof text === 'string' && text.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
function boundaryWords(file, startMs, endMs) {
  const source = Array.isArray(file.draft?.sourceCues) ? file.draft.sourceCues : [];
  const tokens = text => String(text ?? '').trim().split(/\s+/).map(token).filter(Boolean);
  const nearest = (edge, from, sign) => source.filter(c => sign * (milliseconds(c[edge]) - from) >= 0)
    .sort((a,b) => sign * (milliseconds(a[edge]) - milliseconds(b[edge])))[0];
  return new Set([tokens(nearest('end',startMs,-1)?.text).at(-1), tokens(nearest('start',endMs,1)?.text)[0]]);
}
const onlyBoundary = (words, edge) => words.length > 0 && words.every(word => edge.has(token(word)));

function requireValue(condition, message) {
  if (!condition) throw Error(message);
}

function samePath(left, right) {
  return relative(resolve(left), resolve(right)) === '';
}

async function json(path) {
  return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
}

// The caller supplies only the ID. For routed windows the journal pins the receipt itself.
export function createProbeReader(stateDirectory) {
  return async (file, id, startMs, endMs, purpose = 'final', target) => {
    requireValue(typeof id === 'string' && uuid.test(id), 'Use the local CPU receipt UUID.');
    requireValue(Number.isSafeInteger(startMs) && Number.isSafeInteger(endMs) && startMs >= 0 && endMs > startMs,
      'Invalid speech interval in milliseconds.');
    const folder = join(stateDirectory, 'asr-recheck', id);
    const bytes = async name => {
      const path = join(folder, name);
      requireValue(samePath(path, await realpath(path)), 'Invalid CPU receipt path.');
      const info = await stat(path);
      requireValue(info.isFile() && info.size <= 4 * 1024 * 1024, 'Invalid CPU receipt size.');
      return readFile(path);
    };
    const body = await bytes('receipt.json');
    const receipt = JSON.parse(body);
    const v2 = receipt.version===2;
    const check = file.asrChecks?.find(c=>c.receiptId===id && c.draftId===file.draftId);
    if (file.asr || v2 || check) {
      requireValue(check?.status==='done' && check.receiptSha256===sha(body) && check.scope===target?.scope &&
        check.key===target.key && check.startMs===startMs && check.endMs===endMs &&
        check.pass===(v2 ? 3 : 2) && check.fromMs===Math.round(receipt.windowStartSeconds*1000) &&
        check.toMs===Math.round(receipt.windowEndSeconds*1000) && check.pcmSha256===receipt.pcmSha256 &&
        check.rawJsonSha256===receipt.rawJsonSha256 && check.receiptId===receipt.receiptId,
      'CPU receipt is outside the accepted draft, scope or window, or its hash changed.');
      const pcm=windowPcm(await bytes('window.wav'));
      requireValue(sha(pcm)===receipt.pcmSha256 && pcm.length===2*receipt.samples, 'CPU PCM hash changed.');
    }
    requireValue((receipt.purpose ?? 'final') === purpose, 'CPU receipt purpose does not match this workflow.');
    const { windowStartSeconds: from, windowEndSeconds: to, nativeArgs: args } = receipt;
    requireValue(receipt.kind === 'recognition-candidate' && (receipt.receiptId ?? id) === id &&
      samePath(folder, receipt.outputDirectory) && samePath(file.mediaPath, receipt.mediaPath) &&
      receipt.sourceSha256 === file.sourceRevision && receipt.streamIndex === file.streamIndex,
    'CPU receipt source, track or recognition settings do not match.');
    if (v2) {
      requireValue(receipt.purpose===purpose && receipt.device==='cpu' && receipt.pass===3 &&
        receipt.language===file.asr?.language && file.asr.allowed.includes(receipt.engine) &&
        ['engine','model','bindingSha256','weightsSha256','adapterSha256','role','scope'].every(k=>check[k]===receipt[k]),
      'CPU witness mismatch: engine, model, weights, purpose or role.');
    } else {
      requireValue([undefined,1].includes(receipt.version) && Array.isArray(args) &&
        args.includes('--device') && args[args.indexOf('--device')+1] === 'cpu' &&
        args.includes('--initial_prompt') && args[args.indexOf('--initial_prompt')+1] === 'None',
      'Invalid CPU recognition settings.');
    }
    requireValue(Number.isFinite(from) && Number.isFinite(to) && from >= 0 && to > from && to - from <= 120 &&
      Math.round(from*1000) <= startMs && Math.round(to*1000) >= endMs, 'CPU window must cover the entire interval.');
    const raw = await bytes('window.json');
    const sha256 = createHash('sha256').update(raw).digest('hex');
    requireValue(sha256 === receipt.rawJsonSha256, 'Recognition result hash changed.');
    const result = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
    let {segments}=result;
    if (v2) {
      const aligned=alignWitness(result,receipt.samples/16000);
      requireValue(result.device==='cpu' && result.samples===receipt.samples && result.pcmSha256===receipt.pcmSha256 &&
        result.text===receipt.text && aligned.alignment==='words' && receipt.alignment==='words',
      'Witness did not return complete word times; no silence or quotation can be inferred.');
      segments=[{text:result.text,words:aligned.words}];
    }
    requireValue(Array.isArray(segments), 'Missing CPU segments.');
    if (!v2 && target && typeof result.text==='string') {
      requireValue(spoken(result.text)===spoken(segments.map(s=>s.text).join('')),
        'Incomplete Whisper segment list.');
    }
    const intervals = [], words = [];
    let missing = false;
    function record(part, timed) {
      requireValue(Number.isFinite(part?.start) && Number.isFinite(part.end) && part.start >= 0 &&
        part.end >= part.start && part.end <= to-from+0.25, 'Invalid CPU timestamps.');
      const start = Math.round((from+part.start)*1000), end = Math.round((from+part.end)*1000);
      const a = Math.max(startMs,start), b = Math.min(endMs,end), mid = (start + end) / 2;
      // A word rounded to zero length carries no time; inside the interval it leaves the check without word times.
      if (end <= start) { if (start >= startMs && start < endMs) missing = true; return; }
      // A word belongs to the interval holding its midpoint, or the one it covers entirely: the neighbour
      // cue's onset drift is not speech inside a pause. Untimed segments stay conservative: any overlap.
      const within = mid >= startMs && mid < endMs || start <= startMs && end >= endMs;
      if (b <= a || timed && !within) return;
      const text = timed && typeof part.word === 'string' && part.word.trim();
      requireValue(!timed || text && text.length <= 180 && !text.includes('\0'), 'Invalid CPU word.');
      intervals.push([a,b]);
      if (!timed) { missing = true; return; }
      words.push({startMs:a,endMs:b,text,...(v2 && part.join && {join:true})});
    }
    for (const segment of segments) {
      requireValue(typeof segment?.text === 'string' && (segment.words == null || Array.isArray(segment.words)),
        'Invalid CPU segment.');
      if (segment.words?.length) {
        if (!v2 && target && spoken(segment.text)!==spoken(segment.words.map(w=>w.word).join('')))
          record(segment,false);
        for (const word of segment.words) record(word,true);
      } else if (segment.text.trim()) record(segment,false);
    }
    // A timeline gap (`gap:` item) holding only the neighbour cues' boundary words holds no speech of its
    // own: the engines merely disagree about where those words start or end. Other items keep every word.
    if (!missing && target?.key?.startsWith('gap:') && onlyBoundary(words.map(w => w.text), boundaryWords(file,startMs,endMs)))
      intervals.length = words.length = 0;
    const wordTiming = missing ? 'missing' : words.length ? 'words' : 'empty';
    requireValue(!v2 || wordTiming==='words' || target?.checkOverlapOnly,
      'No complete witness words in this interval; the issue remains open.');
    return { speech:intervals.length>0, intervals, sha256, wordTiming, words:missing ? [] : words,
      ...(check && {engine:check.engine,model:check.model,role:check.role,pass:check.pass,receiptSha256:check.receiptSha256}) };
  };
}

async function fileHash(path, signal) {
  const hash = createHash('sha256');
  const input = createReadStream(path, { signal });
  for await (const chunk of input) hash.update(chunk);
  return hash.digest('hex');
}

function within(root, candidate) {
  const tail = relative(root, candidate);
  return tail !== '' && !isAbsolute(tail) && tail !== '..' && !tail.startsWith('..' + sep);
}

export function createMediaAccess({ roots, testRoots = [], ffprobe, defaultSourceLanguage, runProbe = execute }) {
  function validatePurpose(physical, purpose) {
    const testMedia = testRoots.some(root => within(root, physical));
    if ((purpose === 'final' && testMedia) || (purpose === 'test' && !testMedia)) {
      const message = testMedia ? 'Media under a configured test root requires test publication'
        : 'Test publication requires media under a configured test root';
      throw Object.assign(Error(message), { code: 'media_purpose_mismatch' });
    }
  }

  return {
    async inspectMedia(path, context, purpose = 'final') {
      const { signal } = context;
      const physical = await realpath(path);
      requireValue(roots.some(root => within(root, physical)) && (await stat(physical)).isFile(),
        'The video or audio file is outside the configured local media roots');
      validatePurpose(physical, purpose);
      if (purpose === 'final' && !samePath(path, physical)) {
        throw Object.assign(Error('Final publication requires the exact original media path'), { code: 'media_path_alias' });
      }
      const { stdout } = await runProbe(ffprobe, ['-v', 'error', '-protocol_whitelist', 'file',
        '-select_streams', 'a', '-show_entries',
        'stream=index:stream_tags=language:stream_disposition=default:format=duration', '-of', 'json', physical],
      { timeout: 20_000, maxBuffer: 131_072, windowsHide: true, signal });
      const { streams, format } = JSON.parse(stdout);
      requireValue(Array.isArray(streams) && streams.length > 0 &&
        streams.every(stream => Number.isSafeInteger(stream.index) && stream.index >= 0),
      'The media file has no usable audio stream');
      const stream = streams.find(item => item.disposition?.default === 1) ?? streams[0];
      const tag = String(stream.tags?.language ?? '').toLowerCase();
      const tagLanguage = /^[a-z]{2}$/.test(tag) ? tag : Object.hasOwn(languageAliases, tag) ? languageAliases[tag] : undefined;
      const sourceLanguage = tagLanguage ?? defaultSourceLanguage;
      const durationMs = Math.round(Number(format?.duration) * 1000);
      return { mediaPath: physical, sourceRevision: await fileHash(physical, signal),
        streamIndex: stream.index, sourceLanguage, sourceLanguageTagged: tagLanguage !== undefined,
        ...(Number.isSafeInteger(durationMs) && durationMs > 0 ? { durationMs } : {}) };
    },

    async readFrame(path, atMs, signal, crop) {
      requireValue(Number.isSafeInteger(atMs) && atMs >= 0 && isAbsolute(ffprobe), 'Invalid frame request');
      const ffmpeg = join(dirname(ffprobe), process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
      let filter = 'scale=min(1920\\,iw):-2';
      if (crop !== undefined) {
        const { x, y, width, height } = crop ?? {};
        requireValue(crop && Object.keys(crop).length === 4 && [x,y,width,height].every(Number.isSafeInteger) &&
          x >= 0 && y >= 0 && width > 0 && height > 0 && x + width <= 100 && y + height <= 100,
        'Invalid frame crop; use integer percentages within the image');
        filter = `crop=iw*${width}/100:ih*${height}/100:iw*${x}/100:ih*${y}/100,` +
          'scale=1280:960:force_original_aspect_ratio=decrease:flags=lanczos';
      }
      const { stdout } = await execute(ffmpeg, ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file',
        '-ss', (atMs / 1000).toFixed(3), '-i', path, '-map', '0:V:0', '-frames:v', '1', '-an', '-sn',
        '-vf', filter, '-f', 'image2pipe', '-c:v', 'png', 'pipe:1'],
      { encoding: 'buffer', timeout: 20_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, signal });
      requireValue(stdout.subarray(0, 8).toString('hex') === '89504e470d0a1a0a', 'No video frame at this cue');
      return stdout.toString('base64');
    },
    async verifySource(file, purpose) {
      const path = await realpath(file.mediaPath);
      validatePurpose(path, purpose);
      requireValue(samePath(file.mediaPath, path) && roots.some(root => within(root, path)) &&
        (await stat(path)).isFile() && (await fileHash(path)) === file.sourceRevision,
      'The physical media source or its SHA-256 changed');
    },
  };
}

export function createBrokerStatus({ keyPath, whisperRoutes, fetchImpl = fetch }) {
  return async ({ batchId, sessionId, provider, model, expectedPlanDigest, signal, requireMissingProof }) => {
    const route = whisperRoutes[provider];
    requireValue(route && typeof model === 'string' && model.length > 0, 'Unknown native broker recovery route');
    const key = (await readFile(keyPath, 'utf8')).trim();
    requireValue(key.length > 16 && !/[\r\n]/.test(key), 'Local broker credential unavailable');
    const identity = new URLSearchParams({ jobId: batchId, ownerSessionId: sessionId });
    const timeout = AbortSignal.timeout(12_000);
    const response = await fetchImpl(nativeOrigin + '/admin/external-gpu/whisper-status?' + identity, {
      headers: { authorization: 'Bearer ' + key }, redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (response.status === 404) {
      if (requireMissingProof) {
        const body = await response.json();
        requireValue(body?.ok === false && body.status === 'WHISPER_BATCH_NOT_FOUND' && body.externalGpu == null &&
          (body.jobId === undefined || body.jobId === batchId) &&
          (body.ownerSessionId === undefined || body.ownerSessionId === sessionId), 'Unconfirmed broker admission lookup');
      }
      throw Object.assign(Error('The broker did not find the original GPU admission. Verify its saved receipt and check the same workflow status again.'), {
        code: 'gpu_admission_unconfirmed', retryable: true,
      });
    }
    requireValue(response.ok, 'Broker status read failed with HTTP ' + response.status);
    const { externalGpu: state } = await response.json();
    requireValue(state?.mode === 'llplayer-whisper-v1' && state.jobId === batchId &&
      state.ownerSessionId === sessionId && state.expectedModelKey === model &&
      state.canonicalRole === route.role && state.planDigest === expectedPlanDigest,
    'The broker recovery receipt is outside the original admission');
    if (state.phase !== 'COMPLETE') return null;
    return { batchId, sessionId, status: state.result?.status, files: state.result?.files,
      submitOutcome: state.submitOutcome, cancelRequested: state.cancelRequested,
      leaseId: state.leaseId, cleanup: state.cleanupProof, restore: state.restoreProof };
  };
}

async function checkMissingOutput(path) {
  try { await stat(path); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  throw Object.assign(Error('The destination SRT already exists'), { code: 'output_exists' });
}

// The broker returns only the digest. Resolve the result under the configured worker directory.
function gpuEvidence(settingsFile,previousSettingsFile,kind) {
  async function bytes(settings,id) {
    requireValue(typeof id==='string' && uuid.test(id),'Invalid GPU receipt identifier');
    const {stateDirectory}=await json(settings);
    requireValue(isAbsolute(stateDirectory) && !/^[/\\]{2}/.test(stateDirectory),'Invalid GPU witness directory');
    const path=join(stateDirectory,`${kind}-${id}.json`);
    const info=await stat(path);
    requireValue(info.isFile() && info.size<=16*1024*1024 && samePath(path,await realpath(path)),'Invalid GPU witness file');
    return readFile(path);
  }
  return async (id,pin)=>{
    const raw=await bytes(settingsFile,id).catch(error=>{
      if (!previousSettingsFile || error.code!=='ENOENT') throw error;
      return bytes(previousSettingsFile,id);
    });
    requireValue(raw.length<=16*1024*1024 && sha(raw)===pin,'GPU witness receipt changed');
    return JSON.parse(raw);
  };
}

export function createDirectSnapshotReader(settingsFile,previousSettingsFile) {
  const read=gpuEvidence(settingsFile,previousSettingsFile,'draft');
  return async ({file,binding,identity})=>{
    const snapshot=await read(file.requestId,file.draftSha256);
    const {job,cues,candidates}=snapshot;
    const summary=job?.value;
    requireValue(snapshot.schema===1 && snapshot.instanceId===binding.instanceId &&
      ['batchId','ownerSessionId','planDigest','leaseId'].every(k=>identity?.[k] && snapshot.identity?.[k]===identity[k]) &&
      snapshot.requestId===file.requestId && job?.jobId===file.jobId && job.operationId==='recognition.start' &&
      job.status==='awaitingTranslation' && job.revision===file.revision && summary?.documentId===file.documentId &&
      summary.revision===file.draftRevision && summary.selectedCount===file.cueCount && summary.receivedCount===0 &&
      Array.isArray(cues) && cues.length===file.cueCount && Array.isArray(candidates) &&
      candidates.length===(summary.omissionDetection?.totalCount??0),'Direct draft is not bound to this result');
    return async (path,body)=>{
      if (!body && path===`/v1/jobs/${file.jobId}?profileId=default`)return structuredClone(job);
      const draft=body?.operationId==='translation.document.read';
      const {jobId,revision,offset,limit}=body?.arguments ?? {};
      const list=draft?cues:candidates;
      requireValue(path==='/v1/operations' && jobId===file.jobId &&
        (draft ? revision===file.draftRevision : body?.operationId==='recognition.omissions.read') &&
        Number.isSafeInteger(offset) && offset>=0 && offset<=list.length &&
        Number.isSafeInteger(limit) && limit>0 && limit<=(draft?128:32),'Only bound Direct document reads are available');
      const page=list.slice(offset,offset+limit),nextOffset=offset+limit<list.length?offset+limit:null;
      const value=draft?{documentId:file.documentId,revision,receivedCount:0,totalCount:list.length,
        targetLanguage:'ru',sourceLanguage:summary.sourceLanguage,cues:page,nextOffset}:
        {jobId,omissionDetection:summary.omissionDetection,candidates:page,nextOffset};
      return {jobId,revision:job.revision,value:structuredClone(value),error:null};
    };
  };
}

export function createGpuWitnessReader(settingsFile,previousSettingsFile) {
  const read=gpuEvidence(settingsFile,previousSettingsFile,'witness');
  return async (file,purpose,{startMs,endMs,kind})=>{
    const {gpuReceipt:pin,routeBinding:binding,asr,draft}=file;
    requireValue(asr?.gpuReady && asr.gpu && pin?.draftId===file.draftId && uuid.test(binding?.requestId) &&
      binding.jobId===draft.jobId && Number.isSafeInteger(startMs) && Number.isSafeInteger(endMs) && startMs>=0 && endMs>startMs,
    'GPU evidence is outside the accepted draft');
    const r=await read(binding.requestId,pin.sha256);
    requireValue(r.version===2 && r.pass===4 && r.device==='cuda' && r.remaining===0 &&
      r.identity?.batchId===binding.batchId && r.identity.planDigest===pin.planDigest &&
      r.identity.leaseId===pin.leaseId && r.identity.ownerSessionId===pin.ownerSessionId &&
      r.instanceId===binding.instanceId && r.jobId===draft.jobId && r.documentId===draft.documentId &&
      r.draftRevision===draft.revision && r.purpose===purpose && r.requestId===binding.requestId &&
      r.streamIndex===file.streamIndex && r.sourceRevision===file.sourceRevision && r.language===asr.language &&
      JSON.stringify(r.selection)===JSON.stringify(asr.gpu) &&
      [r.weightsSha256,r.adapterSha256].every(x=>typeof x==='string' && /^[a-f0-9]{64}$/.test(x)) &&
      Array.isArray(r.chunks) && r.chunks.length>0 && r.chunks.length<=128,'GPU witness does not belong to this source');
    let through=startMs,text='',missing=false;
    const inside=[];
    for(const chunk of r.chunks.toSorted((a,b)=>a.startMs-b.startMs)) {
      const {startMs:from,endMs:to,samples,pcmSha256}=chunk;
      requireValue(Number.isSafeInteger(from) && Number.isSafeInteger(to) && from>=0 && to>from &&
        to<=asr.gpu.durationMs && to-from<=120000 && Number.isSafeInteger(samples) && samples>0 &&
        Math.abs(samples-(to-from)*16)<=16 && typeof pcmSha256==='string' && /^[a-f0-9]{64}$/.test(pcmSha256),
      'Invalid prepared GPU audio window');
      if (to<=startMs || from>=endMs) continue;
      const {alignment,words}=alignWitness(chunk,samples/16000);
      if (alignment==='missing') missing=true;
      let first=true;
      for (const item of words) {
        const a=from+Math.round(item.start*1000),b=from+Math.round(item.end*1000),mid=(a+b)/2;
        if(mid>=startMs&&mid<endMs)inside.push(item.word);
        if(from<=through && mid>=through && mid<endMs){
          text+=`${text && (first || !item.join) && asr.language!=='zh'?' ':''}${item.word}`;
          first=false;
        }
      }
      if(from<=through)through=Math.max(through,to);
    }
    // Only a timeline gap may consist of the neighbour cues' boundary words alone.
    const speech=inside.length>0 && !(kind==='timelineGap' && onlyBoundary(inside,boundaryWords(file,startMs,endMs)));
    return {speech,covered:through>=endMs,alignment:missing?'missing':text?'words':speech?'edge':'empty',
      text:!missing && through>=endMs ? text:'',receiptSha256:pin.sha256,peakBytes:r.peakBytes};
  };
}

export function createBrokerJournalReader(settingsFile, previousSettingsFile) {
  async function readJournal(path, batchId) {
    const broker = await json(path).catch(() => { throw Error('Broker journal settings unavailable'); });
    requireValue(isAbsolute(broker.stateDirectory), 'Invalid local broker journal directory');
    try { return await json(join(broker.stateDirectory, batchId + '.json')); }
    catch (error) {
      // Only a missing batch file in an accessible directory proves absence.
      if (error.code === 'ENOENT')
        requireValue(await stat(broker.stateDirectory).then(info => info.isDirectory(), () => false),
          'Broker journal directory unavailable');
      throw error;
    }
  }
  return async ({ batchId }) => {
    requireValue(uuid.test(batchId), 'Invalid local broker journal ID');
    try { return await readJournal(settingsFile, batchId); }
    catch (error) {
      if (!previousSettingsFile || error.code !== 'ENOENT') throw error;
      return readJournal(previousSettingsFile, batchId);
    }
  };
}

export async function loadRuntime(nativeProjectDirectory, recoverOnly) {
  const project = await realpath(join(here, '..', '..'));
  requireValue(samePath(project, await realpath(nativeProjectDirectory)), 'The native OpenCode project does not own this bridge');
  const settings = await json(join(here, 'runtime-settings.json'));
  const { testMediaRoots = [], gpuWorker } = settings;
  const fixedPaths = [settings.stateDirectory, settings.ffprobe, settings.brokerSettingsFile,
    settings.brokerKeyPath, settings.desktopPointer, settings.cpu?.discoveryFile,
    settings.cpu?.configDirectory, settings.cpu?.stateDirectory];
  requireValue(fixedPaths.every(path => typeof path === 'string' && isAbsolute(path)) &&
    Array.isArray(settings.mediaRoots) && settings.mediaRoots.length > 0 &&
    settings.mediaRoots.every(path => typeof path === 'string' && isAbsolute(path)) &&
    Array.isArray(testMediaRoots) && testMediaRoots.every(path => typeof path === 'string' && isAbsolute(path)) &&
    /^[a-z]{2}$/.test(settings.defaultSourceLanguage), 'The local bridge policy is invalid');
  requireValue(gpuWorker === undefined || (typeof gpuWorker?.registryDirectory === 'string' &&
    isAbsolute(gpuWorker.registryDirectory) && !samePath(gpuWorker.registryDirectory, settings.stateDirectory) &&
    typeof gpuWorker?.receipt?.path === 'string' && isAbsolute(gpuWorker.receipt.path) &&
    /^[a-f0-9]{64}$/i.test(gpuWorker.receipt.sha256) && (gpuWorker.previousBrokerSettingsFile === undefined ||
      (typeof gpuWorker.previousBrokerSettingsFile === 'string' && isAbsolute(gpuWorker.previousBrokerSettingsFile)))),
  'The dedicated GPU worker policy is invalid');
  const roots = await Promise.all(settings.mediaRoots.map(path => realpath(path)));
  const testRoots = await Promise.all(testMediaRoots.map(async path => {
    const root = await realpath(path);
    requireValue((await stat(root)).isDirectory(), 'Each test media root must be a physical directory');
    return root;
  }));
  requireValue(testRoots.every(testRoot => roots.some(root => samePath(root, testRoot) || within(root, testRoot))),
    'The test media roots must be inside the configured local media roots');
  const store = createWorkflowStore(settings.stateDirectory);
  const gpuStore = gpuWorker ? createWorkflowStore(gpuWorker.registryDirectory) : store;
  const media = createMediaAccess({ roots, testRoots, ffprobe: settings.ffprobe,
    defaultSourceLanguage: settings.defaultSourceLanguage });
  const installed = (folder, file) => import(pathToFileURL(join(here, '..', folder, file)).href);
  const [{ createLlplayerMcp }, { verifyExportReceipt }, { createWhisperBatchClient, whisperRoutes }] = await Promise.all([
    installed('llplayer-mcp', 'client/llplayer-mcp.mjs'), installed('llplayer-mcp', 'adapter/index.mjs'),
    installed('managed-whisper', 'whisper-batch-client.mjs'),
  ]);
  const provision = createGpuProvision({
    settingsFile: settings.brokerSettingsFile, desktopPointer: settings.desktopPointer,
    registryDir: gpuWorker?.registryDirectory ?? settings.stateDirectory, workerReceipt: gpuWorker?.receipt,
    async withLock(key, callback) {
      const locked = await gpuStore.withLock(key, callback);
      requireValue(!locked?.busy, 'The dedicated GPU host is being provisioned');
      return locked;
    },
  });
  const previousSettingsFile = gpuWorker?.previousBrokerSettingsFile;
  const previousProvision = previousSettingsFile && createGpuProvision({
    settingsFile: previousSettingsFile, desktopPointer: settings.desktopPointer,
    registryDir: settings.stateDirectory, withLock: store.withLock,
  });
  const runBatch = ({ deadlineMs, ...binding }) =>
    createWhisperBatchClient({ keyPath: settings.brokerKeyPath, deadlineMs }).run(binding);
  const cpu = createCpuRoute({ connect: createOrdinaryConnection(settings.cpu), createClient: createLlplayerMcp,
    checkMedia: media.verifySource });
  const gpu = createGpuRoute({
    resolveLocalRoute: context => context.nativeRoute,
    provision: provision.prepare, broker: { run: runBatch, status: createBrokerStatus({
      keyPath: settings.brokerKeyPath, whisperRoutes,
    }) },
    readBrokerJournal: createBrokerJournalReader(settings.brokerSettingsFile, previousSettingsFile),
    connectDraft: createGpuDraftConnector({ createClient: createLlplayerMcp,
      readSnapshot:createDirectSnapshotReader(settings.brokerSettingsFile,previousSettingsFile),
      async connect(binding, signal) {
        if (previousProvision && typeof binding?.stateDirectory === 'string') {
          const current = await json(settings.brokerSettingsFile);
          if (!samePath(binding.stateDirectory, current.controlStateDirectory)) {
            const previous = await json(previousSettingsFile);
            if (samePath(binding.stateDirectory, previous.controlStateDirectory))
              return previousProvision.connect(binding, signal);
          }
        }
        return provision.connect(binding, signal);
      },
    }),
  });
  const controller = createBridgeController({ store, routes: { cpu, gpu }, ...media, witnessSettings:settings,
    readGpuWitness:createGpuWitnessReader(settings.brokerSettingsFile,previousSettingsFile),
    async runRecheck(args,options) {
      const {recheckWindow}=await installed('skills','llplayer-subtitles/recheck-window.mjs');
      return recheckWindow(args,options);
    },
    readProbe: createProbeReader(settings.stateDirectory), publish: publishTranslation,
    verifyExportReceipt, checkMissingOutput, saveSourceSrt: publishSourceSrt });
  // Startup cleanup of media claims left by a previous boot or a dead process.
  if (recoverOnly) await controller.recoverClaims(recoverOnly);
  else await controller.recoverClaims().catch(() => {});
  return controller;
}
