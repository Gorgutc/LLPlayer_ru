import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCpuRoute, createOrdinaryConnection } from './cpu-route.mjs';

const jobId = '1fb57420-d66d-4bef-bf2b-d0b4fe172728';
const secondJobId = '5195d061-20ed-42f1-b139-caa74284241a';
const cueId = 'f6295b11-21ab-4392-afe0-23648363e0fa';
const sourceRevision = 'A'.repeat(64);
const revision = 'B'.repeat(64);
const sourceCues = [{ cueId, start: '00:00:00', end: '00:00:01', text: 'Hello.' }];
const ordinaryProfile = 'ordinary-cpu';
const first = { mediaPath: 'C:/work/first.mp4', sourceRevision, streamIndex: 2, sourceLanguage: 'en' };
const second = { mediaPath: 'C:/work/second.mp4', sourceRevision, streamIndex: 2, sourceLanguage: 'en' };

function fixture({ status = 'awaitingTranslation', lost = false, localProfile = ordinaryProfile, omissionsSupported = true,
  returnedId, draftLanguage = 'en' } = {}) {
  let requestCounter = 0;
  let state;
  const starts = [];
  const calls = [];
  const requestId = () => `a4e58cfe-2142-47ec-a8a9-${String(++requestCounter).padStart(12, '0')}`;
  const connect = async () => ({ identity: localProfile, instanceId: cueId, omissionsSupported, call: async (name, args) => {
    calls.push({ name, args });
    if (name === 'llplayer_recognition_omissions_read') return { error: null, value: {
      jobId, omissionDetection: omissionSummary(true),
      candidates: [{ text: 'Separate proposal.', startMs: 1200, endMs: 2300, kind: 'gap', chunkOffsetMs: 0 }],
      nextOffset: null,
    } };
    return 'dispatched';
  } });
  const createClient = ({ call }) => ({
    call,
    // Like the shared LLPlayer client: the probe confirms the physical source, and no language is sent as undefined.
    probe: async source => ({ mediaPath: source.mediaPath, streamIndex: source.streamIndex ?? 2, sourceRevision }),
    recognitionRequest: (source, options) => ({ requestId: options.requestId, input: {
      ...source, ...(options.sourceLanguage === undefined ? {} : { sourceLanguage: options.sourceLanguage }),
      externalTargetLanguage: options.targetLanguage, requirePhysicalSource: true,
    } }),
    attachRecognition: async (entry, persist) => {
      if (entry.jobId === null) {
        await persist(entry);
        assert.deepEqual(state.entries.find(item => item.request?.requestId === entry.request.requestId).request,
          entry.request, 'Persist the exact recognition request before calling the transport.');
        starts.push(structuredClone(entry.request));
        await call('llplayer_recognition_start', entry.request);
        if (lost && starts.length === 1) throw Object.assign(new Error('Lost reply'), { uncertain: true });
        entry = { request: entry.request, jobId: entry.request.input.mediaPath === first.mediaPath ? jobId : secondJobId };
        await persist(entry);
      }
      return { jobId: returnedId ?? entry.jobId, status: typeof status === 'function' ? status() : status, value: { documentId: entry.jobId, revision, totalCount: 1,
        targetLanguage: 'ru', ...(typeof state?.detectAsrOmissions === 'boolean'
          ? { omissionDetection: omissionSummary(state.detectAsrOmissions) } : {}) } };
    },
    readDraft: async ({ jobId, revision: actual }) => {
      assert.equal(actual, revision);
      return { documentId: jobId, revision, totalCount: 1, targetLanguage: 'ru', sourceLanguage: draftLanguage, cues: sourceCues };
    },
  });
  const route = createCpuRoute({ connect, createClient, checkMedia: async () => {}, uuid: requestId });
  const workflow = { workflowId: 'work', sessionId: 'chat', compute: 'cpu', targetLanguage: 'ru', files: [first, second] };
  const save = async input => { state = structuredClone(input); };
  const context = { verifyRequestedModel: async () => {} };
  return { route, workflow, save, starts, calls, context, getState: () => state };
}

const omissionSummary = enabled => ({ enabled, status: enabled ? 'analyzed' : 'disabled',
  totalCount: enabled ? 1 : 0, applied: enabled });

test('attaches a ready CPU draft only to the same path, persisted job, and profile; pins its explicit SRT sibling', async () => {
  const f = fixture();
  const result = await f.route.recognize(f.workflow, f.save, f.context);
  assert.equal(f.starts.length, 2);
  assert.equal(result.files[0].draft.jobId, jobId);
  assert.deepEqual(result.files[0].draft.sourceCues, sourceCues);
  assert.equal(result.files[1].draft.jobId, secondJobId);
  const workflow = { ...f.workflow, routeState: f.getState() };
  const client = await f.route.clientFor(result.files[0], workflow);
  assert.equal(await client.call('llplayer_export_subtitles', { requestId: 'id', input: { jobId, revision } }), 'dispatched');
  assert.equal(f.calls.find(call => call.name === 'llplayer_export_subtitles').args.input.path.replaceAll('\\', '/'), 'C:/work/first.ru.srt');
  await assert.rejects(client.call('llplayer_export_subtitles', { input: { jobId: secondJobId, revision } }), /owned|different/);
  await assert.rejects(f.route.clientFor({ ...result.files[0], draft: { ...result.files[0].draft, jobId: secondJobId } }, workflow),
    /owned|different/);
  const replaced = fixture({ localProfile: 'other-cpu-profile' });
  await assert.rejects(replaced.route.clientFor(result.files[0], workflow), /profile|binding/);
});

test('339: CPU transfer polls acknowledged jobs only and refuses a substituted host', async () => {
  for (const lost of [true, false]) {
    const f = fixture({ lost, status: 'running' });
    await f.route.recognize(f.workflow, f.save, f.context);
    const workflow = { ...f.workflow, routeState: f.getState() };
    if (lost) workflow.routeState.entries[0].requestInstanceId = secondJobId;
    const ctx = { reconcileOnly: true };
    const result = await f.route.recognize(workflow, f.save, ctx);
    assert.equal(lost ? result.blocked : result.pending, true);
    assert.equal(f.starts.length, 1);
    await assert.rejects(fixture({ localProfile: 'foreign' }).route.recognize(workflow, f.save, ctx), /profile/);
  }
});

test('339: CPU lost acknowledgement reuses one exact request on the attested instance only', async () => {
  const f = fixture({lost:true});
  f.workflow.files = [first];
  await f.route.recognize(f.workflow,f.save,f.context);
  const state = f.getState();
  const resume = routeState => f.route.recognize({...f.workflow,routeState},f.save,{...f.context,reconcileOnly:true});
  assert.equal(state.entries[0].requestInstanceId,cueId);
  for (const instance of [undefined,secondJobId]) {
    const changed = structuredClone(state);
    changed.entries[0].requestInstanceId=instance;
    assert.equal((await resume(changed)).error.code,'recognition_unconfirmed');
  }
  const tampered=structuredClone(state);
  tampered.entries[0].request.input.mediaPath=second.mediaPath;
  await assert.rejects(resume(tampered),{code:'cpu_scope_mismatch'});
  assert.equal(f.starts.length,1);
  const ready = await resume(state);
  assert.deepEqual(f.starts,[state.entries[0].request,state.entries[0].request]);
  assert.equal(ready.files[0].draft.jobId,jobId);
  assert.equal((await resume(f.getState())).files[0].draft.jobId,jobId);
  assert.equal(f.starts.length,2);
  const wrong=fixture({lost:true,returnedId:secondJobId});
  wrong.workflow.files=[first];
  await wrong.route.recognize(wrong.workflow,wrong.save,wrong.context);
  await assert.rejects(wrong.route.recognize({...wrong.workflow,routeState:wrong.getState()},wrong.save,
    {...wrong.context,reconcileOnly:true}),{code:'cpu_scope_mismatch'});
  assert.equal(wrong.getState().entries[0].outcome,null);
});

test('339: only a verified later poll may start the untouched next course item', async () => {
  let status = 'running';
  const f = fixture({status: () => status});
  await f.route.recognize(f.workflow, f.save, f.context);
  status = 'awaitingTranslation';
  const poll = context => f.route.recognize({ ...f.workflow, routeState: f.getState() }, f.save,
    { reconcileOnly: true, ...context });
  assert.equal((await poll({})).error.code, 'next_source_pending');
  assert.equal(f.starts.length, 1);
  await assert.rejects(poll({ allowUntouched: true, async verifyRequestedModel() { throw Error('wrong model'); } }), /wrong model/);
  const done = await poll({ allowUntouched: true, ...f.context });
  assert.equal(done.files.length, 2);
  assert.deepEqual(f.starts.map(x => x.input.mediaPath), [first.mediaPath, second.mediaPath]);
});

test('a lost start acknowledgement resumes with the identical UUID and body before the next input', async () => {
  const f = fixture({ lost: true });
  const initial = await f.route.recognize(f.workflow, f.save, f.context);
  assert.equal(initial.pending, true);
  assert.equal(f.starts.length, 1);
  const resumed = await f.route.recognize({ ...f.workflow, routeState: f.getState() }, f.save, f.context);
  assert.equal(resumed.files.length, 2);
  assert.deepEqual(f.starts[0], f.starts[1]);
  assert.equal(f.starts[2].input.mediaPath, second.mediaPath);
});

test('CPU binds omission intent to the exact replayed request and reads suggestions separately', async () => {
  const f = fixture({ lost: true });
  f.workflow.detectAsrOmissions = true;
  const initial = await f.route.recognize(f.workflow, f.save, f.context);
  assert.equal(initial.pending, true);
  const saved = { ...f.workflow, routeState: f.getState() };
  await assert.rejects(f.route.recognize({ ...saved, detectAsrOmissions: false }, f.save, f.context),
    { code: 'cpu_scope_mismatch' });
  const result = await f.route.recognize(saved, f.save, f.context);
  const admissions = f.calls.filter(call => call.name === 'llplayer_recognition_start');
  assert.equal(admissions[0].args.input.detectAsrOmissions, true);
  assert.deepEqual(admissions[0], admissions[1]);
  assert.deepEqual(result.files[0].draft.sourceCues, sourceCues);
  assert.deepEqual(result.files[0].omissionDetection, { ...omissionSummary(true), mode: 'full' });
  const page = await f.route.readOmissions(result.files[0], { ...saved, routeState: f.getState() }, f.context);
  assert.equal(page.candidates[0].text, 'Separate proposal.');
  const foreign = { ...result.files[0], draft: { ...result.files[0].draft, jobId: secondJobId } };
  await assert.rejects(f.route.readOmissions(foreign, { ...saved, routeState: f.getState() }, f.context),
    { code: 'cpu_scope_mismatch' });
  assert.equal(f.calls.filter(call => call.name === 'llplayer_recognition_omissions_read').length, 1);
});

test('CPU submits explicit false without mutating the shared profile and rejects unsupported capability before recognition', async () => {
  const f = fixture();
  f.workflow.detectAsrOmissions = false;
  const result = await f.route.recognize(f.workflow, f.save, f.context);
  assert.equal(f.calls[0].args.input.detectAsrOmissions, false);
  assert.deepEqual(result.files[0].omissionDetection, { ...omissionSummary(false), mode: 'off' });
  const old = fixture({ omissionsSupported: false });
  old.workflow.detectAsrOmissions = true;
  await assert.rejects(old.route.recognize(old.workflow, old.save, old.context), { code: 'omissions_unsupported' });
  assert.deepEqual(old.calls, []);
});

test('awaiting cleanup fences later files and reattachment polls the same CPU job', async () => {
  const f = fixture({ status: 'awaitingCleanup' });
  const initial = await f.route.recognize(f.workflow, f.save, f.context);
  assert.equal(initial.pending, true);
  assert.equal(initial.state, 'awaitingCleanup');
  assert.equal(f.starts.length, 1);
  const resumed = await f.route.recognize({ ...f.workflow, routeState: f.getState() }, f.save, f.context);
  assert.equal(resumed.pending, true);
  assert.equal(f.starts.length, 1);
  assert.equal(f.getState().entries[0].jobId, jobId);
});

async function binding(t, { args = '--device cpu --threads 16 --compute_type float32', expectedConfig,
  cold = false, processAlive = false, wrongExecutableHash = false, omissionsCapable = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'llplayer-controller-cpu-'));
  const configDirectory = join(root, 'config');
  const container = join(root, cold ? 'cpu-worker' : 'local');
  const stateDirectory = join(container, cold ? 'BrokerWorkerState' : 'LLPlayer');
  const control = join(stateDirectory, cold ? 'BrokerControl' : 'Control');
  const discoveryFile = join(control, 'host.json');
  const hostExecutable = join(root, process.platform === 'win32' ? 'LLPlayer.ControlHost.exe' : 'LLPlayer.ControlHost');
  const packageBytes = 'pinned ordinary host';
  const hostExecutableSha256 = wrongExecutableHash ? '0'.repeat(64) : createHash('sha256').update(packageBytes).digest('hex');
  await mkdir(control, { recursive: true });
  await mkdir(configDirectory);
  await writeFile(hostExecutable, packageBytes, { flag: 'wx' });
  t.after(async () => {
    for (const file of [discoveryFile, hostExecutable]) await unlink(file);
    for (const dir of [control, stateDirectory, container, configDirectory, root]) await rmdir(dir);
  });
  const manifest = { apiVersion: 1, profileId: 'default', processId: 42, instanceId: jobId,
    configDirectory, address: 'http://127.0.0.1:51234', credential: 'f'.repeat(64) };
  await writeFile(discoveryFile, JSON.stringify(manifest), { flag: 'wx' });
  const calls = [];
  const launches = [];
  let responding = !cold;
  const connect = createOrdinaryConnection({ discoveryFile, configDirectory: expectedConfig ?? configDirectory,
    stateDirectory, ...(cold ? { hostExecutable, hostExecutableSha256, workerStateRoot: container,
      isProcessRunning: () => processAlive,
      async launchHost(executable, hostArgs, options) {
        launches.push({ executable, hostArgs, options });
        assert.equal(executable, hostExecutable);
        assert.deepEqual(hostArgs, ['--broker-serve', '--config-dir', configDirectory, '--state-dir', container]);
        assert.equal(Object.keys(options.env).some(name => name.toUpperCase() === 'LLPLAYER_CONFIG_DIR'), false);
        assert.equal(Object.keys(options.env).some(name => /^LLPLAYER_HTDEMUCS_(PYTHON|CHECKPOINT|FFMPEG)$/i.test(name)), false);
        const userState = process.platform === 'win32' ? 'LOCALAPPDATA' : 'XDG_STATE_HOME';
        assert.equal(options.env[userState], process.env[userState]);
        responding = true;
      } } : {}), async fetchImpl(url, request) {
      calls.push({ url: new URL(url), request });
      assert.equal(new URL(url).origin, manifest.address);
      assert.equal(request.headers.authorization, `Bearer ${manifest.credential}`);
      if (!responding) throw new TypeError('fetch failed');
      const response = value => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
      if (new URL(url).pathname === '/v1/identity') {
        return response({ apiVersion: 1, processId: manifest.processId, instanceId: jobId, stateDirectory });
      }
      if (new URL(url).pathname === '/v1/capabilities') {
        const ids = ['media.probe', 'recognition.start', ...(omissionsCapable ? ['recognition.omissions.read'] : [])];
        return response({ apiVersion: 1, operations: ids.map(id => ({ operation: { id },
          inputSchema: { properties: omissionsCapable && id === 'recognition.start' ? { detectAsrOmissions: {} } : {} },
          supported: true, available: true })) });
      }
      if (new URL(url).pathname === '/v1/jobs/' + jobId) {
        return response({ jobId, revision: 2, status: 'failed', value: null, error: { code: 'no_text_cues' } });
      }
      if (new URL(url).pathname === '/v1/jobs/' + secondJobId) {
        return new Response(null, { status: 404 });
      }
      const body = JSON.parse(request.body);
      if (body.operationId === 'settings.read') {
        assert.deepEqual(body.arguments, { family: 'recognition' });
        const fields = { asrEngine: 'FasterWhisper', 'fasterWhisper.extraArguments': args };
        return response({ error: null, value: { family: 'recognition', requested: fields, effective: fields,
          warning: null, pending: [] }, jobId: null, revision: null });
      }
      if (body.operationId === 'recognition.omissions.read' && omissionsCapable) {
        return response({ error: null, value: { jobId, omissionDetection: omissionSummary(false), candidates: [], nextOffset: null } });
      }
      assert.equal(body.operationId, 'recognition.start');
      assert.equal(Object.hasOwn(body.arguments, 'requirePhysicalSource'), false);
      return response({ error: null, value: null, jobId, revision: 1 });
    } });
  return { connect, calls, launches };
}

test('binds a loopback legacy host and checks CPU settings while omitting its unsupported physical-source field', async t => {
  const f = await binding(t);
  const { call } = await f.connect();
  const response = await call('llplayer_recognition_start', { requestId: secondJobId, input: { ...first,
    requirePhysicalSource: true } });
  assert.equal(response.jobId, jobId);
  assert.ok(f.calls.filter(item => JSON.parse(item.request.body ?? '{}').operationId === 'settings.read').length >= 2);
  const failed = await call('llplayer_job_get', { jobId });
  assert.equal(failed.value.status, 'failed');
  assert.equal(failed.value.error.code, 'no_text_cues');
  assert.equal((await call('llplayer_job_get', { jobId: secondJobId })).error.code, 'job_not_found');
});

test('authenticated CPU transport only uses omission operations advertised by the host', async t => {
  const old = await binding(t);
  const historical = await old.connect();
  assert.equal(historical.omissionsSupported, false);
  await assert.rejects(historical.call('llplayer_recognition_start', { requestId: secondJobId,
    input: { ...first, detectAsrOmissions: true } }), { code: 'omissions_unsupported' });
  assert.ok(!old.calls.some(entry => JSON.parse(entry.request.body ?? '{}').operationId === 'recognition.start'));

  const next = await binding(t, { omissionsCapable: true });
  const modern = await next.connect();
  assert.equal(modern.omissionsSupported, true);
  await modern.call('llplayer_recognition_start', { requestId: secondJobId,
    input: { ...first, detectAsrOmissions: false } });
  const submitted = next.calls.map(entry => JSON.parse(entry.request.body ?? '{}'))
    .find(body => body.operationId === 'recognition.start');
  assert.equal(submitted.arguments.detectAsrOmissions, false);
  const read = await modern.call('llplayer_recognition_omissions_read', { input: { jobId, offset: 0, limit: 2 } });
  assert.deepEqual(read.value, { jobId, omissionDetection: omissionSummary(false), candidates: [], nextOffset: null });
});

test('rejects a CUDA, default or ambiguous recognition profile before any start', async t => {
  for (const args of ['--device cuda', '--threads 16', '--device cpu --device cuda', '--dev cpu --device cpu']) {
    const f = await binding(t, { args });
    await assert.rejects(f.connect(), /explicit CPU|CPU profile/);
    assert.ok(f.calls.every(item => JSON.parse(item.request.body ?? '{}').operationId !== 'recognition.start'));
  }
  const mismatched = await binding(t, { expectedConfig: 'C:/some-other-profile' });
  await assert.rejects(mismatched.connect(), /profile|directory/);
  assert.equal(mismatched.calls.length, 0);
});

test('cold stale discovery starts the attested private CPU worker once for concurrent callers', async t => {
  const inherited = ['LLPLAYER_CONFIG_DIR','LLPLAYER_HTDEMUCS_PYTHON','LLPLAYER_HTDEMUCS_CHECKPOINT','LLPLAYER_HTDEMUCS_FFMPEG'];
  const original = new Map(inherited.map(name => [name, process.env[name]]));
  for (const name of inherited) process.env[name] = 'test inherited profile';
  t.after(() => {
    for (const [name, value] of original) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const f = await binding(t, { cold: true });
  const calls = await Promise.all([f.connect(), f.connect()]);
  assert.equal(calls[0].identity, calls[1].identity);
  assert.equal(f.launches.length, 1);
  assert.ok(f.calls.some(item => JSON.parse(item.request.body ?? '{}').operationId === 'settings.read'));
  assert.ok(f.calls.every(item => JSON.parse(item.request.body ?? '{}').operationId !== 'recognition.start'));
});

test('unreachable live PID and tampered pinned executable cannot start a replacement ordinary host', async t => {
  const live = await binding(t, { cold: true, processAlive: true });
  await assert.rejects(live.connect(), /did not answer/);
  assert.equal(live.launches.length, 0);
  const tampered = await binding(t, { cold: true, wrongExecutableHash: true });
  await assert.rejects(tampered.connect(), /digest|provenance/);
  assert.equal(tampered.launches.length, 0);
});

test('boot without a dedicated worker root cannot start the ordinary user-wide discovery route', () => {
  assert.throws(() => createOrdinaryConnection({ discoveryFile: 'C:/cpu/local/LLPlayer/Control/host.json',
    configDirectory: 'C:/cpu/config', stateDirectory: 'C:/cpu/local/LLPlayer',
    hostExecutable: 'C:/package/LLPlayer.ControlHost.exe', hostExecutableSha256: 'A'.repeat(64) }),
  /private|worker|scoped/);
});

test('model mismatch prevents new CPU work and retains the identity of an admitted job', async () => {
  let status = 'awaitingCleanup';
  const f = fixture({ status: () => status });
  const error = Object.assign(new Error('Wrong model'), { code: 'model_identity_mismatch' });
  const rejectModel = async () => { throw error; };
  await assert.rejects(f.route.recognize(f.workflow, f.save, { verifyRequestedModel: rejectModel }), error);
  assert.deepEqual(f.starts, []);
  assert.equal(f.getState(), undefined);
  const pending = await f.route.recognize(f.workflow, f.save, { verifyRequestedModel: async () => {} });
  assert.equal(pending.state, 'awaitingCleanup');
  const state = f.getState();
  const again = await f.route.recognize({ ...f.workflow, routeState: state }, f.save,
    { verifyRequestedModel: rejectModel });
  assert.equal(again.state, 'awaitingCleanup');
  assert.equal(f.starts.length, 1);
  assert.equal(f.getState().entries[0].jobId, jobId);
  status = 'awaitingTranslation';
  const resumed = { ...f.workflow, routeState: f.getState() };
  await assert.rejects(f.route.recognize(resumed, f.save, { verifyRequestedModel: rejectModel }), error);
  assert.equal(f.starts.length, 1);
  assert.equal(f.getState().entries[0].outcome.draft.jobId, jobId);
  assert.equal(f.getState().entries[1].jobId, null);
});

test('source srt: an untagged CPU source lets Whisper detect the language; a tagged or older one keeps its request language', async () => {
  for (const [tagged, draftLanguage, requestLanguage, detected] of [
    [false, 'de', undefined, 'de'], [false, null, undefined, undefined],
    [true, 'de', 'en', undefined], [undefined, 'de', 'en', undefined]]) {
    const f = fixture({ lost: true, draftLanguage });
    f.workflow.files = [{ ...first, ...(tagged === undefined ? {} : { sourceLanguageTagged: tagged }) }];
    const initial = await f.route.recognize(f.workflow, f.save, f.context);
    assert.equal(initial.pending, true);
    const { request, source } = f.getState().entries[0];
    assert.equal(source.sourceLanguageTagged, tagged);
    assert.equal(Object.hasOwn(request.input, 'sourceLanguage'), requestLanguage !== undefined, `tagged ${tagged}`);
    assert.equal(request.input.sourceLanguage, requestLanguage);
    assert.equal(Object.hasOwn(request.input, 'sourceLanguageTagged'), false);
    // Reconnecting on the attested instance replays the saved request through its own control.
    const ready = await f.route.recognize({ ...f.workflow, routeState: f.getState() }, f.save,
      { ...f.context, reconcileOnly: true });
    assert.deepEqual(ready.files[0].draft.sourceCues, sourceCues, `tagged ${tagged}`);
    assert.deepEqual(f.starts, [request, request]);
    assert.equal(Object.hasOwn(ready.files[0], 'detectedSourceLanguage'), detected !== undefined, `tagged ${tagged}`);
    assert.equal(ready.files[0].detectedSourceLanguage, detected);
  }
});
