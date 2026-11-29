import { createHash, randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, normalize, parse } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const pageSize = 64;
const sha256 = /^[a-f0-9]{64}$/i;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const validId = value => typeof value === 'string' && uuid.test(value) &&
  value !== '00000000-0000-0000-0000-000000000000';
const validRevision = value => typeof value === 'string' && sha256.test(value);
const validJobRevision = value => Number.isSafeInteger(value) && value > 0;
const hashJson = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sourceCue = ({ cueId, start, end, text }) => ({ cueId, start, end, text });
const localPath = value => typeof value === 'string' && isAbsolute(value) && !/[\x00-\x1f]/.test(value) &&
  (process.platform === 'win32' ? /^[a-z]:[\\/]/i.test(value) && !/[:*?"<>|]/.test(value.slice(2)) : !value.startsWith('//'));
const samePath = (left, right) => localPath(left) && localPath(right) && (process.platform === 'win32'
  ? normalize(left).toLowerCase() === normalize(right).toLowerCase() : normalize(left) === normalize(right));

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function unknown(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code, uncertain: true });
}

function validateInput(draft, cues, expectedPath) {
  requireValue(validId(draft?.jobId) && validId(draft.documentId) && validRevision(draft.revision) &&
    validJobRevision(draft.totalCount) && (draft.targetLanguage ?? 'ru') === 'ru' &&
    localPath(draft.mediaPath) && Array.isArray(draft.sourceCues) && draft.sourceCues.length === draft.totalCount,
  'A bounded Russian draft pinned to its source and job is required.');
  requireValue(samePath(expectedPath, join(dirname(draft.mediaPath), parse(draft.mediaPath).name + '.ru.srt')),
    'The publication path must be the Russian SRT sibling of the approved media.');
  requireValue(Array.isArray(cues) && cues.length === draft.totalCount && cues.every(cue =>
    cue && Object.keys(cue).length === 2 && validId(cue.cueId) && typeof cue.text === 'string' &&
    cue.text.trim() && cue.text.length <= 16_384 && !cue.text.includes('\0')),
  'Supply the exact approved translation of every source cue.');
  const source = draft.sourceCues.map(sourceCue);
  requireValue(new Set(source.map(cue => cue.cueId)).size === draft.totalCount && source.every((cue, index) =>
    cue.cueId === cues[index].cueId && typeof cue.text === 'string' && cue.text.trim() &&
    typeof cue.start === 'string' && typeof cue.end === 'string'),
  'The translation cue IDs must be unique and in source order.');
  return source;
}

function validateState(state, identity, pageCount) {
  const ids = Array.isArray(state.pageRequestIds) ? [...state.pageRequestIds, state.commitRequestId, state.exportRequestId] : [];
  requireValue(state.schema === 1 && state.identity === identity && ids.length === pageCount + 2 &&
    new Set(ids).size === ids.length && ids.every(validId) && Number.isSafeInteger(state.appliedPageCount) &&
    state.appliedPageCount >= 0 && state.appliedPageCount <= pageCount &&
    (state.commitExpectedRevision === null || validJobRevision(state.commitExpectedRevision) && state.appliedPageCount === pageCount) &&
    (state.committedRevision === null || validRevision(state.committedRevision) && state.commitExpectedRevision !== null) &&
    typeof state.exportStarted === 'boolean' && (!state.exportStarted || state.committedRevision !== null) &&
    (state.exportJobId === null || state.exportStarted && validId(state.exportJobId)),
  'The publication checkpoint does not match this approved translation or phase.');
}

// The caller holds the exclusive lease for this job and persists each checkpoint before this function continues.
export async function publishTranslation({
  client, draft, cues, expectedPath, checkpoint, verifySource, verifyExportReceipt, checkMissingOutput,
  pollMs = 500, pollLimit = 240,
}) {
  requireValue(typeof checkpoint?.save === 'function' && typeof verifySource === 'function' &&
    typeof verifyExportReceipt === 'function' && typeof checkMissingOutput === 'function' &&
    Number.isSafeInteger(pollMs) && pollMs >= 0 && validJobRevision(pollLimit),
  'A durable publication checkpoint, verifier and finite export wait are required.');
  const source = validateInput(draft, cues, expectedPath);
  const translated = cues.map(({ cueId, text }) => ({ cueId, text }));
  const { mediaPath, jobId, documentId, revision, totalCount, operation = 'recognition.start' } = draft;
  const identity = hashJson({ mediaPath, jobId, documentId, revision, operation, source, translated, expectedPath });
  const pageCount = Math.ceil(totalCount / pageSize);
  let state = checkpoint.state;
  const save = async patch => {
    const next = { ...state, ...patch };
    await checkpoint.save(structuredClone(next));
    state = next;
  };
  const readJob = async () => {
    const job = await client.getJob(jobId, { operation });
    requireValue(job.jobId === jobId && job.operationId === operation && validJobRevision(job.revision) &&
      job.value?.documentId === documentId && job.value.targetLanguage === 'ru' &&
      ['awaitingTranslation', 'completed'].includes(job.status) && !job.error,
    'The owned translation job changed or is no longer publishable.');
    return job;
  };
  const waiting = job => job.status === 'awaitingTranslation' && job.value.revision === revision &&
    job.value.selectedCount === totalCount;
  const readDraft = async () => {
    const page = await client.readDraft({ jobId, revision });
    requireValue(page.documentId === documentId && page.revision === revision && page.targetLanguage === 'ru' &&
      page.totalCount === totalCount && Array.isArray(page.cues) &&
      hashJson(page.cues.map(sourceCue)) === hashJson(source),
    'The owned draft cue IDs, text or timing changed.');
    return page;
  };

  if (state != null) validateState(state, identity, pageCount);
  let job = await readJob();
  if (!state?.exportStarted) await checkMissingOutput(expectedPath);
  if (job.status === 'awaitingTranslation') await verifySource({ mediaPath, draft });
  if (state == null) {
    requireValue(waiting(job) && (await readDraft()).receivedCount === 0,
      'A new publication requires an untouched draft awaiting these translations.');
    await save({ schema: 1, identity, pageRequestIds: Array.from({ length: pageCount }, () => randomUUID()),
      appliedPageCount: 0, commitRequestId: randomUUID(), commitExpectedRevision: null,
      committedRevision: null, exportRequestId: randomUUID(), exportStarted: false, exportJobId: null });
  }

  if (job.status === 'awaitingTranslation') {
    requireValue(waiting(job) && state.committedRevision === null, 'The saved publication no longer owns this draft.');
    await readDraft();
    for (let index = state.appliedPageCount; index < pageCount; index++) {
      const offset = index * pageSize;
      const end = Math.min(totalCount, offset + pageSize);
      job = await readJob();
      // A lost response may leave this exact page present. The shared client confirms the text by replaying it.
      requireValue(waiting(job) && [offset, end].includes(job.value.receivedCount),
        'The draft changed outside this publication.');
      const summary = await client.applyTranslationPage({
        jobId, revision, requestId: state.pageRequestIds[index], expectedRevision: job.revision,
        offset, cues: translated.slice(offset, end),
      });
      requireValue(summary.documentId === documentId && summary.revision === revision &&
        summary.selectedCount === totalCount && summary.receivedCount === end,
      'The bridge did not confirm the submitted cue page.');
      await save({ appliedPageCount: index + 1 });
    }
    job = await readJob();
    requireValue(waiting(job) && job.value.receivedCount === totalCount,
      'The bridge did not confirm all approved translations.');
    if (state.commitExpectedRevision === null) await save({ commitExpectedRevision: job.revision });
    requireValue(state.commitExpectedRevision === job.revision, 'The job revision changed after the commit was prepared.');
    try {
      await client.commitDraft({ jobId, revision, requestId: state.commitRequestId,
        expectedRevision: state.commitExpectedRevision });
    } catch (error) {
      if (error.uncertain !== true) throw error;
      try { job = await readJob(); }
      catch (cause) { throw unknown('commit_outcome_unknown', 'Could not confirm the prepared commit.', cause); }
      if (job.status !== 'completed') throw unknown('commit_outcome_unknown', 'The prepared commit is not confirmed yet.', error);
    }
    if (job.status !== 'completed') job = await readJob();
  }

  const committedRevision = job.value.revision;
  requireValue(state.commitExpectedRevision !== null && state.appliedPageCount === pageCount &&
    job.status === 'completed' && validRevision(committedRevision) &&
    (state.committedRevision === null || state.committedRevision === committedRevision),
  'The completed document does not match the owned publication.');
  const document = await client.readCommitted({ jobId, revision: committedRevision });
  const selected = document.cues.filter(cue => typeof cue.text === 'string' && cue.text.trim());
  requireValue(document.documentId === documentId && document.revision === committedRevision &&
    document.targetLanguage === 'ru' && selected.length === totalCount &&
    hashJson(selected.map(sourceCue)) === hashJson(source) &&
    selected.every((cue, index) => cue.translatedText === translated[index].text),
  'The committed cue text, order or timing differs from the approved translation.');
  if (state.committedRevision === null) await save({ committedRevision });

  await verifySource({ mediaPath, draft });
  if (state.exportJobId === null) {
    if (!state.exportStarted) {
      await checkMissingOutput(expectedPath);
      await save({ exportStarted: true });
    }
    let admitted;
    try {
      admitted = await client.startExport({
        jobId, revision: committedRevision, requestId: state.exportRequestId, path: expectedPath,
        format: 'srt', text: 'translatedOnly', overwrite: false, utf8Bom: true, speakerLabels: false,
      });
    } catch (error) {
      if (error.uncertain === true) throw unknown('export_outcome_unknown', 'The prepared export admission is not confirmed.', error);
      throw error;
    }
    if (!validId(admitted.jobId) || admitted.jobId === jobId)
      throw unknown('export_outcome_unknown', 'The bridge did not confirm a separate export job.');
    await save({ exportJobId: admitted.jobId });
  }

  const exportJobId = state.exportJobId;
  for (let attempt = 0; attempt < pollLimit; attempt++) {
    const job = await client.getJob(exportJobId, { operation: 'export.subtitles' });
    requireValue(job.jobId === exportJobId && job.operationId === 'export.subtitles', 'The export job identity changed.');
    if (job.status === 'completed') {
      requireValue(!job.error && samePath(job.value?.path, expectedPath) && validRevision(job.value?.sha256),
        'The export receipt does not match the authorized output path and hash.');
      const receipt = { mediaPath, exportJobId, job, expectedCues: document.cues };
      const verified = await verifyExportReceipt(receipt);
      requireValue(samePath(verified?.path, expectedPath) && validRevision(verified.sha256) &&
        verified.sha256.toLowerCase() === job.value.sha256.toLowerCase() && verified.cueCount === totalCount,
      'The published file does not match the verified receipt.');
      return { ...receipt, verified };
    }
    if (job.status === 'failed' || job.status === 'cancelled') {
      throw Object.assign(new Error('Subtitle export ' + job.status + '.'),
        { code: job.error?.code ?? 'export_' + job.status });
    }
    if (!['accepted', 'running', 'waitingForResource', 'cancelling'].includes(job.status))
      throw unknown('export_outcome_unknown', 'The export has not reached a confirmed terminal state.');
    if (attempt + 1 < pollLimit) await delay(pollMs);
  }
  throw unknown('export_outcome_unknown', 'The export is still pending. Retain the checkpoint and inspect the same job.');
}
