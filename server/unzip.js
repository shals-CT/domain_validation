import AdmZip from "adm-zip";
import path from "node:path";
import { extractDomains } from "./validate.js";
import { mapPool } from "./parallel.js";

const TEXT_EXT = new Set([".csv", ".txt", ".text"]);

function isZipName(name = "") {
  return name.toLowerCase().endsWith(".zip");
}

function isTextEntry(entryName = "") {
  const base = path.basename(entryName);
  if (!base || base.startsWith(".") || base.startsWith("__MACOSX")) return false;
  const ext = path.extname(base).toLowerCase();
  return TEXT_EXT.has(ext);
}

/**
 * Unzip a buffer and collect domains from every .csv / .txt entry inside.
 * Parses entries in parallel for larger archives.
 */
export async function domainsFromZip(buffer) {
  let zip;
  try {
    zip = new AdmZip(buffer);
  } catch {
    throw new Error("Could not open ZIP file. The archive may be corrupt.");
  }

  const entries = zip.getEntries().filter(
    (entry) => !entry.isDirectory && isTextEntry(entry.entryName)
  );

  if (!entries.length) {
    throw new Error("No .csv or .txt files found inside the ZIP.");
  }

  const parsed = await mapPool(entries, Math.min(8, entries.length), (entry) => {
    const content = entry.getData().toString("utf8");
    if (!content.trim()) {
      return { domains: [], fileName: null };
    }

    const ext = path.extname(entry.entryName).toLowerCase();
    const type = ext === ".csv" ? "csv" : "txt";
    const domains = extractDomains(content, type);

    return {
      domains,
      fileName: domains.length > 0 ? path.basename(entry.entryName) : null,
    };
  });

  const domains = [];
  const sourceFiles = [];

  for (const item of parsed) {
    if (item.fileName) sourceFiles.push(item.fileName);
    domains.push(...item.domains);
  }

  if (sourceFiles.length === 0) {
    throw new Error(
      "No .csv or .txt files with domains found inside the ZIP."
    );
  }

  return {
    domains: [...new Set(domains)],
    sourceFiles,
  };
}

export { isZipName };
