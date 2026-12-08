# Google Drive PDF Screenshot

## Environment
- Linux (no GUI / headless Chrome)
- Node.js + Puppeteer (ESM — `capture.mjs`)

## Google Drive PDF Viewer Architecture

### Key Findings
1. **View-only**: The PDF is view-only. No download endpoint returns actual
   PDF data. `/uc?export=download&id=...` and `/uc?export=view&id=...` return
   HTML confirmation / virus-scan pages, not PDF data.
2. **Viewer resource id (RID)**: The viewer fetches pre-rendered page images
   from `https://drive.google.com/viewer/img?id=<RID>&page=N&w=<width>`
   (N is **0-based**). The RID is **session-bound** — capture it from a live
   browser session and reuse it only while that session (cookies) is valid.
3. **Page count**: `https://drive.google.com/viewer/meta?id=<RID>` returns the
   total page count. The response is prefixed with `)]}'` — parse by slicing
   from the first `{`.
4. **Page navigation (screenshot mode)**: The page-number input is
   **React-controlled**. Plain `keyboard.type()` (even triple-click + type +
   Enter) is silently dropped. Set the value with the native setter —
   `Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, n)`
   — dispatch `new Event('input', {bubbles: true})`, then press Enter. Verify
   by reading the input's `aria-label` back ("Page N of M").
5. **Page count detection (screenshot mode)**: search text / `aria-label` for
   "Page <current> of <total>".
6. **Sign-in text is normal**: the Drive header always contains a "Sign in"
   link even when a public view-only file renders fine. Do NOT use it to
   detect a sign-in wall — check for "too large to preview" / virus-scan
   strings, and confirm the viewer loaded by the presence of the RID.

### Silent Failure Modes (must verify)
- **Window-crop base-render**: `viewer/img` can ignore the requested width and
  return a fixed ~793×1123 px render that CROPS THE TOP AND RIGHT of the page
  (left/bottom preserved). Fingerprint: the same pixel dimensions on every
  page, including clearly-landscape pages. Detection: median page width <
  1600 px → hard-fail (a legitimate render tracks `w`).
- **Hung fetch**: undici `fetch` can hang indefinitely on some pages (large
  A3). Always wrap each fetch in a timeout (`AbortSignal.timeout(30000)`).
- **Broken pre-rendered page**: individual pages can 400/500 at every width.
  Transient (different pages fail per retry) → retry across widths.
  Deterministic (same pages fail every run, in-page fssid replay also fails,
  thumbnails show gray "!" boxes) → server-side, not retrievable anonymously.
- **Files > ~100 MB**: the viewer refuses to preview them and the anonymous
  download endpoint fails. A signed-in account is required.

### Script Strategy (`capture.mjs`)
- **HTTP fast path (default, `--mode auto|http`)**: one Chrome launch to grab
  the RID, then plain-HTTP `viewer/img` fetches with a 3-worker pool,
  per-fetch 30 s timeouts, width fallback (`2000,1800,1600,800`), and a
  circuit pause (15 s after 8 consecutive failures).
- **Screenshot fallback (`--mode auto|screenshot`)**: when no RID appears,
  capture viewport screenshots page-by-page using the React-safe native value
  setter.
- **Resume**: `status.json` records per-file status; re-runs skip `pages_ok`
  files and re-fetch only missing pages on `partial` files.
- **Verify**: median page width gate + unique per-page hash check.
- **Exit codes**: 0 ok, 1 generic/partial, 2 auth (no RID + sign-in wall),
  3 not retrievable (too large / virus scan).

### File Structure
```
capture.mjs       - Main script (ESM)
package.json      - Node.js project config (puppeteer dep)
screenshots/      - Output directory (gitignored)
```

### Usage
```bash
node capture.mjs --file-id <ID> --output <DIR> [options]
```

### Known Limitations
- The RID is session-bound; the browser must stay open (or cookies reused)
  for the HTTP fetches.
- Screenshot mode is slower and lower-resolution than the HTTP path; it is a
  fallback, not the primary route.
