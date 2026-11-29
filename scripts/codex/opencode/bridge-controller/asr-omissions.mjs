const statuses = new Set(['disabled', 'unsupported', 'unavailable', 'analyzed', 'partial']);
const validOffset = value => Number.isSafeInteger(value) && value >= 0;
export const omissionsReadTool = 'llplayer_recognition_omissions_read';

function fail(code, message) {
  throw Object.assign(Error(message), { code });
}

export function omissionDetection(summary, enabled) {
  const mode = enabled ? 'full' : 'off';
  const expectedApplied = enabled && ['analyzed', 'partial'].includes(summary?.status);
  if (typeof enabled !== 'boolean' || summary?.enabled !== enabled || !statuses.has(summary.status) ||
      (summary.status === 'disabled') !== !enabled || !validOffset(summary.totalCount) ||
      (!expectedApplied && summary.totalCount !== 0) || summary.applied !== expectedApplied ||
      (summary.mode != null && summary.mode !== mode)) {
    fail('omissions_unconfirmed', 'The recognition host did not confirm the requested omission check.');
  }
  return { ...summary, mode };
}

export async function readOwnedOmissions(call, jobId, enabled, { offset = 0, limit = 32 } = {}) {
  if (typeof enabled !== 'boolean') fail('omissions_unavailable', 'This draft has no saved omission-check mode.');
  if (!validOffset(offset) || !Number.isSafeInteger(limit) || limit < 1 || limit > 32) {
    fail('invalid_arguments', 'Use a nonnegative omission-page offset and a limit from 1 to 32.');
  }
  const reply = await call(omissionsReadTool, { input: { jobId, offset, limit } });
  if (reply?.error) fail(reply.error.code, reply.error.message);
  const value = reply?.value;
  const summary = omissionDetection(value?.omissionDetection, enabled);
  const count = Math.min(limit, summary.totalCount - offset);
  if (typeof value?.jobId !== 'string' || value.jobId.toLowerCase() !== jobId.toLowerCase() || !Array.isArray(value.candidates) ||
      value.candidates.length !== count || value.nextOffset !== (offset + count < summary.totalCount ? offset + count : null) ||
      value.candidates.some(candidate => typeof candidate?.text !== 'string' || !candidate.text.trim() ||
        !validOffset(candidate.startMs) || !validOffset(candidate.endMs) || candidate.endMs <= candidate.startMs ||
        typeof candidate.kind !== 'string' || !candidate.kind)) {
    fail('omissions_unconfirmed', 'The recognition host returned a different or invalid omission page.');
  }
  return { ...value, omissionDetection: summary };
}
