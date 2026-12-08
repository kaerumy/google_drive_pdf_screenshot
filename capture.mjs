#!/usr/bin/env node
/**
 * Google Drive PDF page capture — RID fast path + screenshot fallback.
 *
 * Primary path (auto/http mode): one Chrome launch to acquire the viewer
 * resource id (RID), then plain-HTTP fetches of the viewer's pre-rendered
 * page images (viewer/img) with per-fetch timeouts, width fallback, and a
 * circuit pause. Fast: hundreds of pages in minutes, no browser per page.
 *
 * Fallback path (auto/screenshot mode): when no RID appears (viewer wall,
 * auth issue), capture viewport screenshots page-by-page using the
 * React-safe native value setter for the page input (plain keyboard typing
 * is silently dropped by the viewer).
 *
 * Usage:
 *   node capture.mjs --file-id <ID> --output <DIR> [options]
 *
 * Exit codes:
 *   0  success (all requested pages captured)
 *   1  generic failure (capture error, verify failure, partial pages)
 *   2  auth failure (no RID + sign-in wall — profile session is dead)
 *   3  file not retrievable (too large to preview, virus scan, etc.)
 */

import puppeteer from 'puppeteer';
import { mkdir, writeFile, readFile, unlink } from 'fs/promises';
import { existsSync, statSync, appendFileSync, readFileSync, writeFileSync } from 'fs';
import { createHash } from 'crypto';
import { resolve, join } from 'path';

// ── CLI Argument Parsing ──────────────────────────────────────────────

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        args[key] = next;
        i++;
      } else {
        args[key] = true;
      }
    }
  }
  return args;
}

const args = parseArgs(process.argv);

// ── Configuration ─────────────────────────────────────────────────────

const CONFIG = {
  fileId: args['file-id'],
  output: args.output,
  profile: args.profile || (process.env.HOME + '/.gdrive-chrome-profile'),
  mode: args.mode || 'auto', // auto | http | screenshot
  width: parseInt(args.width || '2000', 10),
  workers: parseInt(args.workers || '3', 10),
  timeout: parseInt(args.timeout || '30000', 10),
  startPage: parseInt(args['start-page'] || '1', 10),
  endPage: args['end-page'] ? parseInt(args['end-page'], 10) : null,
  verify: args.verify !== 'false' && args.verify !== false,
  // Screenshot fallback mode only:
  zoom: parseInt(args.zoom || '50', 10),
  viewportWidth: parseInt(args['viewport-width'] || '1280', 10),
  viewportHeight: parseInt(args['viewport-height'] || '1600', 10),
  delay: parseInt(args.delay || '1500', 10),
  chromeFlags: [
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-gpu-memory-buffer-video-frames',
    '--disable-extensions',
    '--no-first-run',
    '--no-default-browser-check',
  ],
};

// Width fallback list: requested width first, then common fallbacks (deduped)
if (args['widths']) {
  CONFIG.widths = args['widths'].split(',').map(w => parseInt(w.trim(), 10)).filter(w => !isNaN(w));
} else {
  CONFIG.widths = [...new Set([CONFIG.width, 1800, 1600, 800])];
}

// Append user-supplied chrome flags
if (args['chrome-flags']) {
  CONFIG.chromeFlags = CONFIG.chromeFlags.concat(
    args['chrome-flags'].split(/\s+/).filter(Boolean)
  );
}

if (!CONFIG.fileId) {
  console.error('Usage: node capture.mjs --file-id <ID> --output <DIR> [options]');
  console.error('  --file-id      Google Drive file ID (required)');
  console.error('  --output       Output directory (required)');
  console.error('  --profile      Chrome user data dir (default: ~/.gdrive-chrome-profile)');
  console.error('  --mode         auto | http | screenshot (default: auto)');
  console.error('  --width        Requested image width (default: 2000)');
  console.error('  --widths       Comma-separated width fallback list');
  console.error('  --workers      Concurrent fetch workers (default: 3)');
  console.error('  --timeout      Per-fetch timeout ms (default: 30000)');
  console.error('  --start-page   First page to capture (default: 1)');
  console.error('  --end-page     Last page to capture (default: last)');
  console.error('  --verify       Verify page widths (default: true)');
  console.error('  --zoom         Zoom % for screenshot mode (default: 50)');
  console.error('  --viewport-width  Viewport width for screenshot mode (default: 1280)');
  console.error('  --viewport-height Viewport height for screenshot mode (default: 1600)');
  console.error('  --delay        Page navigation delay ms for screenshot mode (default: 1500)');
  console.error('  --chrome-flags Extra Chrome flags (space-separated)');
  process.exit(1);
}

if (!CONFIG.output) {
  console.error('Error: --output is required');
  process.exit(1);
}

// ── Helper Functions ──────────────────────────────────────────────────

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function pad(n, digits = 3) {
  return String(n).padStart(digits, '0');
}

function md5(buffer) {
  return createHash('md5').update(buffer).digest('hex');
}

function log(...msgs) {
  console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...msgs);
}

// ── Status / Resume ───────────────────────────────────────────────────

const OUTPUT_DIR = resolve(CONFIG.output);
const STATUS_FILE = join(OUTPUT_DIR, 'status.json');

function loadStatus() {
  try {
    return JSON.parse(readFileSync(STATUS_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function saveStatus(st) {
  writeFileSync(STATUS_FILE, JSON.stringify(st, null, 2));
}

// ── Image Dimension Parsing ───────────────────────────────────────────

/**
 * Parse PNG or WebP dimensions from the file header (no full decode).
 * Returns { width, height, type } or null.
 */
function parseImageDimensions(buffer) {
  // PNG: bytes 16-23 of IHDR chunk
  if (buffer[0] === 0x89 && buffer.subarray(1, 4).toString('ascii') === 'PNG') {
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    return { width, height, type: 'png' };
  }
  // WebP: RIFF....WEBP, then VP8/VP8L/VP8X
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    const fourCC = buffer.subarray(12, 16).toString('ascii');
    if (fourCC === 'VP8 ') {
      // Lossy: width at offset 26 (14-bit), height at 28 (14-bit)
      const width = buffer.readUInt16LE(26) & 0x3fff;
      const height = buffer.readUInt16LE(28) & 0x3fff;
      return { width, height, type: 'webp' };
    }
    if (fourCC === 'VP8L') {
      // Lossless: bits at offset 21
      const bits = buffer.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return { width, height, type: 'webp' };
    }
    if (fourCC === 'VP8X') {
      // Extended: width-1 at offset 24 (24-bit LE), height-1 at 27 (24-bit LE)
      const width = (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16)) + 1;
      const height = (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16)) + 1;
      return { width, height, type: 'webp' };
    }
  }
  return null;
}

// ── Main ──────────────────────────────────────────────────────────────

async function main() {
  log('Starting Google Drive PDF capture');
  log(`  File ID: ${CONFIG.fileId}`);
  log(`  Output:  ${CONFIG.output}`);
  log(`  Mode:    ${CONFIG.mode}`);
  log(`  Widths:  ${CONFIG.widths.join(', ')}`);

  await mkdir(OUTPUT_DIR, { recursive: true });

  // Check resume status
  const st = loadStatus();
  if (!st[CONFIG.fileId]) st[CONFIG.fileId] = { status: 'pending', file_id: CONFIG.fileId };
  const rec = st[CONFIG.fileId];

  if (rec.status === 'ok' || rec.status === 'pages_ok') {
    log('SKIP_DONE — already captured (status.json)');
    process.exit(0);
  }

  // Launch browser
  log('Launching Chrome...');
  const browser = await puppeteer.launch({
    headless: true,
    executablePath: '/usr/bin/google-chrome',
    args: CONFIG.chromeFlags,
    userDataDir: CONFIG.profile,
  });

  let exitCode = 1;
  try {
    const page = await browser.newPage();
    await page.setViewport({
      width: CONFIG.viewportWidth,
      height: CONFIG.viewportHeight,
    });

    // Attach RID listener BEFORE navigation (first viewer/img request fires during load)
    let rid = null;
    page.on('request', (req) => {
      const u = req.url();
      if (u.includes('/viewer/img?id=')) {
        const m = u.match(/id=([A-Za-z0-9_-]+)/);
        if (m && !rid) rid = m[1];
      }
    });

    // Navigate to Google Drive PDF viewer
    const url = `https://drive.google.com/file/d/${CONFIG.fileId}/view`;
    log(`Navigating to ${url}`);
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 180000 });

    // Wait for RID (viewer makes its first page-image request)
    log('Waiting for RID...');
    for (let i = 0; i < 90 && !rid; i++) await sleep(1000);

    const title = await page.title().catch(() => '');
    const bodyText = await page.evaluate(() => document.body.innerText.slice(0, 400)).catch(() => '');
    const snippet = (title + ' || ' + bodyText.replace(/\s+/g, ' ')).slice(0, 300);

    // Check for viewer walls (too large, virus scan)
    if (/too large to preview|virusscan|scanning for viruses|can't scan/i.test(snippet)) {
      rec.status = 'fail';
      rec.error = 'FINAL: viewer wall — ' + snippet;
      saveStatus(st);
      log('FAIL_WALL: ' + snippet);
      exitCode = 3;
      return;
    }

    // Check for sign-in wall (URL-based)
    const currentUrl = page.url();
    if (currentUrl.includes('accounts.google.com') || currentUrl.includes('signin')) {
      rec.status = 'fail';
      rec.error = 'no RID — sign-in wall (auth expired)';
      saveStatus(st);
      log('ERROR: Not authenticated! Please log in first:');
      log(`  google-chrome --user-data-dir=${CONFIG.profile}`);
      log('  Then navigate to your Google Drive PDF and close Chrome.');
      exitCode = 2;
      return;
    }

    if (!rid) {
      rec.status = 'fail';
      rec.error = 'no RID — ' + snippet;
      saveStatus(st);
      log('FAIL: no RID — ' + snippet);
      // In auto mode, fall through to screenshot; in http mode, fail
      if (CONFIG.mode === 'http') {
        exitCode = 2;
        return;
      }
      log('No RID — falling back to screenshot mode...');
      const ssResult = await captureViaScreenshot(page, rec, st);
      exitCode = ssResult;
      return;
    }

    log(`RID acquired: ${rid.slice(0, 20)}...`);

    // ── HTTP Fast Path ────────────────────────────────────────────────

    if (CONFIG.mode === 'auto' || CONFIG.mode === 'http') {
      const httpResult = await captureViaHttp(browser, page, rid, rec, st);
      if (httpResult !== null) {
        exitCode = httpResult;
        return;
      }
      // httpResult === null means "fall through to screenshot mode"
      if (CONFIG.mode === 'http') {
        log('ERROR: HTTP mode failed, not falling back to screenshot');
        exitCode = 1;
        return;
      }
      log('HTTP path failed, falling back to screenshot mode...');
    }

    // ── Screenshot Fallback Path ──────────────────────────────────────

    const ssResult = await captureViaScreenshot(page, rec, st);
    exitCode = ssResult;

  } catch (err) {
    rec.status = 'fail';
    rec.error = String(err).slice(0, 300);
    saveStatus(st);
    log('FATAL:', err.message);
    log(err.stack);
    exitCode = 1;
  } finally {
    await browser.close().catch(() => {});
  }

  process.exit(exitCode);
}

// ── HTTP Fast Path ────────────────────────────────────────────────────

/**
 * Capture pages via the viewer's pre-rendered page images (viewer/img).
 * Returns an exit code (0/1/2/3) on definitive success/failure,
 * or null to signal "fall through to screenshot mode".
 */
async function captureViaHttp(browser, page, rid, rec, st) {
  // Page count via viewer/meta (in-page, carries session)
  let metaRaw;
  try {
    metaRaw = await page.evaluate(async (id) => {
      const r = await fetch(`https://drive.google.com/viewer/meta?id=${id}`, { credentials: 'include' });
      return { status: r.status, text: await r.text() };
    }, rid);
  } catch (e) {
    log(`ERROR: meta fetch threw: ${String(e).slice(0, 100)}`);
    return null; // fall through to screenshot
  }

  if (metaRaw.status !== 200) {
    log(`ERROR: meta HTTP ${metaRaw.status}`);
    // In auto mode, fall through; in http mode, fail
    if (CONFIG.mode === 'http') {
      rec.status = 'fail';
      rec.error = 'meta HTTP ' + metaRaw.status + ' — ' + metaRaw.text.slice(0, 200);
      saveStatus(st);
      return 1;
    }
    return null; // fall through to screenshot
  }

  const meta = JSON.parse(metaRaw.text.slice(metaRaw.text.indexOf('{')));
  const pageCount = meta.pages;
  rec.pages = pageCount;
  saveStatus(st);
  log(`Total pages: ${pageCount}`);

  const startPage = Math.max(CONFIG.startPage, 1);
  const endPage = Math.min(CONFIG.endPage || pageCount, pageCount);
  const totalToFetch = endPage - startPage + 1;
  log(`Capturing pages ${startPage} - ${endPage} (${totalToFetch} pages)`);

  // Session cookies for plain-HTTP page fetches from node
  const cookies = await browser.cookies('https://drive.google.com');
  const cookieHeader = cookies.map(c => `${c.name}=${c.value}`).join('; ');

  let okCount = 0;
  const failedPages = [];
  const manifest = {
    fileId: CONFIG.fileId,
    url: `https://drive.google.com/file/d/${CONFIG.fileId}/view`,
    totalPages: pageCount,
    capturedPages: [],
    mode: 'http',
    width: CONFIG.width,
    widths: CONFIG.widths,
  };

  // Worker pool with circuit pause on consecutive failures
  const CONC = CONFIG.workers;
  const DEBUG_LOG = join(OUTPUT_DIR, 'fetch.log');
  const dbg = (line) => { try { appendFileSync(DEBUG_LOG, line + '\n'); } catch {} };
  dbg(`START pageCount=${pageCount} t=${new Date().toISOString()}`);
  let cursor = startPage - 1; // 0-based index
  let completed = 0;
  let consecutiveFails = 0;

  async function fetchPage(n) {
    const pageNum = n + 1; // 1-based for display
    const stem = `page_${pad(pageNum)}`;
    const existing = ['png', 'webp'].map(e => join(OUTPUT_DIR, stem + '.' + e))
      .find(p => existsSync(p) && statSync(p).size > 1000);
    if (existing) {
      // Already on disk from a prior run — record it in the manifest
      const buf = readFileSync(existing);
      const dims = parseImageDimensions(buf);
      manifest.capturedPages.push({
        page: pageNum,
        file: basename(existing),
        hash: md5(buf),
        size: buf.length,
        width: dims ? dims.width : null,
        height: dims ? dims.height : null,
      });
      return true;
    }

    for (let attempt = 0; attempt < 3; attempt++) {
      for (const w of CONFIG.widths) {
        const t0 = Date.now();
        try {
          const ctl = AbortSignal.timeout(CONFIG.timeout);
          const r = await fetch(
            `https://drive.google.com/viewer/img?id=${rid}&page=${n}&w=${w}`,
            {
              headers: {
                'Cookie': cookieHeader,
                'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36',
                'Referer': 'https://drive.google.com/',
              },
              signal: ctl,
            }
          );
          if (!r.ok) {
            dbg(`p${pageNum} w${w} HTTP ${r.status} ${Date.now() - t0}ms`);
            continue;
          }
          const buf = Buffer.from(await r.arrayBuffer());
          const dims = parseImageDimensions(buf);
          if (buf.length < 1000 || !dims) {
            dbg(`p${pageNum} w${w} BADDATA len=${buf.length} ${Date.now() - t0}ms`);
            continue;
          }
          const ext = dims.type;
          const outPath = join(OUTPUT_DIR, `${stem}.${ext}`);
          const stale = join(OUTPUT_DIR, `${stem}.${dims.type === 'png' ? 'webp' : 'png'}`);
          if (existsSync(stale)) await unlink(stale).catch(() => {});
          await writeFile(outPath, buf);
          dbg(`p${pageNum} w${w} OK ${buf.length}b ${dims.width}x${dims.height} ${Date.now() - t0}ms`);

          manifest.capturedPages.push({
            page: pageNum,
            file: `${stem}.${ext}`,
            hash: md5(buf),
            size: buf.length,
            width: dims.width,
            height: dims.height,
          });

          return true;
        } catch (e) {
          dbg(`p${pageNum} w${w} ERR ${String(e).slice(0, 60)} ${Date.now() - t0}ms`);
        }
      }
      // backoff between attempts
      await sleep(800 * (attempt + 1));
    }
    return false;
  }

  async function worker() {
    while (true) {
      const n = cursor++;
      if (n >= endPage) break;
      const ok = await fetchPage(n);
      if (ok) {
        okCount++;
        consecutiveFails = 0;
      } else {
        failedPages.push(n + 1);
        consecutiveFails++;
      }
      completed++;
      if (consecutiveFails >= 8) {
        consecutiveFails = 0;
        log(`PAUSE (rate-limit suspected) at ${completed}/${totalToFetch}`);
        await sleep(15000);
      }
      if (completed % 20 === 0 || completed === totalToFetch) {
        log(`PROGRESS ${completed}/${totalToFetch}`);
      }
    }
  }

  await Promise.all(Array.from({ length: CONC }, () => worker()));

  // Sort manifest by page number (workers complete out of order)
  manifest.capturedPages.sort((a, b) => a.page - b.page);

  // ── Verification ────────────────────────────────────────────────────

  if (CONFIG.verify && manifest.capturedPages.length > 0) {
    const pageWidths = manifest.capturedPages
      .map(p => p.width)
      .filter(w => w !== null)
      .sort((a, b) => a - b);

    if (pageWidths.length > 0) {
      const medianWidth = pageWidths[Math.floor(pageWidths.length / 2)];
      log(`Verify: median page width ${medianWidth}px (min ${pageWidths[0]}px)`);

      if (medianWidth < 1600) {
        log('VERIFY FAILED: median width < 1600px — suspected window-crop (base-render) batch.');
        log('Do NOT assemble. Re-probe widths (2000/1800/800) and re-fetch at a width whose probe comes back full-size.');
        rec.status = 'fail';
        rec.error = `verify: median width ${medianWidth}px < 1600px (window-crop suspected)`;
        saveStatus(st);
        await writeFile(join(OUTPUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2));
        return 1;
      }
    }

    // Check for duplicate hashes (navigation/render failure indicator)
    const hashSet = new Map();
    let duplicates = 0;
    for (const p of manifest.capturedPages) {
      if (hashSet.has(p.hash)) {
        duplicates++;
      } else {
        hashSet.set(p.hash, p.page);
      }
    }
    if (duplicates > 0) {
      log(`WARNING: ${duplicates} duplicate page hashes — possible render failure`);
    } else {
      log(`Verify: all ${manifest.capturedPages.length} pages have unique hashes ✓`);
    }
  }

  // ── Save Manifest ───────────────────────────────────────────────────

  const manifestPath = join(OUTPUT_DIR, 'manifest.json');
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  log(`Manifest: ${manifestPath}`);

  // ── Summary ─────────────────────────────────────────────────────────

  if (failedPages.length === 0) {
    rec.status = 'pages_ok';
    rec.pages_fetched = okCount;
    saveStatus(st);
    log('');
    log('Summary:');
    log(`  Pages captured: ${okCount}/${totalToFetch}`);
    log(`  Mode:           http (RID)`);
    log('Done!');
    return 0;
  } else {
    rec.status = 'partial';
    rec.pages_fetched = okCount;
    rec.failed_pages = failedPages;
    saveStatus(st);
    log('');
    log('Summary:');
    log(`  Pages captured: ${okCount}/${totalToFetch}`);
    log(`  Failed pages:   ${failedPages.join(', ')}`);
    log('Partial success — re-run to retry failed pages.');
    return 1;
  }
}

// ── Screenshot Fallback Path ──────────────────────────────────────────

/**
 * Capture pages via viewport screenshots (fallback when no RID).
 * Returns an exit code (0/1/2).
 */
async function captureViaScreenshot(page, rec, st) {
  log('Screenshot mode: waiting for PDF viewer to load...');
  await sleep(8000);

  // Check for sign-in page
  const currentUrl = page.url();
  if (currentUrl.includes('accounts.google.com') || currentUrl.includes('signin')) {
    log('ERROR: Not authenticated! Please log in first:');
    log(`  google-chrome --user-data-dir=${CONFIG.profile}`);
    rec.status = 'fail';
    rec.error = 'no RID — sign-in wall (auth expired)';
    saveStatus(st);
    return 2;
  }

  // Check for viewer walls
  const bodyText = await page.evaluate(() => document.body.innerText.slice(0, 400)).catch(() => '');
  if (/too large to preview|virusscan|scanning for viruses|can't scan/i.test(bodyText)) {
    log('FAIL_WALL: ' + bodyText.slice(0, 200));
    rec.status = 'fail';
    rec.error = 'FINAL: viewer wall — ' + bodyText.slice(0, 200);
    saveStatus(st);
    return 3;
  }

  // Get page title to verify we're on the right page
  const title = await page.title();
  log(`Page loaded: ${title}`);

  // ── Set Zoom Level ──────────────────────────────────────────────────

  log(`Setting zoom to ${CONFIG.zoom}%...`);
  await setZoom(page, CONFIG.zoom);

  // ── Get Total Pages ─────────────────────────────────────────────────

  const totalPages = await getTotalPages(page);
  if (!totalPages) {
    log('ERROR: Could not determine total pages. Is this a PDF?');
    rec.status = 'fail';
    rec.error = 'could not determine total pages';
    saveStatus(st);
    return 1;
  }
  log(`Total pages: ${totalPages}`);

  const startPage = Math.max(CONFIG.startPage, 1);
  const endPage = Math.min(CONFIG.endPage || totalPages, totalPages);
  log(`Capturing pages ${startPage} - ${endPage} (${endPage - startPage + 1} pages)`);

  const manifest = {
    fileId: CONFIG.fileId,
    url: `https://drive.google.com/file/d/${CONFIG.fileId}/view`,
    totalPages,
    capturedPages: [],
    mode: 'screenshot',
    zoom: CONFIG.zoom,
    viewport: { width: CONFIG.viewportWidth, height: CONFIG.viewportHeight },
  };

  const hashes = new Map();
  let duplicates = 0;

  for (let pageNum = startPage; pageNum <= endPage; pageNum++) {
    log(`Capturing page ${pageNum}/${totalPages}...`);

    // Navigate to page using React-safe native value setter
    const navOk = await navigateToPage(page, pageNum, CONFIG.delay);
    if (!navOk) {
      log(`  WARNING: Navigation to page ${pageNum} may have failed`);
    }

    // Screenshot
    const outputPath = join(OUTPUT_DIR, `page_${pad(pageNum)}.png`);
    await page.screenshot({ path: outputPath, fullPage: false });

    // Compute hash
    const buffer = await readFile(outputPath);
    const hash = md5(buffer);
    const size = buffer.length;

    // Check for duplicates
    if (hashes.has(hash)) {
      log(`  WARNING: Page ${pageNum} has same hash as page ${hashes.get(hash)} (likely duplicate)`);
      duplicates++;
    } else {
      hashes.set(hash, pageNum);
    }

    manifest.capturedPages.push({
      page: pageNum,
      file: `page_${pad(pageNum)}.png`,
      hash,
      size,
    });

    log(`  Saved: ${outputPath} (${(size / 1024).toFixed(1)} KB, ${hash.slice(0, 8)})`);

    // Small delay between pages to avoid rate limiting
    if (pageNum < endPage) {
      await sleep(500);
    }
  }

  // ── Verification ────────────────────────────────────────────────────

  if (CONFIG.verify && duplicates > 0) {
    log('');
    log('WARNING: Found duplicate page hashes!');
    log('  This usually means page navigation is failing.');
    log('  Try increasing --delay (e.g., --delay 3000)');
  }

  // Verify first 5 pages are unique
  const firstFive = manifest.capturedPages.slice(0, 5);
  const firstFiveHashes = new Set(firstFive.map(p => p.hash));
  if (firstFive.length > 1 && firstFiveHashes.size < firstFive.length) {
    log('');
    log('ALERT: First 5 pages contain duplicates!');
    log('  Page navigation may not be working. Check the output.');
  } else if (firstFive.length > 1) {
    log(`Verification: First ${firstFive.length} pages are all unique ✓`);
  }

  // ── Save Manifest ───────────────────────────────────────────────────

  const manifestPath = join(OUTPUT_DIR, 'manifest.json');
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  log(`Manifest: ${manifestPath}`);

  // ── Summary ─────────────────────────────────────────────────────────

  if (duplicates === 0) {
    rec.status = 'pages_ok';
    rec.pages_fetched = manifest.capturedPages.length;
    saveStatus(st);
    log('');
    log('Summary:');
    log(`  Pages captured: ${manifest.capturedPages.length}`);
    log(`  Duplicates:     ${duplicates}`);
    const totalSize = manifest.capturedPages.reduce((sum, p) => sum + p.size, 0);
    log(`  Total size:     ${(totalSize / (1024 * 1024)).toFixed(2)} MB`);
    log('Done!');
    return 0;
  } else {
    rec.status = 'partial';
    rec.pages_fetched = manifest.capturedPages.length;
    rec.duplicates = duplicates;
    saveStatus(st);
    log('');
    log('Summary:');
    log(`  Pages captured: ${manifest.capturedPages.length}`);
    log(`  Duplicates:     ${duplicates}`);
    log('Partial success — some pages may be duplicates.');
    return 1;
  }
}

// ── PDF Viewer Interaction (Screenshot Mode) ──────────────────────────

/**
 * Navigate to a specific page in the Google Drive PDF viewer.
 *
 * PROVEN interaction pattern (React-safe):
 *   1. Find the page input (aria-label contains " of ")
 *   2. Set the value using the native HTMLInputElement value setter
 *   3. Dispatch an 'input' event (bubbles: true)
 *   4. Press Enter
 *   5. Read back the aria-label to confirm navigation
 *
 * DO NOT use page.keyboard.type() — the input is React-controlled and
 * silently drops plain keyboard input.
 */
async function navigateToPage(page, pageNum, delay) {
  // Find the page input
  const inputHandle = await page.$('input[aria-label*=" of "]');
  if (!inputHandle) {
    log('  ERROR: Could not find page number input element');
    return false;
  }

  // Set value using native setter + dispatch input event
  const setOk = await page.evaluate((el, n) => {
    try {
      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      nativeSetter.call(el, String(n));
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    } catch {
      return false;
    }
  }, inputHandle, pageNum);

  if (!setOk) {
    log('  ERROR: Failed to set page input value');
    return false;
  }

  // Press Enter to navigate
  await page.keyboard.press('Enter');

  // Wait for the page to render
  await sleep(delay);

  // Verify navigation by reading back the aria-label
  const label = await page.evaluate(el => el.getAttribute('aria-label') || '', inputHandle).catch(() => '');
  const expected = `Page ${pageNum} of`;
  if (!label.includes(expected)) {
    log(`  WARNING: aria-label readback "${label}" does not contain "${expected}"`);
    return false;
  }

  return true;
}

/**
 * Set the zoom level in the Google Drive PDF viewer.
 * Clicks zoom buttons until the target zoom is reached.
 */
async function setZoom(page, targetZoom) {
  const getZoom = () => page.evaluate(() => {
    const combobox = document.querySelector('combobox[aria-label*="zoom"], [aria-label*="Zoom"]')
      || document.querySelector('[role="combobox"]');
    if (combobox) {
      const text = combobox.textContent || combobox.innerText || '';
      const match = text.match(/(\d+)%/);
      return match ? parseInt(match[1], 10) : null;
    }
    return null;
  });

  const currentZoom = await getZoom();
  log(`  Current zoom: ${currentZoom || 'unknown'}%`);

  if (currentZoom === targetZoom) {
    log(`  Already at ${targetZoom}% zoom`);
    return;
  }

  let attempts = 0;
  const maxAttempts = 10;

  while (attempts < maxAttempts) {
    const zoom = await getZoom();

    if (zoom === targetZoom) {
      log(`  Zoom set to ${targetZoom}%`);
      return;
    }

    if (zoom === null) {
      log(`  Could not read zoom level — aborting zoom adjustment`);
      return;
    }

    if (zoom > targetZoom) {
      log(`  Zooming out: ${zoom}% -> ${targetZoom}%`);
      await clickZoomButton(page, 'out');
    } else if (zoom < targetZoom) {
      log(`  Zooming in: ${zoom}% -> ${targetZoom}%`);
      await clickZoomButton(page, 'in');
    }

    await sleep(500);
    attempts++;
  }

  log(`  Zoom adjustment: ${attempts} clicks made (may not have reached target)`);
}

/**
 * Click a zoom button (in or out) in the Google Drive PDF viewer.
 */
async function clickZoomButton(page, direction) {
  const selectors = direction === 'out'
    ? [
        'button[aria-label*="Zoom out"]',
        'button[aria-label*="zoom out"]',
        '.Uc8O9[aria-label*="out"]',
      ]
    : [
        'button[aria-label*="Zoom in"]',
        'button[aria-label*="zoom in"]',
        '.Uc8O9[aria-label*="in"]',
      ];

  for (const selector of selectors) {
    const el = await page.$(selector);
    if (el) {
      await el.click();
      return;
    }
  }

  // Fallback: use keyboard shortcut
  if (direction === 'out') {
    await page.keyboard.down('Control');
    await page.keyboard.press('-');
    await page.keyboard.up('Control');
  } else {
    await page.keyboard.down('Control');
    await page.keyboard.press('=');
    await page.keyboard.up('Control');
  }
}

/**
 * Get the total number of pages from the Google Drive PDF viewer.
 */
async function getTotalPages(page) {
  const result = await page.evaluate(() => {
    // Approach 1: Look for "Page 1 of N" text
    const allText = document.body.innerText || '';
    const match = allText.match(/Page\s+\d+\s+of\s+(\d+)/);
    if (match) return parseInt(match[1], 10);

    // Approach 2: Look for page count in various elements
    const pageCount = document.querySelector('[aria-label*="of"], [data-page-count]');
    if (pageCount) {
      const text = pageCount.textContent || '';
      const m = text.match(/(\d+)/);
      if (m) return parseInt(m[1], 10);
    }

    return null;
  });

  if (result) return result;

  // Fallback: try to find page count in the DOM more aggressively
  const fallback = await page.evaluate(() => {
    const text = document.body.innerText || '';
    const patterns = [
      /of\s+(\d+)/,
      /(\d+)\s+pages?/i,
    ];
    for (const pattern of patterns) {
      const match = text.match(pattern);
      if (match) {
        const num = parseInt(match[1], 10);
        if (num > 0 && num < 10000) return num;
      }
    }
    return null;
  });

  return fallback;
}

// ── Run ───────────────────────────────────────────────────────────────

main().catch(err => {
  log('FATAL:', err.message);
  log(err.stack);
  process.exit(1);
});
