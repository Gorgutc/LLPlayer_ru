import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { omissionDetection, omissionsReadTool, readOwnedOmissions } from './asr-omissions.mjs';
import { validGpuChoice } from './witness-policy.mjs';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const cueId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const sha256 = /^[a-f0-9]{64}$/i;
const session = /^ses_[a-z0-9]{1,128}$/i;
// shortcut: the broker owns the model list and refuses a model it does not serve at acquire, upgrade to its catalog if a session must be refused earlier.
export const gpuRouteProviders = Object.freeze(['strata']);
const scope = { profileId: 'default', sessionId: null };
const rowKeys = ['mediaPath', 'requestId', 'jobId', 'documentId', 'draftRevision', 'cueCount', 'revision', 'status', 'reasonCode',
  'witnessSha256','witnessCode','draftSha256'];
const error = (code, message) => Object.assign(Error(message), { code });
const unavailable = message => error('gpu_unavailable', message);
const unsettled = message => error('gpu_settlement_unconfirmed', message);
const hashJson = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const samePath = (first, second) => typeof first === 'string' && typeof second === 'string' &&
  isAbsolute(first) && isAbsolute(second) && (process.platform === 'win32'
    ? resolve(first).toLowerCase() === resolve(second).toLowerCase() : resolve(first) === resolve(second));
const isOwnedJob = file => uuid.test(file?.jobId) && Number.isSafeInteger(file.revision) && file.revision > 0;
const isReady = file => file?.status === 'awaitingTranslation' && isOwnedJob(file) &&
  uuid.test(file.documentId) && sha256.test(file.draftRevision) && Number.isSafeInteger(file.cueCount) && file.cueCount > 0;
const knownFailure = file => file?.status === 'failed' && /^[a-z][a-z0-9_]{0,63}$/.test(file.reasonCode) &&
  (isOwnedJob(file) || file.jobId == null && file.revision == null) && file.draftRevision == null && file.cueCount == null;
const emptyDraft = file => file?.status === 'awaitingTranslation' && isOwnedJob(file) &&
  file.cueCount === 0 && file.reasonCode === 'no_text_cues';
const interruptedJob = file => ['cancelled', 'interrupted'].includes(file?.status) && isOwnedJob(file) &&
  file.documentId == null && file.draftRevision == null && file.cueCount == null;
const ownsRow = (file, attested) => rowKeys.every(key => file?.[key] === attested?.[key]);
const unfinishedFile = mediaPath => ({
  mediaPath,
  error: {
    code: 'gpu_recognition_not_completed',
    message: 'The GPU batch ended before recognition finished for this source. Retry this source separately.',
    retryable: true,
  },
});

function requestId(batchId, index) {
  const bytes = createHash('sha256').update('llplayer.whisper.recognition:' + batchId + ':' + index).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function approvedFiles(workflow) {
  if (workflow.compute !== 'gpu' || !uuid.test(workflow.workflowId) || !['ru', 'russian'].includes(workflow.targetLanguage) ||
    !Array.isArray(workflow.files) || workflow.files.length < 1 || workflow.files.length > 16)
    throw unavailable('The dedicated Whisper route requires a bounded list of local source files and Russian output.');
  return workflow.files.map(({ mediaPath, streamIndex, sourceLanguage, sourceLanguageTagged, sourceRevision,asr }, index) => {
    // Only a source without a track tag goes to Whisper without a language, so it detects the language from speech.
    const tagged = sourceLanguageTagged !== false;
    if (!isAbsolute(mediaPath) || !Number.isSafeInteger(streamIndex) || streamIndex < 0 ||
      (tagged && !/^[a-z]{2}$/.test(sourceLanguage)) || !sha256.test(sourceRevision))
      throw unavailable('The GPU source must have a physical path, exact audio stream and source revision.');
    const selection=asr?.gpu;
    if (selection && (!tagged || !validGpuChoice(selection) ||
        selection.profileSha256!==workflow.witnessPlan?.gpu?.profileSha256 ||
        selection.coverage==='omissions' && !workflow.detectAsrOmissions))
      throw unavailable('Invalid GPU witness admission.');
    return { mediaPath, streamIndex, ...(tagged ? { sourceLanguage } : { sourceLanguageTagged: false }), sourceRevision,
      ...(selection && {witnesses:selection}),
      requestId: requestId(workflow.workflowId, index) };
  });
}

// Schemas 1 and 2 are the saved admissions of older bridges; a file names a language exactly when its source does.
function planMatches(plan, { workflowId, detectAsrOmissions,purpose }, expected) {
  const routed=expected.some(f=>f.witnesses);
  return (routed ? plan?.schema===4 && plan.purpose===purpose : [1, 2, 3].includes(plan?.schema)) &&
    plan.detectAsrOmissions === detectAsrOmissions &&
    plan.batchId === workflowId && plan.targetLanguage === 'ru' &&
    Array.isArray(plan.files) && plan.files.length === expected.length &&
    plan.files.every((file, index) => {
      const source = expected[index];
      return file && file.mediaPath === source.mediaPath && file.streamIndex === source.streamIndex &&
        file.sourceLanguage === source.sourceLanguage && file.sourceRevision === source.sourceRevision &&
        file.requestId === source.requestId && JSON.stringify(file.witnesses)===JSON.stringify(source.witnesses);
    });
}

function verifyTerminal(settlement, journal, state) {
  if (!settlement || settlement.batchId !== state.batchId || settlement.sessionId !== state.sessionId ||
    !['success', 'failed', 'cancelled'].includes(settlement.status) ||
    typeof settlement.leaseId !== 'string' || !settlement.leaseId ||
    state.terminalLeaseId != null &&
      (settlement.leaseId !== state.terminalLeaseId || settlement.submitOutcome !== state.submitOutcome) ||
    settlement.cleanup?.verified !== true || settlement.cleanup.engine !== 'llplayer-whisper' ||
    settlement.restore?.verified !== true || settlement.restore.modelKey !== state.model)
    throw unsettled('GPU cleanup and exact model restore are unconfirmed.');
  if (settlement.submitOutcome === 'not_sent') {
    if (settlement.status !== 'cancelled' || settlement.cancelRequested !== true ||
      settlement.cleanup.notRequired !== true || !Array.isArray(settlement.files) || settlement.files.length !== 0)
      throw unsettled('The broker did not prove the batch was cancelled before dispatch.');
    return;
  }
  if (settlement.cleanup.nativeFree !== true || settlement.cleanup.drainVerified !== true)
    throw unsettled('The dedicated GPU worker drain is unconfirmed.');
  const expected = state.plan.files;
  const cancelled = settlement.status === 'cancelled';
  const workerError = typeof journal?.error === 'string' && journal.error.length > 0;
  const interrupted = cancelled || settlement.status === 'failed' && workerError;
  if (journal?.schema !== 1 || journal.instanceId !== state.binding.instanceId ||
    journal.phase !== 'terminal' || journal.cancelRequested !== cancelled || journal.pending !== null || journal.witnessPending ||
    journal.error != null && (!interrupted || !workerError) ||
    journal.identity?.batchId !== state.batchId || journal.identity.ownerSessionId !== state.sessionId ||
    journal.identity.planDigest !== state.planDigest || journal.identity.leaseId !== settlement.leaseId ||
    !Array.isArray(settlement.files) || !Array.isArray(journal.files) ||
    journal.files.length !== settlement.files.length || settlement.files.length > expected.length ||
    !interrupted && settlement.files.length !== expected.length)
    throw unsettled('The dedicated worker did not attest the outcomes for this GPU batch.');
  let readyCount = 0;
  const seenJobs = new Set();
  for (const [index, file] of settlement.files.entries()) {
    const source = expected[index];
    if (!file || file.mediaPath !== source.mediaPath || file.requestId !== source.requestId ||
      !ownsRow(file, journal.files[index]) || file.jobId != null && (!uuid.test(file.jobId) || seenJobs.has(file.jobId.toLowerCase())))
      throw unsettled('A GPU file outcome has an ambiguous job or source identity.');
    const hasProof=typeof file.witnessSha256==='string' && sha256.test(file.witnessSha256);
    const skipped=typeof file.witnessCode==='string' && /^witness_[a-z_]{1,48}$/.test(file.witnessCode);
    if ((file.draftSha256!==undefined && (state.plan.schema!==4 || !isReady(file) ||
          typeof file.draftSha256!=='string' || !sha256.test(file.draftSha256))) ||
        (!source.witnesses && (file.witnessSha256!==undefined || file.witnessCode!==undefined)) ||
        (file.witnessSha256!==undefined && (!hasProof || file.witnessCode!==undefined)) ||
        (file.witnessCode!==undefined && !skipped) || (source.witnesses && isReady(file) && !hasProof && !skipped))
      throw unsettled('The witness status does not match the admitted source.');
    if (isReady(file)) readyCount++;
    else if (!knownFailure(file) && !emptyDraft(file) && !interruptedJob(file))
      throw unsettled('A GPU file outcome is not a verified isolated failure or ready draft.');
    if (file.jobId) seenJobs.add(file.jobId.toLowerCase());
  }
  if (!interrupted && (settlement.status === 'success') !== (readyCount === expected.length))
    throw unsettled('The GPU batch status differs from its verified file outcomes.');
}

function sourceCues(draft, file) {
  if (draft?.documentId !== file.documentId || draft.revision !== file.draftRevision ||
    draft.targetLanguage !== 'ru' || draft.totalCount !== file.cueCount ||
    !Array.isArray(draft.cues) || draft.cues.length !== file.cueCount)
    throw unsettled('The dedicated draft does not match its attested document revision.');
  const seen = new Set();
  return draft.cues.map(cue => {
    if (!cueId.test(cue?.cueId) || seen.has(cue.cueId.toLowerCase()) ||
      typeof cue.start !== 'string' || typeof cue.end !== 'string' || typeof cue.text !== 'string')
      throw unsettled('The dedicated draft contains an invalid or duplicate cue.');
    seen.add(cue.cueId.toLowerCase());
    return { cueId: cue.cueId, start: cue.start, end: cue.end, text: cue.text };
  });
}

export function createGpuRoute({ resolveLocalRoute, provision, broker, readBrokerJournal, connectDraft }) {
  async function initiatingRoute(workflow, context) {
    const route = typeof resolveLocalRoute === 'function' && await resolveLocalRoute(context);
    if (!route || route.sessionId !== workflow.sessionId || !session.test(route.sessionId) ||
      !gpuRouteProviders.includes(route.provider) ||
      typeof provision !== 'function' || typeof broker?.run !== 'function' || typeof broker?.status !== 'function' ||
      typeof readBrokerJournal !== 'function' || typeof connectDraft !== 'function')
      throw unavailable('The current native OpenCode session has no qualified local GPU route.');
    return route;
  }

  function ownedState(state, workflow, route, files) {
    if (state?.schema !== 1 || state.kind !== 'gpu' || state.batchId !== workflow.workflowId || state.sessionId !== route.sessionId ||
      state.provider !== route.provider || state.model !== route.model ||
      !['admission_pending', 'settled'].includes(state.phase) || !uuid.test(state.binding?.instanceId) ||
      !planMatches(state.plan, workflow, files) || state.planDigest !== hashJson(state.plan))
      throw unsettled('The saved GPU admission belongs to a different plan, owner, or dedicated host.');
    return state;
  }

  async function boundClient(file, workflow, context, options = {}, omissionsOnly = false) {
    const route = await initiatingRoute(workflow, context);
    // Only read omissions or recover the exact already-started export.
    const recovering = workflow.controlEpoch && file.publication?.exportStarted &&
      uuid.test(file.publication.exportRequestId) && options.exportJobId === file.publication.exportJobId;
    const adopted = (omissionsOnly || recovering) && workflow.recognized === true &&
      workflow.routeState?.phase === 'settled' && session.test(workflow.adoptedFromSessionId) &&
      Number.isFinite(Date.parse(workflow.adoptedAt)) && uuid.test(file.draftId) &&
      workflow.files.some(item => item.draftId === file.draftId && item.mediaPath === file.mediaPath);
    const admission = adopted ? { ...route, sessionId: workflow.adoptedFromSessionId } : route;
    const state = ownedState(workflow.routeState, workflow, admission, approvedFiles(workflow));
    const selected = state.terminalFiles?.filter(row => row.mediaPath === file.mediaPath && row.jobId === file.draft?.jobId);
    const registered = selected?.[0];
    if (state.phase !== 'settled' || selected?.length !== 1 || !isReady(registered) ||
      registered.documentId !== file.draft.documentId || registered.draftRevision !== file.draft.revision ||
      file.routeBinding?.batchId !== state.batchId || file.routeBinding.instanceId !== state.binding.instanceId ||
      file.routeBinding.jobId !== registered.jobId || file.routeBinding.requestId !== registered.requestId)
      throw unsettled('The requested draft is outside the owned dedicated GPU binding.');
    return connectDraft({
      batchId: state.batchId, binding: state.binding, file: registered, signal: context?.signal,
      ...(registered.draftSha256 && {identity:{batchId:state.batchId,ownerSessionId:state.sessionId,
        planDigest:state.planDigest,leaseId:state.terminalLeaseId}}),
      exportJobId: options.exportJobId,
    });
  }

  // Read-only reconciliation of a saved admission whose owner can no longer run.
  // The broker identity always comes from that admission, never from the caller.
  async function reconcile(workflow, requireMissingProof = false) {
    const state = workflow?.routeState;
    if (!state || state.schema !== 1 || state.kind !== 'gpu' || state.batchId !== workflow?.workflowId ||
      state.phase !== 'admission_pending' || !Array.isArray(workflow.files)) return null;
    const candidates = workflow.files.filter(file => file?.status === 'recognizing');
    if (candidates.length === 0) return null;
    const route = { sessionId: state.sessionId, provider: state.provider, model: state.model };
    if (typeof route.sessionId !== 'string' || !session.test(route.sessionId) ||
      !gpuRouteProviders.includes(route.provider)) return null;
    const files = approvedFiles({ ...workflow, files: candidates });
    ownedState(state, workflow, route, files);
    const binding = { batchId: state.batchId, sessionId: state.sessionId, provider: state.provider,
      model: state.model, expectedPlanDigest: state.planDigest };
    let settlement;
    try { settlement = await broker.status(requireMissingProof ? { ...binding, requireMissingProof } : binding); }
    catch (cause) {
      if (cause?.code !== 'gpu_admission_unconfirmed') throw cause;
      // The broker has no record of this admission. A batch journal in the reviewed
      // broker state is the only remaining proof the batch could own the host, so the
      // admission stays open until it is gone. Only a complete absence is unconfirmed.
      try { await readBrokerJournal(binding); }
      catch (error) { if (error?.code === 'ENOENT') return { unconfirmed: true }; throw error; }
      return null;
    }
    if (settlement === null) return null;
    const journal = settlement.submitOutcome === 'not_sent' ? undefined : await readBrokerJournal(binding);
    verifyTerminal(settlement, journal, state);
    return { settlement, readReady: () => readOutcomes(state, settlement, files, workflow.detectAsrOmissions) };
  }

  return {
    reconcile,
    async recognize(workflow, save, context) {
      context?.signal?.throwIfAborted();
      const saved = workflow.routeState;
      const refused = saved?.phase === 'admission_pending' && saved.startFailure?.code === 'gpu_acquire_refused' &&
        saved.startFailure.leaseCreated === false && saved.startFailure.jobId === workflow.workflowId;
      const firstAttempt = saved == null || (refused && context.retryAcquire === true);
      if (context.reconcileOnly && firstAttempt) throw unsettled('Resume requires a saved GPU admission.');
      if (firstAttempt) await context.verifyRequestedModel();
      const current = await initiatingRoute(workflow, context);
      const admission = (context.reconcileOnly || refused) && session.test(workflow.adoptedFromSessionId) &&
        Number.isFinite(Date.parse(workflow.adoptedAt))
        ? { ...current, sessionId: workflow.adoptedFromSessionId } : current;
      const route = firstAttempt ? current : admission;
      const files = approvedFiles(workflow);
      const { detectAsrOmissions } = workflow;
      if (detectAsrOmissions !== undefined && typeof detectAsrOmissions !== 'boolean')
        throw error('invalid_arguments', 'detectAsrOmissions must be a boolean.');
      let state = workflow.routeState;
      if (refused) {
        ownedState(saved, workflow, admission, files);
        if (!firstAttempt) return { blocked: true, error: saved.startFailure };
        // Only the explicit refusal AND a fresh absence of both records allow another acquire.
        if ((await reconcile(workflow, true))?.unconfirmed !== true) {
          await save({ ...saved, startFailure: undefined });
          throw unsettled('A GPU admission or worker journal exists. Check the same workflow status.');
        }
      }
      if (firstAttempt) {
        let prepared;
        try {
          prepared = await provision({ batchId: workflow.workflowId, targetLanguage: 'ru', files, detectAsrOmissions,
            ...(files.some(f=>f.witnesses) && {purpose:workflow.purpose}),
            signal: context?.signal });
        } catch (cause) {
          if (cause?.name === 'AbortError') throw cause;
          // A dedicated host that is alive but not ready was already stopped and restarted once.
          // Keep the retryable code and the concrete reason so the caller can retry the batch.
          if (cause?.code === 'gpu_control_host_unready')
            throw Object.assign(error('gpu_control_host_unready', cause.message), { retryable: true });
          throw unavailable('A trusted dedicated CUDA ControlHost and broker plan are not available.');
        }
        state = {
          schema: 1, kind: 'gpu', phase: 'admission_pending', batchId: workflow.workflowId, sessionId: route.sessionId,
          provider: route.provider, model: route.model, binding: prepared?.binding,
          plan: prepared?.plan, planDigest: prepared?.plan ? hashJson(prepared.plan) : null,
        };
        ownedState(state, workflow, route, files);
        if (refused && state.planDigest !== saved.planDigest)
          throw unsettled('The approved GPU plan changed after the refusal.');
        context?.signal?.throwIfAborted();
        await save(state);
      } else {
        ownedState(state, workflow, route, files);
      }

      const brokerBinding = {
        batchId: state.batchId, sessionId: state.sessionId, provider: state.provider, model: state.model,
        expectedPlanDigest: state.planDigest, signal: context?.signal,
      };
      // The first call starts the batch and waits for its terminal receipt, exactly
      // like the continuous runs that always worked. The start never carries the
      // MCP tool signal: the lease outlives the request, so a request end must not
      // cancel it. Later calls, including after an OpenCode restart, reconcile the
      // saved admission by status unless an explicit start proved the prior refusal.
      // A bridge batch is a walk-away run: it is never preemptible, so an orchestrator or child
      // chat that arrives while the batch waits on the lease cannot cancel it.
      // A multi-engine batch can exceed the client's one-hour default. Match Direct's bounded wait.
      const startBinding = { ...brokerBinding, preemptible: false, signal: undefined,
        ...(state.plan.schema === 4 && { deadlineMs: 6 * 3_600_000 }) };
      let settlement;
      let journal;
      try {
        if (firstAttempt) {
          try { settlement = await broker.run(startBinding); }
          catch (cause) {
            if (cause?.code !== 'gpu_acquire_refused' || cause.leaseCreated !== false || cause.jobId !== state.batchId)
              throw cause;
            const startFailure = { code: cause.code, message: cause.message, jobId: state.batchId, leaseCreated: false };
            await save({ ...state, startFailure });
            return { blocked: true, error: startFailure };
          }
        } else settlement = await broker.status(brokerBinding);
        // A first start that resolves without a receipt is an unconfirmed start, never a pending
        // workflow: only a saved admission may be reconciled later by status.
        if (firstAttempt && settlement == null)
          throw unsettled('The GPU start returned without a terminal receipt.');
        // The installed batch client can return a terminal receipt without the dispatch outcome.
        if (firstAttempt && settlement?.cleanup?.notRequired === true && settlement.submitOutcome === undefined) {
          const terminal = await broker.status(brokerBinding);
          if (!terminal || terminal.leaseId !== settlement.leaseId)
            throw unsettled('The original GPU lease outcome could not be confirmed.');
          settlement = terminal;
        }
        if (settlement && settlement.submitOutcome !== 'not_sent')
          journal = await readBrokerJournal(firstAttempt ? startBinding : brokerBinding);
      } catch (cause) {
        if (!firstAttempt && cause?.code === 'gpu_admission_unconfirmed') throw cause;
        if (firstAttempt) {
          // Keep the saved admission: the broker may already own a healthy lease.
          // The same workflow status reconciles it, so the failure is recorded,
          // never used to cancel the batch or to start another one.
          const startFailure = {
            code: typeof cause?.code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(cause.code)
              ? cause.code : 'gpu_start_failed',
            message: typeof cause?.message === 'string' ? cause.message.slice(0, 320) : 'The GPU start failed',
          };
          try { await save({ ...state, startFailure }); }
          catch { /* the saved admission stays authoritative; status re-reads it */ }
          throw unsettled('The GPU start did not confirm a terminal receipt. Keep the saved admission and inspect the same workflow status before retry.');
        }
        throw unsettled('The original GPU batch could not be read back. Keep its saved admission and inspect it before retry.');
      }
      // Only a saved admission reconciled by status can still be pending, never a first start.
      if (settlement === null) return {
        pending: true,
        error: {
          code: 'gpu_settlement_pending',
          message: 'The original GPU batch has no terminal receipt yet. Check the same workflow status again.' +
            (state.startFailure?.message ? ' The previous start reported: ' + state.startFailure.message : ''),
          retryable: true,
        },
      };
      verifyTerminal(settlement, journal, state);
      if (settlement.submitOutcome === 'not_sent') {
        await save({ ...state, phase: 'settled', startFailure: undefined, submitOutcome: settlement.submitOutcome,
          terminalLeaseId: settlement.leaseId, terminalFiles: [] });
        return {
          files: files.map(({ mediaPath }) => ({
            mediaPath,
            error: {
              code: 'gpu_submit_not_sent',
              message: 'The broker verified this batch was cancelled before dispatch and restored the inference route. Retry once from one new child in the same parent session.',
              retryable: true,
            },
          })),
          cleanup: settlement.cleanup,
          restore: settlement.restore,
        };
      }
      // A detached start owns the final readback too. A later status call remains cancellable.
      const result = await readOutcomes(state, settlement, files, detectAsrOmissions, firstAttempt ? undefined : context?.signal);
      await save({ ...state, phase: 'settled', startFailure: undefined, terminalFiles: settlement.files,
        ...(state.plan.schema===4 && {terminalLeaseId:settlement.leaseId,submitOutcome:settlement.submitOutcome}) });
      return result;
    },

    clientFor: (file, workflow, context, options) => boundClient(file, workflow, context, options),
    async readOmissions(file, workflow, context, options) {
      const client = await boundClient(file, workflow, context, undefined, true);
      return client.readOmissions(options, workflow.detectAsrOmissions);
    },
  };

  // Both paths reach here only after verifyTerminal checked the owner, plan, host and journal.
  async function readOutcomes(state, settlement, files, detectAsrOmissions, signal) {
      const outcomes = [];
      for (const [index, file] of settlement.files.entries()) {
        if (interruptedJob(file)) {
          outcomes.push(unfinishedFile(file.mediaPath));
          continue;
        }
        if (!isReady(file)) {
          outcomes.push({ mediaPath: file.mediaPath, error: {
            code: file.reasonCode,
            message: file.reasonCode === 'no_text_cues' ? 'Whisper returned no source cues.' : 'The dedicated Whisper job failed.',
          } });
          continue;
        }
        const client = await connectDraft({ batchId: state.batchId, binding: state.binding, file, signal,
          ...(file.draftSha256 && {identity:{batchId:state.batchId,ownerSessionId:state.sessionId,
            planDigest:state.planDigest,leaseId:settlement.leaseId}}) });
        const draft = await client.readDraft({ jobId: file.jobId, revision: file.draftRevision });
        // The document is the receipt of the language Whisper detected from speech for a plan file that named none.
        const detected = state.plan.files[index].sourceLanguage === undefined && /^[a-z]{2}$/.test(draft.sourceLanguage ?? '');
        let omissions;
        if (detectAsrOmissions !== undefined) {
          const job = await client.getJob(file.jobId, { operation: 'recognition.start' });
          const summary = job?.value;
          if (job?.jobId !== file.jobId || job.status !== 'awaitingTranslation' || summary?.documentId !== file.documentId ||
              summary.revision !== file.draftRevision || summary.selectedCount !== file.cueCount)
            throw unsettled('The omission summary is outside the attested GPU recognition job.');
          omissions = omissionDetection(summary.omissionDetection, detectAsrOmissions);
        }
        outcomes.push({
          mediaPath: file.mediaPath,
          ...(file.witnessSha256 && {gpuReceipt:{sha256:file.witnessSha256,leaseId:settlement.leaseId,
            ownerSessionId:state.sessionId,planDigest:state.planDigest}}),
          ...(file.witnessCode && {gpuSkip:file.witnessCode}),
          ...(detected ? { detectedSourceLanguage: draft.sourceLanguage } : {}),
          ...(omissions === undefined ? {} : { omissionDetection: omissions }),
          draft: {
            jobId: file.jobId, documentId: file.documentId, revision: file.draftRevision, totalCount: file.cueCount,
            sourceCues: sourceCues(draft, file), mediaPath: file.mediaPath, targetLanguage: 'ru',
          },
          routeBinding: {
            batchId: state.batchId, instanceId: state.binding.instanceId, jobId: file.jobId, requestId: file.requestId,
          },
        });
      }
      // The worker runs approved sources in order. After verified interruption only the attested prefix is usable.
      for (const file of files.slice(settlement.files.length)) outcomes.push(unfinishedFile(file.mediaPath));
      return { files: outcomes, cleanup: settlement.cleanup, restore: settlement.restore };
  }
}

const draftOperations = new Map([
  [omissionsReadTool, 'recognition.omissions.read'],
  ['llplayer_translation_document_read', 'translation.document.read'],
  ['llplayer_translation_document_apply', 'translation.document.apply'],
  ['llplayer_translation_document_commit', 'translation.document.commit'],
  ['llplayer_subtitles_document_read', 'subtitles.document.read'],
  ['llplayer_export_subtitles', 'export.subtitles'],
]);

export function createGpuDraftConnector({ connect, createClient, readSnapshot }) {
  return async function connectDraft({ binding, file, exportJobId, signal, identity }) {
    if (!isReady(file) || !isAbsolute(file.mediaPath) || exportJobId != null && !uuid.test(exportJobId))
      throw unsettled('The dedicated publication job or export binding is invalid.');
    const destination = join(dirname(file.mediaPath), basename(file.mediaPath, extname(file.mediaPath)) + '.ru.srt');
    const request = file.draftSha256 ? await readSnapshot({binding,file,identity}) : await connect(binding, signal);
    let exportId = exportJobId;
    async function call(name, args) {
      if (args.sessionId != null) throw unsettled('The dedicated GPU ControlHost has no desktop session.');
      if (name === 'llplayer_job_get') {
        if (args.jobId !== file.jobId && !(exportId && args.jobId === exportId))
          throw unsettled('This job does not belong to the owned GPU draft or its publication.');
        const value = await request('/v1/jobs/' + args.jobId + '?profileId=default', undefined, signal);
        const operationId = args.jobId === file.jobId ? 'recognition.start' : 'export.subtitles';
        if (value?.jobId !== args.jobId || value.operationId !== operationId)
          throw unsettled('The dedicated ControlHost returned a different job.');
        return { jobId: null, revision: null, value, error: null };
      }
      const operationId = draftOperations.get(name);
      if (!operationId || args.input?.jobId !== file.jobId)
        throw unsettled('The operation is outside the owned GPU draft.');
      if (operationId.startsWith('translation.document.') && args.input.revision !== file.draftRevision)
        throw unsettled('The requested translation is outside the owned GPU draft revision.');
      const publishing = operationId === 'export.subtitles';
      const directMutation = operationId === 'translation.document.apply' || operationId === 'translation.document.commit';
      if ((publishing || directMutation) && !uuid.test(args.requestId))
        throw unsettled('A published operation requires the exact journaled request ID.');
      if ((directMutation || publishing && args.expectedRevision != null) &&
        (!Number.isSafeInteger(args.expectedRevision) || args.expectedRevision < 1))
        throw unsettled('A published operation requires a valid numeric job revision.');
      if (publishing && (Object.hasOwn(args.input, 'path') && !samePath(args.input.path, destination) ||
        args.input.overwrite === true || !sha256.test(args.input.revision) ||
        args.input.format !== 'srt' || args.input.text !== 'translatedOnly'))
        throw unsettled('The requested export leaves the owned Russian sidecar path or format.');
      const reply = await request('/v1/operations', {
        requestId: args.requestId ?? randomUUID(), operationId, scope, expectedRevision: args.expectedRevision ?? null,
        arguments: publishing ? { ...args.input, path: destination, overwrite: false, speakerLabels: false } : args.input,
      }, signal);
      if (publishing && !reply.error && uuid.test(reply.jobId)) {
        if (exportId && reply.jobId !== exportId)
          throw unsettled('The dedicated ControlHost returned a different export job.');
        exportId = reply.jobId;
      }
      return reply;
    }
    return Object.assign(createClient({ call }), {
      readOmissions: (options, enabled) => readOwnedOmissions(call, file.jobId, enabled, options),
    });
  };
}
