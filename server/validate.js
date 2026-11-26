import dns from "node:dns/promises";

const DOMAIN_REGEX =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

const HTTP_TIMEOUT_MS = 6000;
const USER_AGENT = "DomainValidityBot/1.0 (+local checker)";

/** Strip protocol, path, port, and www. noise from a raw value. */
export function normalizeDomain(raw) {
  if (!raw || typeof raw !== "string") return "";

  let value = raw.trim().toLowerCase();
  if (!value) return "";

  // Remove surrounding quotes (common in CSV)
  value = value.replace(/^["']|["']$/g, "");

  // Extract from URL-like strings
  try {
    if (value.includes("://") || value.startsWith("www.")) {
      const url = new URL(value.includes("://") ? value : `http://${value}`);
      value = url.hostname;
    }
  } catch {
    // fall through — treat as plain host
  }

  // Strip path / query leftovers and port
  value = value.split("/")[0].split("?")[0].split("#")[0];
  value = value.replace(/:\d+$/, "");
  value = value.replace(/^\.+|\.+$/g, "");

  return value;
}

export function isValidDomainFormat(domain) {
  if (!domain) return false;
  if (domain.length > 253) return false;
  return DOMAIN_REGEX.test(domain);
}

/**
 * Extract domains from CSV or plain text content.
 * CSV: scans every cell; prefers a column named domain/domains/host/url/website if present.
 * TXT: one value per non-empty, non-comment line.
 */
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

  return [...new Set(found)];
}

function baseResult(domain, started) {
  return {
    domain,
    hasDns: false,
    hasMx: false,
    ipAddresses: [],
    mxHosts: [],
    httpStatus: null,
    httpOk: false,
    httpUrl: null,
    redirectTo: null,
    checkedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
  };
}

/**
 * Probe HTTPS then HTTP without auto-following redirects,
 * so we can detect 301 / 302 / 400 / 404 / 502 / 503 explicitly.
 */
export async function checkHttpStatus(domain) {
  const urls = [`https://${domain}/`, `http://${domain}/`];

  for (const url of urls) {
    try {
      const result = await requestStatus(url);
      if (result.httpStatus != null) {
        return result;
      }
    } catch {
      // try next scheme
    }
  }

  return {
    httpStatus: null,
    httpOk: false,
    httpUrl: null,
    redirectTo: null,
    httpError: "HTTP request failed",
  };
}

async function requestStatus(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
  const headers = { "User-Agent": USER_AGENT, Accept: "*/*" };

  try {
    // redirect: "manual" so 301/302 are visible (not auto-followed)
    let res = await fetch(url, {
      method: "HEAD",
      redirect: "manual",
      signal: controller.signal,
      headers,
    });

    // Some hosts reject HEAD — fall back to GET
    if (
      res.status === 405 ||
      res.status === 501 ||
      res.status === 403 ||
      res.status === 0
    ) {
      res = await fetch(url, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers,
      });
    }

    const location = res.headers?.get?.("location") || null;

    return {
      httpStatus: res.status,
      httpOk: res.status === 200,
      httpUrl: url,
      redirectTo: location,
      httpError: null,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Map HTTP status to result status after format + DNS/MX passed. */
export function statusFromHttp(httpStatus) {
  if (httpStatus === 200) {
    return { status: "success", reason: "Format + DNS/MX OK · HTTP 200" };
  }
  if (httpStatus === 301 || httpStatus === 302) {
    return {
      status: "redirect",
      reason: `Format + DNS/MX OK · HTTP ${httpStatus} redirect`,
    };
  }
  if (httpStatus === 400 || httpStatus === 404) {
    return {
      status: "error",
      reason: `Format + DNS/MX OK · HTTP ${httpStatus} error`,
    };
  }
  if (httpStatus === 502 || httpStatus === 503) {
    return {
      status: "nad",
      reason: `Format + DNS/MX OK · HTTP ${httpStatus} NAD`,
    };
  }
  return null;
}

export async function validateDomain(rawDomain) {
  const domain = normalizeDomain(rawDomain);
  const started = Date.now();

  if (!domain) {
    return {
      ...baseResult(rawDomain || "", started),
      status: "invalid",
      reason: "Empty domain",
    };
  }

  if (!isValidDomainFormat(domain)) {
    return {
      ...baseResult(domain, started),
      status: "invalid",
      reason: "Invalid domain format",
    };
  }

  let ipAddresses = [];
  let hasDns = false;
  let hasMx = false;
  let mxHosts = [];

  try {
    const [aResult, aaaaResult, mxResult] = await Promise.allSettled([
      dns.resolve4(domain),
      dns.resolve6(domain),
      dns.resolveMx(domain),
    ]);

    if (aResult.status === "fulfilled") {
      ipAddresses = ipAddresses.concat(aResult.value);
      hasDns = true;
    }
    if (aaaaResult.status === "fulfilled") {
      ipAddresses = ipAddresses.concat(aaaaResult.value);
      hasDns = true;
    }
    if (mxResult.status === "fulfilled" && mxResult.value.length > 0) {
      hasMx = true;
      mxHosts = mxResult.value
        .sort((a, b) => a.priority - b.priority)
        .map((m) => m.exchange);
    }

    if (!hasDns && !hasMx) {
      return {
        ...baseResult(domain, started),
        status: "unreachable",
        reason: "No DNS or MX records found",
        hasDns: false,
        hasMx: false,
        ipAddresses: [],
        mxHosts: [],
      };
    }

    // Format OK + DNS/MX found → classify by HTTP status
    const http = await checkHttpStatus(domain);
    const common = {
      domain,
      hasDns,
      hasMx,
      ipAddresses,
      mxHosts,
      httpStatus: http.httpStatus,
      httpOk: http.httpOk,
      httpUrl: http.httpUrl,
      redirectTo: http.redirectTo || null,
      checkedAt: new Date().toISOString(),
      durationMs: Date.now() - started,
    };

    const mapped = statusFromHttp(http.httpStatus);
    if (mapped) {
      const reason =
        mapped.status === "redirect" && http.redirectTo
          ? `${mapped.reason} → ${http.redirectTo}`
          : mapped.reason;
      return { ...common, status: mapped.status, reason };
    }

    const httpNote =
      http.httpStatus != null
        ? `HTTP ${http.httpStatus}`
        : http.httpError || "HTTP unreachable";

    return {
      ...common,
      status: "valid",
      reason: hasDns
        ? `DNS OK · ${httpNote}`
        : `MX OK · ${httpNote}`,
    };
  } catch (err) {
    return {
      ...baseResult(domain, started),
      status: "unreachable",
      reason: err?.code === "ENOTFOUND" ? "Domain not found" : "DNS lookup failed",
    };
  }
}
