import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { createGpuProvision } from './gpu-provision.mjs';

const batchId = '7aaabbed-cdef-4abc-8aba-aabbccdd0000';
const otherBatch = '7aaabbed-cdef-4abc-8aba-aabbccdd0001';
const requestId = '7aaabbed-cdef-4abc-8aba-aabbccdd0002';
const instanceId = '7aaabbed-cdef-4abc-8aba-aabbccdd0003';
const otherInstance = '7aaabbed-cdef-4abc-8aba-aabbccdd0004';
const thirdBatch = '7aaabbed-cdef-4abc-8aba-aabbccdd0005';
const owner = 'LLPlayer.Avalonia.DesktopTest';
const stale = new Date('2020-01-01T00:00:00.000Z');
const sha = value => createHash('sha256').update(value).digest('hex');
const writeJson = (file, value) => writeFile(file, JSON.stringify(value));

async function fixture(testContext) {
  const temporary = await realpath(tmpdir());
  const prefix = 'llplayer-bridge-gpu-provision-';
  const root = await realpath(await mkdtemp(join(temporary, prefix)));
  testContext.after(async () => {
    assert.equal(dirname(root), temporary);
    assert.ok(basename(root).startsWith(prefix));
    assert.equal(await realpath(root), root);
    await rm(root, { recursive: true });
  });
  const desktop = join(root, 'desktop');
  const buildId = 'provision-test-build';
  const sourceCommit = '1'.repeat(40);
  const build = join(desktop, 'builds', buildId);
  const payloadPath = join(build, 'payload');
  const receiptPath = join(build, 'receipt.json');
  const desktopPointer = join(desktop, 'current.json');
  const configDirectory = join(root, 'config');
  const stateRoot = join(root, 'state');
  const stateDirectory = join(stateRoot, 'BrokerWorkerState');
  const discovery = join(stateDirectory, 'BrokerControl', 'host.json');
  const plans = join(root, 'plans');
  const batches = join(root, 'batches');
  const registryDir = join(root, 'registry');
  const settingsFile = join(root, 'broker.json');
  const mediaPath = join(root, 'course one.mp4');
  const source = 'exact source bytes';
  for (const directory of [join(payloadPath, 'FFmpeg'), join(discovery, '..'), configDirectory, plans, batches, registryDir,
    join(stateDirectory, 'Automation')])
    await mkdir(directory, { recursive: true });
  const engineLog = join(stateDirectory, 'control-engine.log');
  const jobStore = join(stateDirectory, 'Automation', 'jobs.sqlite');
  await writeFile(engineLog, '');
  await utimes(engineLog, stale, stale);
  await writeFile(jobStore, 'sqlite job store');
  const binarySource = 'broker-only worker executable';
  const executable = join(payloadPath, 'LLPlayer.ControlHost.exe');
  const dll = join(payloadPath, 'LLPlayer.ControlHost.dll');
  await writeFile(executable, binarySource);
  await writeFile(dll, binarySource);
  const receipt = { schema: 2, owner, buildId, sourceCommit, payloadPath, files: ['LLPlayer.ControlHost.exe', 'LLPlayer.ControlHost.dll']
    .map(path => ({ path, sha256: sha(binarySource), bytes: Buffer.byteLength(binarySource) })) };
  await writeJson(receiptPath, receipt);
  await writeJson(desktopPointer, { schema: 2, owner, buildId, sourceCommit, receiptPath, workingDirectory: payloadPath,
    receiptSha256: sha(JSON.stringify(receipt)) });
  await writeJson(settingsFile, { controlConfigDirectory: configDirectory, controlStateDirectory: stateDirectory,
    discoveryFile: discovery, planDirectory: plans, stateDirectory: batches });
  const recognition = join(configDirectory, 'LLPlayer.Recognition.json');
  await writeJson(recognition, { ASREngine: 'FasterWhisper',
    FasterWhisper: { ExtraArguments: '--device cuda --compute_type float32' } });
  await writeFile(mediaPath, source);
  const files = [{ mediaPath, streamIndex: 0, sourceLanguage: 'en', sourceRevision: sha(source).toUpperCase(), requestId }];

  const calls = []; const spawns = []; const stops = [];
  const state = { pid: 3412, instanceId, active: false, reusedPid: null, identityReady: true, brokerBusy: false,
    crashBeforePid: false, jobs: [], sessions: [], stateFails: false, stateOwner: null,
    keepEngineStale: false, keepJobs: false, refuseStop: false, stopExits: true };
  const binding = () => ({ apiVersion: 1, profileId: 'default', instanceId: state.instanceId, processId: state.pid,
    configDirectory, address: 'http://127.0.0.1:12321', credential: 'a'.repeat(64) });
  let lock = Promise.resolve();
  const withLock = (name, callback) => {
    assert.equal(name, 'dedicated-gpu-worker');
    const call = lock.then(callback);
    lock = call.catch(() => {});
    return call;
  };
  const options = {
    settingsFile, desktopPointer, registryDir, withLock, startupAttempts: 2, startupTickMs: 1, wait: async () => {},
    readinessAttempts: 1, stopAttempts: 2, stopTickMs: 1,
    readBoot: async () => undefined,
    readProcessStart: async () => undefined,
    async launch(worker) {
      spawns.push(worker);
      state.active = true;
      state.jobs = state.keepJobs ? state.jobs : [];
      state.sessions = [];
      await writeJson(discovery, binding());
      if (!state.keepEngineStale) await writeFile(engineLog, '');
      if (state.crashBeforePid) throw new Error('spawn outcome unknown');
      return state.pid;
    },
    async stopProcess(pid) {
      stops.push(pid);
      if (state.refuseStop) return false;
      if (state.stopExits) state.active = false;
      return true;
    },
    readProcess: pid => (state.active && pid === state.pid) || pid === state.reusedPid ? 'active' : 'ended',
    async fetchImpl(url, init) {
      calls.push({ url, init });
      if (url === 'http://127.0.0.1:1236/healthz')
        return Response.json({ ok: true, blocked: false, externalGpu: { phase: state.brokerBusy ? 'RUNNING' : 'COMPLETE' } });
      assert.match(url, /^http:\/\/127\.0\.0\.1:12321\/v1\//);
      assert.equal(init.redirect, 'error');
      assert.equal(init.headers.authorization, 'Bearer ' + 'a'.repeat(64));
      if (url.endsWith('/capabilities?profileId=default'))
        return Response.json({ operations: ['recognition.start', 'recognition.omissions.read'].map(id => ({
          operation: { id }, available: true, supported: true, inputSchema: { properties: { detectAsrOmissions: {} } },
        })) });
      if (url.endsWith('/identity')) {
        if (!state.identityReady) return Response.json({}, { status: 409 });
        return Response.json({ apiVersion: 1, instanceId: state.instanceId, processId: state.pid, stateDirectory });
      }
      if (url.endsWith('/state?profileId=default')) {
        if (state.stateFails) return Response.json({}, { status: 503 });
        return Response.json({ instanceId: state.stateOwner ?? state.instanceId, profileId: 'default',
          sessions: state.sessions, jobs: state.jobs });
      }
      return Response.json({ cueCount: 2 });
    },
  };
  return { provision: () => createGpuProvision(options), state, files, calls, spawns, stops, binding, discovery, executable,
    dll, options, plans, batches, registryDir, recognition, configDirectory, stateDirectory, stateRoot, engineLog, jobStore };
}

const prepare = (fixture, id = batchId) => fixture.provision().prepare({ batchId: id, targetLanguage: 'ru', files: fixture.files });

test('schema 4: lost optional profile leaves the original digest for the worker and permits Whisper',async t=>{
  const f=await fixture(t);
  const witnesses={engine:'cohere-2',model:'cohere-transcribe-2.0',mode:'parallel',coverage:'full',required:false,
    profileSha256:'c'.repeat(64),durationMs:7000};
  const r=await f.provision().prepare({batchId,targetLanguage:'ru',purpose:'test',files:[{...f.files[0],witnesses}]});
  assert.deepEqual(r.plan.files[0].witnesses,witnesses);
  assert.equal(f.spawns.length,1);
});

test('schema 4: the approved file binds the witness and purpose; plan size checked before launch', async t=>{
  const f=await fixture(t);
  const profile='{"schema":1}';
  await writeFile(join(f.configDirectory,'LLPlayer.Witnesses.json'),profile);
  const witnesses={engine:'cohere-2',model:'cohere-transcribe-2.0',mode:'parallel',coverage:'full',required:true,
    profileSha256:sha(profile),durationMs:7000};
  const start=async item=>f.provision().prepare({batchId,targetLanguage:'ru',files:[{...f.files[0],witnesses:item}],
    purpose:'test',detectAsrOmissions:true});
  await assert.rejects(start({...witnesses,program:'arbitrary'}));
  await assert.rejects(start({...witnesses,profileSha256:'d'.repeat(64)}));
  await assert.rejects(start({...witnesses,mode:'parallel',coverage:'omissions'}));
  assert.equal(f.spawns.length,0);
  const r=await start(witnesses);
  assert.equal(r.plan.schema,4);
  assert.equal(r.plan.purpose,'test');
  assert.deepEqual(r.plan.files[0].witnesses,witnesses);
  assert.equal(r.planDigest,sha(JSON.stringify(r.plan)));
  assert.equal(f.spawns.length,1);
});

async function pinRelocatedWorker(f) {
  const desktop = JSON.parse(await readFile(f.options.desktopPointer, 'utf8'));
  const receipt = JSON.parse(await readFile(desktop.receiptPath, 'utf8'));
  const receiptPath = join(dirname(f.executable), '..', 'source-receipt.json');
  receipt.payloadPath = join(dirname(f.options.desktopPointer), 'retired-build', 'payload');
  await writeJson(receiptPath, receipt);
  await unlink(f.options.desktopPointer);
  f.options.workerReceipt = { path: receiptPath, sha256: sha(JSON.stringify(receipt)) };
}

test('cold provision uses a separately pinned worker without the Desktop pointer', async t => {
  const f = await fixture(t);
  await pinRelocatedWorker(f);
  await prepare(f);
  assert.equal(f.spawns.length, 1);
  assert.equal(f.spawns[0].executable, f.executable);
});

test('a changed dedicated receipt fails before spawning or writing a worker registry', async t => {
  const f = await fixture(t);
  await pinRelocatedWorker(f);
  f.options.workerReceipt.sha256 = '0'.repeat(64);
  await assert.rejects(prepare(f), /dedicated ControlHost receipt changed/);
  assert.equal(f.spawns.length, 0);
  await assert.rejects(readFile(join(f.registryDir, 'dedicated-gpu-worker.json')), { code: 'ENOENT' });
});

test('the pinned lane restarts a dead worker with its own stale discovery', async t => {
  const f = await fixture(t);
  await pinRelocatedWorker(f);
  await prepare(f);
  f.state.active = false;
  f.state.pid += 1;
  f.state.instanceId = otherInstance;
  const next = await prepare(f, otherBatch);
  assert.equal(f.spawns.length, 2);
  assert.equal(next.binding.instanceId, otherInstance);
});

test('the pinned lane leaves mismatched stale discovery untouched', async t => {
  const f = await fixture(t);
  await pinRelocatedWorker(f);
  await prepare(f);
  f.state.active = false;
  await writeJson(f.discovery, { ...f.binding(), instanceId: otherInstance });
  const foreign = await readFile(f.discovery);
  await assert.rejects(prepare(f, otherBatch), /ended worker still has dedicated discovery/);
  assert.equal(f.spawns.length, 1);
  assert.deepEqual(await readFile(f.discovery), foreign);
});

test('the pinned lane recovers when the recorded PID has been reused by an unrelated executable', async t => {
  const f = await fixture(t);
  await pinRelocatedWorker(f);
  const earlier = await prepare(f);
  const oldPid = earlier.binding.processId;
  f.state.reusedPid = oldPid;
  f.state.pid++;
  f.state.instanceId = otherInstance;
  const observed = [];
  f.options.readProcessImage = async pid => {
    observed.push(pid);
    return join(f.stateRoot, 'unrelated-process.exe');
  };
  const next = await prepare(f, otherBatch);
  assert.deepEqual(observed, [oldPid]);
  assert.equal(next.binding.processId, f.state.pid);
  assert.equal(next.binding.instanceId, otherInstance);
  assert.equal(f.spawns.length, 2);
  await assert.rejects(f.provision().connect(earlier.binding), /identity.*changed/i);
  assert.equal(f.spawns.length, 2);
});

test('a foreign live descriptor is never adopted or replaced', async t => {
  const f = await fixture(t);
  await pinRelocatedWorker(f);
  const earlier = await prepare(f);
  const registry = join(f.registryDir, 'dedicated-gpu-worker.json');
  const before = await readFile(registry);
  f.state.reusedPid = earlier.binding.processId;
  f.state.pid++;
  f.state.instanceId = otherInstance;
  await writeJson(f.discovery, { ...f.binding(), configDirectory: join(f.stateRoot, 'foreign-config') });
  f.options.readProcessImage = async () => join(f.stateRoot, 'unrelated-process.exe');
  const foreign = await readFile(f.discovery);
  await assert.rejects(prepare(f, otherBatch), /identity.*changed|inspect the owner/i);
  assert.deepEqual(await readFile(f.discovery), foreign);
  assert.deepEqual(await readFile(registry), before);
  assert.equal(f.spawns.length, 1);
});

test('Windows proves a recycled PID using the actual executable image of an unrelated child',
  { skip: process.platform !== 'win32' }, async t => {
    const f = await fixture(t);
    await pinRelocatedWorker(f);
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' });
    const exited = once(unrelated, 'exit');
    t.after(async () => {
      if (unrelated.exitCode === null && unrelated.signalCode === null) unrelated.kill();
      await exited;
    });
    await once(unrelated, 'spawn');
    f.state.pid = unrelated.pid;
    const before = await prepare(f);
    f.state.reusedPid = before.binding.processId;
    f.state.pid++;
    f.state.instanceId = otherInstance;
    const next = await prepare(f, otherBatch);
    assert.equal(next.binding.instanceId, otherInstance);
    assert.equal(unrelated.exitCode, null);
  });

test('the pinned lane fails closed while the worker image is unknown or still a ControlHost', async t => {
  const f = await fixture(t);
  await pinRelocatedWorker(f);
  await prepare(f);
  const registry = join(f.registryDir, 'dedicated-gpu-worker.json');
  const before = await readFile(registry);
  f.state.identityReady = false;
  for (const image of [undefined, 'controlhost.exe', f.executable, join(f.stateRoot, 'LLPlayer.ControlHost.exe')]) {
    f.options.readProcessImage = async () => image;
    await assert.rejects(prepare(f, otherBatch), /local GPU service/);
    assert.deepEqual(await readFile(registry), before);
  }
  assert.equal(f.spawns.length, 1);
});

test('provision persists an exact immutable plan and reuses one attested dedicated host across callers', async t => {
  const f = await fixture(t);
  const [first, second] = await Promise.all([prepare(f), prepare(f, otherBatch)]);
  assert.equal(f.spawns.length, 1);
  assert.deepEqual(f.spawns[0].args, ['--broker-serve', '--config-dir', f.configDirectory, '--state-dir', f.stateRoot]);
  assert.equal(f.spawns[0].executable, f.executable);
  assert.equal(first.binding.instanceId, instanceId);
  assert.deepEqual(first.binding, second.binding);
  assert.equal(first.binding.credential, undefined);
  assert.deepEqual(first.plan, { schema: 3, batchId, targetLanguage: 'ru', files: f.files });
  const actual = await readFile(join(f.plans, batchId + '.json'));
  assert.equal(first.planSha256, sha(actual));
  assert.equal(first.planDigest, sha(JSON.stringify(first.plan)));
  assert.deepEqual(await prepare(f), first);
  const request = await f.provision().connect(first.binding);
  assert.deepEqual(await request('/v1/jobs/' + requestId + '?profileId=default'), { cueCount: 2 });
  await assert.rejects(request('/v1/stop', {}), /outside/i);
});

test('provision stores Boolean omission intent in the immutable v3 plan and allows owned suggestion reads', async t => {
  const f = await fixture(t);
  const provisioning = f.provision();
  const base = { batchId, targetLanguage: 'ru', files: f.files };
  const prepared = await provisioning.prepare({ ...base, detectAsrOmissions: false });
  assert.deepEqual(prepared.plan, { schema: 3, batchId, targetLanguage: 'ru', detectAsrOmissions: false, files: f.files });
  assert.equal(prepared.planDigest, sha(JSON.stringify(prepared.plan)));
  await assert.rejects(provisioning.prepare({ ...base, detectAsrOmissions: true }), /immutable Whisper plan differs/);
  await assert.rejects(provisioning.prepare({ ...base, detectAsrOmissions: 'false' }), /boolean/);
  const request = await provisioning.connect(prepared.binding);
  const body = { operationId: 'recognition.omissions.read', scope: { profileId: 'default' },
    arguments: { jobId: requestId, offset: 0, limit: 1 } };
  await request('/v1/operations', body);
  await assert.rejects(request('/v1/operations', { ...body, scope: { profileId: 'foreign' } }), /outside/);
});

test('provision writes a v3 plan file without a language only for a source without a track tag', async t => {
  const f = await fixture(t);
  const [{ mediaPath, streamIndex, sourceRevision }] = f.files;
  const untagged = { mediaPath, streamIndex, sourceRevision, requestId };
  const provisioning = f.provision();
  const planFor = (id, file, detectAsrOmissions) => provisioning.prepare({ batchId: id, targetLanguage: 'ru', detectAsrOmissions, files: [file] });
  // The profile language of an untagged source never reaches the plan, whether or not the route still names it.
  for (const [id, file] of [[batchId, { ...untagged, sourceLanguageTagged: false }],
    [otherBatch, { ...untagged, sourceLanguage: 'en', sourceLanguageTagged: false }]]) {
    const { plan } = await planFor(id, file, true);
    assert.deepEqual(plan, { schema: 3, batchId: id, targetLanguage: 'ru', detectAsrOmissions: true, files: [untagged] });
    assert.deepEqual(Object.keys(plan), ['schema', 'batchId', 'targetLanguage', 'detectAsrOmissions', 'files']);
    assert.deepEqual(Object.keys(plan.files[0]), ['mediaPath', 'streamIndex', 'sourceRevision', 'requestId']);
    assert.deepEqual(JSON.parse(await readFile(join(f.plans, id + '.json'))), plan);
  }
  const { plan } = await planFor(thirdBatch, { ...untagged, sourceLanguage: 'en', sourceLanguageTagged: true });
  assert.deepEqual(plan, { schema: 3, batchId: thirdBatch, targetLanguage: 'ru', files: [{ ...untagged, sourceLanguage: 'en' }] });
  assert.deepEqual(Object.keys(plan.files[0]), ['mediaPath', 'streamIndex', 'sourceLanguage', 'sourceRevision', 'requestId']);
  // Without the flag a file still has to name its language.
  await assert.rejects(planFor(thirdBatch, untagged), /not been verified/);
});

test('prepares no host for a changed source or a modified Desktop payload', async t => {
  const f = await fixture(t);
  const original = await readFile(f.files[0].mediaPath);
  await writeFile(f.files[0].mediaPath, 'changed media');
  await assert.rejects(prepare(f), /source.*changed/i);
  assert.equal(f.spawns.length, 0);
  await writeFile(f.files[0].mediaPath, original);
  await writeFile(f.dll, 'different host dependency');
  await assert.rejects(prepare(f), /Desktop.*payload/i);
  assert.equal(f.spawns.length, 0);
});

test('a conflicting plan never gets replaced or sends another launch', async t => {
  const f = await fixture(t);
  const plan = join(f.plans, batchId + '.json');
  await writeFile(plan, '{"wrong":"owner"}');
  await assert.rejects(prepare(f), /immutable.*plan/i);
  assert.equal(f.spawns.length, 0);
  assert.equal(await readFile(plan, 'utf8'), '{"wrong":"owner"}');
});

test('no registry means existing dedicated discovery is foreign, even if its address is local', async t => {
  const f = await fixture(t);
  await writeJson(f.discovery, f.binding());
  await assert.rejects(prepare(f), /discovery.*controller/i);
  assert.equal(f.calls.length, 0);
  assert.equal(f.spawns.length, 0);
  // A live PID behind a descriptor of another profile is foreign as well.
  f.state.active = true;
  await writeJson(f.discovery, { ...f.binding(), configDirectory: join(f.stateRoot, 'foreign-config') });
  await assert.rejects(prepare(f), /discovery.*controller/i);
  assert.deepEqual([f.calls.length, f.spawns.length, f.stops.length], [0, 0, 0]);
});

test('an established launch resumes with its persisted PID and never replaces a substituted binding', async t => {
  const f = await fixture(t);
  f.state.identityReady = false;
  await assert.rejects(prepare(f), /identity.*available/i);
  f.state.identityReady = true;
  const resumed = await prepare(f);
  assert.equal(resumed.binding.processId, f.state.pid);
  f.state.instanceId = otherInstance;
  await writeJson(f.discovery, f.binding());
  await assert.rejects(f.provision().connect(resumed.binding), /identity.*changed/i);
  assert.equal(f.spawns.length, 1);
});

test('an ambiguous launch never launches again; replacement after known exit requires the broker settled', async t => {
  const f = await fixture(t);
  f.state.crashBeforePid = true;
  await assert.rejects(prepare(f), /spawn outcome unknown/);
  f.state.crashBeforePid = false;
  await assert.rejects(prepare(f), /launch.*unconfirmed/i);
  assert.equal(f.spawns.length, 1);

  const g = await fixture(t);
  const previous = await prepare(g);
  g.state.active = false;
  await unlink(g.discovery);
  g.state.brokerBusy = true;
  await assert.rejects(prepare(g, otherBatch), /broker.*settled/i);
  assert.equal(g.spawns.length, 1);
  g.state.brokerBusy = false;
  g.state.pid++;
  g.state.instanceId = otherInstance;
  const next = await prepare(g, otherBatch);
  assert.equal(next.binding.instanceId, otherInstance);
  await assert.rejects(g.provision().connect(previous.binding), /identity.*changed/i);
  assert.equal(g.spawns.length, 2);
});

test('an ambiguous pinned launch can restart only after a confirmed newer Windows boot and no discovery', async t => {
  const f = await fixture(t);
  await pinRelocatedWorker(f);
  let boot = { bootId: 10, bootTimeUtc: '2026-11-28T07:01:00.0000000Z' };
  const sameBoot = boot;
  const launch = f.options.launch;
  f.options.readBoot = async () => boot;
  f.options.launch = async () => { throw Error('spawn outcome unknown'); };
  await assert.rejects(prepare(f), /spawn outcome unknown/);
  const registry = join(f.registryDir, 'dedicated-gpu-worker.json');
  const before = await readFile(registry);
  assert.deepEqual(JSON.parse(before).bootIdentity, sameBoot);

  f.options.launch = launch;
  for (const incomplete of [undefined, sameBoot, { ...sameBoot, bootId: 11 }, { ...sameBoot,
    bootTimeUtc: '2026-11-28T07:31:00.0000000Z' }]) {
    boot = incomplete;
    await assert.rejects(prepare(f), /launch.*unconfirmed/i);
    assert.deepEqual(await readFile(registry), before);
  }
  boot = { bootId: 11, bootTimeUtc: '2026-11-28T07:31:00.0000000Z' };
  await writeJson(f.discovery, f.binding());
  await assert.rejects(prepare(f), /launch.*unconfirmed/i);
  assert.deepEqual(await readFile(registry), before);
  await unlink(f.discovery);
  assert.equal((await prepare(f)).binding.instanceId, instanceId);
  assert.equal(f.spawns.length, 1);
  assert.deepEqual(JSON.parse(await readFile(registry)).bootIdentity, boot);
});

const planExists = async (f, id) => readFile(join(f.plans, id + '.json'));

test('a fresh idle host is reused without a watchdog stop', async t => {
  const f = await fixture(t);
  const first = await prepare(f);
  const second = await prepare(f, otherBatch);
  assert.equal(f.spawns.length, 1);
  assert.deepEqual(f.stops, []);
  assert.equal(second.binding.instanceId, first.binding.instanceId);
  assert.ok(await planExists(f, otherBatch));
});

test('a fresh launch whose engine log stays old becomes ready without waiting', async t => {
  const f = await fixture(t);
  f.state.keepEngineStale = true;
  // Bounds a module that still waits for the log; the readiness itself must not wait at all.
  f.options.startupDeadlineMs = 1000;
  let waits = 0;
  f.options.wait = async () => { waits++; };
  const prepared = await prepare(f);
  assert.equal(prepared.binding.instanceId, instanceId);
  assert.ok(await planExists(f, batchId));
  assert.deepEqual([f.spawns.length, f.stops.length, waits], [1, 0, 0]);
});

test('a live idle host with a stale engine log is reused without a watchdog stop', async t => {
  const f = await fixture(t);
  f.options.readProcessImage = async pid => pid === f.state.pid ? f.executable : undefined;
  const first = await prepare(f);
  await utimes(f.engineLog, stale, stale);
  const next = await prepare(f, otherBatch);
  assert.equal(f.spawns.length, 1);
  assert.deepEqual(f.stops, []);
  assert.equal(next.binding.instanceId, first.binding.instanceId);
  assert.ok(await planExists(f, otherBatch));
});

test('a parked cleanup job is cleared by one watchdog restart', async t => {
  const f = await fixture(t);
  f.options.readProcessImage = async pid => pid === f.state.pid ? f.executable : undefined;
  await prepare(f);
  f.state.jobs = [{ status: 'awaitingCleanup' }, { status: 'awaitingTranslation' }];
  const next = await prepare(f, otherBatch);
  assert.deepEqual(f.stops, [f.state.pid]);
  assert.equal(f.spawns.length, 2);
  assert.equal(next.binding.instanceId, instanceId);
  assert.ok(await planExists(f, otherBatch));
});

test('a live batch on the host fails closed and is never stopped', async t => {
  const f = await fixture(t);
  await prepare(f);
  f.state.jobs = [{ status: 'running' }];
  await assert.rejects(prepare(f, otherBatch),
    error => error.code === 'gpu_control_host_unready' && error.retryable === true);
  assert.deepEqual(f.stops, []);
  assert.equal(f.spawns.length, 1);
  await assert.rejects(planExists(f, otherBatch), { code: 'ENOENT' });
  await assert.rejects(readFile(join(f.batches, otherBatch + '.json')), { code: 'ENOENT' });
});

test('a host that cannot answer its job store probe fails closed without a kill', async t => {
  const f = await fixture(t);
  f.options.readProcessImage = async pid => pid === f.state.pid ? f.executable : undefined;
  f.state.stateFails = true;
  await assert.rejects(prepare(f),
    error => error.code === 'gpu_control_host_unready' && error.retryable === true && error.restartable === false);
  assert.deepEqual(f.stops, []);
  assert.equal(f.spawns.length, 1);
  await assert.rejects(planExists(f, batchId), { code: 'ENOENT' });
});

test('a host without omission capabilities fails closed and is never recorded as ready', async t => {
  const f = await fixture(t);
  const respond = f.options.fetchImpl;
  f.options.fetchImpl = (url, init) => url.includes('/capabilities') ? Response.json({ operations: [] }) : respond(url, init);
  await assert.rejects(prepare(f), error => error.code === 'gpu_control_host_unready' &&
    error.restartable === false && /did not answer its readiness probe/.test(error.message));
  assert.deepEqual(f.stops, []);
  await assert.rejects(planExists(f, batchId), { code: 'ENOENT' });
  assert.equal(JSON.parse(await readFile(registryOf(f), 'utf8')).phase, 'starting');
});

test('a refused watchdog stop fails closed without an orphan plan or batch journal', async t => {
  const f = await fixture(t);
  f.options.readProcessImage = async pid => pid === f.state.pid ? f.executable : undefined;
  await prepare(f);
  f.state.jobs = [{ status: 'awaitingCleanup' }];
  f.state.refuseStop = true;
  await assert.rejects(prepare(f, otherBatch),
    error => error.code === 'gpu_control_host_unready' && error.retryable === true);
  assert.deepEqual(f.stops, [f.state.pid]);
  assert.equal(f.spawns.length, 1);
  await assert.rejects(planExists(f, otherBatch), { code: 'ENOENT' });
  await assert.rejects(readFile(join(f.batches, otherBatch + '.json')), { code: 'ENOENT' });
});

test('a host that stays parked after its one restart fails closed before any plan', async t => {
  const f = await fixture(t);
  f.options.readProcessImage = async pid => pid === f.state.pid ? f.executable : undefined;
  await prepare(f);
  f.state.jobs = [{ status: 'awaitingCleanup' }];
  f.state.keepJobs = true;
  await assert.rejects(prepare(f, otherBatch),
    error => error.code === 'gpu_control_host_unready' && error.retryable === true);
  assert.deepEqual(f.stops, [f.state.pid]);
  assert.equal(f.spawns.length, 2);
  await assert.rejects(planExists(f, otherBatch), { code: 'ENOENT' });
  await assert.rejects(readFile(join(f.batches, otherBatch + '.json')), { code: 'ENOENT' });
});

const registryOf = f => join(f.registryDir, 'dedicated-gpu-worker.json');
const profileDigestOf = async f => sha(JSON.stringify(JSON.parse(await readFile(f.recognition, 'utf8'))));

// A registry written before a reboot or a relocated state root still names the old host. The live
// descriptor is the only current truth: adopt it instead of a dead PID or a second launch.
async function staleRegistry(f, overrides = {}) {
  const retiredState = join(f.stateRoot, 'retired-worker', 'BrokerWorkerState');
  return {
    schema: 1, phase: 'ready', launchId: '7aaabbed-cdef-4abc-8aba-aabbccdd0006',
    configDirectory: join(dirname(retiredState), 'retired-config'),
    stateDirectory: retiredState,
    profileDigest: await profileDigestOf(f), binarySha256: 'b'.repeat(64),
    processId: 23596, instanceId: otherInstance, ...overrides,
  };
}

test('a stale reboot registry rebinds to the live idle host without a restart', async t => {
  const f = await fixture(t);
  const first = await prepare(f);
  const registry = registryOf(f);
  const startedAt = '2026-12-05T12:47:05.0516772Z';
  f.options.readProcessStart = async () => startedAt;
  await writeJson(registry, await staleRegistry(f));
  // The adopted host still carries the engine log from the previous boot.
  await utimes(f.engineLog, stale, stale);

  const second = await prepare(f, otherBatch);
  assert.equal(f.spawns.length, 1);
  assert.deepEqual(f.stops, []);
  assert.equal(second.binding.processId, first.binding.processId);
  assert.equal(second.binding.instanceId, instanceId);
  const rebound = JSON.parse(await readFile(registry, 'utf8'));
  assert.equal(rebound.phase, 'ready');
  assert.equal(rebound.processId, f.state.pid);
  assert.equal(rebound.instanceId, instanceId);
  assert.equal(rebound.configDirectory, f.configDirectory);
  assert.equal(rebound.stateDirectory, f.stateDirectory);
  assert.equal(rebound.address, 'http://127.0.0.1:12321');
  assert.equal(rebound.binarySha256, 'b'.repeat(64));
  assert.equal(rebound.profileDigest, await profileDigestOf(f));
  assert.equal(rebound.processStartedAt, startedAt);
  assert.equal(typeof rebound.adoptedAt, 'string');
  assert.ok(Number.isFinite(Date.parse(rebound.adoptedAt)));
  assert.ok(await planExists(f, otherBatch));

  // The adopted host stays adopted: its never-rewritten engine log no longer forces a watchdog stop.
  const third = await prepare(f, thirdBatch);
  assert.equal(f.spawns.length, 1);
  assert.deepEqual(f.stops, []);
  assert.equal(third.binding.instanceId, instanceId);
  assert.ok(await planExists(f, thirdBatch));
});

test('a starting registry with a live idle host and an old engine log is adopted without a stop or relaunch', async t => {
  const f = await fixture(t);
  f.state.active = true;
  f.state.jobs = [{ status: 'interrupted' }, { status: 'cancelled' }];
  await writeJson(f.discovery, f.binding());
  await writeJson(registryOf(f), await staleRegistry(f, { phase: 'starting', instanceId: undefined,
    configDirectory: f.configDirectory, stateDirectory: f.stateDirectory, processId: f.state.pid }));
  const prepared = await prepare(f);
  assert.equal(prepared.binding.instanceId, instanceId);
  assert.equal(prepared.binding.processId, f.state.pid);
  const registry = JSON.parse(await readFile(registryOf(f), 'utf8'));
  assert.equal(registry.phase, 'ready');
  assert.equal(typeof registry.adoptedAt, 'string');
  assert.ok(await planExists(f, batchId));
  assert.deepEqual([f.spawns, f.stops], [[], []]);
});

test('an old registry without a recorded instance or build is rebound from the live host', async t => {
  const f = await fixture(t);
  const first = await prepare(f);
  const registry = registryOf(f);
  const legacy = await staleRegistry(f, { configDirectory: f.configDirectory, stateDirectory: f.stateDirectory,
    processId: f.state.pid, instanceId: undefined, binarySha256: undefined, profileDigest: undefined });
  await writeJson(registry, legacy);
  f.options.readProcessImage = async () => f.executable;
  const next = await prepare(f, otherBatch);
  assert.equal(f.spawns.length, 1);
  assert.equal(next.binding.processId, first.binding.processId);
  assert.equal(next.binding.instanceId, instanceId);
  const rebound = JSON.parse(await readFile(registry, 'utf8'));
  assert.equal(rebound.binarySha256, sha('broker-only worker executable'));
  assert.equal(rebound.instanceId, instanceId);
});

test('a lost registry is rebuilt from the live idle host without a launch or a stop', async t => {
  const f = await fixture(t);
  f.state.active = true;
  f.state.jobs = [{ status: 'running' }];
  await writeJson(f.discovery, f.binding());
  f.options.readProcessImage = async () => f.executable;
  // A busy host is not adopted: it is neither published nor stopped.
  await assert.rejects(prepare(f), error => error.code === 'gpu_control_host_unready' && error.restartable === false &&
    /Another dedicated Whisper batch still owns/.test(error.message));
  await assert.rejects(readFile(registryOf(f)), { code: 'ENOENT' });
  await assert.rejects(planExists(f, batchId), { code: 'ENOENT' });
  f.state.jobs = [{ status: 'interrupted' }, { status: 'cancelled' }];
  assert.equal((await prepare(f)).binding.instanceId, instanceId);
  const registry = JSON.parse(await readFile(registryOf(f), 'utf8'));
  assert.equal(registry.phase, 'ready');
  assert.equal(registry.processId, f.state.pid);
  assert.equal(registry.instanceId, instanceId);
  assert.equal(typeof registry.adoptedAt, 'string');
  assert.ok(await planExists(f, batchId));
  assert.deepEqual([f.spawns, f.stops], [[], []]);
});

test('a matching live registry is never rewritten', async t => {
  const f = await fixture(t);
  await prepare(f);
  const registry = registryOf(f);
  const before = await readFile(registry);
  const beforeStat = await stat(registry);
  const next = await prepare(f, otherBatch);
  assert.deepEqual(await readFile(registry), before);
  assert.equal((await stat(registry)).mtimeMs, beforeStat.mtimeMs);
  assert.equal(next.binding.instanceId, instanceId);
  assert.equal(f.spawns.length, 1);
  assert.deepEqual(f.stops, []);
});

test('a dead host with no live discovery takes exactly one bounded restart', async t => {
  const f = await fixture(t);
  await prepare(f);
  f.state.active = false;
  await unlink(f.discovery);
  f.state.pid += 1;
  f.state.instanceId = otherInstance;
  const next = await prepare(f, otherBatch);
  assert.equal(f.spawns.length, 2);
  assert.deepEqual(f.stops, []);
  assert.equal(next.binding.instanceId, otherInstance);
  const registry = JSON.parse(await readFile(registryOf(f), 'utf8'));
  assert.equal(registry.phase, 'ready');
  assert.equal(registry.processId, f.state.pid);
  assert.equal(registry.instanceId, otherInstance);
  assert.equal(registry.adoptedAt, undefined);
  assert.ok(await planExists(f, otherBatch));
});

test('a live host that is busy fails closed after a stale registry without a kill or plan', async t => {
  const f = await fixture(t);
  await prepare(f);
  const registry = registryOf(f);
  await writeJson(registry, await staleRegistry(f));
  const before = await readFile(registry);
  const source = await readFile(f.files[0].mediaPath);
  f.state.jobs = [{ status: 'running' }];
  await assert.rejects(prepare(f, otherBatch),
    error => error.code === 'gpu_control_host_unready' && error.retryable === true);
  assert.deepEqual(f.stops, []);
  assert.equal(f.spawns.length, 1);
  assert.deepEqual(await readFile(registry), before);
  assert.ok(await planExists(f, batchId));
  await assert.rejects(planExists(f, otherBatch), { code: 'ENOENT' });
  await assert.rejects(readFile(join(f.batches, otherBatch + '.json')), { code: 'ENOENT' });
  assert.deepEqual(await readFile(f.files[0].mediaPath), source);
});
