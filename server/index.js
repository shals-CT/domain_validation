import "dotenv/config";
import express from "express";
import cors from "cors";
import dns from "node:dns/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import multer from "multer";
import { extractDomains, validateDomain } from "./validate.js";
import { domainsFromZip, isZipName } from "./unzip.js";
import { concurrencyForCount, mapPool } from "./parallel.js";
import {
  listRawFiles,
  listParsedFiles,
  downloadRawFile,
  uploadParsedFile,
  deleteAllRawFiles,
} from "./storageBox.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const isProd = process.env.NODE_ENV === "production";
const PORT = process.env.PORT || 3001;

const MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MB
const MAX_STORAGE_UPLOAD_BYTES = 500 * 1024 * 1024; // 500 MB for storage-box push
const MAX_DOMAINS = 2000000; // support very large blackbook files
const MAX_CHUNK = 200; // domains per batch request

const app = express();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_BYTES },
});
const storageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_STORAGE_UPLOAD_BYTES },
});

app.use(cors());
app.use(express.json({ limit: "5mb" }));

function uploadSingle(req, res, next) {
  upload.single("file")(req, res, (err) => {
    if (!err) return next();

    if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
      return res.status(400).json({
        error: `File is too large. Maximum allowed size is ${MAX_FILE_BYTES / (1024 * 1024)} MB.`,
      });
    }

    return res.status(400).json({
      error: err.message || "File upload failed.",
    });
  });
}

dns.setServers(["8.8.8.8", "1.1.1.1"]);

async function parseUploadedDomains(file) {
  const name = (file.originalname || "").toLowerCase();
  const mime = file.mimetype || "";
  const isZip =
    isZipName(name) ||
    mime === "application/zip" ||
    mime === "application/x-zip-compressed";
  const isCsv = name.endsWith(".csv") || mime.includes("csv");
  const isTxt =
    name.endsWith(".txt") ||
    name.endsWith(".text") ||
    mime.startsWith("text/");

  if (!isZip && !isCsv && !isTxt) {
    const err = new Error(
      "Unsupported file type. Upload a .csv, .txt, or .zip file."
    );
    err.status = 400;
    throw err;
  }

  let domains = [];
  let sourceFiles = [];

  if (isZip) {
    const unzipped = await domainsFromZip(file.buffer);
    domains = unzipped.domains;
    sourceFiles = unzipped.sourceFiles;
  } else {
    const content = file.buffer.toString("utf8");
    domains = extractDomains(content, isCsv ? "csv" : "txt");
  }

  return { domains, sourceFiles, fileName: file.originalname };
}

async function checkDomains(domains) {
  const unique = [
    ...new Set(domains.map((d) => d.trim().toLowerCase()).filter(Boolean)),
  ];
  const concurrency = concurrencyForCount(unique.length);
  const started = Date.now();

  const results = await mapPool(unique, concurrency, (domain) =>
    validateDomain(domain)
  );

  return {
    results,
    concurrency,
    durationMs: Date.now() - started,
  };
}

function buildSummary(results) {
  return {
    total: results.length,
    success: results.filter((r) => r.status === "success").length,
    redirect: results.filter((r) => r.status === "redirect").length,
    error: results.filter((r) => r.status === "error").length,
    not_found: results.filter((r) => r.status === "not_found").length,
    nad: results.filter((r) => r.status === "nad").length,
    valid: results.filter((r) => r.status === "valid").length,
    invalid: results.filter((r) => r.status === "invalid").length,
    unreachable: results.filter((r) => r.status === "unreachable").length,
  };
}

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, maxDomains: MAX_DOMAINS, maxChunk: MAX_CHUNK });
});

app.post("/api/validate", async (req, res) => {
  try {
    const { domain, domains } = req.body || {};
    let list = [];

    if (typeof domain === "string" && domain.trim()) {
      list = [domain];
    } else if (Array.isArray(domains)) {
      list = domains;
    } else {
      return res.status(400).json({ error: "Provide a domain or domains array." });
    }

    if (list.length > MAX_CHUNK) {
      return res.status(400).json({
        error: `Maximum ${MAX_CHUNK} domains per chunk. Use chunk processing for larger lists.`,
      });
    }

    const { results, concurrency, durationMs } = await checkDomains(list);

    res.json({
      summary: buildSummary(results),
      results,
      concurrency,
      durationMs,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Validation failed. Please try again." });
  }
});

/** Validate one chunk of domains (used by frontend chunk processor). */
app.post("/api/validate-chunk", async (req, res) => {
  try {
    const { domains, chunkIndex = 0, totalChunks = 1 } = req.body || {};

    if (!Array.isArray(domains) || domains.length === 0) {
      return res.status(400).json({ error: "Provide a domains array for this chunk." });
    }

    if (domains.length > MAX_CHUNK) {
      return res.status(400).json({
        error: `Chunk too large. Maximum ${MAX_CHUNK} domains per chunk.`,
      });
    }

    const { results, concurrency, durationMs } = await checkDomains(domains);

    res.json({
      chunkIndex,
      totalChunks,
      chunkSize: domains.length,
      summary: buildSummary(results),
      results,
      concurrency,
      durationMs,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Chunk validation failed. Please try again." });
  }
});

/** Extract domains only — first step of chunk processing. */
app.post("/api/extract-file", uploadSingle, async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "No file uploaded." });
    }

    const { domains, sourceFiles, fileName } = await parseUploadedDomains(
      req.file
    );

    if (domains.length === 0) {
      return res.status(400).json({ error: "No domains found in the file." });
    }

    if (domains.length > MAX_DOMAINS) {
      return res.status(400).json({
        error: `File has ${domains.length} domains; maximum is ${MAX_DOMAINS}.`,
        extracted: domains.length,
      });
    }

    const chunkSize = Math.min(
      MAX_CHUNK,
      Math.max(50, Number(req.query.chunkSize) || MAX_CHUNK)
    );
    const totalChunks = Math.ceil(domains.length / chunkSize);

    res.json({
      fileName,
      extracted: domains.length,
      domains,
      chunkSize,
      totalChunks,
      ...(sourceFiles.length > 0 ? { sourceFiles } : {}),
    });
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({
      error: err.message || "Could not read domains from file.",
    });
  }
});

app.post("/api/validate-file", uploadSingle, async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "No file uploaded." });
    }

    const { domains, sourceFiles, fileName } = await parseUploadedDomains(
      req.file
    );

    if (domains.length === 0) {
      return res.status(400).json({ error: "No domains found in the file." });
    }

    if (domains.length > MAX_DOMAINS) {
      return res.status(400).json({
        error: `File has ${domains.length} domains; maximum is ${MAX_DOMAINS}.`,
        extracted: domains.length,
      });
    }

    // Large files should use extract + chunk endpoints
    if (domains.length > MAX_CHUNK) {
      return res.status(400).json({
        error: "Large file detected. The app will use chunk processing automatically.",
        extracted: domains.length,
        useChunking: true,
        totalChunks: Math.ceil(domains.length / MAX_CHUNK),
      });
    }

    const { results, concurrency, durationMs } = await checkDomains(domains);

    res.json({
      summary: buildSummary(results),
      results,
      fileName,
      extracted: domains.length,
      concurrency,
      durationMs,
      ...(sourceFiles.length > 0 ? { sourceFiles } : {}),
    });
  } catch (err) {
    console.error(err);
    const message =
      err?.message && /zip|archive|\.csv|\.txt/i.test(err.message)
        ? err.message
        : "File validation failed. Please try again.";
    res
      .status(
        err.status ||
          (err?.message?.includes("zip") || err?.message?.includes("ZIP")
            ? 400
            : 500)
      )
      .json({ error: message });
  }
});

function storageUploadSingle(req, res, next) {
  storageUpload.single("file")(req, res, (err) => {
    if (!err) return next();

    if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
      return res.status(400).json({
        error: `File is too large. Maximum for storage upload is ${MAX_STORAGE_UPLOAD_BYTES / (1024 * 1024)} MB.`,
      });
    }

    return res.status(400).json({
      error: err.message || "Storage upload failed.",
    });
  });
}

/** List files in storage-box raw folder (for Download). */
app.get("/api/storage/list", async (_req, res) => {
  try {
    const listing = await listRawFiles();
    res.json(listing);
  } catch (err) {
    console.error("storage list:", err);
    res.status(err.status || 500).json({
      error: err.message || "Could not list storage-box files.",
    });
  }
});

/** List files in storage-box parsed folder (uploads). */
app.get("/api/storage/list-parsed", async (_req, res) => {
  try {
    const listing = await listParsedFiles();
    res.json(listing);
  } catch (err) {
    console.error("storage list-parsed:", err);
    res.status(err.status || 500).json({
      error: err.message || "Could not list parsed folder on storage box.",
    });
  }
});

/** Delete all files in storage-box raw folder. */
app.post("/api/storage/delete-all-raw", async (_req, res) => {
  try {
    const result = await deleteAllRawFiles();
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error("storage delete-all-raw:", err);
    res.status(err.status || 500).json({
      error: err.message || "Could not delete raw files on storage box.",
    });
  }
});

/** Download one file from storage-box raw folder, then delete it remotely. */
app.get("/api/storage/download", async (req, res) => {
  try {
    const name = String(req.query.name || "").trim();
    if (!name) {
      return res.status(400).json({ error: "Provide ?name=filename" });
    }
    const { fileName, buffer, deleted, remotePath } = await downloadRawFile(
      name,
      { deleteAfter: true }
    );
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${fileName.replace(/"/g, "")}"`
    );
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Length", buffer.length);
    res.setHeader("X-Storage-Deleted", deleted ? "1" : "0");
    if (remotePath) res.setHeader("X-Storage-Path", remotePath);
    res.send(buffer);
  } catch (err) {
    console.error("storage download:", err);
    res.status(err.status || 500).json({
      error: err.message || "Could not download from storage box.",
    });
  }
});

/** Upload a file to storage-box parsed folder. */
app.post("/api/storage/upload", storageUploadSingle, async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "No file selected to upload." });
    }
    const result = await uploadParsedFile(
      req.file.originalname,
      req.file.buffer
    );
    res.json({
      ok: true,
      ...result,
      path: process.env.STORAGE_BOX_UPLOAD_PATH,
    });
  } catch (err) {
    console.error("storage upload:", err);
    res.status(err.status || 500).json({
      error: err.message || "Could not upload to storage box.",
    });
  }
});

if (isProd) {
  const dist = path.join(__dirname, "..", "dist");
  app.use(express.static(dist));
  app.get("*", (_req, res) => {
    res.sendFile(path.join(dist, "index.html"));
  });
}

app.listen(PORT, () => {
  console.log(`Domain Validity API listening on http://localhost:${PORT}`);
});
