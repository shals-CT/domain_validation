import { useEffect, useMemo, useRef, useState } from "react";
import { extractDomains, readFileAsText } from "./extractDomains.js";
import {
  buildJobId,
  deleteJob,
  estimateRemainingCount,
  findResumableJobForFile,
  getJob,
  inspectBrowserSaves,
  isJobIncomplete,
  listJobs,
  requestPersistentStorage,
  saveJob,
  saveJobProgress,
  saveJobProgressBestEffort,
  splitDomains,
} from "./jobStore.js";
import {
  BATCH_SIZE,
  TABLE_PREVIEW_LIMIT,
  emptyLists,
  emptySummary,
  processDomainsInBatches,
} from "./processBatches.js";

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_DOMAINS = 2000000;
const PART_SIZES = [10000, 25000, 50000, 100000];

const FILTERS = [
  { id: "all", label: "All" },
  { id: "success", label: "Success (HTTP 200)" },
  { id: "redirect", label: "Redirect (HTTP 301/302)" },
  { id: "error", label: "Error (HTTP 400/404)" },
  { id: "nad", label: "NAD (HTTP 502/503)" },
  { id: "valid", label: "Valid (other HTTP)" },
  { id: "invalid", label: "Invalid" },
  { id: "unreachable", label: "Unreachable" },
];

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function statusLabel(status) {
  if (status === "success") return "Success";
  if (status === "redirect") return "Redirect";
  if (status === "error") return "Error";
  if (status === "not_found") return "Not found";
  if (status === "nad") return "NAD";
  if (status === "valid") return "Valid";
  if (status === "invalid") return "Invalid";
  return "Unreachable";
}

function downloadDomainStrings(domains, filterId) {
  const list = domains.filter(Boolean);
  // Avoid ["domain", ...hugeList] — spread blows the call stack on large exports
  const content = list.length ? `domain\n${list.join("\n")}\n` : "domain\n";
  const blob = new Blob([content], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `domains-${filterId || "all"}-${Date.now()}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

function timestampForFilename(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

function sanitizeFilenameBase(name) {
  const cleaned = String(name || "")
    .trim()
    .replace(/\.txt$/i, "")
    .replace(/[^\w\-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned || "merged-domains";
}

function downloadMergedTxt(domains, filenameBase) {
  const unique = new Set();
  for (const d of domains) {
    const t = String(d).trim();
    if (t) unique.add(t);
  }
  const list = Array.from(unique);
  const content = list.join("\n") + (list.length ? "\n" : "");
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${sanitizeFilenameBase(filenameBase)}-${timestampForFilename()}.txt`;
  a.click();
  URL.revokeObjectURL(url);
  return { count: list.length, filename: a.download };
}

/** Domains not yet checked in a Split & Queue job (sequential progress). */
function remainingDomainsFromJob(job) {
  const domains = Array.isArray(job?.domains) ? job.domains : [];
  const partSize = Number(job?.partSize) || 0;
  const nextPart = Number(job?.nextPartIndex) || 0;
  const batchOffset = Number(job?.batchOffsetWithinPart) || 0;
  const start = Math.min(
    Math.max(0, nextPart * partSize + batchOffset),
    domains.length
  );
  return domains.slice(start).filter(Boolean);
}

function remainingCountForJob(job) {
  return estimateRemainingCount(job);
}

function downloadRemainingTxt(job) {
  const remaining = remainingDomainsFromJob(job);
  if (!remaining.length) {
    throw new Error("No remaining domains to export for this queue.");
  }
  const base = `${sanitizeFilenameBase(job.fileName || "domains")}-remaining`;
  return downloadMergedTxt(remaining, base);
}

async function collectDomainsFromFiles(fileList) {
  const files = [...fileList];
  if (!files.length) {
    return [];
  }

  // Use a Set + loop — merged.push(...hugeArray) overflows the call stack
  const unique = new Set();
  for (const file of files) {
    const name = file.name.toLowerCase();
    if (
      !name.endsWith(".txt") &&
      !name.endsWith(".text") &&
      !name.endsWith(".csv")
    ) {
      throw new Error(`Unsupported file: ${file.name}. Use .txt or .csv only.`);
    }
    const content = await readFileAsText(file);
    const type = name.endsWith(".csv") ? "csv" : "txt";
    const domains = extractDomains(content, type);
    for (const d of domains) unique.add(d);
  }

  return Array.from(unique);
}

async function ensureApiUp() {
  try {
    const health = await fetch("/api/health");
    if (!health.ok) throw new Error("API not healthy");
  } catch {
    throw new Error(
      "Server is not running. Open a terminal in this project and run: npm run dev"
    );
  }
}

async function extractDomainsFromFile(file, onLabel) {
  const name = file.name.toLowerCase();
  const isZip = name.endsWith(".zip");

  if (isZip) {
    onLabel?.("Uploading ZIP and extracting domains…");
    const form = new FormData();
    form.append("file", file);
    const extractRes = await fetch(`/api/extract-file?chunkSize=${BATCH_SIZE}`, {
      method: "POST",
      body: form,
    });
    if (!extractRes.ok) {
      let msg = "Could not read domains from ZIP";
      try {
        msg = (await extractRes.json()).error || msg;
      } catch {
        /* ignore */
      }
      throw new Error(msg);
    }
    const extracted = await extractRes.json();
    return {
      domains: extracted.domains || [],
      fileName: extracted.fileName || file.name,
      sourceFiles: extracted.sourceFiles || [],
    };
  }

  onLabel?.("Reading file in browser…");
  const content = await readFileAsText(file);
  const type = name.endsWith(".csv") ? "csv" : "txt";
  return {
    domains: extractDomains(content, type),
    fileName: file.name,
    sourceFiles: [],
  };
}

export default function App() {
  const [mode, setMode] = useState("single");
  const [runMode, setRunMode] = useState("split"); // "normal" | "split"
  const [partSize, setPartSize] = useState(50000);
  const [domain, setDomain] = useState("");
  const [file, setFile] = useState(null);
  const [fileDomainCount, setFileDomainCount] = useState(null);
  const [fileCountLoading, setFileCountLoading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [summary, setSummary] = useState(null);
  const [results, setResults] = useState([]);
  const [domainLists, setDomainLists] = useState(emptyLists);
  const [filter, setFilter] = useState("all");
  const [meta, setMeta] = useState("");
  const [chunkInfo, setChunkInfo] = useState(null);
  const [queue, setQueue] = useState(null); // { parts, nextPartIndex, totalParts, ... }
  const [savedJob, setSavedJob] = useState(null);
  const [savedJobs, setSavedJobs] = useState([]); // all resumable jobs in browser
  const [autoSaveNote, setAutoSaveNote] = useState("");
  const [mergeNote, setMergeNote] = useState("");
  const [mergeOpen, setMergeOpen] = useState(false);
  const [mergeFiles, setMergeFiles] = useState([]); // { name, size, file }
  const [mergeFileName, setMergeFileName] = useState("merged-domains");
  const [mergeSaving, setMergeSaving] = useState(false);
  const [storageUploadNote, setStorageUploadNote] = useState("");
  const [storageUploading, setStorageUploading] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadFiles, setUploadFiles] = useState([]);
  const [uploadPath, setUploadPath] = useState("");
  const [uploadHost, setUploadHost] = useState("");
  const [uploadListing, setUploadListing] = useState(false);
  const [uploadLastName, setUploadLastName] = useState("");
  const [uploadLastFullPath, setUploadLastFullPath] = useState("");
  const [downloadOpen, setDownloadOpen] = useState(false);
  const [downloadFiles, setDownloadFiles] = useState([]);
  const [downloadPath, setDownloadPath] = useState("");
  const [downloadHost, setDownloadHost] = useState("");
  const [downloadLoading, setDownloadLoading] = useState(false);
  const [downloadBusyName, setDownloadBusyName] = useState("");
  const [downloadBusyPath, setDownloadBusyPath] = useState("");
  const [downloadDoneNames, setDownloadDoneNames] = useState([]);
  const [downloadNote, setDownloadNote] = useState("");
  const [downloadDeletingAll, setDownloadDeletingAll] = useState(false);
  const fileInputRef = useRef(null);
  const mergeInputRef = useRef(null);
  const storageUploadInputRef = useRef(null);
  const cancelRef = useRef(false);
  const jobRef = useRef(null);
  const runningRef = useRef(false);

  async function refreshParsedListing() {
    setUploadListing(true);
    try {
      const res = await fetch("/api/storage/list-parsed");
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not list parsed folder");
      setUploadHost(data.host || "");
      setUploadPath(data.path || "");
      setUploadFiles(data.files || []);
      return data;
    } finally {
      setUploadListing(false);
    }
  }

  async function openStorageUploadPanel() {
    setUploadOpen(true);
    setStorageUploadNote("");
    setError("");
    try {
      const data = await refreshParsedListing();
      if (!(data.files || []).length) {
        setStorageUploadNote("No files uploaded to this folder yet.");
      }
    } catch (err) {
      setUploadFiles([]);
      setUploadHost("");
      setUploadPath("");
      setError(err.message || "Could not list parsed folder");
    }
  }

  async function uploadToStorageBox(pickedFile) {
    if (!pickedFile) return;
    setUploadOpen(true);
    setStorageUploading(true);
    setStorageUploadNote("");
    setError("");
    try {
      const body = new FormData();
      body.append("file", pickedFile);
      const res = await fetch("/api/storage/upload", {
        method: "POST",
        body,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Upload to storage box failed");
      const fileName = data.fileName || pickedFile.name;
      const remotePath =
        data.remotePath ||
        (data.uploadDir
          ? `${String(data.uploadDir).replace(/\/$/, "")}/${fileName}`
          : fileName);
      const fullLocation = data.host ? `${data.host}:${remotePath}` : remotePath;
      setUploadLastName(fileName);
      setUploadLastFullPath(fullLocation);
      if (data.host) setUploadHost(data.host);
      if (data.uploadDir) setUploadPath(data.uploadDir);
      setStorageUploadNote(
        `Uploaded ${fileName} (${formatBytes(data.size || pickedFile.size)})`
      );
      await refreshParsedListing();
    } catch (err) {
      setError(err.message || "Upload to storage box failed");
      setStorageUploadNote("");
      setUploadLastFullPath("");
    } finally {
      setStorageUploading(false);
    }
  }

  async function openStorageDownloadPanel() {
    setDownloadOpen(true);
    setDownloadLoading(true);
    setDownloadNote("");
    setError("");
    try {
      const res = await fetch("/api/storage/list");
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not list storage-box files");
      setDownloadHost(data.host || "");
      setDownloadPath(data.path || "");
      setDownloadFiles(data.files || []);
      if (!(data.files || []).length) {
        setDownloadNote("No files found in this folder on the storage box.");
      }
    } catch (err) {
      setDownloadFiles([]);
      setDownloadHost("");
      setDownloadPath("");
      setError(err.message || "Could not list storage-box files");
    } finally {
      setDownloadLoading(false);
    }
  }

  async function deleteAllRawStorageFiles() {
    const count = downloadFiles.length;
    if (!count) {
      setDownloadNote("No remote files to delete.");
      return;
    }
    const ok = window.confirm(
      `Delete ALL ${count} file(s) from ${downloadHost || "storage box"}:${downloadPath || "/datasets/3rdparty/domains/blackbook/raw"}?\n\nThis cannot be undone.`
    );
    if (!ok) return;

    setDownloadDeletingAll(true);
    setError("");
    setDownloadNote("Deleting all files from raw/…");
    try {
      const res = await fetch("/api/storage/delete-all-raw", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not delete raw files");
      setDownloadFiles([]);
      setDownloadDoneNames([]);
      const failed = data.failed?.length || 0;
      setDownloadNote(
        failed
          ? `Deleted ${data.deletedCount || 0} file(s); ${failed} failed.`
          : `Deleted all ${data.deletedCount || 0} file(s) from ${data.path || "raw/"}.`
      );
      if (failed) {
        await openStorageDownloadPanel();
      }
    } catch (err) {
      setError(err.message || "Could not delete raw files");
      setDownloadNote("");
    } finally {
      setDownloadDeletingAll(false);
    }
  }

  async function downloadFromStorageBox(fileName, fullPath = "") {
    const remotePath =
      fullPath ||
      (downloadPath ? `${downloadPath.replace(/\/$/, "")}/${fileName}` : fileName);
    setDownloadBusyName(fileName);
    setDownloadBusyPath(remotePath);
    setError("");
    setDownloadNote(`Downloading ${remotePath}…`);
    try {
      const res = await fetch(
        `/api/storage/download?name=${encodeURIComponent(fileName)}`
      );
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || "Download failed");
      }
      const deleted = res.headers.get("X-Storage-Deleted") === "1";
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = fileName;
      a.click();
      URL.revokeObjectURL(url);
      setDownloadDoneNames((prev) =>
        prev.includes(fileName) ? prev : [...prev, fileName]
      );
      // Remove from remote list — file is deleted from storage box after download
      setDownloadFiles((prev) => prev.filter((f) => f.name !== fileName));
      setDownloadNote(
        deleted
          ? `Downloaded ${remotePath} → Downloads · deleted from storage box raw/`
          : `Downloaded ${remotePath} → your Downloads folder`
      );
    } catch (err) {
      setError(err.message || "Download from storage box failed");
      setDownloadNote("");
    } finally {
      setDownloadBusyName("");
      setDownloadBusyPath("");
    }
  }

  function snapshotProgress(job, runningSummary, runningLists, overrides = {}) {
    const snap = {
      id: job.id,
      fileName: job.fileName,
      partSize: job.partSize,
      totalParts: job.totalParts,
      totalDomains: job.totalDomains,
      nextPartIndex: overrides.nextPartIndex ?? job.nextPartIndex,
      batchOffsetWithinPart:
        overrides.batchOffsetWithinPart ?? job.batchOffsetWithinPart ?? 0,
      partStatuses: overrides.partStatuses ?? job.partStatuses,
      summary: { ...runningSummary },
      domainLists: {
        success: runningLists.success,
        redirect: runningLists.redirect,
        error: runningLists.error,
        not_found: runningLists.not_found,
        nad: runningLists.nad,
        valid: runningLists.valid,
        invalid: runningLists.invalid,
        unreachable: runningLists.unreachable,
      },
      autoSaved: true,
    };
    jobRef.current = {
      ...job,
      ...snap,
      domains: job.domains,
      fileName: job.fileName,
      partSize: job.partSize,
      totalDomains: job.totalDomains,
      totalParts: job.totalParts,
    };
    return snap;
  }

  const filtered = useMemo(() => {
    if (filter === "all") return results;
    return results.filter((r) => r.status === filter);
  }, [results, filter]);

  const exportCount = useMemo(() => {
    if (filter === "all") return summary?.total || 0;
    return domainLists[filter]?.length || 0;
  }, [filter, summary, domainLists]);

  async function refreshSavedJobs() {
    try {
      const jobs = await listJobs();
      const open = (jobs || [])
        .filter((j) => j && isJobIncomplete(j))
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      setSavedJobs(open);
      return open;
    } catch {
      setSavedJobs([]);
      return [];
    }
  }

  useEffect(() => {
    if (mode === "file" && runMode === "split") {
      refreshSavedJobs();
      requestPersistentStorage();
    }
  }, [mode, runMode]);

  // Auto-save if tab closes, laptop sleeps, or page is hidden
  useEffect(() => {
    function flushSave() {
      const job = jobRef.current;
      if (!runningRef.current || !job?.id) return;
      saveJobProgressBestEffort({
        id: job.id,
        fileName: job.fileName,
        partSize: job.partSize,
        totalParts: job.totalParts,
        totalDomains: job.totalDomains,
        nextPartIndex: job.nextPartIndex,
        batchOffsetWithinPart: job.batchOffsetWithinPart || 0,
        partStatuses: job.partStatuses,
        summary: job.summary,
        domainLists: job.domainLists,
      });
    }

    function onVisibility() {
      if (document.visibilityState === "hidden") flushSave();
    }

    window.addEventListener("pagehide", flushSave);
    window.addEventListener("beforeunload", flushSave);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", flushSave);
      window.removeEventListener("beforeunload", flushSave);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function checkSaved() {
      if (!file || runMode !== "split") {
        setSavedJob(null);
        return;
      }
      try {
        // Match exact file id, or same file name (re-downloaded ADT etc.)
        const job = await findResumableJobForFile(file);
        if (!cancelled) setSavedJob(job);
      } catch {
        if (!cancelled) setSavedJob(null);
      }
    }
    checkSaved();
    return () => {
      cancelled = true;
    };
  }, [file, runMode]);

  async function validateSingle(e) {
    e.preventDefault();
    setError("");
    if (!domain.trim()) {
      setError("Enter a domain to check.");
      return;
    }

    setLoading(true);
    setResults([]);
    setDomainLists(emptyLists());
    setSummary(null);
    setMeta("");
    setChunkInfo(null);
    setQueue(null);

    try {
      await ensureApiUp();
      const res = await fetch("/api/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ domain: domain.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Validation failed");
      const rows = data.results || [];
      setResults(rows);
      setSummary(data.summary || emptySummary());
      const lists = emptyLists();
      for (const row of rows) {
        if (lists[row.status]) lists[row.status].push(row.domain);
      }
      setDomainLists(lists);
      setMeta(`Checked 1 domain`);
    } catch (err) {
      setError(err.message || "Something went wrong");
    } finally {
      setLoading(false);
    }
  }

  async function runNormalFile() {
    const started = Date.now();
    setChunkInfo({
      phase: "extract",
      current: 0,
      total: 0,
      percent: 0,
      label: "Reading file…",
    });

    const { domains, fileName, sourceFiles } = await extractDomainsFromFile(
      file,
      (label) => setChunkInfo((info) => ({ ...info, label }))
    );

    if (!domains.length) throw new Error("No domains found in the file.");
    if (domains.length > MAX_DOMAINS) {
      throw new Error(
        `File has ${domains.length} domains; maximum is ${MAX_DOMAINS}. Use Split & Queue for huge files.`
      );
    }

    const runningSummary = emptySummary();
    const runningLists = emptyLists();

    setMeta(
      `${fileName} · ${domains.length.toLocaleString()} domains · batch size ${BATCH_SIZE}`
    );

    await processDomainsInBatches({
      domains,
      runningSummary,
      runningLists,
      cancelRef,
      startedAt: started,
      overallTotal: domains.length,
      overallDoneBase: 0,
      labelPrefix: "File",
      onProgress: (p) => {
        setChunkInfo(p);
        if (p.summary) setSummary(p.summary);
        if (p.lists) setDomainLists(p.lists);
        if (p.preview) setResults(p.preview);
      },
    });

    const fromZip =
      sourceFiles.length > 0
        ? ` · unzipped ${sourceFiles.length} file${sourceFiles.length === 1 ? "" : "s"}`
        : "";
    setMeta(
      `${fileName}${fromZip} · ${domains.length.toLocaleString()} domains · ${Date.now() - started} ms`
    );
    setChunkInfo((info) => ({
      ...info,
      phase: "done",
      percent: 100,
      label: `Done · ${domains.length.toLocaleString()} domains`,
      eta: "0s",
    }));
  }

  async function persistJob(job) {
    jobRef.current = job;
    await saveJob(job);
    setQueue({
      fileName: job.fileName,
      totalParts: job.totalParts,
      nextPartIndex: job.nextPartIndex,
      partSize: job.partSize,
      totalDomains: job.totalDomains,
      partStatuses: job.partStatuses,
    });
  }

  async function runSplitQueue({ resume = false, jobId = null } = {}) {
    const started = Date.now();
    runningRef.current = true;
    setAutoSaveNote("Auto-save on");
    setChunkInfo({
      phase: "extract",
      current: 0,
      total: 0,
      percent: 0,
      label: resume ? "Loading saved queue…" : "Preparing Split & Queue…",
    });

    let job = null;
    if (resume) {
      if (jobId) job = await getJob(jobId);
      else if (file) job = await findResumableJobForFile(file);
    }

    if (resume && !job) {
      runningRef.current = false;
      throw new Error(
        "No saved queue found. Open File → Split & Queue and use Resume under Saved queues, or re-select the same file name (e.g. blackbook-ADT…)."
      );
    }

    if (!job) {
      if (!file) {
        runningRef.current = false;
        throw new Error("Choose a CSV, TXT, or ZIP file first.");
      }
      const { domains, fileName, sourceFiles } = await extractDomainsFromFile(
        file,
        (label) => setChunkInfo((info) => ({ ...info, label }))
      );

      if (!domains.length) {
        runningRef.current = false;
        throw new Error("No domains found in the file.");
      }
      if (domains.length > MAX_DOMAINS) {
        runningRef.current = false;
        throw new Error(
          `File has ${domains.length} domains; maximum is ${MAX_DOMAINS}.`
        );
      }

      const parts = splitDomains(domains, partSize);
      job = {
        id: buildJobId(file),
        fileName,
        fileSize: file.size,
        fileLastModified: file.lastModified,
        partSize,
        totalDomains: domains.length,
        totalParts: parts.length,
        nextPartIndex: 0,
        batchOffsetWithinPart: 0,
        partStatuses: parts.map(() => "pending"),
        domains,
        summary: emptySummary(),
        domainLists: emptyLists(),
        sourceFiles,
        createdAt: Date.now(),
      };
      await persistJob(job);
      setSavedJob(null);
    } else {
      job.batchOffsetWithinPart = job.batchOffsetWithinPart || 0;

      // Large ADT jobs may lose the domain list from IndexedDB — reload from file
      const needsDomains =
        !Array.isArray(job.domains) || job.domains.length === 0;
      if (needsDomains) {
        if (!file) {
          runningRef.current = false;
          throw new Error(
            `Saved progress found for ${job.fileName || "this file"} ` +
              `(~${estimateRemainingCount(job).toLocaleString()} domains left), ` +
              `but the domain list is missing. Re-select the same blackbook-ADT file, then click Resume.`
          );
        }
        setChunkInfo((info) => ({
          ...info,
          label: `Reloading domains from ${file.name} to resume…`,
        }));
        const { domains, fileName, sourceFiles } = await extractDomainsFromFile(
          file,
          (label) => setChunkInfo((info) => ({ ...info, label }))
        );
        if (!domains.length) {
          runningRef.current = false;
          throw new Error("No domains found in the re-selected file.");
        }
        if (
          job.totalDomains &&
          domains.length !== job.totalDomains &&
          !window.confirm(
            `File has ${domains.length.toLocaleString()} domains, but saved queue expected ${Number(job.totalDomains).toLocaleString()}.\n\n` +
              `Continue resume anyway? (Use the same original ADT file if possible.)`
          )
        ) {
          runningRef.current = false;
          throw new Error("Resume cancelled — select the original ADT file.");
        }
        if (!job.totalDomains) {
          job.totalDomains = domains.length;
          job.totalParts = Math.ceil(domains.length / (job.partSize || partSize));
        }
        if (!job.partSize) job.partSize = partSize;
        if (!job.totalParts) {
          job.totalParts = Math.ceil(
            job.totalDomains / (job.partSize || partSize)
          );
        }
        job.domains = domains;
        job.fileName = job.fileName || fileName;
        job.sourceFiles = sourceFiles;
        job.needsFile = false;
      }

      setSummary(job.summary || emptySummary());
      setDomainLists(job.domainLists || emptyLists());
      await persistJob(job);
    }

    const totalParts = job.totalParts;
    const totalDomains = job.totalDomains;

    setMeta(
      `${job.fileName} · Split & Queue · ${totalDomains.toLocaleString()} domains · ${totalParts} parts × ${job.partSize.toLocaleString()} · auto-save enabled`
    );

    const runningSummary = { ...(job.summary || emptySummary()) };
    const runningLists = {
      success: [...(job.domainLists?.success || [])],
      redirect: [...(job.domainLists?.redirect || [])],
      error: [...(job.domainLists?.error || [])],
      not_found: [...(job.domainLists?.not_found || [])],
      nad: [...(job.domainLists?.nad || [])],
      valid: [...(job.domainLists?.valid || [])],
      invalid: [...(job.domainLists?.invalid || [])],
      unreachable: [...(job.domainLists?.unreachable || [])],
    };

    setSummary({ ...runningSummary });
    setDomainLists({ ...runningLists });

    try {
      for (
        let partIndex = job.nextPartIndex;
        partIndex < totalParts;
        partIndex++
      ) {
        if (cancelRef.current) {
          const snap = snapshotProgress(job, runningSummary, runningLists, {
            nextPartIndex: partIndex,
            batchOffsetWithinPart: job.batchOffsetWithinPart || 0,
            partStatuses: job.partStatuses.map((s, i) =>
              i < partIndex ? "done" : i === partIndex ? "pending" : s
            ),
          });
          Object.assign(job, snap);
          await saveJobProgress(snap);
          await persistJob(job);
          setSavedJob(job);
          await refreshSavedJobs();
          throw Object.assign(
            new Error(
              `Stopped at part ${partIndex + 1} of ${totalParts}. Progress auto-saved — use Resume queue below.`
            ),
            { code: "STOPPED" }
          );
        }

        const start = partIndex * job.partSize;
        const partDomains = job.domains.slice(start, start + job.partSize);
        const startOffset =
          partIndex === job.nextPartIndex ? job.batchOffsetWithinPart || 0 : 0;

        job.partStatuses = job.partStatuses.map((s, i) =>
          i === partIndex ? "running" : s
        );
        job.nextPartIndex = partIndex;
        await persistJob(job);

        setChunkInfo({
          phase: "parts",
          current: partIndex + 1,
          total: totalParts,
          percent: Math.round((runningSummary.total / totalDomains) * 100),
          label: `Part ${partIndex + 1} of ${totalParts} · ${partDomains.length.toLocaleString()} domains${startOffset ? ` (resuming @ ${startOffset.toLocaleString()})` : ""}`,
          doneDomains: runningSummary.total,
          totalDomains,
          eta: "…",
        });

        try {
          await processDomainsInBatches({
            domains: partDomains,
            runningSummary,
            runningLists,
            cancelRef,
            startedAt: started,
            overallTotal: totalDomains,
            overallDoneBase: 0,
            startOffset,
            labelPrefix: `Part ${partIndex + 1}/${totalParts}`,
            onProgress: (p) => {
              setChunkInfo({
                ...p,
                label: `Part ${partIndex + 1}/${totalParts} · ${p.label}`,
              });
              if (p.summary) setSummary(p.summary);
              if (p.lists) setDomainLists(p.lists);
              if (p.preview) setResults(p.preview);
            },
            onBatchComplete: async ({ domainsDoneInSlice }) => {
              const snap = snapshotProgress(job, runningSummary, runningLists, {
                nextPartIndex: partIndex,
                batchOffsetWithinPart: domainsDoneInSlice,
                partStatuses: job.partStatuses,
              });
              Object.assign(job, {
                nextPartIndex: partIndex,
                batchOffsetWithinPart: domainsDoneInSlice,
                summary: snap.summary,
                domainLists: snap.domainLists,
              });
              await saveJobProgress(snap);
              setAutoSaveNote(
                `Auto-saved · part ${partIndex + 1} · ${domainsDoneInSlice.toLocaleString()} in part`
              );
            },
          });
        } catch (err) {
          const snap = snapshotProgress(job, runningSummary, runningLists, {
            nextPartIndex: partIndex,
            batchOffsetWithinPart: job.batchOffsetWithinPart || 0,
            partStatuses: job.partStatuses.map((s, i) =>
              i === partIndex ? "pending" : s
            ),
          });
          Object.assign(job, snap);
          await saveJobProgress(snap);
          await persistJob(job);
          setSavedJob(job);
          await refreshSavedJobs();
          throw err;
        }

        job.nextPartIndex = partIndex + 1;
        job.batchOffsetWithinPart = 0;
        job.partStatuses = job.partStatuses.map((s, i) =>
          i === partIndex ? "done" : s
        );
        job.summary = { ...runningSummary };
        job.domainLists = { ...runningLists };
        await persistJob(job);

        setSummary({ ...runningSummary });
        setDomainLists({ ...runningLists });
        setAutoSaveNote(`Part ${partIndex + 1} complete · auto-saved`);
      }

      setChunkInfo({
        phase: "done",
        current: totalParts,
        total: totalParts,
        percent: 100,
        label: `Queue complete · ${totalDomains.toLocaleString()} domains in ${totalParts} parts`,
        doneDomains: totalDomains,
        totalDomains,
        eta: "0s",
      });
      setMeta(
        `${job.fileName} · Split & Queue complete · ${totalDomains.toLocaleString()} domains · ${totalParts} parts · ${Date.now() - started} ms`
      );

      await deleteJob(job.id);
      jobRef.current = null;
      setSavedJob(null);
      setAutoSaveNote("");
      await refreshSavedJobs();
      setQueue((q) =>
        q
          ? {
              ...q,
              nextPartIndex: totalParts,
              partStatuses: q.partStatuses.map(() => "done"),
            }
          : q
      );
    } finally {
      runningRef.current = false;
    }
  }

  async function startFreshQueue(e) {
    e?.preventDefault?.();
    setError("");
    if (!file) {
      setError("Choose a CSV, TXT, or ZIP file first.");
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      setError(
        `File is too large (${formatBytes(file.size)}). Maximum allowed size is ${formatBytes(MAX_FILE_BYTES)}.`
      );
      return;
    }

    // Warn if an incomplete queue already exists for this file (incl. re-download)
    try {
      const existing =
        savedJob ||
        (await findResumableJobForFile(file)) ||
        savedJobs.find(
          (j) =>
            String(j.fileName || "").toLowerCase() ===
            String(file.name || "").toLowerCase()
        );
      if (existing && isJobIncomplete(existing)) {
        const remaining = remainingCountForJob(existing);
        const ok = window.confirm(
          `A saved queue already exists for ${existing.fileName}.\n\n` +
            `Part ${(existing.nextPartIndex || 0) + 1}/${existing.totalParts || "?"} · ` +
            `~${remaining.toLocaleString()} domains remaining.\n\n` +
            `Click Cancel, then use Resume queue.\n` +
            `Click OK only to discard that progress and start over.`
        );
        if (!ok) return;
        try {
          await deleteJob(existing.id);
        } catch {
          /* ignore */
        }
        setSavedJob(null);
        await refreshSavedJobs();
      }
    } catch {
      /* ignore */
    }

    cancelRef.current = false;
    setLoading(true);
    setResults([]);
    setDomainLists(emptyLists());
    setSummary(emptySummary());
    setMeta("");
    setQueue(null);

    try {
      await ensureApiUp();
      // Clear any old job for this exact file id when starting fresh
      try {
        await deleteJob(buildJobId(file));
      } catch {
        /* ignore */
      }
      setSavedJob(null);
      await runSplitQueue({ resume: false });
    } catch (err) {
      setError(err.message || "Something went wrong");
    } finally {
      setLoading(false);
    }
  }

  async function resumeQueue(jobId = null) {
    setError("");
    cancelRef.current = false;
    setLoading(true);
    setMode("file");
    setRunMode("split");
    try {
      await ensureApiUp();
      await runSplitQueue({
        resume: true,
        jobId: jobId || savedJob?.id || null,
      });
      await refreshSavedJobs();
    } catch (err) {
      setError(err.message || "Something went wrong");
      await refreshSavedJobs();
    } finally {
      setLoading(false);
    }
  }

  async function runNormalSubmit(e) {
    e?.preventDefault?.();
    setError("");
    if (!file) {
      setError("Choose a CSV, TXT, or ZIP file first.");
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      setError(
        `File is too large (${formatBytes(file.size)}). Maximum allowed size is ${formatBytes(MAX_FILE_BYTES)}.`
      );
      return;
    }
    cancelRef.current = false;
    setLoading(true);
    setResults([]);
    setDomainLists(emptyLists());
    setSummary(emptySummary());
    setMeta("");
    setQueue(null);
    try {
      await ensureApiUp();
      await runNormalFile();
    } catch (err) {
      setError(err.message || "Something went wrong");
    } finally {
      setLoading(false);
    }
  }

  function stopProcessing() {
    cancelRef.current = true;
  }

  async function clearSavedQueue(jobId = null) {
    try {
      const id = jobId || (file ? buildJobId(file) : savedJob?.id);
      if (!id) return;
      await deleteJob(id);
      setSavedJob(null);
      setQueue(null);
      setError("");
      await refreshSavedJobs();
    } catch (err) {
      setError(err.message || "Could not clear saved queue");
    }
  }

  async function exportRemainingForJob(jobOrId) {
    setError("");
    try {
      const id = typeof jobOrId === "string" ? jobOrId : jobOrId?.id;
      const job =
        (typeof jobOrId === "object" && jobOrId?.domains?.length
          ? jobOrId
          : null) || (id ? await getJob(id) : null);
      if (!job) throw new Error("Saved queue not found.");
      const { count, filename } = downloadRemainingTxt(job);
      setMeta(
        `Exported ${count.toLocaleString()} remaining domains → ${filename}`
      );
    } catch (err) {
      setError(err.message || "Could not export remaining domains");
    }
  }

  /** Pull latest ADT (or other) save from IndexedDB / localStorage and export what still exists. */
  async function recoverAdtFromBrowser() {
    setError("");
    setMeta("Scanning browser for blackbook-ADT saves…");
    try {
      const report = await inspectBrowserSaves("ADT");
      await refreshSavedJobs();

      if (!report.count) {
        setMeta(
          `Browser scan: 0 ADT saves (jobs=${report.rawCounts.jobs}, progress=${report.rawCounts.progress}, pointers=${report.rawCounts.pointers}). Nothing left to recover for ADT in this browser profile.`
        );
        setError(
          "No ADT data found in this browser. Use the same Chrome/Safari profile and localhost URL you used while running the queue."
        );
        return;
      }

      // Prefer newest entry that still has the full domain list
      const withDomains =
        report.entries.find((e) => e.hasDomains) || report.entries[0];
      const lines = report.entries.map((e, i) => {
        const when = e.updatedAt
          ? new Date(e.updatedAt).toLocaleString()
          : "unknown time";
        return (
          `${i + 1}. ${e.fileName} · sources=${e.source.join("+")} · ` +
          `domainsInDb=${e.domainsCount.toLocaleString()} · ` +
          `checked=${Number(e.summaryTotal || 0).toLocaleString()} · ` +
          `~remaining=${Number(e.remainingEstimate || 0).toLocaleString()} · ` +
          `part ${(e.nextPartIndex || 0) + 1}/${e.totalParts || "?"} · ${when}`
        );
      });
      setMeta(`ADT browser recovery:\n${lines.join("\n")}`);

      if (withDomains.hasDomains) {
        const job = {
          id: withDomains.id,
          fileName: withDomains.fileName,
          domains: withDomains.domains,
          partSize: withDomains.partSize,
          totalParts: withDomains.totalParts,
          totalDomains: withDomains.totalDomains || withDomains.domains.length,
          nextPartIndex: withDomains.nextPartIndex || 0,
          batchOffsetWithinPart: withDomains.batchOffsetWithinPart || 0,
          summary: { total: withDomains.summaryTotal || 0 },
          domainLists: withDomains.domainLists,
        };
        const remaining = remainingDomainsFromJob(job);
        let exportNote = "";
        if (remaining.length) {
          const { count, filename } = downloadRemainingTxt(job);
          exportNote = `\n\nExported ${count.toLocaleString()} remaining ADT domains → ${filename}`;
        } else {
          const { count, filename } = downloadMergedTxt(
            withDomains.domains,
            `${sanitizeFilenameBase(withDomains.fileName)}-all-from-browser`
          );
          exportNote = `\n\nNo remaining slice — exported all ${count.toLocaleString()} stored domains → ${filename}`;
        }
        setMeta(`${lines.join("\n")}${exportNote}`);
        setSavedJob(job);
        return;
      }

      // Only progress / pointer — export checked lists if present
      const lists = withDomains.domainLists;
      if (lists) {
        const checked = [];
        for (const key of Object.keys(lists)) {
          const arr = lists[key];
          if (Array.isArray(arr)) {
            for (const d of arr) if (d) checked.push(d);
          }
        }
        if (checked.length) {
          const { count, filename } = downloadMergedTxt(
            checked,
            `${sanitizeFilenameBase(withDomains.fileName)}-checked-from-browser`
          );
          setError(
            `ADT domain list is gone from IndexedDB, but ${count.toLocaleString()} already-checked domains were recovered → ${filename}. ` +
              `~${Number(withDomains.remainingEstimate || 0).toLocaleString()} remaining need the original ADT file + Resume.`
          );
          return;
        }
      }

      setError(
        `Found ADT progress (~${Number(withDomains.remainingEstimate || 0).toLocaleString()} remaining estimated) but the domain list is not in the browser anymore. ` +
          `Re-select the original blackbook-ADT file, then click Resume. Offset: part ${(withDomains.nextPartIndex || 0) + 1}/${withDomains.totalParts || "?"} · batch ${Number(withDomains.batchOffsetWithinPart || 0).toLocaleString()}.`
      );
    } catch (err) {
      setError(err.message || "Could not read browser saves for ADT");
      setMeta("");
    }
  }

  async function onPickFile(f) {
    if (!f) return;
    const name = f.name.toLowerCase();
    if (
      !name.endsWith(".csv") &&
      !name.endsWith(".txt") &&
      !name.endsWith(".text") &&
      !name.endsWith(".zip")
    ) {
      setError("Please upload a .csv, .txt, or .zip file.");
      setFile(null);
      setFileDomainCount(null);
      return;
    }
    if (f.size > MAX_FILE_BYTES) {
      setError(
        `File is too large (${formatBytes(f.size)}). Maximum allowed size is ${formatBytes(MAX_FILE_BYTES)}.`
      );
      setFile(null);
      setFileDomainCount(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
      return;
    }
    setError("");
    setFile(f);
    setFileDomainCount(null);
    setFileCountLoading(true);
    try {
      const { domains } = await extractDomainsFromFile(f);
      setFileDomainCount(domains.length);
    } catch (err) {
      setFileDomainCount(null);
      setError(err.message || "Could not count domains in this file");
    } finally {
      setFileCountLoading(false);
    }
  }

  return (
    <div className="app">
      <header className="hero">
        <h1 className="brand">Domain Validity</h1>
        <p className="tagline">
          Check a single domain or bulk-test lists from CSV, text, or ZIP files.
          Use Split & Queue for million-domain files with resume.
        </p>
        <div className="hero-cta">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              setMode("single");
              document.getElementById("checker")?.scrollIntoView({ behavior: "smooth" });
            }}
          >
            Check a domain
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => {
              setMode("file");
              setRunMode("split");
              document.getElementById("checker")?.scrollIntoView({ behavior: "smooth" });
            }}
          >
            Split & Queue
          </button>
        </div>
      </header>

      <section className="panel" id="checker">
        <input
          ref={mergeInputRef}
          type="file"
          accept=".txt,.text,.csv,text/plain,text/csv"
          multiple
          hidden
          onChange={(e) => {
            // Copy FileList before clearing — FileList is live and empties on reset.
            const picked = Array.from(e.target.files || []);
            e.target.value = "";
            if (!picked.length) return;
            const next = [];
            for (const f of picked) {
              const name = f.name.toLowerCase();
              if (
                !name.endsWith(".txt") &&
                !name.endsWith(".text") &&
                !name.endsWith(".csv")
              ) {
                setError(`Unsupported file: ${f.name}. Use .txt or .csv only.`);
                continue;
              }
              next.push({
                id: `${f.name}-${f.size}-${f.lastModified}-${Math.random()}`,
                name: f.name,
                size: f.size,
                file: f,
              });
            }
            if (!next.length) return;
            setMergeFiles((prev) => {
              const existing = new Set(prev.map((p) => `${p.name}::${p.size}`));
              const added = next.filter((n) => !existing.has(`${n.name}::${n.size}`));
              return [...prev, ...added];
            });
            setMergeOpen(true);
            setMergeNote("");
            setError("");
          }}
        />
        <input
          ref={storageUploadInputRef}
          type="file"
          accept=".txt,.text,.csv,.zip,text/plain,text/csv,application/zip"
          hidden
          onChange={(e) => {
            const picked = Array.from(e.target.files || []);
            e.target.value = "";
            if (!picked[0]) return;
            uploadToStorageBox(picked[0]);
          }}
        />
        <div className="tabs-row">
          <div className="tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "single"}
              className={`tab ${mode === "single" ? "active" : ""}`}
              onClick={() => setMode("single")}
            >
              Single domain
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "file"}
              className={`tab ${mode === "file" ? "active" : ""}`}
              onClick={() => setMode("file")}
            >
              CSV / TXT file
            </button>
          </div>
          <button
            type="button"
            className="btn btn-ghost"
            style={{ padding: "0.4rem 0.9rem" }}
            disabled={downloadLoading}
            onClick={() => {
              setMode("file");
              openStorageDownloadPanel();
            }}
          >
            {downloadLoading ? "Loading…" : "Download"}
          </button>
        </div>

        {mode === "single" ? (
          <form onSubmit={validateSingle}>
            <label className="field-label" htmlFor="domain">
              Domain name
            </label>
            <div className="input-row">
              <input
                id="domain"
                className="domain-input"
                type="text"
                placeholder="example.com"
                value={domain}
                onChange={(e) => setDomain(e.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
              <button className="btn btn-primary" type="submit" disabled={loading}>
                {loading ? "Checking…" : "Validate"}
              </button>
            </div>
            <p className="hint">
              Accepts bare hosts or URLs — protocol and paths are stripped automatically.
            </p>
          </form>
        ) : (
          <form
            onSubmit={runMode === "split" ? startFreshQueue : runNormalSubmit}
          >
            <div className="run-mode-row">
              <label className="field-label" style={{ marginBottom: 0 }}>
                Run mode
              </label>
              <div className="run-mode-tabs">
                <button
                  type="button"
                  className={`filter-btn ${runMode === "split" ? "active" : ""}`}
                  onClick={() => setRunMode("split")}
                  disabled={loading}
                >
                  Split & Queue
                </button>
                <button
                  type="button"
                  className={`filter-btn ${runMode === "normal" ? "active" : ""}`}
                  onClick={() => setRunMode("normal")}
                  disabled={loading}
                >
                  Normal batch
                </button>
              </div>
            </div>

            {runMode === "split" && (
              <div className="part-size-row">
                <label className="field-label" htmlFor="partSize">
                  Part size (domains per queue part)
                </label>
                <select
                  id="partSize"
                  className="domain-input"
                  style={{ flex: "0 0 auto", width: "auto" }}
                  value={partSize}
                  disabled={loading}
                  onChange={(e) => setPartSize(Number(e.target.value))}
                >
                  {PART_SIZES.map((n) => (
                    <option key={n} value={n}>
                      {n.toLocaleString()} domains / part
                    </option>
                  ))}
                </select>
                <p className="hint" style={{ margin: 0 }}>
                  Recommended for ~1M files: 50,000. Progress is saved after each part so you can resume.
                </p>
              </div>
            )}

            <label className="field-label">Upload domains</label>
            <div
              className={`dropzone ${dragging ? "dragging" : ""}`}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                onPickFile(e.dataTransfer.files?.[0]);
              }}
              onClick={() => fileInputRef.current?.click()}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") fileInputRef.current?.click();
              }}
            >
              <strong>Drop a .csv, .txt, or .zip file here</strong>
              <p>
                or click to browse · up to 2M domains · 50 MB max ·{" "}
                {runMode === "split" ? "Split & Queue" : "batch processing"}
              </p>
              <input
                ref={fileInputRef}
                type="file"
                accept=".csv,.txt,.text,.zip,text/csv,text/plain,application/zip"
                hidden
                onChange={(e) => onPickFile(e.target.files?.[0])}
              />
            </div>
            {file && (
              <div className="file-meta">
                {file.name} · {formatBytes(file.size)}
                {fileCountLoading
                  ? " · counting domains…"
                  : fileDomainCount != null
                    ? ` · ${fileDomainCount.toLocaleString()} domains`
                    : ""}
              </div>
            )}

            {runMode === "split" && !loading && (
              <div className="resume-banner">
                <strong>Saved queues (Resume)</strong>
                <p className="hint" style={{ margin: "0.35rem 0 0.55rem" }}>
                  Incomplete Split & Queue runs appear here (e.g. blackbook-ADT…).
                  Progress auto-saves after every batch. Click Resume — no need to re-upload
                  unless you discarded the job. Re-downloading the same file still matches by name.
                </p>
                <div className="input-row" style={{ marginBottom: "0.65rem" }}>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => recoverAdtFromBrowser()}
                  >
                    Recover ADT from browser
                  </button>
                </div>
                {(() => {
                  const listed = savedJobs.length
                    ? savedJobs
                    : savedJob
                      ? [savedJob]
                      : [];
                  if (!listed.length) {
                    return (
                      <p className="muted" style={{ margin: 0 }}>
                        No incomplete queue found. If blackbook-ADT had ~2 lakh left and
                        nothing appears here, the browser cleared that save — re-select the
                        original ADT file; if a progress pointer still exists it will show.
                        Otherwise you must start Split & Queue again on that file.
                      </p>
                    );
                  }
                  return listed.map((job) => {
                    const remainingCount = remainingCountForJob(job);
                    const hasDomainList =
                      Array.isArray(job.domains) && job.domains.length > 0;
                    const checked = job.summary?.total || 0;
                    const isCurrentFile =
                      file &&
                      String(file.name || "").toLowerCase() ===
                        String(job.fileName || "").toLowerCase();
                    const needsFile = job.needsFile || !hasDomainList;
                    return (
                      <div
                        key={job.id}
                        className={`saved-job-card${isCurrentFile ? " saved-job-card--active" : ""}`}
                      >
                        <div>
                          <div className="file-meta" style={{ marginTop: 0 }}>
                            {job.fileName || "Saved queue"}
                            {isCurrentFile ? " · matches selected file" : ""}
                          </div>
                          <div className="muted" style={{ marginTop: "0.2rem" }}>
                            Part {(job.nextPartIndex || 0) + 1}/
                            {job.totalParts || "?"} next ·{" "}
                            {checked.toLocaleString()} checked
                            {remainingCount > 0
                              ? ` · ~${remainingCount.toLocaleString()} remaining`
                              : ""}
                            {needsFile
                              ? " · re-select this file, then Resume"
                              : ""}
                          </div>
                        </div>
                        <div className="input-row" style={{ marginTop: "0.45rem" }}>
                          <button
                            type="button"
                            className="btn btn-primary"
                            onClick={() => resumeQueue(job.id)}
                            disabled={needsFile && !isCurrentFile}
                            title={
                              needsFile && !isCurrentFile
                                ? "Select the original file first (e.g. blackbook-ADT)"
                                : undefined
                            }
                          >
                            Resume queue
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost"
                            disabled={!hasDomainList || remainingCount === 0}
                            onClick={() => exportRemainingForJob(job)}
                          >
                            Export remaining
                            {hasDomainList && remainingCount > 0
                              ? ` (${remainingCount.toLocaleString()})`
                              : ""}
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost"
                            onClick={() => clearSavedQueue(job.id)}
                          >
                            Discard
                          </button>
                        </div>
                      </div>
                    );
                  });
                })()}
              </div>
            )}

            <p className="hint">
              TXT: one domain per line. CSV: Domain column when present. ZIP: unzipped automatically.
              {runMode === "split"
                ? " Auto-saves every batch (no need to click Stop). Resume appears in the blue box if interrupted."
                : ` Normal mode uses batches of ${BATCH_SIZE}.`}
            </p>

            <div className="input-row" style={{ marginTop: "1rem" }}>
              <button className="btn btn-primary" type="submit" disabled={loading || !file}>
                {loading
                  ? runMode === "split"
                    ? "Running queue…"
                    : "Processing batches…"
                  : runMode === "split"
                    ? "Start Split & Queue"
                    : "Validate file"}
              </button>
              {loading && (
                <button type="button" className="btn btn-ghost" onClick={stopProcessing}>
                  Stop (auto-saves)
                </button>
              )}
              {loading && autoSaveNote && (
                <span className="auto-save-note mono">{autoSaveNote}</span>
              )}
              {file && !loading && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => {
                    setFile(null);
                    setFileDomainCount(null);
                    if (fileInputRef.current) fileInputRef.current.value = "";
                  }}
                >
                  Clear file
                </button>
              )}
              {!loading && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => {
                    setMergeOpen(true);
                    setMergeNote("");
                    setError("");
                    mergeInputRef.current?.click();
                  }}
                >
                  Merge files → TXT
                </button>
              )}
              {!loading && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={storageUploading || uploadListing}
                  onClick={openStorageUploadPanel}
                >
                  {storageUploading ? "Uploading…" : "Upload"}
                </button>
              )}
            </div>
          </form>
        )}

        {uploadOpen && (
          <div className="storage-panel">
            <div className="queue-title">Uploaded files (parsed)</div>
            <p className="hint" style={{ marginTop: 0 }}>
              Files currently on the storage box in this folder:
            </p>
            {(uploadHost || uploadPath) && (
              <div className="storage-path mono">
                Folder: {uploadHost ? `${uploadHost}:` : ""}
                {uploadPath || ""}
              </div>
            )}
            {uploadLastFullPath && (
              <div className="storage-active mono">
                Uploaded to: {uploadLastFullPath}
              </div>
            )}
            {uploadListing && !uploadFiles.length ? (
              <p className="muted">Listing remote files…</p>
            ) : uploadFiles.length === 0 ? (
              <p className="muted">No files uploaded here yet.</p>
            ) : (
              <ul className="merge-file-list storage-file-list">
                {uploadFiles.map((item) => {
                  const fullPath =
                    item.path ||
                    (uploadPath ? `${uploadPath.replace(/\/$/, "")}/${item.name}` : item.name);
                  const displayPath = uploadHost ? `${uploadHost}:${fullPath}` : fullPath;
                  const isNew = uploadLastName && item.name === uploadLastName;
                  return (
                    <li
                      key={item.name}
                      className={`merge-file-item ${isNew ? "storage-file-new" : ""}`}
                    >
                      <span className="merge-file-name mono" title={displayPath}>
                        {displayPath}
                        <span className="muted"> · {formatBytes(item.size || 0)}</span>
                        {isNew ? <span className="storage-new-tag"> · just uploaded</span> : null}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
            <div className="input-row" style={{ marginTop: "0.55rem" }}>
              <button
                type="button"
                className="btn btn-primary"
                disabled={storageUploading}
                onClick={() => {
                  setError("");
                  storageUploadInputRef.current?.click();
                }}
              >
                {storageUploading ? "Uploading…" : "Choose file to upload"}
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={openStorageUploadPanel}
                disabled={uploadListing || storageUploading}
              >
                Refresh list
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  setUploadOpen(false);
                  setStorageUploadNote("");
                  setUploadLastFullPath("");
                }}
              >
                Close
              </button>
            </div>
            {storageUploadNote && (
              <p className="muted" style={{ margin: "0.45rem 0 0" }}>
                {storageUploadNote}
              </p>
            )}
          </div>
        )}

        {downloadOpen && (
          <div className="storage-panel">
            <div className="queue-title">Download from storage box (raw)</div>
            <p className="hint" style={{ marginTop: 0 }}>
              Click a file to download it (that file is then deleted from raw/).
              <strong> Refresh list</strong> only reloads names — use{" "}
              <strong>Delete all remote</strong> to clear every file in{" "}
              <span className="mono">…/blackbook/raw</span>.
            </p>
            {(downloadHost || downloadPath) && (
              <div className="storage-path mono">
                {downloadHost ? `${downloadHost}:` : ""}
                {downloadPath || ""}
              </div>
            )}
            {downloadBusyPath && (
              <div className="storage-active mono">
                Downloading: {downloadBusyPath}
              </div>
            )}
            <div className="merge-files-heading">
              {downloadLoading
                ? "Listing files…"
                : downloadFiles.length === 0
                  ? "No files available to download."
                  : `Available files (${downloadFiles.length})`}
            </div>
            {!downloadLoading && downloadFiles.length > 0 && (
              <ul className="merge-file-list storage-file-list">
                {downloadFiles.map((item, index) => {
                  const fullPath =
                    item.path ||
                    (downloadPath ? `${downloadPath.replace(/\/$/, "")}/${item.name}` : item.name);
                  const busy = downloadBusyName === item.name;
                  const done = downloadDoneNames.includes(item.name);
                  return (
                    <li key={item.name}>
                      <button
                        type="button"
                        className={`storage-file-btn ${busy ? "busy" : ""} ${done ? "done" : ""}`}
                        disabled={Boolean(downloadBusyName)}
                        title={`Download ${fullPath}`}
                        onClick={() => downloadFromStorageBox(item.name, fullPath)}
                      >
                        <span className="storage-file-name mono">
                          {index + 1}. {item.name}
                        </span>
                        <span className="storage-file-path mono">{fullPath}</span>
                        <span className="storage-file-meta muted">
                          {formatBytes(item.size || 0)}
                          {busy
                            ? " · Downloading…"
                            : done
                              ? " · Downloaded"
                              : " · Click to download"}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            <div className="input-row" style={{ marginTop: "0.55rem" }}>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={openStorageDownloadPanel}
                disabled={
                  downloadLoading ||
                  downloadDeletingAll ||
                  Boolean(downloadBusyName)
                }
              >
                Refresh list
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={deleteAllRawStorageFiles}
                disabled={
                  downloadLoading ||
                  downloadDeletingAll ||
                  Boolean(downloadBusyName) ||
                  downloadFiles.length === 0
                }
              >
                {downloadDeletingAll
                  ? "Deleting…"
                  : `Delete all remote (${downloadFiles.length})`}
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  setDownloadOpen(false);
                  setDownloadNote("");
                  setDownloadBusyPath("");
                }}
              >
                Close
              </button>
            </div>
            {downloadNote && (
              <p className="muted" style={{ margin: "0.45rem 0 0" }}>
                {downloadNote}
              </p>
            )}
          </div>
        )}

        {mergeOpen && (
          <div className="merge-panel">
            <div className="queue-title">Merge files → TXT</div>
            <p className="hint" style={{ marginTop: 0 }}>
              Add one or more .txt / .csv domain lists, enter a file name, then Save.
              Download name: <span className="mono">{sanitizeFilenameBase(mergeFileName)}-YYYYMMDD-HHMMSS.txt</span>
            </p>

            <div className="merge-files-heading">
              {mergeFiles.length === 0
                ? "No files added yet."
                : `Added files (${mergeFiles.length})`}
            </div>
            {mergeFiles.length > 0 && (
              <ul className="merge-file-list">
                {mergeFiles.map((item, index) => (
                  <li key={item.id} className="merge-file-item">
                    <span className="merge-file-name mono" title={item.name}>
                      {index + 1}. {item.name}
                      <span className="muted"> · {formatBytes(item.size)}</span>
                    </span>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      style={{ padding: "0.2rem 0.55rem", fontSize: "11px" }}
                      onClick={() =>
                        setMergeFiles((prev) => prev.filter((p) => p.id !== item.id))
                      }
                    >
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
            )}

            <div className="input-row" style={{ marginTop: "0.65rem" }}>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => mergeInputRef.current?.click()}
              >
                Add files
              </button>
            </div>

            <label className="field-label" htmlFor="mergeFileName" style={{ marginTop: "0.75rem" }}>
              Output file name
            </label>
            <div className="input-row">
              <input
                id="mergeFileName"
                className="domain-input"
                type="text"
                value={mergeFileName}
                onChange={(e) => setMergeFileName(e.target.value)}
                placeholder="merged-domains"
                autoComplete="off"
              />
              <span className="muted mono" style={{ alignSelf: "center", whiteSpace: "nowrap" }}>
                -YYYYMMDD-HHMMSS.txt
              </span>
            </div>

            <div className="input-row" style={{ marginTop: "0.75rem" }}>
              <button
                type="button"
                className="btn btn-primary"
                disabled={mergeSaving || !mergeFileName.trim()}
                onClick={async () => {
                  setMergeSaving(true);
                  setError("");
                  try {
                    const domains = await collectDomainsFromFiles(
                      mergeFiles.map((m) => m.file)
                    );
                    const { count, filename } = downloadMergedTxt(
                      domains,
                      mergeFileName
                    );
                    setMergeNote(
                      mergeFiles.length
                        ? `Saved ${filename} · ${count.toLocaleString()} unique domains from ${mergeFiles.length} file${mergeFiles.length === 1 ? "" : "s"}`
                        : `Saved ${filename} · empty file (no input files added)`
                    );
                  } catch (err) {
                    setError(err.message || "Merge failed");
                    setMergeNote("");
                  } finally {
                    setMergeSaving(false);
                  }
                }}
              >
                {mergeSaving ? "Saving…" : "Save"}
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  setMergeOpen(false);
                  setMergeFiles([]);
                  setMergeNote("");
                }}
              >
                Close
              </button>
            </div>
            {mergeNote && (
              <p className="muted" style={{ margin: "0.55rem 0 0" }}>
                {mergeNote}
              </p>
            )}
          </div>
        )}

        {queue && (
          <div className="queue-panel">
            <div className="queue-title">
              Queue · {queue.fileName} · part size {queue.partSize.toLocaleString()}
            </div>
            <div className="queue-parts">
              {queue.partStatuses.map((status, i) => (
                <span key={i} className={`queue-pill ${status}`}>
                  Part {i + 1}: {status}
                </span>
              ))}
            </div>
          </div>
        )}

        {chunkInfo && (
          <div className="chunk-panel">
            <div className="chunk-head">
              <div className="loading" style={{ marginTop: 0 }}>
                {loading && <div className="spinner" aria-hidden />}
                <span>{chunkInfo.label}</span>
              </div>
              {chunkInfo.totalDomains > 0 && (
                <span className="chunk-count mono">
                  {(chunkInfo.doneDomains || 0).toLocaleString()}/
                  {chunkInfo.totalDomains.toLocaleString()} domains
                  {chunkInfo.eta ? ` · ETA ${chunkInfo.eta}` : ""}
                </span>
              )}
            </div>
            <div className="chunk-track">
              <div
                className="chunk-fill"
                style={{ width: `${chunkInfo.percent || 0}%` }}
              />
            </div>
            <div className="chunk-percent mono">{chunkInfo.percent || 0}%</div>
          </div>
        )}

        {error && <div className="error-banner">{error}</div>}
      </section>

      {summary && summary.total > 0 && (
        <section className="results">
          <div className="count-banner">
            <div className="count-stat">
              <span className="count-label">Domains checked</span>
              <span className="count-value">{summary.total.toLocaleString()}</span>
            </div>
            <div className="count-divider" aria-hidden />
            <div className="count-stat">
              <span className="count-label">Success (HTTP 200)</span>
              <span className="count-value success-text">
                {(summary.success ?? 0).toLocaleString()}
              </span>
            </div>
            <div className="count-divider" aria-hidden />
            <div className="count-stat">
              <span className="count-label">Success rate</span>
              <span className="count-value">
                {summary.total
                  ? `${Math.round(((summary.success ?? 0) / summary.total) * 100)}%`
                  : "0%"}
              </span>
            </div>
            <p className="count-summary-line">
              Out of <strong>{summary.total.toLocaleString()}</strong> checked domain
              {summary.total === 1 ? "" : "s"},{" "}
              <strong className="success-text">
                {(summary.success ?? 0).toLocaleString()}
              </strong>{" "}
              {summary.success === 1 ? "is" : "are"} success.
            </p>
          </div>

          <div className="results-head">
            <div>
              <h2>Results</h2>
              {meta && (
                <p
                  className="muted"
                  style={{ margin: "0.35rem 0 0", whiteSpace: "pre-wrap" }}
                >
                  {meta}
                </p>
              )}
              <p className="muted" style={{ margin: "0.25rem 0 0" }}>
                Table shows the latest {TABLE_PREVIEW_LIMIT} checks. Use Export for full lists.
              </p>
            </div>
            <div className="summary">
              <span className="chip">Total {summary.total.toLocaleString()}</span>
              <span className="chip success">
                Success {(summary.success ?? 0).toLocaleString()}
              </span>
              <span className="chip redirect">
                Redirect {(summary.redirect ?? 0).toLocaleString()}
              </span>
              <span className="chip error">
                Error {(summary.error ?? 0).toLocaleString()}
              </span>
              <span className="chip not_found">
                Not found {(summary.not_found ?? 0).toLocaleString()}
              </span>
              <span className="chip nad">
                NAD {(summary.nad ?? 0).toLocaleString()}
              </span>
              <span className="chip valid">Valid {summary.valid.toLocaleString()}</span>
              <span className="chip invalid">
                Invalid {summary.invalid.toLocaleString()}
              </span>
              <span className="chip unreachable">
                Unreachable {summary.unreachable.toLocaleString()}
              </span>
            </div>
          </div>

          <div className="toolbar">
            {FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                className={`filter-btn ${filter === f.id ? "active" : ""}`}
                onClick={() => setFilter(f.id)}
              >
                {f.label}
              </button>
            ))}
            <button
              type="button"
              className="btn btn-ghost"
              style={{ marginLeft: "auto", padding: "0.4rem 0.9rem" }}
              disabled={exportCount === 0}
              onClick={() => {
                if (filter === "all") {
                  // concat avoids [...huge, ...huge] stack overflows
                  const all = []
                    .concat(
                      domainLists.success || [],
                      domainLists.redirect || [],
                      domainLists.error || [],
                      domainLists.not_found || [],
                      domainLists.nad || [],
                      domainLists.valid || [],
                      domainLists.invalid || [],
                      domainLists.unreachable || []
                    );
                  downloadDomainStrings(all, "all");
                } else {
                  downloadDomainStrings(domainLists[filter] || [], filter);
                }
              }}
            >
              Export current filter ({exportCount.toLocaleString()})
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              style={{ padding: "0.4rem 0.9rem" }}
              onClick={() => {
                setMergeOpen(true);
                setMergeNote("");
                setError("");
                mergeInputRef.current?.click();
              }}
            >
              Merge files → TXT
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              style={{ padding: "0.4rem 0.9rem" }}
              disabled={storageUploading || uploadListing}
              onClick={openStorageUploadPanel}
            >
              {storageUploading ? "Uploading…" : "Upload"}
            </button>
          </div>

          <div className="export-row">
            <span className="export-label">Export domain lists</span>
            <button
              type="button"
              className="btn btn-ghost export-btn success"
              disabled={domainLists.success.length === 0}
              onClick={() => downloadDomainStrings(domainLists.success, "success")}
            >
              Success CSV ({domainLists.success.length.toLocaleString()})
            </button>
            <button
              type="button"
              className="btn btn-ghost export-btn redirect"
              disabled={domainLists.redirect.length === 0}
              onClick={() => downloadDomainStrings(domainLists.redirect, "redirect")}
            >
              Redirect CSV ({domainLists.redirect.length.toLocaleString()})
            </button>
            <button
              type="button"
              className="btn btn-ghost export-btn error"
              disabled={domainLists.error.length === 0}
              onClick={() => downloadDomainStrings(domainLists.error, "error")}
            >
              Error CSV ({domainLists.error.length.toLocaleString()})
            </button>
            <button
              type="button"
              className="btn btn-ghost export-btn not_found"
              disabled={domainLists.not_found.length === 0}
              onClick={() => downloadDomainStrings(domainLists.not_found, "not_found")}
            >
              Not found CSV ({domainLists.not_found.length.toLocaleString()})
            </button>
            <button
              type="button"
              className="btn btn-ghost export-btn nad"
              disabled={(domainLists.nad || []).length === 0}
              onClick={() => downloadDomainStrings(domainLists.nad || [], "nad")}
            >
              NAD CSV ({(domainLists.nad || []).length.toLocaleString()})
            </button>
          </div>

          <div className="table-wrap">
            {filtered.length === 0 ? (
              <div className="empty">No domains in the preview for this filter yet.</div>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Domain</th>
                    <th>Status</th>
                    <th>HTTP</th>
                    <th>Details</th>
                    <th>DNS / MX</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((r, i) => (
                    <tr key={`${r.domain}-${i}`}>
                      <td className="domain-cell">{r.domain}</td>
                      <td>
                        <span className={`badge ${r.status}`}>{statusLabel(r.status)}</span>
                      </td>
                      <td className="mono">
                        {r.httpStatus != null ? (
                          <span className={r.httpOk ? "http-ok" : ""}>{r.httpStatus}</span>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td className="muted">{r.reason}</td>
                      <td className="mono">
                        {(r.ipAddresses || []).length > 0 && (
                          <div>{r.ipAddresses.slice(0, 3).join(", ")}</div>
                        )}
                        {(r.mxHosts || []).length > 0 && (
                          <div className="muted">MX: {r.mxHosts.slice(0, 2).join(", ")}</div>
                        )}
                        {!r.hasDns && !r.hasMx && <span className="muted">—</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </section>
      )}

      <p className="footer-note">
        <strong>Split & Queue</strong> auto-splits large files, <strong>auto-saves every batch</strong>,
        and also saves if the tab closes or the laptop sleeps — so you can resume without clicking Stop.
        Keep <code>npm run dev</code> running on the same port.
      </p>
    </div>
  );
}
