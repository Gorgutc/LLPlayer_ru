import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { createGpuDraftConnector, createGpuRoute } from './gpu-route.mjs';

const id = number => 'ec40ed86-4f8c-41be-869e-' + String(number).padStart(12, '0');
const sessionId = 'ses_gpucontroller';
const localRoute = { sessionId, provider: 'strata', model: 'qwen3.8-flash-next-unsloth-ud-q4_k_xl' };
const mediaPath = name => 'C:/course/' + name + '.mp4';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sourceRevision = 'a'.repeat(64);
const draftRevision = 'b'.repeat(64);

const omissionSummary = enabled => ({ enabled, status: enabled ? 'analyzed' : 'disabled',
  totalCount: enabled ? 1 : 0, applied: enabled });

// `untagged` names the sources without a track tag; `documentLanguage` is what the draft document reports (null omits it).
function fixture({ detectAsrOmissions, untagged = [], documentLanguage = 'de' } = {}) {
  const workflow = {
    workflowId: id(1), sessionId, compute: 'gpu', targetLanguage: 'ru', routeState: null,
    ...(detectAsrOmissions === undefined ? {} : { detectAsrOmissions }),
    files: ['first', 'second'].map(name => ({ mediaPath: mediaPath(name), streamIndex: 1, sourceLanguage: 'en',
      sourceLanguageTagged: !untagged.includes(name), sourceRevision })),
  };
  const context = { nativeRoute: localRoute, verifyRequestedModel: async () => {} };
  // What the route must hand the provisioner for a source: an untagged one goes without its profile language, marked for the plan.
  const approved = ({ mediaPath, streamIndex, sourceLanguage, sourceRevision, sourceLanguageTagged }, index) => {
    const bytes = createHash('sha256').update('llplayer.whisper.recognition:' + workflow.workflowId + ':' + index).digest().subarray(0, 16);
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.toString('hex');
    const requestId = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
    return { mediaPath, streamIndex, ...(sourceLanguageTagged ? { sourceLanguage } : { sourceLanguageTagged: false }),
      sourceRevision, requestId };
  };
  const plan = {
    schema: 3, batchId: workflow.workflowId, targetLanguage: 'ru',
    ...(detectAsrOmissions === undefined ? {} : { detectAsrOmissions }),
    files: workflow.files.map(approved).map(({ sourceLanguageTagged, ...file }) => file),
  };
  const rows = plan.files.map(({ mediaPath, requestId }, index) => ({
    mediaPath, requestId, jobId: id(index + 20), documentId: id(index + 30), revision: 1,
    status: 'awaitingTranslation', draftRevision, cueCount: 1,
  }));
  const instanceId = id(2);
  const settlement = {
    batchId: workflow.workflowId, sessionId, status: 'success', leaseId: 'fixture-lease', files: rows,
    cleanup: { verified: true, engine: 'llplayer-whisper', nativeFree: true, drainVerified: true },
    restore: { verified: true, modelKey: localRoute.model },
  };
  const journal = {
    schema: 1, instanceId, phase: 'terminal', cancelRequested: false, pending: null, files: structuredClone(rows),
    identity: { batchId: workflow.workflowId, ownerSessionId: sessionId, planDigest: digest(plan), leaseId: settlement.leaseId },
  };
  const calls = [];
  // What the route really hands the provisioner for each call: the output of its approval of the workflow files.
  const approvals = [];
  const options = {
    resolveLocalRoute: ctx => ctx.nativeRoute,
    async provision(details) {
      calls.push('provision');
      approvals.push(details.files);
      assert.deepEqual(details.files, workflow.files.map(approved));
      assert.equal(details.detectAsrOmissions, detectAsrOmissions);
      return { binding: { instanceId }, plan };
    },
    broker: {
      async run(args) {
        calls.push('run');
        assert.equal(args.signal, undefined, 'the start must not inherit the tool abort signal');
        assert.ok(workflow.routeState, 'persist the admission before touching the broker');
        assert.equal(args.batchId, workflow.workflowId);
        assert.equal(args.sessionId, sessionId);
        assert.equal(args.expectedPlanDigest, digest(plan));
        assert.equal(args.preemptible, false, 'a bridge batch never opts into foreground preemption');
        return settlement;
      },
      async status() { calls.push('status'); return settlement; },
    },
    async readBrokerJournal() { calls.push('readBrokerJournal'); return journal; },
    async connectDraft({ binding: { instanceId: actual }, file }) {
      calls.push('connectDraft');
      assert.equal(actual, instanceId);
      return {
        async getJob(jobId, options) {
          calls.push('getJob');
          assert.equal(jobId, file.jobId);
          assert.deepEqual(options, { operation: 'recognition.start' });
          return { jobId, status: 'awaitingTranslation', value: { documentId: file.documentId,
            revision: file.draftRevision, selectedCount: file.cueCount, omissionDetection: omissionSummary(detectAsrOmissions) } };
        },
        async readOmissions(options, expected) {
          assert.equal(expected, detectAsrOmissions);
          return { ...options, candidates: ['proposal'] };
        },
        async readDraft(ref) {
          assert.deepEqual(ref, { jobId: file.jobId, revision: file.draftRevision });
          // Every document reports the same language; only a plan file that named none may trust it.
          return {
            documentId: file.documentId, revision: file.draftRevision, totalCount: file.cueCount, targetLanguage: 'ru',
            ...(documentLanguage === null ? {} : { sourceLanguage: documentLanguage }),
            cues: [{ cueId: id(40), start: '00:00:01', end: '00:00:02', text: 'Sample source cue.' }],
          };
        },
      };
    },
  };
  async function save(value) {
    calls.push('save');
    workflow.routeState = structuredClone(value);
  }
  return { workflow, context, plan, settlement, journal, options, save, calls, approvals };
}

const nextTurn = () => new Promise(resolve => setImmediate(resolve));

// The synchronous contract: the first call starts the batch and waits for its
// terminal receipt. Only a later call reconciles the saved admission by status,
// and it never starts a second batch.

test('a detached start saves its verified draft even if the caller disconnects during recognition', async () => {
  const f = fixture();
  const controller = new AbortController();
  const connect = f.options.connectDraft;
  f.options.broker.run = async () => { controller.abort(); return f.settlement; };
  f.options.connectDraft = async args => { args.signal?.throwIfAborted(); return connect(args); };
  const result = await createGpuRoute(f.options).recognize(f.workflow, f.save, { ...f.context, signal: controller.signal });
  assert.equal(result.files[0].draft.totalCount, 1);
  assert.equal(f.workflow.routeState.phase, 'settled');
});

test('saves one plan before dispatch and binds each ready cue document to the dedicated host', async () => {
  const f = fixture();
  const route = createGpuRoute(f.options);
  const result = await route.recognize(f.workflow, f.save, f.context);
  assert.deepEqual(f.calls.slice(0, 4), ['provision', 'save', 'run', 'readBrokerJournal']);
  assert.equal(f.calls.filter(call => call === 'run').length, 1);
  assert.equal(result.pending, undefined, 'the first start returns the terminal receipt');
  assert.deepEqual(result.files.map(file => file.draft.totalCount), [1, 1]);
  assert.ok(await route.clientFor(result.files[0], f.workflow, f.context));
  const impostor = structuredClone(result.files[0]);
  impostor.draft.jobId = id(999);
  await assert.rejects(route.clientFor(impostor, f.workflow, f.context), /owned|binding/i);
});

test('GPU keeps ASR intent in its exact durable v3 plan and exposes the owned suggestion page separately', async () => {
  for (const enabled of [true, false]) {
    const f = fixture({ detectAsrOmissions: enabled });
    const route = createGpuRoute(f.options);
    const result = await route.recognize(f.workflow, f.save, f.context);
    assert.equal(f.workflow.routeState.plan.schema, 3);
    assert.equal(f.workflow.routeState.plan.detectAsrOmissions, enabled);
    assert.equal(f.workflow.routeState.planDigest, digest(f.plan));
    assert.equal(result.files[0].draft.sourceCues.length, 1);
    assert.deepEqual(result.files[0].omissionDetection, { ...omissionSummary(enabled), mode: enabled ? 'full' : 'off' });
    const page = await route.readOmissions(result.files[0], f.workflow, f.context, { offset: 0, limit: 1 });
    assert.deepEqual(page.candidates, ['proposal']);
    await assert.rejects(route.clientFor(result.files[0], { ...f.workflow, detectAsrOmissions: !enabled }, f.context),
      { code: 'gpu_settlement_unconfirmed' });
  }
});

test('339: transferred batch queries the original GPU admission and reads both omission pages', async () => {
  const f = fixture({ detectAsrOmissions: true });
  const route = createGpuRoute(f.options);
  await route.recognize(f.workflow, f.save, f.context);
  f.workflow.routeState.phase = 'admission_pending';
  Object.assign(f.workflow, { sessionId: 'ses_new', adoptedFromSessionId: sessionId, adoptedAt: new Date().toISOString() });
  const ctx = { nativeRoute: { ...localRoute, sessionId: 'ses_new' }, reconcileOnly: true };
  f.calls.length = 0;
  f.options.broker.status = async args => { assert.equal(args.sessionId, sessionId); return null; };
  assert.equal((await route.recognize(f.workflow, f.save, ctx)).pending, true);
  f.options.broker.status = async () => f.settlement;
  const result = await route.recognize(f.workflow, f.save, ctx);
  f.workflow.recognized = true;
  for (const [i, file] of result.files.entries()) {
    Object.assign(f.workflow.files[i], file, { draftId: id(80+i) });
    assert.deepEqual((await route.readOmissions(f.workflow.files[i], f.workflow, ctx, {offset:0,limit:1})).candidates, ['proposal']);
  }
  await assert.rejects(route.recognize({ ...f.workflow, adoptedFromSessionId: 'ses_other' }, f.save, ctx), /owner/);
  assert.ok(!f.calls.includes('run') && !f.calls.includes('provision'));
});

test('only the new owner reads omissions from an adopted, settled single draft; the admission stays immutable', async () => {
  const f = fixture({ detectAsrOmissions: true });
  for (const rows of [f.workflow.files, f.plan.files, f.settlement.files, f.journal.files]) rows.pop();
  f.journal.identity.planDigest = digest(f.plan);
  const route = createGpuRoute(f.options);
  const [file] = (await route.recognize(f.workflow, f.save, f.context)).files;
  const saved = structuredClone(f.workflow.routeState);
  Object.assign(file, { draftId: id(88), status: 'awaitingTranslation' });
  Object.assign(f.workflow.files[0], file);
  const w = { ...f.workflow, recognized: true, sessionId: 'ses_next', adoptedFromSessionId: sessionId,
    adoptedAt: '2026-12-24T19:06:10.576Z' };
  const ctx = { nativeRoute: { ...localRoute, sessionId: w.sessionId } };
  const page = { offset: 0, limit: 1 };
  f.calls.length = 0;
  assert.deepEqual((await route.readOmissions(file, w, ctx, page)).candidates, ['proposal']);
  await assert.rejects(route.readOmissions(file, w, f.context, page), { code: 'gpu_unavailable' });
  await assert.rejects(route.clientFor(file, w, ctx), { code: 'gpu_settlement_unconfirmed' });
  for (const diff of [{ adoptedFromSessionId: 'ses_foreign' }, { adoptedAt: undefined }, { recognized: false },
    { routeState: { ...saved, phase: 'admission_pending' } }, { routeState: { ...saved, model: 'other' } },
    { routeState: { ...saved, planDigest: '0'.repeat(64) } }, { routeState: { ...saved, binding: { instanceId: id(88) } } }]) {
    await assert.rejects(route.readOmissions(file, { ...w, ...diff }, ctx, page), { code: 'gpu_settlement_unconfirmed' });
  }
  await assert.rejects(route.readOmissions({ ...file, draft: { ...file.draft, revision: 'e'.repeat(64) } }, w, ctx, page),
    { code: 'gpu_settlement_unconfirmed' });
  assert.deepEqual(f.calls, ['connectDraft']);
  assert.deepEqual(w.routeState, saved);
});

test('after an ambiguous start, recovery uses exact status and never starts a second GPU lease', async () => {
  const f = fixture();
  f.options.broker.run = async () => { f.calls.push('run'); throw Error('connection lost'); };
  const route = createGpuRoute(f.options);
  await assert.rejects(route.recognize(f.workflow, f.save, f.context), { code: 'gpu_settlement_unconfirmed' });
  assert.equal(f.workflow.routeState.phase, 'admission_pending');
  assert.equal(f.workflow.routeState.startFailure.code, 'gpu_start_failed');
  assert.match(f.workflow.routeState.startFailure.message, /connection lost/);
  const result = await route.recognize(f.workflow, f.save, { ...f.context, verifyRequestedModel: async () => {
    assert.fail('Recovery must not re-admit the saved GPU batch.');
  } });
  assert.deepEqual(result.files.map(file => file.draft.jobId), [id(20), id(21)]);
  assert.equal(result.cleanup.verified, true);
  assert.equal(f.calls.filter(x => x === 'run').length, 1);
  assert.equal(f.calls.filter(x => x === 'status').length, 1);
});

test('339: transferred refusal needs verified absence of both records before a fresh local acquire', async () => {
  for (const journal of [true,false]) {
    const f=fixture();
    f.workflow.files.forEach(file=>file.status='recognizing');
    let runs=0,checks=0;
    f.options.broker.run=async args=>{
      if (++runs===1) throw Object.assign(Error('refused'),{code:'gpu_acquire_refused',jobId:f.workflow.workflowId,leaseCreated:false});
      assert.equal(args.sessionId,'ses_new');
      throw Error('reply lost');
    };
    f.options.broker.status=async args=>{
      assert.equal(args.sessionId,sessionId);
      assert.equal(args.requireMissingProof,true);
      checks++;
      throw Object.assign(Error('missing'),{code:'gpu_admission_unconfirmed'});
    };
    f.options.readBrokerJournal=async()=>{if(journal)return f.journal;throw Object.assign(Error('missing'),{code:'ENOENT'});};
    const route=createGpuRoute(f.options);
    assert.equal((await route.recognize(f.workflow,f.save,f.context)).blocked,true);
    Object.assign(f.workflow,{sessionId:'ses_new',adoptedFromSessionId:sessionId,adoptedAt:new Date().toISOString()});
    const ctx={...f.context,nativeRoute:{...localRoute,sessionId:'ses_new'},retryAcquire:true};
    await assert.rejects(route.recognize(f.workflow,f.save,ctx),{code:'gpu_settlement_unconfirmed'});
    assert.equal(checks,1);
    assert.equal(runs,journal?1:2);
    assert.equal(f.workflow.routeState.sessionId,journal?sessionId:'ses_new');
  }
});

test('an original admission not found by the broker is actionable and cannot trigger a second run', async () => {
  const f = fixture();
  const missing = Object.assign(Error('Original GPU admission not found'), {
    code: 'gpu_admission_unconfirmed', retryable: true,
  });
  f.options.broker.run = async () => { f.calls.push('run'); throw Error('connection lost'); };
  f.options.broker.status = async () => { f.calls.push('status'); throw missing; };
  const route = createGpuRoute(f.options);
  await assert.rejects(route.recognize(f.workflow, f.save, f.context), { code: 'gpu_settlement_unconfirmed' });
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(route.recognize(f.workflow, f.save, f.context), missing);
  }
  assert.equal(f.workflow.routeState.phase, 'admission_pending');
  assert.deepEqual(f.calls, ['provision', 'save', 'run', 'save', 'status', 'status']);
});

function markNeverSubmitted(settlement) {
  Object.assign(settlement, {
    submitOutcome: 'not_sent', cancelRequested: true, status: 'cancelled', files: [],
    cleanup: { verified: true, engine: 'llplayer-whisper', notRequired: true },
  });
}

test('a proved terminal not_sent admission offers explicit retry without an execution journal', async () => {
  const f = fixture();
  markNeverSubmitted(f.settlement);
  f.options.readBrokerJournal = async () => { assert.fail('an undispatched worker cannot have an execution journal'); };
  const route = createGpuRoute(f.options);
  const result = await route.recognize(f.workflow, f.save, f.context);
  assert.deepEqual(result.files.map(file => file.mediaPath), f.plan.files.map(file => file.mediaPath));
  assert.ok(result.files.every(file => file.error?.code === 'gpu_submit_not_sent' &&
    file.error.retryable === true && !file.draft));
  assert.match(result.files[0].error.message, /cancelled before dispatch.*one new child/);
  assert.equal(f.workflow.routeState.phase, 'settled');
  assert.equal(f.workflow.routeState.submitOutcome, 'not_sent');
  assert.equal(f.workflow.routeState.terminalLeaseId, f.settlement.leaseId);
  assert.deepEqual(f.workflow.routeState.terminalFiles, []);
  assert.deepEqual(f.calls, ['provision', 'save', 'run', 'save']);
  f.settlement.leaseId = 'different-lease';
  await assert.rejects(createGpuRoute(f.options).recognize(f.workflow, f.save, f.context),
    { code: 'gpu_settlement_unconfirmed' });
  assert.equal(f.workflow.routeState.terminalLeaseId, 'fixture-lease');
});

test('the first start waits for the terminal awaitingTranslation receipt and never detaches', async () => {
  const f = fixture();
  let release;
  const terminal = new Promise(resolve => { release = resolve; });
  f.options.broker.run = async args => {
    assert.equal(args.signal, undefined, 'the start must not inherit the tool abort signal');
    f.calls.push('run');
    return terminal;
  };
  const route = createGpuRoute(f.options);
  let returned = false;
  const started = route.recognize(f.workflow, f.save, f.context).then(value => {
    returned = true;
    return value;
  });
  await nextTurn();
  assert.equal(returned, false, 'start must not return before the batch is terminal');
  assert.ok(!f.calls.includes('status'), 'the start must not poll status');
  release(f.settlement);
  const result = await started;
  assert.equal(result.pending, undefined);
  assert.equal(f.workflow.routeState.phase, 'settled');
  assert.deepEqual(result.files.map(file => file.draft.jobId), [id(20), id(21)]);
  assert.ok(result.files.every(file => file.draft));
  assert.equal(f.calls.filter(call => call === 'run').length, 1);
  assert.equal(f.calls.filter(call => call === 'status').length, 0);
});

test('a first start that resolves without a terminal receipt is unconfirmed, never pending', async () => {
  const f = fixture();
  f.options.broker.run = async args => {
    f.calls.push('run');
    assert.equal(args.signal, undefined, 'the start must not inherit the tool abort signal');
    assert.equal(args.preemptible, false);
    return null;
  };
  const route = createGpuRoute(f.options);
  await assert.rejects(route.recognize(f.workflow, f.save, f.context), { code: 'gpu_settlement_unconfirmed' });
  assert.equal(f.workflow.routeState.phase, 'admission_pending');
  assert.equal(f.workflow.routeState.startFailure.code, 'gpu_settlement_unconfirmed');
  assert.equal(f.calls.filter(call => call === 'status').length, 0);
  assert.deepEqual(f.calls, ['provision', 'save', 'run', 'save']);
});

test('possible dispatch or incomplete recovery proofs keep admission open without a worker journal', async t => {
  const mutations = {
    'possibly submitted': settlement => { settlement.submitOutcome = 'possibly_submitted'; },
    'accepted': settlement => { settlement.submitOutcome = 'accepted'; },
    'not cancelled': settlement => { settlement.cancelRequested = false; },
    'cleanup unverified': settlement => { settlement.cleanup.verified = false; },
    'cleanup required': settlement => { settlement.cleanup.notRequired = false; },
    'different cleanup engine': settlement => { settlement.cleanup.engine = 'other'; },
    'restore unverified': settlement => { settlement.restore.verified = false; },
    'different model': settlement => { settlement.restore.modelKey = 'other'; },
    'missing lease': settlement => { delete settlement.leaseId; },
    'different batch': settlement => { settlement.batchId = id(999); },
    'different session': settlement => { settlement.sessionId = 'ses_other'; },
    'unattested results': settlement => { settlement.files.push({ mediaPath: mediaPath('first') }); },
  };
  for (const [label, mutate] of Object.entries(mutations)) {
    await t.test(label, async () => {
      const f = fixture();
      markNeverSubmitted(f.settlement);
      mutate(f.settlement);
      f.options.broker.run = async () => { f.calls.push('run'); throw Error('connection lost'); };
      f.options.readBrokerJournal = async () => { throw Object.assign(Error('no journal'), { code: 'ENOENT' }); };
      const route = createGpuRoute(f.options);
      await assert.rejects(route.recognize(f.workflow, f.save, f.context), { code: 'gpu_settlement_unconfirmed' });
      await assert.rejects(route.recognize(f.workflow, f.save, f.context), { code: 'gpu_settlement_unconfirmed' });
      assert.equal(f.workflow.routeState.phase, 'admission_pending');
      assert.deepEqual(f.calls, ['provision', 'save', 'run', 'save', 'status']);
    });
  }
});

test('a saved GPU admission can settle after temporary absence and import a verified cancelled prefix', async () => {
  const f = fixture({ detectAsrOmissions: true });
  const status = f.options.broker.status;
  f.options.broker.run = async () => { f.calls.push('run'); throw Error('connection lost'); };
  let ready = false;
  f.options.broker.status = () => ready ? status() : null;
  const route = createGpuRoute(f.options);
  await assert.rejects(route.recognize(f.workflow, f.save, f.context), { code: 'gpu_settlement_unconfirmed' });
  assert.equal(f.workflow.routeState.phase, 'admission_pending');
  const unavailable = await route.recognize(f.workflow, f.save, f.context);
  assert.equal(unavailable.pending, true);
  assert.equal(unavailable.error.code, 'gpu_settlement_pending');
  assert.equal(f.workflow.routeState.phase, 'admission_pending');

  ready = true;
  f.settlement.status = 'cancelled';
  f.settlement.files.pop();
  f.journal.files.pop();
  f.journal.cancelRequested = true;
  f.journal.error = 'LLPlayer ControlHost HTTP 400';
  const result = await route.recognize(f.workflow, f.save, f.context);
  assert.equal(result.files[0].draft.jobId, id(20));
  assert.equal(result.files[1].mediaPath, f.plan.files[1].mediaPath);
  assert.equal(result.files[1].error.code, 'gpu_recognition_not_completed');
  assert.equal(result.files[1].error.retryable, true);
  assert.equal(f.workflow.routeState.phase, 'settled');
  assert.deepEqual(f.workflow.routeState.terminalFiles, f.settlement.files);
  assert.ok(await route.clientFor(result.files[0], f.workflow, f.context));
  assert.equal(f.calls.filter(x => x === 'provision').length, 1);
  assert.equal(f.calls.filter(x => x === 'run').length, 1);
});

test('an explicitly cancelled native row can be retried after a fully attested terminal cancellation', async () => {
  const f = fixture();
  f.settlement.status = 'cancelled';
  f.journal.cancelRequested = true;
  const { mediaPath, requestId, jobId, revision } = f.settlement.files[1];
  f.settlement.files[1] = { mediaPath, requestId, jobId, revision, status: 'cancelled' };
  f.journal.files[1] = structuredClone(f.settlement.files[1]);
  const result = await createGpuRoute(f.options).recognize(f.workflow, f.save, f.context);
  assert.equal(result.files[0].draft.jobId, id(20));
  assert.equal(result.files[1].error.code, 'gpu_recognition_not_completed');
  assert.equal(result.files[1].error.retryable, true);
  assert.equal(f.calls.filter(x => x === 'connectDraft').length, 1);
});

test('a worker interruption with a verified terminal error preserves an attested recognition', async () => {
  const f = fixture();
  f.settlement.status = 'failed';
  f.settlement.files.pop();
  f.journal.files.pop();
  f.journal.error = 'Batch driver interrupted before confirmed completion';
  const result = await createGpuRoute(f.options).recognize(f.workflow, f.save, f.context);
  assert.equal(result.files[0].draft.jobId, id(20));
  assert.equal(result.files[1].error.retryable, true);
});

test('interrupted recognition accepts only an exact, drained and restored terminal prefix', async () => {
  for (const invalidate of [
    f => { f.settlement.cleanup.nativeFree = false; },
    f => { f.settlement.restore.verified = false; },
    f => { f.journal.identity.ownerSessionId = 'ses_other'; },
    f => { f.journal.identity.leaseId = 'different-lease'; },
    f => { f.journal.identity.planDigest = '0'.repeat(64); },
    f => { f.journal.pending = { jobId: id(99) }; },
    f => { f.journal.files[0].draftRevision = '0'.repeat(64); },
    f => { f.settlement.files.shift(); f.journal.files.shift(); },
    f => { f.settlement.status = 'success'; },
    f => { f.settlement.status = 'failed'; f.journal.cancelRequested = false; },
  ]) {
    const f = fixture();
    f.settlement.status = 'cancelled';
    f.journal.cancelRequested = true;
    invalidate(f);
    f.settlement.files.length = 1;
    f.journal.files.length = 1;
    const route = createGpuRoute(f.options);
    await assert.rejects(route.recognize(f.workflow, f.save, f.context), { code: 'gpu_settlement_unconfirmed' });
    assert.ok(!f.calls.includes('connectDraft'));
    assert.equal(f.workflow.routeState.phase, 'admission_pending');
  }
});

test('an isolated file failure preserves a ready sibling only with fully verified terminal proofs', async () => {
  const f = fixture();
  const failed = {
    requestId: f.plan.files[1].requestId, mediaPath: f.plan.files[1].mediaPath,
    jobId: id(21), revision: 2, status: 'failed', reasonCode: 'source_changed',
  };
  f.settlement.status = 'failed';
  f.settlement.files[1] = failed;
  f.journal.files[1] = failed;
  const result = await createGpuRoute(f.options).recognize(f.workflow, f.save, f.context);
  assert.ok(result.files[0].draft);
  assert.equal(result.files[1].error.code, 'source_changed');

  const uncertain = fixture();
  uncertain.settlement.cleanup.drainVerified = false;
  const uncertainRoute = createGpuRoute(uncertain.options);
  await assert.rejects(uncertainRoute.recognize(uncertain.workflow, uncertain.save, uncertain.context),
    { code: 'gpu_settlement_unconfirmed' });
  assert.ok(!uncertain.calls.includes('connectDraft'));
});

test('never provisions a CUDA lease for a cloud, missing, or different owner route', async () => {
  for (const nativeRoute of [null, { ...localRoute, provider: 'deepseek' }, { ...localRoute, sessionId: 'ses_other' }]) {
    const f = fixture();
    await assert.rejects(createGpuRoute(f.options).recognize(f.workflow, f.save, { ...f.context, nativeRoute }),
      { code: 'gpu_unavailable' });
    assert.deepEqual(f.calls, []);
  }
});

test('a dedicated host that stays unready surfaces as a retryable error, never as gpu_unavailable', async () => {
  const f = fixture();
  f.options.provision = async () => {
    throw Object.assign(
      Error('The dedicated ControlHost is alive but its job store or engine is not ready: parked cleanup'),
      { code: 'gpu_control_host_unready', retryable: true });
  };
  await assert.rejects(createGpuRoute(f.options).recognize(f.workflow, f.save, f.context),
    error => error.code === 'gpu_control_host_unready' && error.retryable === true &&
      /parked cleanup/.test(error.message));
  assert.deepEqual(f.calls, []);
  assert.equal(f.workflow.routeState, null, 'no admission is saved for an unready host');
});

test('read-only reconciliation reads the recorded admission for the holder and never starts a batch', async () => {
  const f = fixture();
  f.workflow.files.forEach(file => { file.status = 'recognizing'; });
  f.options.broker.run = async () => { f.calls.push('run'); throw Error('connection lost'); };
  const route = createGpuRoute(f.options);
  await assert.rejects(route.recognize(f.workflow, f.save, f.context), { code: 'gpu_settlement_unconfirmed' });
  const recorded = structuredClone(f.workflow.routeState);
  const reconciliations = [];
  f.options.broker.status = async args => {
    f.calls.push('status');
    reconciliations.push(args);
    return f.settlement;
  };
  const reconciled = await route.reconcile(f.workflow);
  assert.equal(reconciled.settlement.leaseId, f.settlement.leaseId);
  assert.deepEqual(reconciliations, [{
    batchId: recorded.batchId, sessionId: sessionId, provider: recorded.provider, model: recorded.model,
    expectedPlanDigest: recorded.planDigest,
  }]);
  assert.equal(f.calls.filter(x => x === 'run').length, 1);
  assert.equal(f.calls.filter(x => x === 'readBrokerJournal').length, 1);
  assert.deepEqual(f.workflow.routeState, recorded, 'reconciliation never rewrites the admission');
  const restored = await reconciled.readReady();
  assert.equal(restored.files[0].draft.jobId, f.journal.files[0].jobId);
  assert.equal(restored.files[1].draft.sourceCues[0].text, 'Sample source cue.');
  assert.equal(f.calls.filter(x => x === 'run').length, 1);
  assert.deepEqual(f.workflow.routeState, recorded);

  f.options.broker.status = async () => null;
  assert.equal(await route.reconcile(f.workflow), null, 'a non-terminal batch is not reconciled');
  f.options.broker.status = async () => f.settlement;
  f.journal.identity.planDigest = '0'.repeat(64);
  await assert.rejects(route.reconcile(f.workflow), { code: 'gpu_settlement_unconfirmed' });
  assert.equal(await route.reconcile({ ...f.workflow, workflowId: id(999) }), null);
});

test('an admission with neither a broker record nor a batch journal is reported unconfirmed', async () => {
  const f = fixture();
  f.workflow.files.forEach(file => { file.status = 'recognizing'; });
  f.options.broker.run = async () => { f.calls.push('run'); throw Error('connection lost'); };
  const realJournal = f.options.readBrokerJournal;
  let journalReader = realJournal;
  f.options.readBrokerJournal = (...args) => journalReader(...args);
  const route = createGpuRoute(f.options);
  await assert.rejects(route.recognize(f.workflow, f.save, f.context), { code: 'gpu_settlement_unconfirmed' });
  f.options.broker.status = async () => {
    throw Object.assign(Error('The broker did not find the original GPU admission.'), {
      code: 'gpu_admission_unconfirmed', retryable: true,
    });
  };
  journalReader = async () => { throw Object.assign(Error('ENOENT: no such file'), { code: 'ENOENT' }); };
  assert.deepEqual(await route.reconcile(f.workflow), { unconfirmed: true });
  assert.equal(f.calls.filter(call => call === 'run').length, 1, 'reconciliation never starts a batch');
  // A surviving batch journal is proof the batch may still own the host: keep the admission.
  journalReader = realJournal;
  assert.equal(await route.reconcile(f.workflow), null);
  // Any other broker failure stays a hard error, never an abandonment.
  f.options.broker.status = async () => { throw Error('Broker status read failed with HTTP 503'); };
  await assert.rejects(route.reconcile(f.workflow), /HTTP 503/);
});

test('dedicated transport binds job, draft revision and output and resumes a saved export ID', async () => {
  const media = resolve('controller-fixture', 'episode.mp4');
  const path = resolve('controller-fixture', 'episode.ru.srt');
  const file = {
    jobId: id(123), documentId: id(456), status: 'awaitingTranslation', revision: 1, draftRevision,
    cueCount: 1, mediaPath: media,
  };
  const exportJobId = id(777);
  const binding = { instanceId: id(88) };
  const writes = [];
  const gets = [];
  const connectDraft = createGpuDraftConnector({
    async connect(actual) {
      assert.equal(actual, binding);
      return async (route, body) => {
        if (!body) {
          gets.push(route);
          return { jobId: exportJobId, operationId: 'export.subtitles' };
        }
        writes.push(body);
        return { jobId: exportJobId, error: null };
      };
    },
    createClient({ call }) { return call; },
  });
  const call = await connectDraft({ binding, file, exportJobId });
  await assert.rejects(call('llplayer_job_get', { jobId: id(999) }), /owned/);
  await assert.rejects(call('llplayer_translation_document_apply', {
    input: { jobId: file.jobId, revision: sourceRevision },
  }), /revision/);
  const request = {
    requestId: id(666), expectedRevision: 2,
    input: { jobId: file.jobId, path, format: 'srt', text: 'translatedOnly', overwrite: false, revision: sourceRevision },
  };
  await assert.rejects(call('llplayer_export_subtitles', { ...request, input: { ...request.input, path: media } }), /sidecar/);
  await assert.rejects(call('llplayer_export_subtitles', { input: request.input }), /request ID/);
  assert.deepEqual(writes, []);
  assert.deepEqual(gets, []);
  assert.equal((await call('llplayer_job_get', { jobId: exportJobId })).value.jobId, exportJobId);
  assert.equal((await call('llplayer_export_subtitles', request)).jobId, exportJobId);
  assert.deepEqual(writes, [{
    requestId: request.requestId, operationId: 'export.subtitles', scope: { profileId: 'default', sessionId: null },
    expectedRevision: 2, arguments: { ...request.input, speakerLabels: false },
  }]);
});


test('dedicated transport accepts the installed queued export shape without a path or CAS', async () => {
  const mediaPath = resolve('controller-fixture', 'queued.mp4');
  const file = {
    jobId: id(123), documentId: id(456), status: 'awaitingTranslation', revision: 1, draftRevision,
    cueCount: 1, mediaPath,
  };
  const signal = new AbortController().signal;
  const requests = [];
  let connectionSignal;
  const connectDraft = createGpuDraftConnector({
    async connect(_binding, supplied) {
      connectionSignal = supplied;
      return async (route, body, requestSignal) => {
        requests.push({ route, body, requestSignal });
        return { jobId: id(777), error: null };
      };
    },
    createClient({ call }) { return call; },
  });
  const call = await connectDraft({ binding: { instanceId: id(88) }, file, signal });
  const requestId = id(666);
  const input = { jobId: file.jobId, revision: sourceRevision, format: 'srt', text: 'translatedOnly', overwrite: false, utf8Bom: true };
  assert.equal((await call('llplayer_export_subtitles', { requestId, input })).jobId, id(777));
  assert.equal(connectionSignal, signal);
  assert.deepEqual(requests, [{
    route: '/v1/operations', requestSignal: signal,
    body: { requestId, operationId: 'export.subtitles', scope: { profileId: 'default', sessionId: null },
      expectedRevision: null, arguments: { ...input, path: resolve('controller-fixture', 'queued.ru.srt'), speakerLabels: false } },
  }]);
});

test('dedicated omission transport only reads proposals for its verified recognition job', async () => {
  const file = { jobId: id(123), documentId: id(456), status: 'awaitingTranslation', revision: 1, draftRevision,
    cueCount: 1, mediaPath: resolve('controller-fixture', 'episode.mp4') };
  const requests = [];
  const connectDraft = createGpuDraftConnector({
    async connect() {
      return async (path, body) => {
        requests.push({ path, body });
        return { error: null, value: { jobId: file.jobId, omissionDetection: omissionSummary(true),
          candidates: [{ text: 'Separate proposal.', startMs: 1200, endMs: 2300, kind: 'gap', chunkOffsetMs: 0 }],
          nextOffset: null } };
      };
    },
    createClient() { return {}; },
  });
  const client = await connectDraft({ binding: { instanceId: id(88) }, file });
  const page = await client.readOmissions({ offset: 0, limit: 1 }, true);
  assert.equal(page.jobId, file.jobId);
  assert.equal(page.candidates[0].text, 'Separate proposal.');
  assert.equal(requests[0].path, '/v1/operations');
  assert.equal(requests[0].body.operationId, 'recognition.omissions.read');
  assert.deepEqual(requests[0].body.arguments, { jobId: file.jobId, offset: 0, limit: 1 });
});

test('model mismatch prevents a new CUDA lease before provisioning or journaling', async () => {
  const f = fixture();
  const error = Object.assign(new Error('Wrong model'), { code: 'model_identity_mismatch' });
  const context = { ...f.context, verifyRequestedModel: async () => { throw error; } };
  await assert.rejects(createGpuRoute(f.options).recognize(f.workflow, f.save, context), error);
  assert.deepEqual(f.calls, []);
});

test('a source without a track tag reaches the v3 plan without a language and is named by the language Whisper detected', async () => {
  for (const [documentLanguage, detected] of [['de', 'de'], ['deu', undefined], [null, undefined]]) {
    const f = fixture({ untagged: ['first'], documentLanguage });
    const result = await createGpuRoute(f.options).recognize(f.workflow, f.save, f.context);
    // What the route really handed the provisioner: no language for the untagged source, the tag language otherwise.
    const [untagged, tagged] = f.approvals[0];
    assert.deepEqual(Object.keys(untagged), ['mediaPath', 'streamIndex', 'sourceLanguageTagged', 'sourceRevision', 'requestId']);
    assert.equal(tagged.sourceLanguage, 'en');
    // The saved plan is that approval with the tag flag removed.
    assert.deepEqual(f.workflow.routeState.plan.files, f.approvals[0].map(({ sourceLanguageTagged, ...file }) => file));
    // The document is a receipt only for the file the plan sent without a language, and only for a two-letter code.
    assert.deepEqual(result.files.map(file => file.detectedSourceLanguage), [detected, undefined]);
    assert.deepEqual(result.files.map(file => Object.hasOwn(file, 'detectedSourceLanguage')), [detected !== undefined, false]);
  }
});

test('after an untagged source is recognized, its draft stays bound for omission pages and publication', async () => {
  const f = fixture({ detectAsrOmissions: true, untagged: ['first'] });
  const route = createGpuRoute(f.options);
  const [file] = (await route.recognize(f.workflow, f.save, f.context)).files;
  assert.equal(file.detectedSourceLanguage, 'de');
  assert.equal(Object.hasOwn(f.workflow.routeState.plan.files[0], 'sourceLanguage'), false);
  // The controller keeps the outcome on the file record the admission approved.
  const record = Object.assign(f.workflow.files[0], file, { draftId: id(88), status: 'awaitingTranslation' });
  f.workflow.recognized = true;
  f.calls.length = 0;
  assert.deepEqual((await route.readOmissions(record, f.workflow, f.context, { offset: 0, limit: 1 })).candidates, ['proposal']);
  assert.ok(await route.clientFor(record, f.workflow, f.context));
  assert.deepEqual(f.calls, ['connectDraft', 'connectDraft']);
});

test('a saved schema 1 or 2 admission whose plan files name a language is still owned and read back', async () => {
  for (const detectAsrOmissions of [undefined, true, false]) {
    const f = fixture({ detectAsrOmissions });
    // A journal saved before language detection: its file records carry no tag flag.
    for (const file of f.workflow.files) delete file.sourceLanguageTagged;
    f.plan.schema = detectAsrOmissions === undefined ? 1 : 2;
    f.journal.identity.planDigest = digest(f.plan);
    f.workflow.files.forEach(file => { file.status = 'recognizing'; });
    f.workflow.routeState = { schema: 1, kind: 'gpu', phase: 'admission_pending', batchId: f.workflow.workflowId,
      sessionId, provider: localRoute.provider, model: localRoute.model, binding: { instanceId: id(2) },
      plan: f.plan, planDigest: digest(f.plan) };
    const route = createGpuRoute(f.options);
    assert.deepEqual((await (await route.reconcile(f.workflow)).readReady()).files.map(file => file.detectedSourceLanguage),
      [undefined, undefined], 'an older plan keeps the language it named');
    const result = await route.recognize(f.workflow, f.save, f.context);
    assert.deepEqual(result.files.map(file => file.draft.jobId), [id(20), id(21)]);
    assert.ok(await route.clientFor(result.files[0], f.workflow, f.context));
    assert.ok(!f.calls.includes('provision') && !f.calls.includes('run'), 'a saved admission is only reconciled by status');
  }
  // The comparison stays exact: an untagged record never matches a plan that named a language.
  const f = fixture();
  f.workflow.files[0].sourceLanguageTagged = false;
  const saved = { schema: 1, kind: 'gpu', phase: 'admission_pending', batchId: f.workflow.workflowId, sessionId,
    provider: localRoute.provider, model: localRoute.model, binding: { instanceId: id(2) }, plan: f.plan, planDigest: digest(f.plan) };
  await assert.rejects(createGpuRoute(f.options).recognize({ ...f.workflow, routeState: saved }, f.save, f.context),
    { code: 'gpu_settlement_unconfirmed' });
});
