import { languageFindings, maxChars, milliseconds, phraseBounds, reviewRows, sourceFor } from './review.mjs';
import { createHash } from 'node:crypto';

function need(value, message) {
  if (!value) throw new Error(message);
}

// Persist only a contiguous, verified prefix. The ASR text never becomes a subtitle by itself.
export function recordOmissions(file, page, offset, limit) {
  const summary = file.omissionDetection;
  const rows = file.speech ?? [];
  const total = summary?.totalCount;
  need(Number.isSafeInteger(offset) && offset >= 0 && offset <= rows.length, `Read omissions at offset ${rows.length} first.`);
  need(page.jobId?.toLowerCase() === file.draft.jobId.toLowerCase() && page.omissionDetection?.totalCount === total &&
    page.omissionDetection?.status === summary.status && page.omissionDetection.enabled === summary.enabled &&
    Number.isSafeInteger(limit) && limit > 0 && limit <= 32 && Array.isArray(page.candidates) &&
    page.candidates.length === Math.min(limit, total - offset) &&
    page.nextOffset === (offset + page.candidates.length < total ? offset + page.candidates.length : null),
  'The omission page does not match this draft.');
  for (const [i, item] of page.candidates.entries()) {
    const {kind, startMs, endMs, text} = item;
    need(typeof kind === 'string' && kind && Number.isSafeInteger(startMs) && startMs >= 0 &&
      Number.isSafeInteger(endMs) && endMs > startMs && typeof text === 'string' && text.trim(), 'Invalid speech candidate.');
    const hash = createHash('sha256').update(JSON.stringify([kind, startMs, endMs, text])).digest('hex');
    need(!rows[offset+i] || rows[offset+i].hash === hash, 'The omission candidate changed; check the original job.');
    rows[offset+i] = { kind, startMs, endMs, hash, excerpt:text.trim().slice(0,160) };
  }
  if (rows.length) file.speech = rows;
}

// A suffix of an oversized historical cue cannot prove the whole text was read.
export function recordTextPage(review, page) {
  const seen = new Set(review.seenCueIds);
  const previous = seen.size;
  if (page.textOffset !== undefined) {
    const id = page.cues[0].cueId;
    if (seen.has(id) || page.textOffset > (review.textOffsets?.[id] ?? 0)) return false;
    if (page.nextTextOffset !== undefined) {
      review.textOffsets ??= {};
      if ((review.textOffsets[id] ?? 0) >= page.nextTextOffset) return false;
      review.textOffsets[id] = page.nextTextOffset;
      return true;
    }
    if (review.textOffsets) delete review.textOffsets[id];
  }
  for (const cue of page.cues) seen.add(cue.cueId);
  const tracked = review.languageReview;
  const rechecked = new Set(tracked?.readCueIds);
  for (const id of page.recheckedCueIds ?? []) rechecked.add(id);
  if (seen.size === previous && rechecked.size === (tracked?.readCueIds?.length ?? 0)) return false;
  if (tracked) tracked.readCueIds = [...rechecked];
  review.seenCueIds = [...seen];
  return true;
}

export function reviewCursor(review) {
  const seen = new Set(review.seenCueIds);
  const offset = review.cues.findIndex(({cueId}) => !seen.has(cueId));
  if (offset < 0) return null;
  const textOffset = review.textOffsets?.[review.cues[offset].cueId];
  return {offset,...(textOffset && {textOffset})};
}

function longGaps(intervals, proposals, durationMs) {
  for (const row of proposals) intervals.push([row.startMs,row.endMs]);
  if (durationMs) intervals.push([durationMs,durationMs]);
  const gaps = [];
  let last = 0;
  for (const [start,end] of intervals.sort((a,b) => a[0]-b[0])) {
    if (start-last >= 8000) gaps.push([last,start]);
    last = Math.max(last,end);
  }
  return gaps;
}

function speechItems(file, enabled) {
  const summary = file.omissionDetection;
  if (enabled !== true) return [];
  if (!summary?.enabled || !summary.applied || !['analyzed', 'partial'].includes(summary.status))
    return [{ issue:'omissions_unavailable', action:'hold' }];
  const rows = file.speech ?? [];
  if (rows.length !== summary.totalCount)
    return [{issue:'omissions_unread', offset:rows.length, action:'omissions'}];
  const items = [];
  function add(id, kind, start, end, excerpt) {
    // Leave room for context in the 120-second CPU window.
    for (let at=start; at<end; at+=110000) {
      items.push({id:at===start?id:`${id}:${at}`, issue:'speech_check', kind, startMs:at,
        endMs:Math.min(at+110000,end), excerpt, receiptRequired:kind !== 'covered'});
    }
  }
  rows.forEach(({kind,startMs,endMs,excerpt},i)=>add(`asr:${i}`,kind,startMs,endMs,excerpt));
  // Preserve gaps in the source even after a retime or insertion. Merge duplicate windows.
  const original = file.draft.sourceCues.map(c=>[milliseconds(c.start),milliseconds(c.end)]);
  const current = file.review.cues.map(c=>[c.start,c.end]);
  const gaps = [...longGaps(original,rows,file.durationMs), ...longGaps(current,rows,file.durationMs)];
  const merged = [];
  for (const [start,end] of gaps.sort((a,b)=>a[0]-b[0])) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1],end);
    else merged.push([start,end]);
  }
  for (const [start,end] of merged) add(`gap:${start}`,'timelineGap',start,end);
  const retained = new Set(file.review.cues.map(c=>c.cueId));
  for (const [i,cue] of file.draft.sourceCues.entries()) {
    if (retained.has(cue.cueId)) continue;
    const start = milliseconds(cue.start), end = milliseconds(cue.end);
    if (items.some(item=>item.startMs<=start && item.endMs>=end && item.receiptRequired)) continue;
    add(`removed:${i}`,'removedSource',start,end,cue.text.slice(0,160));
  }
  const sourceIds = new Set(file.draft.sourceCues.map(c=>c.cueId));
  const inserted = file.review.cues.filter(c=>!sourceIds.has(c.cueId));
  for (const item of items) {
    const index = file.review.cues.findIndex(c => c.end > item.startMs);
    item.offset = Math.max(0,(index < 0 ? file.review.cues.length : index)-1);
    if (inserted.some(c=>c.start<item.endMs && c.end>item.startMs)) item.receiptRequired = true;
    if (item.receiptRequired) {
      item.sourceQuoteRequired = true;
      item.maxChars = maxChars(item.startMs,item.endMs);
    }
  }
  return items;
}

export function recheckTarget(file, enabled, input) {
  need(input && Object.keys(input).every(k=>['id','cueId','reason','after','retry','prepared'].includes(k)) &&
    (input.id===undefined)!==(input.cueId===undefined) && ['speech','words','term'].includes(input.reason),
  'Recheck requires a reason and exactly one speech_check id or source cueId.');
  if (input.id!==undefined) {
    const item=speechItems(file,enabled).find(x=>x.issue==='speech_check' && x.id===input.id);
    need(item && !file.review.decisions?.some(x=>x.id===item.id),'Use an open speech_check; it may already be resolved.');
    return {scope:'speech_check',key:item.id,startMs:item.startMs,endMs:item.endMs};
  }
  const cue=file.draft.sourceCues.find(x=>x.cueId===input.cueId);
  need(cue && file.review.seenCueIds?.includes(cue.cueId),'Read the original cue before asking for a candidate.');
  return {scope:'cue',key:cue.cueId,startMs:milliseconds(cue.start),endMs:milliseconds(cue.end)};
}

// A bounded verbatim prefix lets the tool check the interval even for long timeline gaps.
function wordQuote(proof) {
  if (proof.wordTiming !== 'words' || proof.role==='speech') return;
  let quote = '';
  for (const {text,join} of proof.words) {
    const next = `${quote}${quote && !join ? ' ' : ''}${text}`;
    if (next.length > 180) break;
    quote = next;
  }
  return quote;
}

export async function probeSpeech(file, enabled, probe, readProbe, purpose) {
  const {id,receiptId,wordOffset=0} = probe ?? {};
  const item = speechItems(file,enabled).find(x=>x.issue==='speech_check' && x.id===id);
  need(item && receiptId && readProbe, 'Probe requires a known speech_check id and receiptId.');
  const {startMs,endMs} = item;
  const proof = await readProbe(file,receiptId,startMs,endMs,purpose,{scope:'speech_check',key:id});
  const wordCount = proof.words.length;
  need(Number.isSafeInteger(wordOffset) && wordOffset>=0 && wordOffset<Math.max(1,wordCount), 'Invalid probe wordOffset.');
  const words = [];
  let bytes = 0;
  for (const word of proof.words.slice(wordOffset,wordOffset+64)) {
    bytes += Buffer.byteLength(JSON.stringify(word))+1;
    if (bytes > 9600) break;
    words.push(word);
  }
  const next = wordOffset + words.length;
  return {revision:file.review.revision,id,receiptId,startMs,endMs,maxChars:maxChars(startMs,endMs),
    ...(proof.engine && {engine:proof.engine,model:proof.model,role:proof.role,device:'cpu',pass:proof.pass}),
    speech:proof.speech,wordTiming:proof.wordTiming,sourceQuote:wordQuote(proof),
    wordCount,wordOffset,words,nextWordOffset:next<wordCount ? next : null};
}

function pending(file, enabled) {
  const { review, draft } = file;
  const source = sourceFor(draft, file.glossary);
  const seen = new Set(review.seenCueIds);
  const issues = languageFindings(review, source);
  const blocked = new Set(issues.map(x => x.cueId));
  const decisions = new Map(review.decisions?.map(x => [x.id,x]));
  const rowAt = reviewRows(review, source, file.accepted, file.glossary);
  const editorial = [];
  let read = 0, long = 0, fast = 0;
  for (const [offset, cue] of review.cues.entries()) {
    if (!seen.has(cue.cueId)) {
      issues.push({ issue: 'unread_text', cueId: cue.cueId, offset,
        ...(review.textOffsets?.[cue.cueId] && { textOffset: review.textOffsets[cue.cueId] }) });
    } else read++;
    const row = rowAt(offset);
    const {sourceText,checks:hints=[],blocks=[]} = row;
    const checks = hints.filter(key =>
      key !== 'readability' && key !== 'verify_insertion' &&
      (key !== 'numbers' || /\d/.test(sourceText)) &&
      (key !== 'shortcut' || /\b(?:alt|shift|ctrl|control|cmd)\b/i.test(sourceText)));
    for (const block of blocks) issues.push({...block,offset,cueId:cue.cueId,start:cue.start,end:cue.end,checks});
    if (!blocks.length && checks.length && !blocked.has(cue.cueId)) {
      const contextual = checks.some(x=>['compression','lost_link','broken_join'].includes(x));
      editorial.push({id:`text:${offset}`,issue:'editorial_check',offset,cueId:cue.cueId,checks,
        ...(row.terms && {terms:row.terms}),
        ...(contextual && {phrase:phraseBounds(review.cues,offset),sourceQuoteRequired:Boolean(sourceText)}),
        ...(checks.includes('verify_on_frame') && {frameSeen:review.frameCueIds?.includes(cue.cueId) ?? false})});
    }
    if (cue.text.length > 84) long++;
    if (cue.text.length * 1000 > 20 * (cue.end - cue.start)) fast++;
  }
  const speech = speechItems(file, enabled);
  let resolved = 0;
  for (const item of [...speech,...editorial]) {
    const decision = decisions.get(item.id);
    if (!decision || ((item.sourceQuoteRequired || decision.receiptId) && !decision.noSpeech && !decision.sourceQuote)) issues.push(item);
    else resolved++;
  }
  return { revision: review.revision, ready: !issues.length, issueCount: issues.length, issues, reviewCursor:reviewCursor(review),
    read, total: review.cues.length, long, fast, detection:file.omissionDetection?.status ?? 'legacy',
    candidates:file.omissionDetection?.totalCount ?? 0, reviewedCandidates:file.speech?.length ?? 0,
    resolved, editorial:editorial.length, speechWindows:speech.filter(x=>x.id).length,
    cpuReceipts:new Set(review.decisions?.map(x=>x.receiptId).filter(Boolean)).size };
}

export function preflight(file, enabled, offset = 0) {
  const result = pending(file, enabled);
  need(Number.isSafeInteger(offset) && offset >= 0 && offset < Math.max(1,result.issueCount),
    'Invalid issue offset. Refresh preflight from offset 0.');
  return { ...result, issues:result.issues.slice(offset,offset + 8),
    nextOffset:offset + 8 < result.issueCount ? offset + 8 : null };
}

function citedCue(review, decision) {
  const cue = review.cues.find(x => x.cueId === decision.cueId);
  const quote = decision.quote?.trim();
  need(cue && review.seenCueIds?.includes(cue.cueId) && quote && quote.length <= 180 &&
    (quote.length >= 4 || cue.text === quote) && cue.text.includes(quote),
  'Supply the cueId and an exact quote from the reviewed subtitle.');
  return cue;
}

export async function resolveItems(file, enabled, decisions, readProbe, purpose, readGpuWitness) {
  need(Array.isArray(decisions) && decisions.length >= 1 && decisions.length <= 8, 'Resolve 1–8 items per call.');
  const items = new Map(pending(file,enabled).issues.filter(row => row.id).map(row => [row.id,row]));
  const accepted = [];
  for (const decision of decisions) {
    const item = items.get(decision.id);
    need(item, 'Unknown, duplicate or already resolved item. Refresh preflight.');
    items.delete(decision.id);
    const { id, startMs, endMs } = item;
    const { cueId, quote, receiptId, noSpeech, reason, reference, sourceQuote } = decision;
    if (item.issue === 'editorial_check') {
      need(item.cueId === cueId && receiptId === undefined && noSpeech === undefined, 'Use the flagged cueId.');
      citedCue(file.review, decision);
      if (item.phrase) {
        const {offset,through}=item.phrase;
        const seen = new Set(file.review.seenCueIds);
        need(file.review.cues.slice(offset,through+1).every(c=>seen.has(c.cueId)),
          `Read the complete phrase at offsets ${offset}–${through} before resolving this item.`);
      }
      if (item.sourceQuoteRequired) {
        const original = sourceFor(file.draft, file.glossary).find(c=>c.cueId===cueId).text.trim().replace(/\s+/g,' ');
        const excerpt = typeof sourceQuote==='string' && sourceQuote.trim().replace(/\s+/g,' ');
        need(excerpt && sourceQuote.length<=180 && (excerpt===original || excerpt.length>=4 && excerpt.includes(' ')) &&
          original.includes(excerpt), 'Supply sourceQuote: exact words from this cue’s sourceText. Explain the link in reason.');
      }
      need(typeof reason === 'string' && reason.trim().length >= 12 && reason.length <= 240 &&
        !accepted.some(x=>x.reason===reason) && !file.review.decisions?.some(x=>x.id!==id && x.reason===reason),
      'Give a specific reason for retaining this cue (12–240 characters).');
      if (item.frameSeen === false)
        need(typeof reference === 'string' && reference.trim().length >= 12 && reference.length <= 180,
          'Check the frame or identify a matching alternative source with a locator.');
      accepted.push({id,cueId,quote,reason,reference,frameSeen:item.frameSeen,...(item.sourceQuoteRequired && {sourceQuote})});
      continue;
    }
    need(reason === undefined && reference === undefined, 'Speech decisions require the reviewed text or a silent window.');
    let proof;
    if (item.receiptRequired || noSpeech || receiptId !== undefined) {
      need(receiptId && readProbe, 'A matching recheck-window receiptId is required.');
      proof = await readProbe(file, receiptId, startMs, endMs, purpose,{scope:'speech_check',key:id});
      need(typeof proof?.speech==='boolean', 'CPU receipt did not establish speech or silence.');
    }
    if (noSpeech === true) {
      need(!cueId && !quote && sourceQuote === undefined && proof?.speech === false && proof.pass !== 3 &&
        proof.wordTiming === 'empty', 'Window contains speech or conflicts with the noSpeech decision.');
      if (file.gpuReceipt) {
        const other=await readGpuWitness(file,purpose,{startMs,endMs,kind:item.kind});
        need(other.speech===false && other.alignment!=='missing','Conflicting or incomplete prepared GPU evidence.');
      }
      for (const row of file.asrChecks ?? []) {
        if (row.draftId!==file.draftId || row.pass!==3 || row.scope!=='speech_check' || row.key!==id ||
          row.startMs!==startMs || row.endMs!==endMs) continue;
        need(row.status!=='pending','Unresolved speech evidence. Check the recording or hold the draft.');
        if (row.status!=='done' || row.alignment==='empty') continue;
        const other=await readProbe(file,row.receiptId,startMs,endMs,purpose,
          {scope:'speech_check',key:id,checkOverlapOnly:true});
        need(other.speech===false,'Conflicting speech evidence. Check the recording or hold the draft.');
      }
    } else {
      const cue = citedCue(file.review,decision);
      need(cue.end > startMs && cue.start < endMs, 'The cited cue must overlap the candidate.');
      need(proof?.speech !== false, 'The CPU window did not confirm speech. Check the audio or hold.');
      if (proof) {
        const expected = wordQuote(proof);
        need(expected, 'No reliable word times for this interval. Check the audio and CPU window or hold.');
        need(proof.words.some(word=>cue.end>word.startMs && cue.start<word.endMs),
          'The cited cue must overlap a selected word, not just the context.');
        need(sourceQuote === expected, `Use review preflight with probe:{id:"${id}",receiptId:"${receiptId}"} at offset 0. Check those words against both neighbors and return the exact sourceQuote.`);
      } else need(sourceQuote === undefined, 'A speech sourceQuote requires its CPU receiptId.');
      // Two ASR passes can disagree on the edges of short words; never expand the actual SRT.
      const drift = proof?.intervals ? 250 : 0;
      for (const [start,end] of proof?.intervals ?? [[startMs,endMs]]) {
        let through = start, covered = 0;
        for (const c of file.review.cues) {
          if (c.start - drift >= end) break;
          covered += Math.max(0,Math.min(c.end + drift,end) - Math.max(c.start - drift,through));
          through = Math.max(through,c.end + drift);
        }
        need(covered * 2 >= end - start, `Insufficient subtitle coverage at ${start}–${end} ms. Check timing and missing speech.`);
      }
    }
    accepted.push({ id, cueId, quote, receiptId, noSpeech, sha256:proof?.sha256, ...(sourceQuote && {sourceQuote}),
      ...(proof?.engine && {engine:proof.engine,pass:proof.pass,receiptSha256:proof.receiptSha256}) });
  }
  const previous = (file.review.decisions ?? []).filter(old=>!accepted.some(x=>x.id===old.id));
  file.review.decisions = [...previous, ...accepted];
}

export function requireQuality(file, enabled) {
  const report = preflight(file, enabled);
  if (!report.ready) throw Object.assign(Error('Выпуск отложен. Открой llplayer-subtitle-review/references/preflight.md. Вызови llplayer_bridge_review с offset:0, preflight:true и текущей expectedRevision.'), {
    code: 'subtitle_quality_review_required', details: report,
  });
  return report;
}
