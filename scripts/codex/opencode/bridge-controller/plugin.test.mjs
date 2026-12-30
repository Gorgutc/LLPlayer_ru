import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBridgeController } from './controller.mjs';
import { createCpuRoute } from './cpu-route.mjs';
import { setupBridge } from './index.mjs';
import { createWorkflowStore } from './journal.mjs';

test('registers only the high-level bridge interface and trusts session/model from native hooks', async () => {
  const hooks = new Map();
  const tools = new Map();
  const context = { sessionID: 'ses_test', agent: 'plan' };
  setupBridge({
    location: { directory: process.cwd() },
    session: { hook: (name, call) => hooks.set(name, call) },
    tool: { transform: call => call({ add: tool => tools.set(tool.name, tool) }) },
  }, { loadController: async () => ({ start: (args, native) => ({ args, native: native.nativeRoute }) }) });
  assert.deepEqual([...tools.keys()], ['llplayer_bridge_start', 'llplayer_bridge_status', 'llplayer_bridge_read',
    'llplayer_bridge_submit', 'llplayer_bridge_hold', 'llplayer_bridge_review', 'llplayer_bridge_edit',
    'llplayer_bridge_confirm', 'llplayer_bridge_omissions', 'llplayer_bridge_correct']);
  const start = tools.get('llplayer_bridge_start');
  assert.equal(start.input.additionalProperties, false);
  assert.deepEqual(start.input.properties.compute.enum, ['cpu', 'gpu']);
  assert.deepEqual(start.input.properties.purpose.enum, ['final', 'test']);
  assert.equal(start.input.required.includes('purpose'), false);
  assert.deepEqual(start.input.properties.detectAsrOmissions.type, 'boolean');
  assert.equal(start.input.required.includes('detectAsrOmissions'), false);
  const submit = tools.get('llplayer_bridge_submit').input.properties.translations;
  assert.equal(submit.minItems, undefined);
  assert.equal(submit.items.properties.text.minLength, undefined);
  assert.deepEqual(tools.get('llplayer_bridge_confirm').input.required, ['workflowId', 'draftId', 'expectedRevision']);
  assert.equal(Object.hasOwn(tools.get('llplayer_bridge_confirm').input.properties, 'expectedOutputSha256'), false);
  assert.ok(tools.get('llplayer_bridge_correct').input.required.includes('expectedOutputSha256'));
  assert.equal(tools.get('llplayer_bridge_edit').input.properties.changes.maxItems, 32);
  assert.equal(tools.get('llplayer_bridge_omissions').input.required.includes('offset'), false);
  assert.equal(Object.hasOwn(start.input.properties, 'provider'), false);
  const args = { mediaPaths: ['S:/course/test.mp4'], compute: 'gpu', targetLanguage: 'ru' };
  const event = { kind: 'primary', sessionID: context.sessionID, agent: context.agent,
    model: { providerID: 'strata', id: 'qwen3.8-flash-next-unsloth-ud-q4_k_xl' },
    request: { url: 'http://127.0.0.1:1236/v1/chat/completions' }, response: { ok: true } };
  hooks.get('http.response')(event);
  const answer = JSON.parse((await start.execute(args, context)).content);
  assert.deepEqual(answer.args, args);
  assert.equal(answer.native.provider, 'strata');
  assert.equal(answer.native.sessionId, 'ses_test');
  assert.equal(JSON.parse((await start.execute(args, { ...context, sessionID: 'ses_impersonation' })).content).native,
    undefined);
  hooks.get('http.request')(event);
  assert.equal(JSON.parse((await start.execute(args, context)).content).native, undefined);
});

test('ASR: optional closed choices are passed through the existing start operation',async () => {
  const tools = new Map();
  setupBridge({session:{hook(){}},tool:{transform:fn=>fn({add:t=>tools.set(t.name,t)})}},
    {loadController:async()=>({start:args=>args})});
  const start = tools.get('llplayer_bridge_start');
  assert.equal(start.input.required.includes('witnesses'),false);
  const w = start.input.properties.witnesses;
  assert.equal(w?.additionalProperties,false);
  assert.deepEqual(w.properties.mode.enum,['auto','single','sequential','parallel']);
  assert.deepEqual(Object.keys(w.properties).sort(),['fourth','language','mode','primary','scenario','second','third']);
  const args = {mediaPaths:['S:/course/only Whisper one.mp4'],compute:'gpu',targetLanguage:'ru',
    witnesses:{scenario:'whisper-cohere',third:'cohere-nano'}};
  assert.deepEqual(JSON.parse((await start.execute(args,{sessionID:'ses_example'})).content),args);
});

test('339: status exposes explicit workflow controls with native session only', async () => {
  const tools = new Map();
  setupBridge({ location:{directory:process.cwd()}, session:{hook(){}},
    tool:{transform:fn=>fn({add:tool=>tools.set(tool.name,tool)})} },
  {loadController:async()=>({status:(input,ctx)=>({input,holder:ctx.sessionID})})});
  const status = tools.get('llplayer_bridge_status');
  const {properties,required,additionalProperties} = status.input;
  assert.deepEqual(required,[]);
  assert.equal(additionalProperties,false);
  assert.equal(properties.sessionID,undefined);
  assert.deepEqual(properties.action.enum,['find','resume','pause','redo']);
  const workflowId='1fb57420-d66d-4bef-bf2b-d0b4fe172728', expectedVersion='a'.repeat(64);
  for (const input of [{workflowId},{action:'find',mediaPath:'S:/course/test.mp4'},
    {action:'resume',workflowId,expectedVersion},{action:'pause',workflowId,expectedVersion},
    {action:'redo',workflowId,expectedVersion,draftId:'5195d061-20ed-42f1-b139-caa74284241a'}]) {
    for (const key of Object.keys(input)) assert.ok(properties[key]);
    assert.deepEqual(JSON.parse((await status.execute(input,{sessionID:'ses_new'})).content),{input,holder:'ses_new'});
  }
});

test('optional review frame is a separate image part only on the local vision route', async () => {
  const tools=new Map(), hooks=new Map();
  const context={sessionID:'ses_test',agent:'general'};
  setupBridge({location:{directory:process.cwd()},session:{hook:(name,fn)=>hooks.set(name,fn)},
    tool:{transform:fn=>fn({add:t=>tools.set(t.name,t)})}},
    {loadController:async()=>({review:()=>({revision:'abc',frame:{atMs:10,png:'data'}})})});
  const review=tools.get('llplayer_bridge_review');
  assert.ok(review.input.properties.frameCueId);
  assert.equal(review.input.properties.frameCrop.additionalProperties, false);
  await assert.rejects(review.execute({frameCueId:'id'},context),/local/);
  hooks.get('http.response')({...context,kind:'primary',model:{providerID:'strata',id:'fixture'},
    request:{url:'http://127.0.0.1:1236/v1/chat/completions'},response:{ok:true}});
  const answer=await review.execute({frameCueId:'id'},context);
  assert.deepEqual(JSON.parse(answer.content[0].text),{revision:'abc',frame:{atMs:10}});
  assert.deepEqual(answer.content[1],{type:'file',mime:'image/png',uri:'data:image/png;base64,data'});
});

test('returns actionable page validation details from the tool boundary', async () => {
  const tools = new Map();
  const details = { offset: 16, missing: [18], extra: [20], empty: [17] };
  setupBridge({
    location: { directory: process.cwd() }, session: { hook() {} },
    tool: { transform: call => call({ add: tool => tools.set(tool.name, tool) }) },
  }, { loadController: async () => ({
    submit() { throw Object.assign(new Error('Fill the specified translations'), { code: 'invalid_translation_page', details }); },
  }) });
  const answer = await tools.get('llplayer_bridge_submit').execute({}, { sessionID: 'ses_test' });
  assert.deepEqual(JSON.parse(answer.content),
    { error: { code: 'invalid_translation_page', message: 'Fill the specified translations', details } });
});

test('review exposes bounded preflight decisions; confirm and correct return structured quality failures', async () => {
  const tools=new Map();
  const failure={code:'subtitle_quality_review_required',message:'Read the pending text.',details:{ready:false,issues:[{issue:'unread_text',offset:0}]}};
  const refuse=()=>{throw Object.assign(new Error(failure.message),failure);};
  setupBridge({location:{directory:process.cwd()},session:{hook(){}},permission:{async assert(){}},
    tool:{transform:fn=>fn({add:t=>tools.set(t.name,t)})}},
    {loadController:async()=>({confirm:refuse,correct:refuse,review:args=>args})});
  const review=tools.get('llplayer_bridge_review');
  assert.equal(review.input.properties.preflight.type,'boolean');
  assert.equal(review.input.properties.through.type,'integer');
  assert.equal(review.input.required.includes('through'),false);
  const probe=review.input.properties.probe;
  assert.deepEqual(probe.required,['id','receiptId']);
  assert.equal(probe.properties.receiptId.format,'uuid');
  assert.equal(probe.additionalProperties,false);
  const decisions=review.input.properties.decisions;
  assert.equal(decisions.maxItems,8);
  assert.equal(decisions.items.additionalProperties,false);
  assert.equal(decisions.items.properties.receiptId.format,'uuid');
  assert.equal(decisions.items.properties.sourceQuote.maxLength,180);
  const args={workflowId:'6ebecbc1-3c93-4986-8b33-266a99357a41',draftId:'6ebecbc1-3c93-4986-8b33-266a99357a42',
    expectedRevision:'a'.repeat(64)};
  const ctx={sessionID:'ses_owner',agent:'general',messageID:'msg_approve',id:'call_test'};
  for (const action of ['confirm','correct']) {
    const input=action==='confirm'?args:{...args,expectedOutputSha256:'b'.repeat(64)};
    const answer=await tools.get('llplayer_bridge_'+action).execute(input,ctx);
    assert.deepEqual(JSON.parse(answer.content).error,failure);
  }
});

test('returns the subtitle language finding from the confirmation tool as structured data', async () => {
  const tools = new Map();
  const code = 'subtitle_language_review_required';
  const message = 'Fix and reread the affected subtitle cue.';
  const details = { revision: 'a'.repeat(64), issueCount: 1, issues: [{
    cueId: '6ebecbc1-3c93-4986-8b33-266a99357a41', number: 5, offset: 4, issue: 'readback_required',
  }] };
  setupBridge({
    location: { directory: process.cwd() }, session: { hook() {} },
    tool: { transform: call => call({ add: tool => tools.set(tool.name, tool) }) },
  }, { loadController: async () => ({
    confirm() { throw Object.assign(new Error(message), { code, details }); },
  }) });
  const answer = await tools.get('llplayer_bridge_confirm').execute({}, { sessionID: 'ses_test' });
  assert.deepEqual(JSON.parse(answer.content), { error: { code, message, details } });
});

test('published correction checks native approval for this call before invoking the controller', async () => {
  const tools = new Map();
  const requests = [];
  let published = 0;
  let permitted = false;
  const args = { workflowId: '6ebecbc1-3c93-4986-8b33-266a99357a41', draftId: '6ebecbc1-3c93-4986-8b33-266a99357a42',
    expectedRevision: 'a'.repeat(64), expectedOutputSha256: 'b'.repeat(64) };
  const context = { sessionID: 'ses_approval', agent: 'plan', messageID: 'msg_request', id: 'call_correction' };
  setupBridge({
    location: { directory: process.cwd() }, session: { hook() {} },
    tool: { transform: call => call({ add: tool => tools.set(tool.name, tool) }) },
    permission: { async assert(value) { requests.push(value); if (!permitted) throw Error('Rejected'); } },
  }, { loadController: async () => ({ correct() { published++; return { status: 'completed' }; } }) });
  const correct = tools.get('llplayer_bridge_correct');
  await assert.rejects(correct.execute(args, context), /Rejected/);
  assert.equal(published, 0);
  assert.deepEqual(requests[0], { sessionID: context.sessionID, agent: context.agent, action: correct.name,
    resources: [args.draftId + ':' + args.expectedOutputSha256], save: [],
    metadata: { workflowId: args.workflowId, expectedRevision: args.expectedRevision },
    source: { type: 'tool', messageID: context.messageID, id: context.id } });
  permitted = true;
  assert.equal(JSON.parse((await correct.execute(args, context)).content).status, 'completed');
  assert.equal(published, 1);
});

const child = 'ses_child';
const parent = 'ses_parent';
const strataModel = 'qwen3.8-flash-next-unsloth-ud-q4_k_xl';
const otherModel = 'fixture/other-model';
const delegation = (sessionID, model) => ({
  type: 'tool', name: 'subagent', state: { status: 'completed', input: model === undefined ? {} : { model },
    metadata: { sessionID } },
});

function modelFixture({ childSession = true, selected = { providerID: 'strata', id: strataModel },
  parentContent = [], controller } = {}) {
  const hooks = new Map();
  const tools = new Map();
  const context = { sessionID: child, agent: 'plan' };
  const calls = [];
  const data = { session: { id: child, ...(childSession ? { parentID: parent } : {}), model: selected }, parentContent };
  const observed = { kind: 'primary', ...context, model: selected,
    request: { url: 'http://127.0.0.1:1236/v1/chat/completions' }, response: { ok: true } };
  setupBridge({
    location: { directory: process.cwd() },
    session: {
      hook: (name, call) => hooks.set(name, call),
      async get({ sessionID }) { assert.equal(sessionID, child); return data.session; },
      async context({ sessionID }) {
        assert.equal(sessionID, parent);
        return [{ type: 'assistant', content: data.parentContent }];
      },
    },
    tool: { transform: call => call({ add: item => tools.set(item.name, item) }) },
  }, { loadController: async () => {
    async function recognize(args, native) {
      await native.verifyRequestedModel?.();
      calls.push(args.compute);
      return { admitted: true };
    }
    return controller ?? { start: recognize, status: recognize };
  } });
  return {
    calls, data, observed, context,
    request: (event = observed) => hooks.get('http.request')(event),
    modelRequest: (event = observed) => hooks.get('model.request')(event),
    respond: (event = observed) => hooks.get('http.response')(event),
    async call(action, args, native = context) {
      return JSON.parse((await tools.get('llplayer_bridge_' + action).execute(args, native)).content);
    },
    async invoke(action = 'start', compute = 'cpu', native = context) {
      return this.call(action, { compute }, native);
    },
  };
}

test('rejects Strata on CPU and status-driven GPU when the latest native delegation requested a different model for that child', async () => {
  const fixture = modelFixture({ parentContent: [
    delegation(child, 'strata/' + strataModel), delegation(child, otherModel),
    delegation('ses_sibling', 'strata/' + strataModel), { type: 'text', text: 'Requested Strata' },
    { ...delegation(child, 'strata/' + strataModel), executed: true },
  ] });
  fixture.request();
  fixture.respond();
  await assert.rejects(fixture.invoke('start', 'cpu'), { code: 'model_identity_mismatch' });
  await assert.rejects(fixture.invoke('status', 'gpu'), { code: 'model_identity_mismatch' });
  assert.deepEqual(fixture.calls, []);
});

test('requires bound parent proof and a fresh, successful primary response from the current agent', async () => {
  const fixture = modelFixture({ parentContent: [delegation('ses_sibling', 'strata/' + strataModel)] });
  fixture.request();
  fixture.respond();
  await assert.rejects(fixture.invoke(), { code: 'model_identity_unknown' });

  fixture.data.parentContent = [delegation(child, 'strata/' + strataModel + '#thinking')];
  const next = { ...fixture.observed, request: { ...fixture.observed.request } };
  fixture.request(next);
  fixture.respond({ ...next, kind: 'auxiliary' });
  fixture.respond({ ...next, response: { ok: false } });
  await assert.rejects(fixture.invoke(), { code: 'model_identity_unknown' });
  fixture.respond(next);
  await assert.rejects(fixture.invoke('start', 'cpu', { ...fixture.context, agent: 'other' }),
    { code: 'model_identity_unknown' });
  assert.deepEqual(await fixture.invoke('status', 'gpu'), { admitted: true });
  assert.deepEqual(fixture.calls, ['gpu']);

  fixture.modelRequest();
  await assert.rejects(fixture.invoke(), { code: 'model_identity_unknown' });
});

test('uses the native selection for direct CPU and default child delegation', async () => {
  const remote = { providerID: 'cloud', id: 'configured-model' };
  const direct = modelFixture({ childSession: false, selected: remote });
  const event = { ...direct.observed, request: { url: 'https://provider.example/v1/responses' } };
  direct.request(event);
  direct.respond(event);
  assert.deepEqual(await direct.invoke(), { admitted: true });

  const fixture = modelFixture({ parentContent: [delegation(child)] });
  fixture.request();
  fixture.respond();
  assert.deepEqual(await fixture.invoke(), { admitted: true });
});

test('status retries a blocked workflow only after the native provider and model match', async t => {
  const mediaPath = process.platform === 'win32' ? 'S:/course/model-test.mp4' : '/course/model-test.mp4';
  const directory = await mkdtemp(join(tmpdir(), 'llplayer-bridge-plugin-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let connects = 0;
  let starts = 0;
  const controller = createBridgeController({
    store: createWorkflowStore(directory),
    async inspectMedia() { return { mediaPath, sourceRevision: 'e'.repeat(64), streamIndex: 1, sourceLanguage: 'en' }; },
    routes: { cpu: createCpuRoute({
      async connect() { connects++; return { identity: 'cpu-profile', omissionsSupported: true, call() {} }; },
      createClient: () => ({
        async probe(source) { return source; },
        recognitionRequest(input, { requestId }) { return { input, requestId }; },
        async attachRecognition(entry, save) {
          starts++;
          const jobId = 'e6ccc403-d642-41be-8ca9-5e348ade2756';
          await save({ ...entry, jobId });
          return { jobId, status: 'queued' };
        },
      }),
      checkMedia: async () => {},
    }) },
  });
  const fixture = modelFixture({ controller, parentContent: [delegation(child, otherModel)] });
  fixture.request();
  fixture.respond();

  const blocked = await fixture.call('start', { compute: 'cpu', mediaPaths: [mediaPath], targetLanguage: 'ru' });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.error.code, 'model_identity_mismatch');
  assert.equal(connects, 0);
  assert.equal(starts, 0);

  const ref = { workflowId: blocked.workflowId };
  fixture.request();
  const unknown = await fixture.call('status', ref);
  assert.equal(unknown.status, 'blocked');
  assert.equal(unknown.error.code, 'model_identity_unknown');
  assert.equal(connects, 0);
  assert.equal(starts, 0);

  const [providerID, id] = otherModel.split('/');
  const matching = { ...fixture.observed, model: { providerID, id } };
  fixture.request(matching);
  fixture.respond(matching);
  const admitted = await fixture.call('status', ref);
  assert.equal(admitted.workflowId, blocked.workflowId);
  assert.equal(admitted.status, 'recognizing');
  assert.equal(connects, 1);
  assert.equal(starts, 1);
});

test('an expired accepted response cannot authorize a new workflow', async t => {
  let now = 1_000;
  t.mock.method(performance, 'now', () => now);
  const fixture = modelFixture({ parentContent: [delegation(child, 'strata/' + strataModel)] });
  fixture.request();
  fixture.respond();
  now += 300_001;
  await assert.rejects(fixture.invoke(), { code: 'model_identity_unknown' });
  assert.deepEqual(fixture.calls, []);
});

test('a newer pending follow-up cannot reuse an older completed receipt from the same child', async () => {
  const fixture = modelFixture({ parentContent: [
    delegation(child, 'strata/' + strataModel),
    { type: 'tool', name: 'subagent', state: { status: 'running',
      input: { sessionID: child, model: otherModel }, metadata: {} } },
  ] });
  fixture.request();
  fixture.respond();
  await assert.rejects(fixture.invoke(), { code: 'model_identity_unknown' });
  assert.deepEqual(fixture.calls, []);
});
