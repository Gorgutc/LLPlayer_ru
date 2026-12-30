import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import { dirname, isAbsolute, join, normalize, parse } from 'node:path';
import { createTranslationPage, resolveTranslationPage } from './translation-pages.mjs';
import { compileGlossary, editReview, mergeMicroCues, prepareReview, requireBoundedReviewText, requireLanguageReview, requireReleaseLimits, reviewPage, sourceFor, validateApprovedReview } from './review.mjs';
import { finishReviewedSrt, publishReviewedSrt, verifyPublishedSrt } from './review-publication.mjs';
import { preflight, probeSpeech, recheckTarget, recordOmissions, recordTextPage, requireQuality, resolveItems, reviewCursor } from './quality.mjs';
import { fileRoute, prepareWitnesses, witnessRequest } from './witness-policy.mjs';
import { reviewWindow } from './witness-window.mjs';

const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const sourceHash = /^[0-9a-f]{64}$/i;
const normalPageSize = 16;
const maxPageBytes = 12_000;
// Identifies this process instance across reboots and restarts. Claims written by
// another boot or a dead/foreign process are unreachable and may be recovered.
const defaultIdentity = Object.freeze({
  bootId: 'boot-' + Math.floor(Date.now() / 1000 - os.uptime()).toString(36),
  processStartedAt: Math.round(Date.now() - process.uptime() * 1000),
  ownerPid: process.pid,
});

function requireValue(condition, message) {
  if (!condition) throw Error(message);
}

function owningSession(context) {
  requireValue(typeof context?.sessionID === 'string' && /^ses_[A-Za-z0-9_]{1,128}$/.test(context.sessionID),
    'A native OpenCode session is required');
  return context.sessionID;
}

function outputPath(mediaPath) {
  const source = parse(mediaPath);
  const separator = source.dir.includes('\\') && !source.dir.includes('/') ? '\\' : '/';
  return source.dir + (source.dir.endsWith(separator) ? '' : separator) + source.name + '.ru.srt';
}

// The course glossary sits beside the media. An invalid file stops admission before any compute runs.
async function loadGlossary(mediaPath) {
  let raw;
  try { raw = await readFile(join(dirname(mediaPath), 'llplayer-glossary.json'), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  try {
    const glossary = JSON.parse(raw);
    compileGlossary(glossary);
    return glossary;
  } catch (error) {
    throw Object.assign(Error(`llplayer-glossary.json beside the media is invalid: ${error.message}`), { code: 'glossary_invalid' });
  }
}

function localAbsolutePath(path) {
  return typeof path === 'string' && isAbsolute(path) && !/[\x00-\x1f]/.test(path) &&
    (process.platform === 'win32' ? /^[a-z]:[\\/]/i.test(path) && !/[:*?"<>|]/.test(path.slice(2))
      : !path.startsWith('//'));
}

function keyPath(file) {
  const path = normalize(file);
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

function mediaClaimKey(mediaPath) {
  return 'media-' + createHash('sha256').update(keyPath(mediaPath)).digest('hex').slice(0, 58);
}

function holdsMedia(workflow, file) {
  if (['completed', 'noSpeech'].includes(file.status)) return false;
  if ((workflow.controlEpoch || workflow.mediaClaimed) && file.status === 'recognizing') return true;
  if (!workflow.controlEpoch && file.status === 'needsReview' && file.error?.code === 'gpu_admission_unconfirmed' &&
    workflow.routeState?.phase === 'settled') return false;
  if (file.status === 'needsReview' && !file.draftId) return false;
  // Both routes save the request before submitting recognition to the worker or broker.
  return !(file.status === 'recognizing' && workflow.status === 'blocked' && workflow.routeState == null);
}

function mediaConflict() {
  return Object.assign(Error('Another bridge workflow may own this source. Use status action=find with the original path or blocked workflow ID.'), {
    code: 'media_workflow_active', retryable: true,
  });
}

function canReadLegacyRecognition(workflow) {
  if (workflow.mediaClaimVersion !== undefined) return false;
  const state = workflow.routeState;
  if (workflow.compute === 'gpu') {
    return state?.schema === 1 && state.kind === 'gpu' && state.batchId === workflow.workflowId &&
      state.sessionId === workflow.sessionId && ['admission_pending', 'settled'].includes(state.phase) &&
      idPattern.test(state.binding?.instanceId ?? '') && sourceHash.test(state.planDigest ?? '');
  }
  return workflow.compute === 'cpu' && typeof state?.profileIdentity === 'string' &&
    Array.isArray(state.entries) && state.entries.some(entry => entry?.request && idPattern.test(entry.jobId ?? ''));
}

function makeWorkflowId(sessionId, compute, paths, purpose, detectAsrOmissions) {
  const identity = [sessionId, compute, paths.map(keyPath)];
  if (purpose === 'test') identity.push(purpose);
  if (!detectAsrOmissions) identity.push('omissions-off');
  const hash = createHash('sha256').update(JSON.stringify(identity)).digest();
  hash[6] = (hash[6] & 15) | 80;
  hash[8] = (hash[8] & 63) | 128;
  const hex = hash.subarray(0, 16).toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function reason(error, fallback) {
  const code = typeof error?.code === 'string' && /^[a-z][a-z_0-9]{1,63}$/.test(error.code) ? error.code : fallback;
  return {
    code,
    message: typeof error?.message === 'string' ? error.message.slice(0, 320) : 'Operation requires attention',
    ...(error?.retryable === true ? { retryable: true } : {}),
  };
}

function summary(workflow) {
  const files = workflow.files.map(file => ({
    mediaPath: file.mediaPath,
    status: !workflow.recognized && workflow.status === 'blocked' && file.status === 'recognizing'
      ? 'blocked' : file.status,
    ...(file.draftId ? { draftId: file.draftId, cueCount: file.draft.totalCount, nextOffset: file.nextOffset } : {}),
    ...(file.sourceSrt ? { sourceSrt: file.sourceSrt } : {}),
    ...(file.asr && {asr:file.asr}),
    ...(file.omissionDetection ? { omissionDetection: file.omissionDetection } : {}),
    ...(file.review ? { reviewRevision: file.review.revision, reviewCueCount: file.review.cues.length } : {}),
    ...(file.review?.quality && file.status === 'completed' ? { quality: file.review.quality } : {}),
    ...(file.output ? { output: file.output } : {}),
    ...(file.error ? { error: file.error } : {}),
  }));
  let status = workflow.status;
  if (workflow.recognized) {
    if (files.some(file => file.status === 'publishing')) status = 'publishing';
    else if (files.some(file => file.status === 'awaitingTranslation')) status = 'awaitingTranslation';
    else if (files.some(file => file.status === 'awaitingReview')) status = 'awaitingReview';
    else if (files.some(file => file.status === 'blocked')) status = 'blocked';
    else if (files.some(file => file.status === 'needsReview')) status = 'needsReview';
    else if (files.every(file => file.status === 'noSpeech')) status = 'noSpeech';
    else status = 'completed';
  }
  return { workflowId: workflow.workflowId, compute: workflow.compute, purpose: workflow.purpose ?? 'legacy', status, files,
    ...(workflow.witnessPlan && {witnesses:workflow.witnessPlan.request,witnessProfile:workflow.witnessPlan.revision}),
    ...(typeof workflow.detectAsrOmissions === 'boolean' ? { detectAsrOmissions: workflow.detectAsrOmissions } : {}),
    ...(workflow.error ? { error: workflow.error } : {}) };
}

export function createBridgeController({
  store, routes, inspectMedia, publish, verifySource, readFrame, readProbe, verifyExportReceipt, checkMissingOutput,
  publishReviewed = publishReviewedSrt, finishReviewed = finishReviewedSrt, verifyPublished = verifyPublishedSrt,
  saveSourceSrt = null,
  witnessSettings = {}, runRecheck,readGpuWitness,
  identity = defaultIdentity,
}) {
  let legacyMedia;

  function page(workflow, file, offset, cues = sourceFor(file.draft, file.glossary)) {
    const result = createTranslationPage({ workflowId: workflow.workflowId, draftId: file.draftId, draftJobId: file.draft.jobId,
      documentId: file.draft.documentId, revision: file.draft.revision, cues,
      offset, pageSize: file.pageSize ?? normalPageSize, tokenKey: workflow.tokenKey });
    const size = () => Buffer.byteLength(JSON.stringify({ ...result.view, nextOffset: result.nextOffset }));
    const pageLimit = typeof workflow.detectAsrOmissions === 'boolean' ? maxPageBytes : maxPageBytes + 1024;
    if (size() > pageLimit) result.view.context = { before: [], after: [] };
    requireValue(size() <= pageLimit, 'The source cue exceeds the bounded bridge page');
    return result;
  }

  function prepareFirstPage(workflow, file) {
    const cues = sourceFor(file.draft, file.glossary);
    const largestCue = cues.reduce((largest, cue) =>
      Math.max(largest, Buffer.byteLength(JSON.stringify(cue.text)) + 224), 0);
    file.pageSize = Math.max(1, Math.min(normalPageSize, Math.floor((maxPageBytes - 512) / largestCue) - 2));
    if (largestCue + 512 > maxPageBytes) {
      Object.assign(file, { status: 'needsReview', error: { code: 'source_page_too_large',
        message: 'One source cue exceeds the model-facing page limit' } });
    } else page(workflow, file, 0, cues);
  }

  function owned(workflow, id, context) {
    requireValue(workflow?.workflowId === id && workflow.sessionId === owningSession(context),
      'The requested bridge workflow is not available in this OpenCode session');
    requireValue(!workflow.paused, 'The bridge workflow is paused; explicitly resume it first');
    return workflow;
  }

  function findDraft(workflow, draftId) {
    const file = workflow.files.find(file => file.draftId && file.draftId === draftId);
    requireValue(file, 'The requested bridge draft is not available');
    return file;
  }

  function reviewFor(file, workflow) {
    return file.review ?? (file.status === 'completed' && file.output &&
      prepareReview(file.draft, file.accepted, workflow.controlEpoch
        ? [file.draftId, file.output.sha256, workflow.controlEpoch] : [file.draftId, file.output.sha256]));
  }

  function needsMediaRecovery(workflow) {
    return Boolean(workflow && !workflow.recognized && workflow.status === 'blocked' &&
      workflow.error?.code === 'media_workflow_active' && workflow.routeState == null &&
      !workflow.controlEpoch && !workflow.mediaClaimed);
  }

  async function inWorkflow(workflowId, run, context) {
    requireValue(typeof workflowId === 'string' && idPattern.test(workflowId), 'A valid bridge workflow ID is required');
    if (context) owned(await store.read(workflowId), workflowId, context);
    const result = await store.withLock(workflowId, async ({read, write}) => {
      let active = true;
      try {
        return await run({read, write(value) {
          requireValue(active, 'The workflow lock expired');
          return write(value);
        }});
      } finally { active = false; }
    });
    return result?.busy ? { workflowId, status: 'busy' } : result;
  }

  async function indexLegacyMedia() {
    const index = new Map();
    for await (const workflow of store.legacyWorkflows()) {
      for (const file of workflow.files ?? []) {
        if (!sourceHash.test(file.sourceRevision ?? '') || typeof file.mediaPath !== 'string') continue;
        const path = keyPath(file.mediaPath);
        const ids = index.get(path) ?? [];
        ids.push(workflow.workflowId);
        index.set(path, ids);
      }
    }
    return index;
  }

  function legacyMediaIndex() {
    // Legacy source paths are immutable. Re-read only potential owners to see their current state.
    legacyMedia ??= indexLegacyMedia().catch(error => {
      legacyMedia = undefined;
      throw error;
    });
    return legacyMedia;
  }

  function holderFile(holder, path) {
    return holder?.files?.find(file => typeof file.mediaPath === 'string' && keyPath(file.mediaPath) === path);
  }

  function claimOwner(sessionId) {
    return { bootId: identity.bootId, processStartedAt: identity.processStartedAt,
      ownerPid: identity.ownerPid, sessionId, claimedAt: new Date().toISOString() };
  }

  // 'alive' keeps the current conflict; 'dead' and 'unknown' (legacy claims without
  // liveness metadata) are eligible for the stale-claim policy below.
  function ownerLiveness(record) {
    const owner = record?.owner;
    if (!owner || typeof owner.bootId !== 'string' || !Number.isInteger(owner.ownerPid)) return 'unknown';
    if (owner.bootId !== identity.bootId) return 'dead';
    if (owner.ownerPid === identity.ownerPid) {
      return owner.processStartedAt === identity.processStartedAt ? 'alive' : 'dead';
    }
    try { process.kill(owner.ownerPid, 0); }
    catch (error) { if (error.code === 'ESRCH') return 'dead'; }
    return 'alive';
  }

  function draftBearing(file) {
    return Boolean(file?.draftId && file?.draft && Array.isArray(file.draft.sourceCues) &&
      Number.isInteger(file.draft.totalCount) && file.draft.totalCount > 0 &&
      file.draft.totalCount === file.draft.sourceCues.length);
  }

  // Same policy for claim-time conflicts and startup cleanup.
  function stalePolicy(holder, file) {
    if (!holder || !file || !holdsMedia(holder, file)) return 'release';
    if (holder.paused || draftBearing(file) || file.status === 'publishing') return 'keep';
    // Real GPU/CPU work still owns its source. Unknown pending recognition also keeps it.
    if (file.status === 'recognizing') return 'keep';
    return 'release';
  }

  // A cancelled tool can outlive its session. Preserve a verified draft under its
  // original owner; a lost response is not permission to run recognition again.
  // If the recorded owner is gone and the broker holds neither a record nor a batch
  // journal for the admission, no GPU work can own the source: the draft is kept,
  // the source becomes actionable and the claim is released below.
  async function reconcileHolder(workflowId, matches, record = null, readyOnly = false) {
    const route = routes?.gpu;
    if (typeof route?.reconcile !== 'function') return null;
    const result = await store.withLock(workflowId, async ({ read, write }) => {
      const holder = await read();
      if (holder?.workflowId !== workflowId || holder.paused || holder.controlEpoch || holder.compute !== 'gpu' || holder.recognized ||
        holder.routeState?.phase !== 'admission_pending') return null;
      if (readyOnly && (holder.status !== 'blocked' || holder.sessionId !== record?.owner?.sessionId)) return null;
      const file = holder?.files?.find(item => typeof item.mediaPath === 'string' && matches(item));
      if (!file || !holdsMedia(holder, file)) return holder;
      let reconciled;
      try { reconciled = await route.reconcile(holder, true); }
      catch { return null; }
      // Keep the negative receipt for explicit retry, including across startup cleanup.
      if (!reconciled?.settlement && holder.routeState.startFailure?.code === 'gpu_acquire_refused' &&
        holder.routeState.startFailure.leaseCreated === false) return null;
      if (!reconciled?.settlement && !(reconciled?.unconfirmed === true && record &&
        ownerLiveness(record) !== 'alive' && file.status === 'recognizing')) return null;
      const rows = reconciled.settlement?.files ?? [];
      if (rows.some(row => row.status === 'awaitingTranslation' && row.cueCount !== 0)) {
        // A mixed batch needs the original session and all its media locks.
        if (holder.files.length !== 1 || holder.routeState.sessionId !== holder.sessionId ||
          file.draftId || file.accepted?.length || file.status !== 'recognizing' ||
          (record?.owner?.sessionId && record.owner.sessionId !== holder.sessionId)) return null;
        try {
          await verifySource(file, holder.purpose);
          const result = await reconciled.readReady();
          if (!result.files[0]?.draft || result.files.length !== 1) return null;
          await acceptRecognition(holder, [file], result);
        } catch { return null; }
        holder.routeState = { ...holder.routeState, phase: 'settled', terminalFiles: rows, startFailure: undefined,
          ...(holder.routeState.plan?.schema===4 && {terminalLeaseId:reconciled.settlement.leaseId,
            submitOutcome:reconciled.settlement.submitOutcome}) };
        holder.error = undefined;
        holder.status = summary(holder).status;
        await write(holder);
        return holder;
      }
      if (readyOnly) return null;
      const abandoned = !reconciled?.settlement;
      for (const item of holder.files) {
        if (item.status !== 'recognizing') continue;
        item.status = 'needsReview';
        item.error = abandoned ? {
          code: 'gpu_admission_unconfirmed',
          message: 'The GPU admission has no broker record or batch journal. The saved draft is kept; retry this source separately.',
          retryable: true,
        } : {
          code: 'gpu_recognition_not_completed',
          message: 'The GPU batch ended before recognition finished for this source. Retry this source separately.',
          retryable: true,
        };
      }
      holder.recognized = true;
      holder.routeState = { ...holder.routeState, phase: 'settled',
        terminalFiles: reconciled?.settlement?.files ?? [] };
      holder.error = undefined;
      holder.status = summary(holder).status;
      await write(holder);
      return holder;
    });
    return result?.busy ? null : result;
  }

  async function claimMedia(workflow, files, prepare, context, { adopt = true, transfer = false } = {}) {
    const sources = new Map(files.map(file => [mediaClaimKey(file.mediaPath), keyPath(file.mediaPath)]));
    let adopted = null;
    const result = await store.withLocks([...sources.keys()], async locked => {
      const desired = new Map();
      for (const [key, path] of sources) {
        const record = locked.get(key);
        const previous = await record.read();
        if (previous?.workflowId === workflow.workflowId) {
          desired.set(path, { record, workflowId: workflow.workflowId, ownerSessionId: workflow.sessionId });
          continue;
        }
        if (previous) {
          if (!idPattern.test(previous.workflowId ?? '')) throw mediaConflict();
          let holder = await store.read(previous.workflowId);
          let file = holderFile(holder, path);
          if (transfer && (holder?.workflowId !== previous.workflowId || !file || holdsMedia(holder, file))) throw mediaConflict();
          if (holder?.workflowId !== previous.workflowId || !file || holdsMedia(holder, file)) {
            holder = await reconcileHolder(previous.workflowId,
              item => keyPath(item.mediaPath) === path, previous) ?? holder;
            file = holderFile(holder, path);
          }
          if (holder?.workflowId === previous.workflowId && file && holdsMedia(holder, file)) {
            // Start may rediscover its own transferred draft, never take another session's.
            if (!adopt || sources.size !== 1 || holder.sessionId !== context?.sessionID ||
              holder.paused || !holder.recognized || !draftBearing(file)) throw mediaConflict();
            adopted = holder;
            continue;
          }
        }
        desired.set(path, { record, workflowId: workflow.workflowId, ownerSessionId: workflow.sessionId });
      }

      // Older drafts had no media claim. Match the exact path in their journals before a new owner takes it.
      if (desired.size) {
        const legacy = await legacyMediaIndex();
        for (const [path, entry] of desired) {
          if (entry.workflowId !== workflow.workflowId) continue;
          for (const id of legacy.get(path) ?? []) {
            if (id === workflow.workflowId) continue;
            let previous = await store.read(id);
            const held = () => previous?.files?.some(file =>
              typeof file.mediaPath === 'string' && keyPath(file.mediaPath) === path && holdsMedia(previous, file));
            if (!transfer && held()) previous = await reconcileHolder(id,
              item => keyPath(item.mediaPath) === path) ?? previous;
            if (held()) throw mediaConflict();
          }
        }
      }
      for (const entry of desired.values()) {
        await entry.record.write({ workflowId: entry.workflowId, owner: claimOwner(entry.ownerSessionId) });
      }
      if (adopted) return { adopted };
      if (prepare) await prepare();
      return null;
    });
    if (result?.busy) throw mediaConflict();
    return result?.adopted ?? null;
  }

  async function verifiedStatus(workflow, includeCursor = false) {
    const files = [];
    for (const file of workflow.files) {
      if (file.status === 'completed') {
        try { await verifyPublished(file.mediaPath, file.output); }
        catch (error) {
          files.push({ ...file, status: 'blocked', output: undefined,
            error: reason({ message: error?.message }, 'subtitle_output_unverified') });
          continue;
        }
      }
      files.push(file);
    }
    const result = summary({ ...workflow, files });
    if (includeCursor) {
      for (const [i,file] of files.entries()) {
        if (file.review && ['awaitingReview','needsReview'].includes(file.status))
          result.files[i].reviewCursor = reviewCursor(file.review);
      }
    }
    return result;
  }

  async function conflictingStart(existing, requested) {
    if (JSON.stringify(existing.witnessPlan?.request) === JSON.stringify(requested)) return;
    return {...await verifiedStatus(existing,true), status:'blocked', error:{code:'witness_conflict',
      message:'This original has a saved ASR policy. Find the existing workflow; do not restart recognition.'}};
  }

  async function locate(mediaPath, sourceRevision) {
    requireValue(localAbsolutePath(mediaPath) && mediaPath.length < 1000, 'Use the absolute original media path');
    const path = keyPath(mediaPath);
    const claim = await store.read(mediaClaimKey(path));
    const matches = workflow => {
      const file = holderFile(workflow, path);
      return file && sourceHash.test(file.sourceRevision) && (!sourceRevision || sourceRevision === file.sourceRevision) &&
        (holdsMedia(workflow, file) || draftBearing(file));
    };
    if (claim) {
      requireValue(idPattern.test(claim.workflowId), 'Invalid media claim');
      const holder = await store.read(claim.workflowId);
      if (holder?.workflowId === claim.workflowId && matches(holder)) return holder.workflowId;
    }
    // Pre-claim journals and completed outputs may have no index after cleanup.
    const active = [], finished = [];
    for await (const workflow of store.legacyWorkflows(true)) {
      if (!Array.isArray(workflow.files) || !matches(workflow)) continue;
      (holdsMedia(workflow, holderFile(workflow, path)) ? active : finished).push(workflow.workflowId);
    }
    const ids = active.length ? active : finished;
    requireValue(ids.length <= 1, 'Multiple workflows match; use the exact holder workflowId');
    return ids[0];
  }

  const version = workflow => createHash('sha256').update(JSON.stringify(workflow)).digest('hex');

  async function control({ action, workflowId, mediaPath, expectedVersion, draftId, acceptDetectedLanguage }, context) {
    const sessionId = owningSession(context);
    requireValue(acceptDetectedLanguage===undefined || (action==='resume' && workflowId && draftId),
      'Accept a detected language only with resume and the exact draft');
    requireValue(['find','resume','pause','redo'].includes(action) &&
      (workflowId === undefined) !== (mediaPath === undefined), 'Use one workflowId or original mediaPath');
    if (mediaPath !== undefined) workflowId = await locate(mediaPath);
    requireValue(typeof workflowId === 'string' && idPattern.test(workflowId), 'No matching workflow');
    const pointer = await store.read(workflowId);
    requireValue(pointer?.workflowId === workflowId, 'Unknown bridge workflow');
    if (needsMediaRecovery(pointer)) {
      const ids = new Set();
      for (const file of pointer.files) {
        if (!sourceHash.test(file.sourceRevision)) continue;
        const id = await locate(file.mediaPath, file.sourceRevision);
        if (id) ids.add(id);
      }
      requireValue(ids.size === 1, 'No unique holder; find by individual original path');
      [workflowId] = ids;
    }
    async function apply({read, write}) {
      const workflow = await read();
      requireValue(workflow?.workflowId === workflowId && workflow.targetLanguage === 'ru' &&
        ['cpu','gpu'].includes(workflow.compute) && [undefined,'test','final'].includes(workflow.purpose) &&
        !needsMediaRecovery(workflow), 'Unavailable bridge workflow');
      const view = async () => {
        const result = await verifiedStatus(workflow, true);
        for (const [index, file] of workflow.files.entries()) {
          if (file.draft) Object.assign(result.files[index], { draftRevision: file.draft.revision,
            acceptedPages: file.accepted?.length, lastAcceptedOffset: file.accepted?.at(-1)?.offset });
          if (file.publication?.exportStarted) result.files[index].exportStarted = true;
        }
        return { ...result, holder: workflow.sessionId, paused: Boolean(workflow.paused), version: version(workflow) };
      };
      if (action !== 'find') requireValue(expectedVersion === version(workflow), 'Workflow version changed; find again');
      const files = workflow.files.filter(file => sourceHash.test(file.sourceRevision));
      requireValue(files.length && workflow.files.every(file => files.includes(file) ||
        (file.status === 'needsReview' && !file.draft && !file.output)), 'Missing source fingerprint');
      for (const file of files) {
        requireValue(localAbsolutePath(file.mediaPath) && (!file.draft || (draftBearing(file) &&
          file.draft.mediaPath === file.mediaPath && sourceHash.test(file.draft.revision))), 'Invalid saved draft binding');
        await verifySource(file, workflow.purpose);
      }
      if (action === 'find') return view();
      if (workflow.compute === 'gpu' && workflow.routeState?.sessionId) {
        requireValue(workflow.routeState.sessionId === (workflow.adoptedFromSessionId ?? workflow.sessionId) &&
          workflow.routeState.batchId === workflowId, 'The saved GPU admission has another owner or batch');
      }
      let sourceSrtRetry = null;
      if (acceptDetectedLanguage!==undefined) {
        const file=findDraft(workflow,draftId);
        requireValue(workflow.recognized && file.status==='needsReview' && file.asr?.blocked &&
          !file.review && !file.accepted?.length && acceptDetectedLanguage===(file.asr.language ?? 'und'),
        'Only the detected language of an untouched deferred draft can be accepted');
        file.asr.acceptedLanguage=acceptDetectedLanguage;
        file.asr.blocked=false;
        file.status='awaitingTranslation';
        delete file.error;
        prepareFirstPage(workflow,file);
      }
      if (action === 'redo') {
        const file = findDraft(workflow, draftId);
        requireValue(!file.asr?.blocked, 'The saved source language does not match the accepted ASR policy');
        requireValue(workflow.recognized && draftBearing(file) &&
          ['awaitingTranslation','awaitingReview','needsReview','completed','noSpeech'].includes(file.status) &&
          (['completed','noSpeech'].includes(file.status) || !(file.publication?.exportStarted || file.review?.approvedRevision)),
        'Cannot redo an unresolved publication or recognition');
        if (file.status === 'completed' || file.output) {
          requireValue(sourceHash.test(file.output?.sha256), 'Missing published SRT receipt');
          await verifyPublished(file.mediaPath, file.output);
        }
        const {history = [], ...previous} = file;
        file.history = [...history, previous];
        if (file.asr) {
          const {last,windows,gpuReady,gpuUsed,lateGpu,...asr}=file.asr;
          file.asr={...asr,actual:'single'};
          delete file.gpuReceipt;
          delete file.asrChecks;
        }
        Object.assign(file, {draftId: randomUUID(), nextOffset: 0, accepted: [], status: 'awaitingTranslation',
          review: undefined, publication: undefined, error: undefined});
        prepareFirstPage(workflow, file);
        if (['failed','exists'].includes(file.sourceSrt?.state)) sourceSrtRetry = file;
      }
      if (workflow.sessionId !== sessionId) {
        workflow.adoptedFromSessionId ??= workflow.sessionId;
        workflow.adoptedAt = new Date().toISOString();
        workflow.sessionId = sessionId;
      }
      workflow.controlEpoch = randomUUID();
      workflow.tokenKey = randomBytes(32).toString('hex');
      workflow.paused = action === 'pause';
      for (const file of files) {
        const review = file.review;
        // Fence stale edits and approvals (including A → B → A), not the in-flight publisher.
        if (!review) continue;
        const approved = review.approvedRevision === review.revision;
        if (approved && ['publishing','blocked'].includes(file.status)) review.publicationRevision ??= review.revision;
        review.revision = createHash('sha256').update(randomUUID()).digest('hex');
        if (approved) review.approvedRevision = review.revision;
      }
      // Claims are an index. Only the locked workflow journal grants write access.
      await claimMedia(workflow, files.filter(file => holdsMedia(workflow, file)), async () => {
        // A refused claim leaves both the original SRT retry and the journal untouched.
        if (sourceSrtRetry && saveSourceSrt) await saveSourceSrtFor(workflow, sourceSrtRetry);
        await write(workflow);
      }, context, { adopt: false, transfer: true });
      if (action === 'resume' && !workflow.recognized) await beginOrRestore(workflow, read, write, context, true);
      return view();
    }
    // A live start can hold the lock until the broker returns. Its atomic snapshot is still readable.
    return action === 'find' ? apply({read: () => store.read(workflowId)}) : inWorkflow(workflowId, apply);
  }

  async function beginOrRestore(workflow, read, write, context, transferring = false) {
    const route = routes[workflow.compute];
    if (!route) {
      workflow.status = 'blocked';
      workflow.error = { code: 'route_unavailable', message: 'The selected compute route is unavailable' };
      await write(workflow);
      return;
    }
    try {
      const candidates = workflow.files.filter(file => file.status === 'recognizing');
      if (candidates.length === 0) {
        workflow.recognized = true;
      } else {
        let routeContext = context;
        let mayPublish = Boolean(saveSourceSrt);
        if (workflow.controlEpoch) {
          // Both adapters persist before dispatch. A legacy missing field is not proof of non-dispatch.
          const first = transferring && workflow.routeState === null && workflow.mediaClaimVersion === 1 &&
            candidates.every(file => !file.draftId && !file.draft && !file.publication);
          const failure = workflow.routeState?.startFailure;
          const retryAcquire = transferring && workflow.compute === 'gpu' &&
            workflow.routeState?.phase === 'admission_pending' && failure?.code === 'gpu_acquire_refused' &&
            failure.leaseCreated === false && failure.jobId === workflow.workflowId;
          requireValue(first || workflow.routeState, 'No saved recognition admission; use explicit resume for an unsent request');
          routeContext = { ...context, retryAcquire, reconcileOnly: !first && !retryAcquire,
            allowUntouched: !transferring && workflow.compute === 'cpu' };
        }
        try {
          const adopted = await claimMedia(workflow, candidates, async () => {
            workflow.status = 'recognizing';
            await write(workflow);
          }, context);
          if (adopted) return adopted;
        } catch (error) {
          if (error.code !== 'media_workflow_active' || !canReadLegacyRecognition(workflow)) throw error;
          // Both pre-upgrade owners may already have work. Read their saved bindings but forbid any fresh admission.
          mayPublish = false;
          routeContext = { ...routeContext, async verifyRequestedModel() { throw mediaConflict(); } };
        }
        const result = await route.recognize({ ...workflow, files: candidates }, async (state, completed) => {
          if (state?.startFailure) {
            // A detached start failure never rewrites a newer or settled admission.
            const current = await read();
            if (current?.workflowId === workflow.workflowId && current.routeState?.phase === 'admission_pending' &&
              current.routeState.batchId === state.batchId && !current.routeState.startFailure) {
              current.routeState = { ...current.routeState, startFailure: state.startFailure };
              workflow.routeState = current.routeState;
              await write(current);
            }
            return;
          }
          if (workflow.controlEpoch && workflow.compute === 'gpu' && !routeContext.reconcileOnly &&
            state?.sessionId === workflow.sessionId) {
            // A first admission or a proved-empty retry belongs to the actual initiating chat.
            delete workflow.adoptedFromSessionId;
            delete workflow.adoptedAt;
          }
          workflow.routeState = state;
          // Keep the CPU admission intact while later files are pending.
          if (mayPublish && workflow.compute === 'cpu' && completed?.draft) {
            const file = candidates.find(item => item.mediaPath === completed.mediaPath);
            verifyDraft(workflow, file, completed.draft);
            if (!file.sourceSrt) await saveSourceSrtFor(workflow, file, completed);
          }
          await write(workflow);
        }, routeContext);
        if (result.pending || result.blocked) {
          workflow.status = result.blocked ? 'blocked' : 'recognizing';
          workflow.error = result.error ? reason(result.error, 'route_unavailable') : undefined;
          await write(workflow);
          return;
        }
        await acceptRecognition(workflow, candidates, result, mayPublish);
      }
      workflow.error = undefined;
      workflow.status = summary(workflow).status;
    } catch (error) {
      workflow.status = 'blocked';
      workflow.error = reason(error, 'route_blocked');
    }
    await write(workflow);
  }

  // The original speech SRT is saved before any translation page is read; its failure never blocks the draft.
  async function saveSourceSrtFor(workflow, file, { draft, detectedSourceLanguage } = file) {
    // A language Whisper detected from speech names the file; otherwise the track tag or profile language does.
    const languageDetected = /^[a-z]{2}$/.test(detectedSourceLanguage ?? '');
    const language = languageDetected ? detectedSourceLanguage : file.sourceLanguage;
    if (!/^[a-z]{2}$/.test(language ?? '')) {
      file.sourceSrt = { state: 'skipped', reason: 'source_language_unknown', languageDetected };
    } else if (language === workflow.targetLanguage) {
      file.sourceSrt = { state: 'skipped', reason: 'same_as_target', language, languageDetected };
    } else {
      let fallback = 'source_changed';
      try {
        await verifySource(file, workflow.purpose);
        fallback = 'source_srt_failed';
        file.sourceSrt = { ...await saveSourceSrt({ mediaPath: file.mediaPath, language,
          sourceCues: draft.sourceCues }), language, languageDetected };
      } catch (error) {
        file.sourceSrt = { state: 'failed', error: String(error?.code ?? fallback).toLowerCase(),
          language, languageDetected };
      }
    }
  }

  function verifyDraft(workflow, file, draft) {
    requireValue(file && draft?.mediaPath === file.mediaPath && draft.targetLanguage === workflow.targetLanguage &&
      Array.isArray(draft.sourceCues) && draft.totalCount === draft.sourceCues.length && draft.totalCount > 0,
    'The selected compute route returned an unverified subtitle draft');
  }

  async function acceptRecognition(workflow, candidates, result, mayPublish = Boolean(saveSourceSrt)) {
    requireValue(Array.isArray(result.files) && result.files.length === candidates.length &&
      result.files.every((item, index) => item.mediaPath === candidates[index].mediaPath),
    'The selected compute route returned different media');
    const updates = result.files.map((resultFile, index) => {
      const file = { ...candidates[index] };
      if (resultFile.omissionDetection) file.omissionDetection = resultFile.omissionDetection;
      if (resultFile.detectedSourceLanguage) file.detectedSourceLanguage = resultFile.detectedSourceLanguage;
      if (resultFile.error) {
        return { ...file, status: 'needsReview', error: reason(resultFile.error, 'recognition_failed') };
      }
      const { draft } = resultFile;
      verifyDraft(workflow, file, draft);
      Object.assign(file, { status: 'awaitingTranslation', draft, draftId: randomUUID(),
        ...(resultFile.routeBinding ? { routeBinding: resultFile.routeBinding } : {}),
        nextOffset: 0, accepted: [] });
      prepareFirstPage(workflow, file);
      if (workflow.witnessPlan) {
        file.asr = fileRoute(workflow.witnessPlan,file,true);
        if (resultFile.gpuReceipt && file.asr.gpu) {
          file.gpuReceipt={...resultFile.gpuReceipt,draftId:file.draftId};
          file.asr.gpuReady=true;
          file.asr.actual=file.asr.gpu.mode;
        }
        if (resultFile.gpuSkip) file.asr.gpuSkip=resultFile.gpuSkip;
        if (file.asr.blocked) Object.assign(file,{status:'needsReview', error:{
          code:file.asr.reason, message:'Check the detected source language; the accepted ASR policy cannot be applied.'}});
      }
      return file;
    });
    for (const [index, file] of updates.entries()) Object.assign(candidates[index], file);
    if (result.cleanup) workflow.cleanup = result.cleanup;
    if (result.restore) workflow.restore = result.restore;
    workflow.recognized = true;
    if (!mayPublish) return;
    for (const [index, file] of candidates.entries()) {
      if (!result.files[index].error && !file.sourceSrt) await saveSourceSrtFor(workflow, file);
    }
  }

  async function publishFile(workflow, file, write, context) {
    let stagedOutput;
    try {
      const expectedPath = outputPath(file.mediaPath);
      const review = file.review;
      const previousSha256 = review?.previousOutputSha256;
      // Reconcile an already identified native export without starting another one.
      const knownExport = !previousSha256 && file.publication?.exportStarted &&
        idPattern.test(file.publication.exportJobId ?? '');
      if (!knownExport) {
        const checkedReview = review ?? prepareReview(file.draft, file.accepted);
        try {
          const source = sourceFor(file.draft, file.glossary);
          requireLanguageReview(checkedReview, source);
          requireReleaseLimits(checkedReview, source);
        } catch (error) {
          if (!['subtitle_language_review_required','subtitle_quality_review_required'].includes(error?.code)) throw error;
          // A legacy export with no reply may already be writing. Preserve that checkpoint
          // and leave it blocked, instead of retrying it or starting a competing publisher.
          if (file.publication?.exportStarted) throw error;
          Object.assign(file, { review: checkedReview, status: 'needsReview', error: reason(error, error.code) });
          await write(workflow);
          return;
        }
      }
      let verified, exported = review?.cues;
      // A saved review has the complete SRT. Only a native export already in progress needs its original route.
      if (review && (previousSha256 || !file.publication?.exportStarted)) {
        requireValue(idPattern.test(review.requestId ?? '') && review.approvedRevision === review.revision &&
          typeof verifySource === 'function', 'A verified media source and explicit review approval are required');
        await verifySource(file, workflow.purpose);
        // Micro cues join a contiguous neighbour in the file; the review keeps its own cue IDs.
        exported = mergeMicroCues(review.cues, file.glossary?.microCues);
        const input = { mediaPath: file.mediaPath, expectedPath, requestId: review.requestId,
          cues: exported, previousSha256, previousCueCount: file.output?.cueCount };
        verified = await publishReviewed(input);
        stagedOutput = { ...input, receipt: verified };
      } else {
        const routedWorkflow = { ...workflow, files: workflow.files.filter(item => sourceHash.test(item.sourceRevision ?? '')) };
        const client = await routes[workflow.compute].clientFor(file, routedWorkflow, context,
          { exportJobId: file.publication?.exportJobId });
        const cues = review ? review.cues.map(({ cueId, text }) => ({ cueId, text })) :
          file.accepted.flatMap(page => page.cues);
        const result = await publish({ client, draft: file.draft, cues, expectedPath,
          checkpoint: { state: file.publication ?? null, async save(state) {
            file.publication = state;
            await write(workflow);
          } },
          verifySource: () => verifySource?.(file, workflow.purpose),
          verifyExportReceipt, checkMissingOutput,
        });
        verified = result.verified;
      }
      requireValue(typeof verified?.path === 'string' && keyPath(verified.path) === keyPath(expectedPath) &&
        sourceHash.test(verified.sha256) && verified.cueCount === (exported?.length ?? file.draft.totalCount) &&
        verified.previousSha256 === previousSha256, 'The publisher did not verify the subtitle output');
      if (previousSha256) {
        file.corrections = [...(file.corrections ?? []), {
          path: verified.path, previousSha256, sha256: verified.sha256,
          reviewRevision: review.publicationRevision ?? review.revision,
        }];
      }
      Object.assign(file, { status: 'completed', output: verified, error: undefined });
    } catch (error) {
      file.error = reason(error, 'publication_blocked');
      file.status = error?.uncertain === true || ['mcp_transport', 'publication_pending'].includes(file.error.code)
        ? 'publishing' : 'blocked';
    }
    await write(workflow);
    if (stagedOutput && file.status === 'completed') await finishReviewed(stagedOutput).catch(() => {});
  }

  async function approveReview({ workflowId, draftId, expectedRevision, expectedOutputSha256 }, context, correction) {
    return inWorkflow(workflowId, async ({ read, write }) => {
      const workflow = owned(await read(), workflowId, context);
      const file = findDraft(workflow, draftId);
      const review = file.review;
      requireValue(review && expectedRevision === review.revision, 'The review revision changed');
      if (correction) {
        requireValue(sourceHash.test(expectedOutputSha256 ?? '') && review.previousOutputSha256 === expectedOutputSha256,
          'A published correction requires confirming the exact previous SRT SHA-256');
      } else {
        requireValue(!review.previousOutputSha256 && expectedOutputSha256 === undefined,
          'A published subtitle change requires the separate correction action');
      }
      if (review.approvedRevision === expectedRevision && ['completed', 'noSpeech'].includes(file.status))
        return verifiedStatus(workflow);
      requireValue(['awaitingReview', 'needsReview'].includes(file.status) ||
        (['publishing', 'blocked'].includes(file.status) && review.approvedRevision === expectedRevision),
      'The subtitle revision is unavailable for approval');
      validateApprovedReview(review.cues);
      requireLanguageReview(review, sourceFor(file.draft, file.glossary));
      if (['awaitingReview', 'needsReview'].includes(file.status)) {
        review.quality = requireQuality(file, workflow.detectAsrOmissions);
        review.approvedRevision = expectedRevision;
        review.requestId = randomUUID();
      }
      file.error = undefined;
      file.status = review.cues.length ? 'publishing' : 'noSpeech';
      await write(workflow);
      if (file.status === 'publishing') await publishFile(workflow, file, write, context);
      return verifiedStatus(workflow);
    }, context);
  }

  return {
    async start(input, context) {
      const sessionId = owningSession(context);
      const { compute, mediaPaths, targetLanguage, purpose = 'final', detectAsrOmissions = true } = input;
      requireValue(purpose === 'final' || purpose === 'test', 'Choose final or test publication');
      requireValue(typeof detectAsrOmissions === 'boolean', 'The omission-check option must be true or false');
      requireValue((compute === 'cpu' || compute === 'gpu') && targetLanguage === 'ru' &&
        Array.isArray(mediaPaths) && mediaPaths.length >= 1 && mediaPaths.length <= 8 &&
        mediaPaths.every(path => localAbsolutePath(path) && path.length < 1000) &&
        new Set(mediaPaths.map(keyPath)).size === mediaPaths.length,
      'Choose CPU or GPU, Russian, and one to eight distinct local absolute media paths');
      const requested = witnessRequest(input.witnesses);
      const workflowId = makeWorkflowId(sessionId, compute, mediaPaths, purpose, detectAsrOmissions);
      return inWorkflow(workflowId, async ({ read, write }) => {
        const saved = await read();
        if (saved) {
          const existing = owned(saved, workflowId, context);
          const conflict = await conflictingStart(existing,requested);
          if (conflict) return conflict;
          // A blocked competitor is a lookup pointer, never an admission waiting for a vacant claim.
          const retry = !existing.controlEpoch && existing.compute === 'gpu' && !existing.recognized &&
            existing.routeState?.phase === 'admission_pending' && existing.routeState.startFailure?.leaseCreated === false;
          if (!retry) return verifiedStatus(existing);
          const adopted = await beginOrRestore(existing, read, write, { ...context, retryAcquire: true });
          if (adopted) return await conflictingStart(adopted,requested) ?? verifiedStatus(adopted);
          return verifiedStatus(existing);
        }
        const witnessPlan = await prepareWitnesses(requested, witnessSettings, context.signal,compute,input.witnesses?.scenario);
        const files = [];
        for (const mediaPath of mediaPaths) {
          try {
            const source = await inspectMedia(mediaPath, context, purpose);
            requireValue(localAbsolutePath(source?.mediaPath) && sourceHash.test(source.sourceRevision) &&
              !files.some(file => keyPath(file.mediaPath) === keyPath(source.mediaPath)),
            'The physical media path or source fingerprint is invalid or duplicated');
            const glossary = await loadGlossary(mediaPath);
            files.push({ ...source, status: 'recognizing', ...(glossary && { glossary }) });
          } catch (error) {
            files.push({ mediaPath, status: 'needsReview', error: reason(error, 'source_unavailable') });
          }
        }
        if (witnessPlan) for (const file of files) {
          if (file.status === 'recognizing') {
            file.asr = fileRoute(witnessPlan,file);
            if (!detectAsrOmissions && file.asr.gpu?.coverage==='omissions') {
              requireValue(!file.asr.gpu.required,'The requested GPU witness requires omission checks.');
              delete file.asr.gpu;
              file.asr.gpuSkip='witness_omissions_disabled';
            }
          }
        }
        const workflow = { workflowId, sessionId, compute, targetLanguage, purpose, detectAsrOmissions, files,
          ...(witnessPlan && {witnessPlan}),
          status: 'recognizing', recognized: false, routeState: null, mediaClaimVersion: 1, tokenKey: randomBytes(32).toString('hex') };
        // Resolve every claim before persisting a new workflow. Start never changes the holder.
        try {
          const adopted = await claimMedia(workflow, files.filter(file => file.status === 'recognizing'), null, context);
          if (adopted) return await conflictingStart(adopted,requested) ?? verifiedStatus(adopted);
          workflow.mediaClaimed = true;
        } catch (error) {
          if (error.code !== 'media_workflow_active') throw error;
          workflow.status = 'blocked';
          workflow.error = reason(error, 'media_workflow_active');
          await write(workflow);
          return verifiedStatus(workflow);
        }
        await write(workflow);
        await beginOrRestore(workflow, read, write, context);
        return verifiedStatus(workflow);
      });
    },

    async status(input, context) {
      if (input.action !== undefined) return control(input, context);
      requireValue(input.mediaPath === undefined && input.expectedVersion === undefined && input.draftId === undefined &&
        input.acceptDetectedLanguage===undefined,
        'Use an explicit status action for workflow control');
      const { workflowId } = input;
      return inWorkflow(workflowId, async ({ read, write }) => {
        const workflow = owned(await read(), workflowId, context);
        if (!workflow.recognized && !needsMediaRecovery(workflow)) await beginOrRestore(workflow, read, write, context);
        for (const file of workflow.files) {
          if (file.status === 'publishing') await publishFile(workflow, file, write, context);
        }
        return verifiedStatus(workflow, true);
      }, context);
    },

    async read({ workflowId, draftId, offset }, context) {
      requireValue(idPattern.test(workflowId), 'A valid bridge workflow ID is required');
      const workflow = owned(await store.read(workflowId), workflowId, context);
      const file = findDraft(workflow, draftId);
      requireValue((file.status === 'awaitingTranslation' || file.review) && Number.isInteger(offset) && offset >= 0 &&
        (file.nextOffset === null || offset <= file.nextOffset) && offset % (file.pageSize ?? normalPageSize) === 0,
      'The requested bridge page is unavailable');
      const result = page(workflow, file, offset);
      return { ...result.view, nextOffset: result.nextOffset };
    },

    async omissions({ workflowId, draftId, offset = 0, limit = 32 }, context) {
      requireValue(idPattern.test(workflowId), 'A valid bridge workflow ID is required');
      const workflow = owned(await store.read(workflowId), workflowId, context);
      const file = findDraft(workflow, draftId);
      const route = routes[workflow.compute];
      requireValue(typeof workflow.detectAsrOmissions === 'boolean' && typeof route?.readOmissions === 'function',
        'This subtitle draft has no available omission check');
      const page = await route.readOmissions(file, { ...workflow,
        files: workflow.files.filter(item => sourceHash.test(item.sourceRevision ?? '')) }, context, { offset, limit });
      if (!file.omissionDetection?.enabled || !['awaitingTranslation','awaitingReview','needsReview'].includes(file.status)) return page;
      return inWorkflow(workflowId, async ({read,write}) => {
        const current = owned(await read(), workflowId, context);
        const target = findDraft(current, draftId);
        requireValue(current.controlEpoch === workflow.controlEpoch &&
          target.draft.jobId === file.draft.jobId && target.draft.revision === file.draft.revision &&
          ['awaitingTranslation','awaitingReview','needsReview'].includes(target.status), 'Draft changed during omission read');
        const before = target.speech?.length ?? 0;
        recordOmissions(target, page, offset, limit);
        if ((target.speech?.length ?? 0) !== before) await write(current);
        return page;
      }, context);
    },

    async submit({ workflowId, draftId, offset, pageToken, translations }, context) {
      return inWorkflow(workflowId, async ({ read, write }) => {
        const workflow = owned(await read(), workflowId, context);
        const file = findDraft(workflow, draftId);
        const previous = file.accepted.find(page => page.offset === offset);
        requireValue(previous || (file.status === 'awaitingTranslation' && offset === file.nextOffset),
          'The submitted bridge page is out of order or unavailable');
        const current = page(workflow, file, offset);
        const cues = resolveTranslationPage(current, { pageToken, translations });
        if (previous) {
          requireValue(JSON.stringify(previous.cues) === JSON.stringify(cues),
            'The submitted page would change accepted translation');
          return verifiedStatus(workflow);
        }
        for (const [index, cue] of cues.entries()) requireBoundedReviewText(cue.text, offset + index + 1);
        file.accepted.push({ offset, cues });
        file.nextOffset = current.nextOffset;
        if (file.nextOffset === null) {
          file.review = prepareReview(file.draft, file.accepted);
          if (file.output) file.review.previousOutputSha256 = file.output.sha256;
          file.status = 'awaitingReview';
        }
        await write(workflow);
        return verifiedStatus(workflow);
      }, context);
    },

    async review({ workflowId, draftId, offset, through, textOffset, frameCueId, expectedRevision, frameCrop, preflight: check, decisions, probe, recheck }, context) {
      requireValue(idPattern.test(workflowId), 'A valid bridge workflow ID is required');
      requireValue(frameCrop === undefined || frameCueId !== undefined, 'A crop requires frameCueId');
      requireValue(decisions === undefined || check === true, 'Decisions require preflight:true');
      requireValue(recheck === undefined || (check === true && offset === 0 && decisions === undefined && probe === undefined),
        'Use recheck with preflight:true, offset:0 and no probe or decisions.');
      requireValue(probe === undefined || (check === true && offset === 0 && decisions === undefined),
        'Use probe with preflight:true, offset:0 and no decisions.');
      requireValue(through === undefined || (!check && frameCueId === undefined && expectedRevision !== undefined),
        'Use through only with a text review and the current revision.');
      if (check === true) {
        requireValue((decisions === undefined || offset === 0) && textOffset === undefined && frameCueId === undefined,
          'Preflight takes no frame or textOffset. Submit decisions at offset 0.');
        return inWorkflow(workflowId, async ({read,write}) => {
          const workflow = owned(await read(), workflowId, context);
          const file = findDraft(workflow, draftId);
          requireValue(file.review && expectedRevision === file.review.revision, 'The review revision changed');
          if (recheck !== undefined) {
            requireValue(workflow.witnessPlan && file.asr && !file.asr.blocked && runRecheck && readProbe &&
              ['awaitingReview','needsReview'].includes(file.status),'CPU recheck unavailable for this draft');
            const target = recheckTarget(file,workflow.detectAsrOmissions,recheck);
            return reviewWindow({file,workflow,target,recheck,runRecheck,readProbe,readGpuWitness,signal:context.signal,
              save:()=>write(workflow)});
          }
          if (probe !== undefined) return probeSpeech(file, workflow.detectAsrOmissions, probe, readProbe, workflow.purpose);
          if (decisions !== undefined) {
            requireValue(['awaitingReview','needsReview'].includes(file.status), 'Draft is not open for review');
            await resolveItems(file, workflow.detectAsrOmissions, decisions, readProbe, workflow.purpose,readGpuWitness);
            await write(workflow);
          }
          return preflight(file, workflow.detectAsrOmissions, offset);
        }, context);
      }
      function view(workflow) {
        const file = findDraft(workflow, draftId);
        const review = reviewFor(file, workflow);
        requireValue(review, 'The full translation draft is not ready for review');
        requireValue(expectedRevision === undefined || expectedRevision === review.revision, 'The review revision changed');
        const page = reviewPage(review, sourceFor(file.draft, file.glossary), offset, textOffset, file.accepted, through, file.glossary);
        const output = { workflowId, draftId, ...page,
          ...(file.output ? { displayedOutputSha256: file.output.sha256 } : {}),
          ...(review.previousOutputSha256 ? { previousOutputSha256: review.previousOutputSha256 } : {}) };
        return { review, output, file };
      }
      const original = owned(await store.read(workflowId), workflowId, context);
      const first = view(original);
      if (frameCueId !== undefined) {
        requireValue(expectedRevision === first.review.revision, 'The review revision changed');
        const cue = first.output.cues.find(row => row.cueId === frameCueId);
        requireValue(cue && typeof readFrame === 'function', 'Frame requires a cue on this review page');
        const file = findDraft(original, draftId);
        await verifySource(file, original.purpose);
        const atMs = Math.floor((cue.start + cue.end) / 2);
        const png = await readFrame(file.mediaPath, atMs, context.signal, frameCrop);
        return inWorkflow(workflowId, async ({read,write}) => {
          const current = owned(await read(), workflowId, context);
          const target = findDraft(current, draftId);
          const review = reviewFor(target, current);
          requireValue(current.controlEpoch === original.controlEpoch && review?.revision === expectedRevision, 'The review revision changed');
          if (['awaitingReview','needsReview'].includes(target.status) && !review.frameCueIds?.includes(frameCueId)) {
            (review.frameCueIds ??= []).push(frameCueId);
            await write(current);
          }
          return { workflowId, draftId, revision: expectedRevision, cue, frame: { atMs, png, ...(frameCrop && { frameCrop }) } };
        }, context);
      }
      if (!['awaitingReview', 'needsReview'].includes(first.file.status)) return first.output;
      return inWorkflow(workflowId, async ({ read, write }) => {
        const workflow = owned(await read(), workflowId, context);
        requireValue(workflow.controlEpoch === original.controlEpoch, 'The workflow owner changed during review');
        const { review, output, file } = view(workflow);
        if (['awaitingReview', 'needsReview'].includes(file.status)) {
          const changed = recordTextPage(review, output);
          output.reviewCursor = reviewCursor(review);
          if (changed) await write(workflow);
        }
        return output;
      }, context);
    },

    async edit({ workflowId, draftId, expectedRevision, changes, expectedOutputSha256 }, context) {
      return inWorkflow(workflowId, async ({ read, write }) => {
        const workflow = owned(await read(), workflowId, context);
        const file = findDraft(workflow, draftId);
        const review = reviewFor(file, workflow);
        requireValue(['awaitingReview', 'needsReview', 'completed'].includes(file.status) && review,
          'This draft has no editable reviewed translation');
        requireValue(expectedRevision === review.revision, 'The review revision changed');
        const previousOutputSha256 = file.output?.sha256;
        requireValue(previousOutputSha256 === expectedOutputSha256,
          'A published correction requires the exact previous SRT SHA-256');
        // A new correction of a completed SRT starts fresh. editReview still checks the current cue text.
        const editableReview = file.status === 'completed' && previousOutputSha256 !== undefined
          ? { ...review, languageReview: undefined } : review;
        const {readback, ...next} = editReview(editableReview, changes, file.durationMs, sourceFor(file.draft, file.glossary));
        if (previousOutputSha256) {
          requireValue(next.cues.length > 0, 'A published SRT cannot be replaced by an empty file');
          next.previousOutputSha256 = previousOutputSha256;
        }
        async function saveReview() {
          Object.assign(file, { status: 'awaitingReview', review: next, error: undefined });
          await write(workflow);
        }
        if (file.status === 'completed') await claimMedia(workflow, [file], saveReview, context, { adopt: false });
        else await saveReview();
        const result = await verifiedStatus(workflow);
        Object.assign(result.files.find(item=>item.draftId===draftId), {readback,reviewCursor:reviewCursor(next)});
        return result;
      }, context);
    },

    confirm: (input, context) => approveReview(input, context, false),
    correct: (input, context) => approveReview(input, context, true),

    // Startup cleanup: release claims left by another boot or a dead process.
    // Draft-bearing awaitingTranslation/awaitingReview workflows are never deleted;
    // they stay claimed until an explicit transfer.
    async recoverClaims(onlyWorkflow) {
      if (typeof store.claimKeys !== 'function') return;
      for (const key of await store.claimKeys()) {
        if (onlyWorkflow && (await store.read(key))?.workflowId !== onlyWorkflow) continue;
        await store.withLock(key, async ({ read }) => {
          const record = await read();
          if (!record || !idPattern.test(record.workflowId ?? '') || (onlyWorkflow && record.workflowId !== onlyWorkflow)) return;
          if (onlyWorkflow || ownerLiveness(record) === 'alive') {
            const saved = await store.read(record.workflowId);
            if (saved?.status === 'blocked' && saved.routeState?.phase === 'admission_pending')
              await reconcileHolder(record.workflowId, item => mediaClaimKey(item.mediaPath) === key, record, true);
            return;
          }
          const holder = await reconcileHolder(record.workflowId,
            item => mediaClaimKey(item.mediaPath) === key, record) ?? await store.read(record.workflowId);
          const file = holder?.files?.find(item =>
            typeof item.mediaPath === 'string' && mediaClaimKey(item.mediaPath) === key);
          if (stalePolicy(holder, file) === 'release') await store.remove(key);
        });
      }
    },

    async hold({ workflowId, draftId, reason: description }, context) {
      requireValue(typeof description === 'string' && description.trim().length > 0 && description.length <= 400,
        'A short review reason is required');
      return inWorkflow(workflowId, async ({ read, write }) => {
        const workflow = owned(await read(), workflowId, context);
        const file = findDraft(workflow, draftId);
        requireValue(['awaitingTranslation', 'awaitingReview'].includes(file.status),
          'Only an unpublished bridge draft may be held');
        if (file.review) {
          file.review.revision = createHash('sha256').update(randomUUID()).digest('hex');
          delete file.review.seenCueIds;
          delete file.review.textOffsets;
          delete file.review.decisions;
          delete file.review.frameCueIds;
          if (file.review.languageReview) file.review.languageReview.readCueIds = [];
        }
        Object.assign(file, { status: 'needsReview', error: { code: 'source_review', message: description.trim() } });
        await write(workflow);
        return verifiedStatus(workflow);
      }, context);
    },
  };
}
