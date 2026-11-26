const DB_NAME = "domain-validity-jobs";
const DB_VERSION = 2;
const STORE = "jobs";
const PROGRESS_STORE = "job_progress";
const POINTER_KEY = "domain-validity-job-pointers";

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(PROGRESS_STORE)) {
        db.createObjectStore(PROGRESS_STORE, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("IndexedDB open failed"));
  });
}

function fileJobId(file) {
  return `${file.name}::${file.size}::${file.lastModified}`;
}

export function fileNameFromJobId(id) {
  if (!id) return "unknown";
  const s = String(id);
  const idx = s.indexOf("::");
  return idx === -1 ? s : s.slice(0, idx);
}

function progressPayload(jobOrProgress) {
  return {
    id: jobOrProgress.id,
    fileName: jobOrProgress.fileName || fileNameFromJobId(jobOrProgress.id),
    partSize: jobOrProgress.partSize,
    totalParts: jobOrProgress.totalParts,
    totalDomains: jobOrProgress.totalDomains,
    nextPartIndex: jobOrProgress.nextPartIndex,
    batchOffsetWithinPart: jobOrProgress.batchOffsetWithinPart || 0,
    partStatuses: jobOrProgress.partStatuses,
    summary: jobOrProgress.summary,
    // Keep lists when present — used for result export; may be large
    domainLists: jobOrProgress.domainLists,
    updatedAt: Date.now(),
    autoSaved: Boolean(jobOrProgress.autoSaved),
  };
}

function mergeJob(base, progress) {
  if (!base && !progress) return null;
  if (!base && progress) {
    return {
      id: progress.id,
      fileName: progress.fileName || fileNameFromJobId(progress.id),
      partSize: progress.partSize,
      totalParts: progress.totalParts,
      totalDomains: progress.totalDomains,
      nextPartIndex: progress.nextPartIndex ?? 0,
      batchOffsetWithinPart: progress.batchOffsetWithinPart ?? 0,
      partStatuses: progress.partStatuses,
      summary: progress.summary,
      domainLists: progress.domainLists,
      domains: [],
      needsFile: true,
      updatedAt: progress.updatedAt,
      autoSaved: progress.autoSaved,
    };
  }
  if (!progress) return base;
  return {
    ...base,
    fileName: progress.fileName || base.fileName,
    partSize: progress.partSize ?? base.partSize,
    totalParts: progress.totalParts ?? base.totalParts,
    totalDomains: progress.totalDomains ?? base.totalDomains,
    nextPartIndex: progress.nextPartIndex ?? base.nextPartIndex,
    batchOffsetWithinPart:
      progress.batchOffsetWithinPart ?? base.batchOffsetWithinPart ?? 0,
    partStatuses: progress.partStatuses || base.partStatuses,
    summary: progress.summary || base.summary,
    domainLists: progress.domainLists || base.domainLists,
    updatedAt: progress.updatedAt || base.updatedAt,
    autoSaved: progress.autoSaved,
    needsFile: !Array.isArray(base.domains) || base.domains.length === 0,
  };
}

export function isJobIncomplete(job) {
  if (!job) return false;
  const totalParts = Number(job.totalParts) || 0;
  const next = Number(job.nextPartIndex) || 0;
  if (totalParts > 0) return next < totalParts;
  // Progress-only / partial metadata — treat as resumable
  return (
    Number(job.totalDomains) > 0 ||
    Number(job.summary?.total) > 0 ||
    Number(job.batchOffsetWithinPart) > 0
  );
}

/** Domains left using pointer math when the full list is not in memory. */
export function estimateRemainingCount(job) {
  const domains = Array.isArray(job?.domains) ? job.domains : [];
  const partSize = Number(job?.partSize) || 0;
  const nextPart = Number(job?.nextPartIndex) || 0;
  const batchOffset = Number(job?.batchOffsetWithinPart) || 0;
  const total = Number(job?.totalDomains) || domains.length || 0;

  if (domains.length > 0) {
    const start = Math.min(
      Math.max(0, nextPart * partSize + batchOffset),
      domains.length
    );
    return domains.length - start;
  }

  if (total > 0 && partSize > 0) {
    return Math.max(0, total - (nextPart * partSize + batchOffset));
  }

  const checked = Number(job?.summary?.total) || 0;
  if (total > 0) return Math.max(0, total - checked);
  return 0;
}

function readPointers() {
  try {
    const raw = localStorage.getItem(POINTER_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writePointers(map) {
  try {
    localStorage.setItem(POINTER_KEY, JSON.stringify(map));
  } catch {
    /* quota / private mode */
  }
}

/** Tiny backup so ADT progress survives IndexedDB domain eviction. */
export function saveJobPointer(job) {
  if (!job?.id) return;
  if (!isJobIncomplete(job)) {
    clearJobPointer(job.id);
    return;
  }
  const map = readPointers();
  map[job.id] = {
    id: job.id,
    fileName: job.fileName || fileNameFromJobId(job.id),
    partSize: job.partSize,
    totalParts: job.totalParts,
    totalDomains: job.totalDomains,
    nextPartIndex: job.nextPartIndex,
    batchOffsetWithinPart: job.batchOffsetWithinPart || 0,
    summaryTotal: job.summary?.total || 0,
    updatedAt: Date.now(),
  };
  writePointers(map);
}

export function clearJobPointer(id) {
  if (!id) return;
  const map = readPointers();
  if (map[id]) {
    delete map[id];
    writePointers(map);
  }
}

export function listJobPointers() {
  return Object.values(readPointers());
}

export async function saveJob(job) {
  const progress = progressPayload({
    ...job,
    autoSaved: Boolean(job.autoSaved),
  });
  // Always keep lightweight progress + localStorage pointer first (large ADT-safe)
  saveJobPointer(job);
  try {
    await saveJobProgress(progress);
  } catch {
    /* continue — try full write below */
  }

  const db = await openDb();
  return new Promise((resolve) => {
    try {
      const tx = db.transaction([STORE, PROGRESS_STORE], "readwrite");
      tx.objectStore(STORE).put({
        ...job,
        updatedAt: Date.now(),
      });
      tx.objectStore(PROGRESS_STORE).put(progress);
      tx.oncomplete = () => resolve(job);
      tx.onerror = () => {
        // Domains blob too large for IndexedDB — progress/pointer already saved
        resolve(job);
      };
    } catch {
      resolve(job);
    }
  });
}

/** Fast autosave: updates progress only (domains stay in main job record). */
export async function saveJobProgress(progress) {
  const db = await openDb();
  const payload = progressPayload({ ...progress, autoSaved: true });
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PROGRESS_STORE, "readwrite");
    tx.objectStore(PROGRESS_STORE).put(payload);
    tx.oncomplete = () => {
      saveJobPointer(payload);
      resolve(payload);
    };
    tx.onerror = () =>
      reject(tx.error || new Error("Failed to autosave progress"));
  });
}

/** Best-effort sync-ish write for tab close / sleep. */
export function saveJobProgressBestEffort(progress) {
  try {
    saveJobPointer(progress);
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(PROGRESS_STORE)) {
        db.createObjectStore(PROGRESS_STORE, { keyPath: "id" });
      }
    };
    req.onsuccess = () => {
      try {
        const db = req.result;
        const tx = db.transaction(PROGRESS_STORE, "readwrite");
        tx.objectStore(PROGRESS_STORE).put(
          progressPayload({ ...progress, autoSaved: true })
        );
      } catch {
        /* ignore */
      }
    };
  } catch {
    /* ignore */
  }
}

export async function getJob(id) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE, PROGRESS_STORE], "readonly");
    const baseReq = tx.objectStore(STORE).get(id);
    const progReq = tx.objectStore(PROGRESS_STORE).get(id);
    let base = null;
    let progress = null;
    baseReq.onsuccess = () => {
      base = baseReq.result || null;
    };
    progReq.onsuccess = () => {
      progress = progReq.result || null;
    };
    tx.oncomplete = () => {
      let job = mergeJob(base, progress);
      if (!job) {
        const ptr = readPointers()[id];
        if (ptr) {
          job = {
            ...ptr,
            domains: [],
            needsFile: true,
            summary: { total: ptr.summaryTotal || 0 },
          };
        }
      } else if (!Array.isArray(job.domains) || job.domains.length === 0) {
        job.needsFile = true;
      }
      resolve(job);
    };
    tx.onerror = () => reject(tx.error || new Error("Failed to load job"));
  });
}

export async function getJobForFile(file) {
  return getJob(fileJobId(file));
}

function nameMatches(a, b) {
  return String(a || "").toLowerCase() === String(b || "").toLowerCase();
}

/** Exact id first, then any incomplete job with the same file name (re-download safe). */
export async function findResumableJobForFile(file) {
  if (!file) return null;
  const exact = await getJobForFile(file);
  if (exact && isJobIncomplete(exact)) return exact;

  const jobs = await listJobs();
  const name = file.name;
  const match = (jobs || []).find(
    (j) => j && nameMatches(j.fileName, name) && isJobIncomplete(j)
  );
  if (match) return match;

  // localStorage pointer fallback (e.g. blackbook-ADT after IndexedDB eviction)
  const ptr = listJobPointers().find(
    (p) => nameMatches(p.fileName, name) && isJobIncomplete(p)
  );
  if (!ptr) return null;
  return {
    ...ptr,
    domains: [],
    needsFile: true,
    summary: { total: ptr.summaryTotal || 0 },
  };
}

export async function deleteJob(id) {
  clearJobPointer(id);
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE, PROGRESS_STORE], "readwrite");
    tx.objectStore(STORE).delete(id);
    tx.objectStore(PROGRESS_STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("Failed to delete job"));
  });
}

export async function listJobs() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE, PROGRESS_STORE], "readonly");
    const baseReq = tx.objectStore(STORE).getAll();
    const progReq = tx.objectStore(PROGRESS_STORE).getAll();
    let bases = [];
    let progresses = [];
    baseReq.onsuccess = () => {
      bases = baseReq.result || [];
    };
    progReq.onsuccess = () => {
      progresses = progReq.result || [];
    };
    tx.oncomplete = () => {
      const progMap = new Map(progresses.map((p) => [p.id, p]));
      const seen = new Set();
      const out = [];

      for (const b of bases) {
        seen.add(b.id);
        out.push(mergeJob(b, progMap.get(b.id)));
      }
      for (const p of progresses) {
        if (seen.has(p.id)) continue;
        out.push(mergeJob(null, p));
      }

      // Merge localStorage pointers that IndexedDB no longer has
      const ptrs = listJobPointers();
      for (const ptr of ptrs) {
        if (seen.has(ptr.id) || out.some((j) => j.id === ptr.id)) continue;
        out.push({
          ...ptr,
          domains: [],
          needsFile: true,
          summary: { total: ptr.summaryTotal || 0 },
        });
      }

      resolve(out);
    };
    tx.onerror = () => reject(tx.error || new Error("Failed to list jobs"));
  });
}

/**
 * Deep read of IndexedDB + localStorage for recovery (e.g. blackbook-ADT).
 * nameHint: substring like "ADT" (case-insensitive). Empty = all jobs.
 */
export async function inspectBrowserSaves(nameHint = "") {
  const hint = String(nameHint || "").trim().toLowerCase();
  const db = await openDb();
  const raw = await new Promise((resolve, reject) => {
    const tx = db.transaction([STORE, PROGRESS_STORE], "readonly");
    const baseReq = tx.objectStore(STORE).getAll();
    const progReq = tx.objectStore(PROGRESS_STORE).getAll();
    let bases = [];
    let progresses = [];
    baseReq.onsuccess = () => {
      bases = baseReq.result || [];
    };
    progReq.onsuccess = () => {
      progresses = progReq.result || [];
    };
    tx.oncomplete = () => resolve({ bases, progresses });
    tx.onerror = () =>
      reject(tx.error || new Error("Failed to inspect browser saves"));
  });

  const pointers = listJobPointers();
  const matchesHint = (name, id) => {
    if (!hint) return true;
    const n = String(name || "").toLowerCase();
    const i = String(id || "").toLowerCase();
    return n.includes(hint) || i.includes(hint);
  };

  const byId = new Map();

  for (const b of raw.bases) {
    if (!matchesHint(b.fileName, b.id)) continue;
    byId.set(b.id, {
      id: b.id,
      fileName: b.fileName || fileNameFromJobId(b.id),
      source: ["jobs"],
      partSize: b.partSize,
      totalParts: b.totalParts,
      totalDomains: b.totalDomains,
      nextPartIndex: b.nextPartIndex,
      batchOffsetWithinPart: b.batchOffsetWithinPart || 0,
      summaryTotal: b.summary?.total || 0,
      domainsCount: Array.isArray(b.domains) ? b.domains.length : 0,
      hasDomains: Array.isArray(b.domains) && b.domains.length > 0,
      domains: Array.isArray(b.domains) ? b.domains : [],
      domainLists: b.domainLists || null,
      updatedAt: b.updatedAt || 0,
    });
  }

  for (const p of raw.progresses) {
    if (!matchesHint(p.fileName, p.id)) continue;
    const existing = byId.get(p.id);
    if (existing) {
      existing.source.push("job_progress");
      existing.nextPartIndex = p.nextPartIndex ?? existing.nextPartIndex;
      existing.batchOffsetWithinPart =
        p.batchOffsetWithinPart ?? existing.batchOffsetWithinPart;
      existing.summaryTotal = p.summary?.total ?? existing.summaryTotal;
      existing.partSize = p.partSize ?? existing.partSize;
      existing.totalParts = p.totalParts ?? existing.totalParts;
      existing.totalDomains = p.totalDomains ?? existing.totalDomains;
      existing.fileName = p.fileName || existing.fileName;
      existing.updatedAt = Math.max(existing.updatedAt || 0, p.updatedAt || 0);
      if (!existing.domainLists && p.domainLists) {
        existing.domainLists = p.domainLists;
      }
    } else {
      byId.set(p.id, {
        id: p.id,
        fileName: p.fileName || fileNameFromJobId(p.id),
        source: ["job_progress"],
        partSize: p.partSize,
        totalParts: p.totalParts,
        totalDomains: p.totalDomains,
        nextPartIndex: p.nextPartIndex,
        batchOffsetWithinPart: p.batchOffsetWithinPart || 0,
        summaryTotal: p.summary?.total || 0,
        domainsCount: 0,
        hasDomains: false,
        domains: [],
        domainLists: p.domainLists || null,
        updatedAt: p.updatedAt || 0,
      });
    }
  }

  for (const ptr of pointers) {
    if (!matchesHint(ptr.fileName, ptr.id)) continue;
    const existing = byId.get(ptr.id);
    if (existing) {
      existing.source.push("localStorage");
      existing.nextPartIndex = ptr.nextPartIndex ?? existing.nextPartIndex;
      existing.batchOffsetWithinPart =
        ptr.batchOffsetWithinPart ?? existing.batchOffsetWithinPart;
      existing.summaryTotal = ptr.summaryTotal ?? existing.summaryTotal;
      existing.partSize = ptr.partSize ?? existing.partSize;
      existing.totalParts = ptr.totalParts ?? existing.totalParts;
      existing.totalDomains = ptr.totalDomains ?? existing.totalDomains;
      existing.updatedAt = Math.max(existing.updatedAt || 0, ptr.updatedAt || 0);
    } else {
      byId.set(ptr.id, {
        id: ptr.id,
        fileName: ptr.fileName || fileNameFromJobId(ptr.id),
        source: ["localStorage"],
        partSize: ptr.partSize,
        totalParts: ptr.totalParts,
        totalDomains: ptr.totalDomains,
        nextPartIndex: ptr.nextPartIndex,
        batchOffsetWithinPart: ptr.batchOffsetWithinPart || 0,
        summaryTotal: ptr.summaryTotal || 0,
        domainsCount: 0,
        hasDomains: false,
        domains: [],
        domainLists: null,
        updatedAt: ptr.updatedAt || 0,
      });
    }
  }

  const entries = Array.from(byId.values())
    .map((e) => {
      const remaining = estimateRemainingCount({
        domains: e.domains,
        partSize: e.partSize,
        totalParts: e.totalParts,
        totalDomains: e.totalDomains,
        nextPartIndex: e.nextPartIndex,
        batchOffsetWithinPart: e.batchOffsetWithinPart,
        summary: { total: e.summaryTotal },
      });
      return { ...e, remainingEstimate: remaining };
    })
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  return {
    hint: nameHint || null,
    count: entries.length,
    entries,
    rawCounts: {
      jobs: raw.bases.length,
      progress: raw.progresses.length,
      pointers: pointers.length,
    },
  };
}

export function buildJobId(file) {
  return fileJobId(file);
}

export function splitDomains(domains, partSize) {
  const parts = [];
  for (let i = 0; i < domains.length; i += partSize) {
    parts.push(domains.slice(i, i + partSize));
  }
  return parts;
}

export async function requestPersistentStorage() {
  try {
    if (navigator.storage?.persist) {
      return await navigator.storage.persist();
    }
  } catch {
    /* ignore */
  }
  return false;
}
