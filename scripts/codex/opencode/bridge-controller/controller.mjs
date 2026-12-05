import { createHash, randomBytes, randomUUID } from 'node:crypto';
import os from 'node:os';
import { isAbsolute, normalize, parse } from 'node:path';
import { createTranslationPage, resolveTranslationPage } from './translation-pages.mjs';
import { editReview, prepareReview, requireBoundedReviewText, requireLanguageReview, reviewPage, validateApprovedReview } from './review.mjs';
import { finishReviewedSrt, publishReviewedSrt, verifyPublishedSrt } from './review-publication.mjs';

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
  if (file.status === 'needsReview' && !file.draftId) return false;
  // Both routes save the request before submitting recognition to the worker or broker.
  return !(file.status === 'recognizing' && workflow.status === 'blocked' && workflow.routeState == null);
}

function mediaConflict() {
  return Object.assign(Error('Another bridge workflow may still own this source. Continue with its original OpenCode session and workflow ID.'), {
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
    ...(file.omissionDetection ? { omissionDetection: file.omissionDetection } : {}),
    ...(file.review ? { reviewRevision: file.review.revision, reviewCueCount: file.review.cues.length } : {}),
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
    ...(typeof workflow.detectAsrOmissions === 'boolean' ? { detectAsrOmissions: workflow.detectAsrOmissions } : {}),
    ...(workflow.error ? { error: workflow.error } : {}) };
}

export function createBridgeController({
  store, routes, inspectMedia, publish, verifySource, verifyExportReceipt, checkMissingOutput,
  publishReviewed = publishReviewedSrt, finishReviewed = finishReviewedSrt, verifyPublished = verifyPublishedSrt,
  identity = defaultIdentity,
}) {
  let legacyMedia;

  function page(workflow, file, offset) {
    const result = createTranslationPage({ workflowId: workflow.workflowId, draftId: file.draftId, draftJobId: file.draft.jobId,
      documentId: file.draft.documentId, revision: file.draft.revision, cues: file.draft.sourceCues,
      offset, pageSize: file.pageSize ?? normalPageSize, tokenKey: workflow.tokenKey });
    const size = () => Buffer.byteLength(JSON.stringify({ ...result.view, nextOffset: result.nextOffset }));
    const pageLimit = typeof workflow.detectAsrOmissions === 'boolean' ? maxPageBytes : maxPageBytes + 1024;
    if (size() > pageLimit) result.view.context = { before: [], after: [] };
    requireValue(size() <= pageLimit, 'The source cue exceeds the bounded bridge page');
    return result;
  }

  function owned(workflow, id, context) {
    requireValue(workflow?.workflowId === id && workflow.sessionId === owningSession(context),
      'The requested bridge workflow is not available in this OpenCode session');
    return workflow;
  }

  function findDraft(workflow, draftId) {
    const file = workflow.files.find(file => file.draftId && file.draftId === draftId);
    requireValue(file, 'The requested bridge draft is not available');
    return file;
  }

  function reviewFor(file) {
    return file.review ?? (file.status === 'completed' && file.output &&
      prepareReview(file.draft, file.accepted, [file.draftId, file.output.sha256]));
  }

  function needsMediaRecovery(workflow) {
    return Boolean(workflow && !workflow.recognized && workflow.status === 'blocked' &&
      workflow.error?.code === 'media_workflow_active' && workflow.files.length > 0 &&
      workflow.files.every(file => file.status === 'recognizing'));
  }

  async function inWorkflow(workflowId, run, context) {
    requireValue(typeof workflowId === 'string' && idPattern.test(workflowId), 'A valid bridge workflow ID is required');
    if (context) owned(await store.read(workflowId), workflowId, context);
    const result = await store.withLock(workflowId, run);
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
    if (holder.recognized && draftBearing(file) &&
      (file.status === 'awaitingTranslation' || file.status === 'awaitingReview')) return 'adopt';
    // Real GPU/CPU work still owns its source. Unknown pending recognition also keeps it.
    if (file.status === 'recognizing') return 'keep';
    return 'release';
  }

  // Transfers the existing draft-bearing workflow to the current session without
  // touching its draft, revision, cue count or route state.
  async function adoptHolder(holderId, path, context) {
    const result = await store.withLock(holderId, async ({ read, write }) => {
      const holder = await read();
      if (holder?.workflowId !== holderId) return { release: true };
      const file = holderFile(holder, path);
      if (!file || !holdsMedia(holder, file)) return { release: true };
      if (!(holder.recognized && draftBearing(file) &&
        (file.status === 'awaitingTranslation' || file.status === 'awaitingReview'))) return { keep: true };
      if (holder.sessionId !== context.sessionID) {
        holder.adoptedFromSessionId = holder.sessionId;
        holder.sessionId = context.sessionID;
        holder.adoptedAt = new Date().toISOString();
      }
      await write(holder);
      return { holder };
    });
    return result?.busy ? { keep: true } : result;
  }

  // A saved GPU admission may already be terminal in the broker while its journal
  // still says "recognizing". Reconcile the exact recorded owner read-only; never
  // use the caller session. A terminal batch releases the claim for a separate retry.
  // If the recorded owner is gone and the broker holds neither a record nor a batch
  // journal for the admission, no GPU work can own the source: the draft is kept,
  // the source becomes actionable and the claim is released below.
  async function reconcileHolder(workflowId, matches, record = null) {
    const route = routes?.gpu;
    if (typeof route?.reconcile !== 'function') return null;
    const result = await store.withLock(workflowId, async ({ read, write }) => {
      const holder = await read();
      if (holder?.workflowId !== workflowId || holder.compute !== 'gpu' || holder.recognized ||
        holder.routeState?.phase !== 'admission_pending') return null;
      const file = holder?.files?.find(item => typeof item.mediaPath === 'string' && matches(item));
      if (!file || !holdsMedia(holder, file)) return holder;
      let reconciled;
      try { reconciled = await route.reconcile(holder); }
      catch { return null; }
      if (!reconciled?.settlement && !(reconciled?.unconfirmed === true && record &&
        ownerLiveness(record) !== 'alive' && file.status === 'recognizing')) return null;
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

  async function claimMedia(workflow, files, prepare, context, { adopt = true } = {}) {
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
          if (holder?.workflowId !== previous.workflowId || !file || holdsMedia(holder, file)) {
            holder = await reconcileHolder(previous.workflowId,
              item => keyPath(item.mediaPath) === path, previous) ?? holder;
            file = holderFile(holder, path);
          }
          if (holder?.workflowId === previous.workflowId && file && holdsMedia(holder, file)) {
            const liveness = ownerLiveness(previous);
            // Re-entering with the same session after adoption is idempotent.
            const sameSession = previous.owner?.sessionId === context?.sessionID;
            if (liveness === 'alive' && !sameSession) throw mediaConflict();
            const policy = stalePolicy(holder, file);
            if (policy === 'keep') throw mediaConflict();
            if (policy === 'adopt') {
              // One media file transfers as one workflow. Mixed batches stay a manual conflict.
              if (!adopt || sources.size !== 1) throw mediaConflict();
              const adoption = await adoptHolder(previous.workflowId, path, context);
              if (adoption?.holder) {
                adopted = adoption.holder;
                desired.set(path, { record, workflowId: adoption.holder.workflowId, ownerSessionId: context.sessionID });
                continue;
              }
              if (adoption?.keep) throw mediaConflict();
              // The holder no longer holds it: take the released claim below.
            }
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
            if (held()) previous = await reconcileHolder(id,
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

  async function verifiedStatus(workflow) {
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
    return summary({ ...workflow, files });
  }

  async function beginOrRestore(workflow, read, write, context) {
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
        try {
          const adopted = await claimMedia(workflow, candidates, async () => {
            workflow.status = 'recognizing';
            await write(workflow);
          }, context);
          if (adopted) return adopted;
        } catch (error) {
          if (error.code !== 'media_workflow_active' || !canReadLegacyRecognition(workflow)) throw error;
          // Both pre-upgrade owners may already have work. Read their saved bindings but forbid any fresh admission.
          routeContext = { ...context, async verifyRequestedModel() { throw mediaConflict(); } };
        }
        const result = await route.recognize({ ...workflow, files: candidates }, async state => {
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
          workflow.routeState = state;
          await write(workflow);
        }, routeContext);
        if (result.pending || result.blocked) {
          workflow.status = result.blocked ? 'blocked' : 'recognizing';
          workflow.error = result.error ? reason(result.error, 'route_unavailable') : undefined;
          await write(workflow);
          return;
        }
        requireValue(Array.isArray(result.files) && result.files.length === candidates.length &&
          result.files.every((item, index) => item.mediaPath === candidates[index].mediaPath),
        'The selected compute route returned different media');
        const updates = result.files.map((resultFile, index) => {
          const file = { ...candidates[index] };
          if (resultFile.omissionDetection) file.omissionDetection = resultFile.omissionDetection;
          const draft = resultFile.draft;
          if (resultFile.error) {
            Object.assign(file, { status: 'needsReview', error: reason(resultFile.error, 'recognition_failed') });
          } else {
            requireValue(draft?.mediaPath === file.mediaPath && draft.targetLanguage === workflow.targetLanguage &&
              draft.totalCount === draft.sourceCues?.length && draft.totalCount > 0,
            'The selected compute route returned an unverified subtitle draft');
            Object.assign(file, { status: 'awaitingTranslation', draft, draftId: randomUUID(),
              ...(resultFile.routeBinding ? { routeBinding: resultFile.routeBinding } : {}),
              nextOffset: 0, accepted: [] });
            const largestCue = draft.sourceCues.reduce((largest, cue) =>
              Math.max(largest, Buffer.byteLength(JSON.stringify(cue.text)) + 224), 0);
            file.pageSize = Math.max(1, Math.min(normalPageSize, Math.floor((maxPageBytes - 512) / largestCue) - 2));
            if (largestCue + 512 > maxPageBytes) {
              Object.assign(file, { status: 'needsReview', error: { code: 'source_page_too_large',
                message: 'One source cue exceeds the model-facing page limit' } });
            } else page(workflow, file, 0);
          }
          return file;
        });
        for (const [index, file] of updates.entries()) Object.assign(candidates[index], file);
        if (result.cleanup) workflow.cleanup = result.cleanup;
        if (result.restore) workflow.restore = result.restore;
        workflow.recognized = true;
      }
      workflow.error = undefined;
      workflow.status = summary(workflow).status;
    } catch (error) {
      workflow.status = 'blocked';
      workflow.error = reason(error, 'route_blocked');
    }
    await write(workflow);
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
          requireLanguageReview(checkedReview, file.draft.sourceCues);
        } catch (error) {
          if (error?.code !== 'subtitle_language_review_required') throw error;
          // A legacy export with no reply may already be writing. Preserve that checkpoint
          // and leave it blocked, instead of retrying it or starting a competing publisher.
          if (file.publication?.exportStarted) throw error;
          Object.assign(file, { review: checkedReview, status: 'needsReview', error: reason(error, error.code) });
          await write(workflow);
          return;
        }
      }
      let verified;
      // A saved review has the complete SRT. Only a native export already in progress needs its original route.
      if (review && (previousSha256 || !file.publication?.exportStarted)) {
        requireValue(idPattern.test(review.requestId ?? '') && review.approvedRevision === review.revision &&
          typeof verifySource === 'function', 'A verified media source and explicit review approval are required');
        await verifySource(file, workflow.purpose);
        const input = { mediaPath: file.mediaPath, expectedPath, requestId: review.requestId,
          cues: review.cues, previousSha256, previousCueCount: file.output?.cueCount };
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
        sourceHash.test(verified.sha256) && verified.cueCount === (review?.cues.length ?? file.draft.totalCount) &&
        verified.previousSha256 === previousSha256, 'The publisher did not verify the subtitle output');
      if (previousSha256) {
        file.corrections = [...(file.corrections ?? []), {
          path: verified.path, previousSha256, sha256: verified.sha256, reviewRevision: review.revision,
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
      requireLanguageReview(review, file.draft.sourceCues);
      if (!review.approvedRevision) {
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
      const workflowId = makeWorkflowId(sessionId, compute, mediaPaths, purpose, detectAsrOmissions);
      return inWorkflow(workflowId, async ({ read, write }) => {
        const saved = await read();
        if (saved) {
          const existing = owned(saved, workflowId, context);
          // A previous attempt may have been blocked only by a claim from a dead session.
          if (!needsMediaRecovery(existing)) return verifiedStatus(existing);
          const adopted = await beginOrRestore(existing, read, write, context);
          return verifiedStatus(adopted ?? existing);
        }
        const files = [];
        for (const mediaPath of mediaPaths) {
          try {
            const source = await inspectMedia(mediaPath, context, purpose);
            requireValue(localAbsolutePath(source?.mediaPath) && sourceHash.test(source.sourceRevision) &&
              !files.some(file => keyPath(file.mediaPath) === keyPath(source.mediaPath)),
            'The physical media path or source fingerprint is invalid or duplicated');
            files.push({ ...source, status: 'recognizing' });
          } catch (error) {
            files.push({ mediaPath, status: 'needsReview', error: reason(error, 'source_unavailable') });
          }
        }
        const workflow = { workflowId, sessionId, compute, targetLanguage, purpose, detectAsrOmissions, files,
          status: 'recognizing', recognized: false, routeState: null, mediaClaimVersion: 1, tokenKey: randomBytes(32).toString('hex') };
        // Resolve every claim before persisting a new workflow. An adoptable stale claim
        // returns the existing workflow instead of a competing one.
        try {
          const adopted = await claimMedia(workflow, files.filter(file => file.status === 'recognizing'), null, context);
          if (adopted) return verifiedStatus(adopted);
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

    async status({ workflowId }, context) {
      return inWorkflow(workflowId, async ({ read, write }) => {
        const workflow = owned(await read(), workflowId, context);
        if (!workflow.recognized) await beginOrRestore(workflow, read, write, context);
        for (const file of workflow.files) {
          if (file.status === 'publishing') await publishFile(workflow, file, write, context);
        }
        return verifiedStatus(workflow);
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
      return route.readOmissions(file, workflow, context, { offset, limit });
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
          file.status = 'awaitingReview';
        }
        await write(workflow);
        return verifiedStatus(workflow);
      }, context);
    },

    async review({ workflowId, draftId, offset, textOffset }, context) {
      requireValue(idPattern.test(workflowId), 'A valid bridge workflow ID is required');
      function view(workflow) {
        const file = findDraft(workflow, draftId);
        const review = reviewFor(file);
        requireValue(review, 'The full translation draft is not ready for review');
        const page = reviewPage(review, file.draft.sourceCues, offset, textOffset);
        const output = { workflowId, draftId, ...page,
          ...(file.output ? { displayedOutputSha256: file.output.sha256 } : {}),
          ...(review.previousOutputSha256 ? { previousOutputSha256: review.previousOutputSha256 } : {}) };
        const readCueIds = new Set(review.languageReview?.readCueIds);
        const unread = ['awaitingReview', 'needsReview'].includes(file.status)
          ? (page.recheckedCueIds ?? []).filter(cueId => !readCueIds.has(cueId)) : [];
        return { review, output, readCueIds, unread };
      }
      const first = view(owned(await store.read(workflowId), workflowId, context));
      if (!first.unread.length) return first.output;
      return inWorkflow(workflowId, async ({ read, write }) => {
        const workflow = owned(await read(), workflowId, context);
        const { review, output, readCueIds, unread } = view(workflow);
        if (unread.length) {
          review.languageReview.readCueIds = [...readCueIds, ...unread];
          await write(workflow);
        }
        return output;
      }, context);
    },

    async edit({ workflowId, draftId, expectedRevision, changes, expectedOutputSha256 }, context) {
      return inWorkflow(workflowId, async ({ read, write }) => {
        const workflow = owned(await read(), workflowId, context);
        const file = findDraft(workflow, draftId);
        const review = reviewFor(file);
        requireValue(['awaitingReview', 'needsReview', 'completed'].includes(file.status) && review,
          'This draft has no editable reviewed translation');
        requireValue(expectedRevision === review.revision, 'The review revision changed');
        const previousOutputSha256 = file.output?.sha256;
        requireValue(previousOutputSha256 === expectedOutputSha256,
          'A published correction requires the exact previous SRT SHA-256');
        // A new correction of a completed SRT starts fresh. editReview still checks the current cue text.
        const editableReview = file.status === 'completed' && previousOutputSha256 !== undefined
          ? { ...review, languageReview: undefined } : review;
        const next = editReview(editableReview, changes, file.durationMs, file.draft.sourceCues);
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
        return verifiedStatus(workflow);
      }, context);
    },

    confirm: (input, context) => approveReview(input, context, false),
    correct: (input, context) => approveReview(input, context, true),

    // Startup cleanup: release claims left by another boot or a dead process.
    // Draft-bearing awaitingTranslation/awaitingReview workflows are never deleted;
    // they stay claimed until a new session adopts them through the start path.
    async recoverClaims() {
      if (typeof store.claimKeys !== 'function') return;
      for (const key of await store.claimKeys()) {
        await store.withLock(key, async ({ read }) => {
          const record = await read();
          if (!record || !idPattern.test(record.workflowId ?? '')) return;
          if (ownerLiveness(record) === 'alive') return;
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
          if (file.review.languageReview) file.review.languageReview.readCueIds = [];
        }
        Object.assign(file, { status: 'needsReview', error: { code: 'source_review', message: description.trim() } });
        await write(workflow);
        return verifiedStatus(workflow);
      }, context);
    },
  };
}
