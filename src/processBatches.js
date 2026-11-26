const BATCH_SIZE = 100;
const TABLE_PREVIEW_LIMIT = 300;

export { BATCH_SIZE, TABLE_PREVIEW_LIMIT };

export function emptyLists() {
  return {
    success: [],
    redirect: [],
    error: [],
    not_found: [],
    nad: [],
    valid: [],
    invalid: [],
    unreachable: [],
  };
}

export function emptySummary() {
  return {
    total: 0,
    success: 0,
    redirect: 0,
    error: 0,
    not_found: 0,
    nad: 0,
    valid: 0,
    invalid: 0,
    unreachable: 0,
  };
}

export function applyBatchToLists(lists, batchResults) {
  for (const row of batchResults) {
    if (lists[row.status]) lists[row.status].push(row.domain);
  }
  return lists;
}

export function applyBatchToSummary(summary, batchResults) {
  const next = { ...summary };
  next.total += batchResults.length;
  for (const row of batchResults) {
    if (next[row.status] != null) next[row.status] += 1;
  }
  return next;
}

export function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "…";
  if (seconds < 60) return `~${Math.ceil(seconds)}s`;
  if (seconds < 3600) return `~${Math.ceil(seconds / 60)} min`;
  const h = Math.floor(seconds / 3600);
  const m = Math.ceil((seconds % 3600) / 60);
  return `~${h}h ${m}m`;
}

/**
 * Process domains in HTTP batches of BATCH_SIZE.
 * Mutates runningSummary / runningLists in place for speed.
 *
 * @param {number} startOffset - skip this many domains at the start (mid-part resume)
 * @param {Function} onBatchComplete - async ({ batchIndex, domainsDoneInSlice, ... }) after each batch
 */
export async function processDomainsInBatches({
  domains,
  runningSummary,
  runningLists,
  cancelRef,
  onProgress,
  onBatchComplete,
  startedAt = Date.now(),
  overallTotal = null,
  overallDoneBase = 0,
  startOffset = 0,
  labelPrefix = "Batch",
}) {
  const slice = startOffset > 0 ? domains.slice(startOffset) : domains;
  const totalDomains = slice.length;
  const totalBatches = Math.ceil(totalDomains / BATCH_SIZE) || 1;
  let preview = [];
  const grandTotal = overallTotal ?? domains.length;
  let domainsDoneInSlice = startOffset;

  for (let batchIndex = 0; batchIndex < totalBatches; batchIndex++) {
    if (cancelRef?.current) {
      const err = new Error("Stopped by user. Progress saved — you can resume later.");
      err.code = "STOPPED";
      throw err;
    }

    const start = batchIndex * BATCH_SIZE;
    const batch = slice.slice(start, start + BATCH_SIZE);
    const doneBefore = overallDoneBase + runningSummary.total;
    const elapsedSec = (Date.now() - startedAt) / 1000;
    const rate = doneBefore > overallDoneBase ? (doneBefore - overallDoneBase) / elapsedSec : 0;
    const overallRate = doneBefore > 0 && elapsedSec > 0 ? doneBefore / elapsedSec : rate;
    const remaining = grandTotal - doneBefore;
    const eta = overallRate > 0 ? formatEta(remaining / overallRate) : "…";

    onProgress?.({
      phase: "batches",
      current: batchIndex + 1,
      total: totalBatches,
      percent: Math.round((doneBefore / grandTotal) * 100),
      label: `${labelPrefix}: batch ${batchIndex + 1}/${totalBatches} (${batch.length} domains)…`,
      doneDomains: doneBefore,
      totalDomains: grandTotal,
      eta,
      preview,
    });

    let batchRes;
    try {
      batchRes = await fetch("/api/validate-chunk", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          domains: batch,
          chunkIndex: batchIndex,
          totalChunks: totalBatches,
        }),
      });
    } catch {
      throw new Error(
        `Network error on batch ${batchIndex + 1}. Is the server still running? (npm run dev)`
      );
    }

    const batchData = await batchRes.json();
    if (!batchRes.ok) {
      throw new Error(
        batchData.error || `Batch ${batchIndex + 1} of ${totalBatches} failed`
      );
    }

    const rows = batchData.results || [];
    Object.assign(runningSummary, applyBatchToSummary(runningSummary, rows));
    applyBatchToLists(runningLists, rows);
    preview = [...preview, ...rows].slice(-TABLE_PREVIEW_LIMIT);
    domainsDoneInSlice += batch.length;

    const doneAfter = overallDoneBase + runningSummary.total;
    const elapsed2 = (Date.now() - startedAt) / 1000;
    const rate2 = doneAfter > 0 && elapsed2 > 0 ? doneAfter / elapsed2 : 0;
    const eta2 =
      rate2 > 0 ? formatEta((grandTotal - doneAfter) / rate2) : "…";

    const progressPayload = {
      phase: "batches",
      current: batchIndex + 1,
      total: totalBatches,
      percent: Math.round((doneAfter / grandTotal) * 100),
      label: `${labelPrefix}: finished batch ${batchIndex + 1}/${totalBatches}`,
      doneDomains: doneAfter,
      totalDomains: grandTotal,
      eta: eta2,
      preview,
      summary: { ...runningSummary },
      lists: { ...runningLists },
      domainsDoneInSlice,
      autoSaved: false,
    };

    onProgress?.(progressPayload);

    if (onBatchComplete) {
      await onBatchComplete({
        batchIndex,
        domainsDoneInSlice,
        summary: runningSummary,
        lists: runningLists,
      });
      progressPayload.autoSaved = true;
      onProgress?.({
        ...progressPayload,
        label: `${progressPayload.label} · auto-saved`,
      });
    }
  }

  return {
    preview,
    summary: runningSummary,
    lists: runningLists,
    domainsDoneInSlice,
  };
}
