# Google Drive PDF Screenshot

Captures individual pages from a Google Drive PDF viewer as PNG images.
Built for **view-only** PDFs where the download endpoint is disabled.

Two capture paths:

- **HTTP fast path (default)** — one Chrome launch acquires the viewer's
  resource id (RID), then the viewer's pre-rendered page images are fetched
  over plain HTTP (`viewer/img`) with per-fetch timeouts, width fallback, and
  a circuit pause. Hundreds of pages in minutes, no browser per page.
- **Screenshot fallback** — when no RID appears (viewer wall, auth issue),
  pages are captured as viewport screenshots using the React-safe native
  value setter for the page input (plain keyboard typing is silently dropped
  by the viewer).

## Usage

```bash
npm install
node capture.mjs --file-id <ID> --output <DIR> [options]
```

### Parameters

| Flag | Required | Default | Description |
|------|----------|---------|-------------|
| `--file-id` | Yes | - | Google Drive file ID (from the URL) |
| `--output` | Yes | - | Output directory (created if missing) |
| `--profile` | No | `~/.gdrive-chrome-profile` | Chrome user data dir with Google cookies |
| `--mode` | No | `auto` | `auto` \| `http` \| `screenshot` |
| `--width` | No | `2000` | Requested image width (px) |
| `--widths` | No | `<width>,1800,1600,800` | Comma-separated width fallback list |
| `--workers` | No | `3` | Concurrent fetch workers |
| `--timeout` | No | `30000` | Per-fetch timeout (ms) |
| `--start-page` | No | `1` | First page to capture |
| `--end-page` | No | last | Last page to capture |
| `--verify` | No | `true` | Verify page widths + unique hashes |
| `--zoom` | No | `50` | Zoom % (screenshot mode only) |
| `--viewport-width` | No | `1280` | Viewport width (screenshot mode only) |
| `--viewport-height` | No | `1600` | Viewport height (screenshot mode only) |
| `--delay` | No | `1500` | Page navigation delay ms (screenshot mode only) |
| `--chrome-flags` | No | - | Extra Chrome flags (space-separated) |

### Exit codes

| Code | Meaning |
|------|---------|
| `0` | Success — all requested pages captured |
| `1` | Generic failure (capture error, verify failure, partial pages) |
| `2` | Auth failure (no RID + sign-in wall — profile session is dead) |
| `3` | File not retrievable (too large to preview, virus scan, etc.) |

## Output

- `page_NNN.png` (or `.webp`) — one file per page, zero-padded
- `manifest.json` — page count, per-page hash/size/width/height, mode, widths
- `status.json` — per-file status for resume (`pending` / `pages_ok` / `partial` / `fail`)
- `fetch.log` — per-fetch debug log (HTTP path)

Re-running against the same `--output` skips files already `pages_ok`
(resume). Partial files re-fetch only the missing pages.

## First-Time Setup: Authenticate Chrome

The HTTP path needs a Chrome profile with Google cookies (for signed-in /
restricted files; public view-only files work anonymously). Set up once:

```bash
mkdir -p ~/.gdrive-chrome-profile
google-chrome --user-data-dir=$HOME/.gdrive-chrome-profile --no-first-run &
# Navigate to your Google Drive PDF, log in if prompted, then close Chrome.
```

## How It Works

1. Launches headless Chrome with the authenticated user data dir.
2. Navigates to `https://drive.google.com/file/d/<ID>/view`.
3. Captures the viewer resource id (RID) from the first `viewer/img` request.
4. Detects viewer walls ("too large to preview", virus scan) and sign-in walls.
5. **HTTP path:** reads total page count from `viewer/meta`, then fetches each
   page image via `viewer/img?id=<RID>&page=N&w=<width>` (N is 0-based) with a
   worker pool, per-fetch timeouts, width fallback, and a circuit pause.
6. **Screenshot path (fallback):** sets zoom, reads total pages, navigates via
   the page-number input (native value setter + `input` event + Enter), and
   screenshots each page.
7. Verifies: median page width (catches the silent ~793×1123 window-crop
   base-render) and unique per-page hashes.
8. Writes the manifest and status.

## Troubleshooting

- **Sign-in page instead of PDF** — the profile's Google session expired.
  Re-authenticate with the headful command above, then re-run.
- **`verify: median width < 1600px`** — the viewer served the base-render
  window-crop. Do NOT assemble. Re-probe widths (`--widths 2000,1800,800`) and
  re-fetch at a width whose probe comes back full-size.
- **Duplicate page hashes** (screenshot mode) — page navigation is failing.
  Increase `--delay` (e.g. `3000`).
- **Chrome crashes / "Target closed"** — reduce viewport size or add
  `--chrome-flags '--disable-dev-shm-usage --disable-gpu-memory-buffer-video-frames'`.
