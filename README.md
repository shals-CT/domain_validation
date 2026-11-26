# Domain Validity

Check whether domains are valid by verifying **format** and **DNS resolution** (A/AAAA and MX records).

## Features

- Single domain check
- Bulk check from **CSV**, **TXT**, or **ZIP** files (up to 2M domains, 50 MB)
- Parallel DNS checks (adaptive concurrency for larger lists)
- **Batch processing** for large files (100 domains per batch, live progress/ETA, stop anytime)
- **Split & Queue** mode: auto-split ~1M files into parts (25k/50k/100k), **auto-save every batch** (and on tab close / sleep), and **resume** later
- Summary counts: valid / invalid / unreachable
- Export results as CSV

## Quick start

```bash
npm install
npm run dev
```

Open [http://localhost:5173](http://localhost:5173). The API runs on port `3001`.

## Production

```bash
npm run build
npm start
```

Then open [http://localhost:3001](http://localhost:3001).

## Input formats

| Input | How it works |
|-------|----------------|
| Single domain | Type a host or URL (e.g. `example.com` or `https://www.example.com`) |
| `.txt` | One domain per line (`#` comments allowed) |
| `.csv` | Uses a column named `domain` / `url` / `website` when present; otherwise scans all cells |
| `.zip` | Unzipped on the server; every `.csv` / `.txt` inside is scanned |

Sample files: `sample-domains.txt`, `sample-domains.csv`.

## Status meanings

| Status | Meaning |
|--------|---------|
| **Success** | Format OK + DNS/MX found + **HTTP 200** |
| **Redirect** | Format OK + DNS/MX found + **HTTP 301 or 302** |
| **Error** | Format OK + DNS/MX found + **HTTP 400 or 404** |
| **NAD** | Format OK + DNS/MX found + **HTTP 502 or 503** |
| **Valid** | Format OK + DNS/MX found, other HTTP status |
| **Invalid** | Bad syntax |
| **Unreachable** | Format OK but no DNS/MX records |
