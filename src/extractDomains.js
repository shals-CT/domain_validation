const DOMAIN_REGEX =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

export function normalizeDomain(raw) {
  if (!raw || typeof raw !== "string") return "";

  let value = raw.trim().toLowerCase();
  if (!value) return "";

  value = value.replace(/^["']|["']$/g, "");

  try {
    if (value.includes("://") || value.startsWith("www.")) {
      const url = new URL(value.includes("://") ? value : `http://${value}`);
      value = url.hostname;
    }
  } catch {
    // plain host
  }

  value = value.split("/")[0].split("?")[0].split("#")[0];
  value = value.replace(/:\d+$/, "");
  value = value.replace(/^\.+|\.+$/g, "");

  return value;
}

function isValidDomainFormat(domain) {
  if (!domain) return false;
  if (domain.length > 253) return false;
  return DOMAIN_REGEX.test(domain);
}

/** Extract unique domains from CSV or TXT text content (browser-side). */
export function extractDomains(content, type = "txt") {
  const found = [];

  if (type === "csv") {
    const lines = content.split(/\r?\n/).filter((l) => l.trim());
    if (lines.length === 0) return [];

    const parseRow = (line) => {
      const cells = [];
      let current = "";
      let inQuotes = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
          inQuotes = !inQuotes;
        } else if (ch === "," && !inQuotes) {
          cells.push(current.trim());
          current = "";
        } else {
          current += ch;
        }
      }
      cells.push(current.trim());
      return cells;
    };

    const header = parseRow(lines[0]).map((h) =>
      h.replace(/^["']|["']$/g, "").toLowerCase()
    );
    const domainCol = header.findIndex((h) =>
      /^(domain|domains|host|hostname|url|website|site|fqdn)$/.test(h)
    );

    const start = domainCol >= 0 ? 1 : 0;
    for (let i = start; i < lines.length; i++) {
      const cells = parseRow(lines[i]);
      if (domainCol >= 0) {
        const d = normalizeDomain(cells[domainCol] || "");
        if (d) found.push(d);
      } else {
        for (const cell of cells) {
          const d = normalizeDomain(cell);
          if (d && (d.includes(".") || isValidDomainFormat(d))) {
            found.push(d);
          }
        }
      }
    }
  } else {
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) continue;
      const d = normalizeDomain(trimmed);
      if (d) found.push(d);
    }
  }

  // Array.from avoids stack overflow from [...hugeSet] on large lists
  return Array.from(new Set(found));
}

export function readFileAsText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Could not read the file in the browser."));
    reader.readAsText(file);
  });
}
