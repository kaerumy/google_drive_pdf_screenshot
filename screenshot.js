#!/usr/bin/env node

const puppeteer = require("puppeteer");
const fs = require("fs");
const path = require("path");

const VIEW_URL = process.argv[2];
const OUTPUT_DIR = process.argv[3] || path.join(__dirname, "screenshots");

if (!VIEW_URL) {
  console.error("Usage: node screenshot.js <google-drive-url> [output-dir]");
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function goToPage(page, num) {
  await page.click('input[aria-label*="Page"][aria-label*="of"]');
  await sleep(300);
  await page.keyboard.down("Control");
  await page.keyboard.press("a");
  await page.keyboard.up("Control");
  await sleep(200);
  await page.keyboard.type(String(num));
  await sleep(500);
  await page.keyboard.press("Enter");
  await sleep(4000);
}

async function getBlobUrls(page) {
  return await page.evaluate(() => {
    const imgs = document.querySelectorAll("img.ndfHFb-c4YZDc-cYSp0e-DARUcf-RJLb9c");
    return Array.from(imgs).map((i) => i.src);
  });
}

/** Extract image(s) given blob URLs. */
async function extractFromBlobs(page, blobUrls) {
  return await page.evaluate((urls) => {
    const imgs = Array.from(
      document.querySelectorAll("img.ndfHFb-c4YZDc-cYSp0e-DARUcf-RJLb9c")
    ).filter((img) => urls.includes(img.src));

    if (imgs.length === 0) return null;

    if (imgs.length >= 2) {
      imgs.sort((a, b) => a.naturalHeight - b.naturalHeight);
      const [img1, img2] = imgs;
      const canvas = document.createElement("canvas");
      canvas.width = img1.naturalWidth + img2.naturalWidth;
      canvas.height = Math.max(img1.naturalHeight, img2.naturalHeight);
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img1, 0, 0);
      ctx.drawImage(img2, img1.naturalWidth, 0);
      return {
        dataUrl: canvas.toDataURL("image/png"),
        width: canvas.width,
        height: canvas.height,
        isLandscape: true,
      };
    }

    const img = imgs[0];
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0);
    return {
      dataUrl: canvas.toDataURL("image/png"),
      width: img.naturalWidth,
      height: img.naturalHeight,
      isLandscape: false,
    };
  }, blobUrls);
}

async function main() {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  console.log("Launching browser...");
  const browser = await puppeteer.launch({
    headless: "new",
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-blink-features=AutomationControlled",
      "--window-size=1920,1080",
    ],
  });

  const page = await browser.newPage();
  await page.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 3 });

  console.log(`Navigating to: ${VIEW_URL}`);
  await page.goto(VIEW_URL, { waitUntil: "networkidle2", timeout: 60000 });
  console.log("Waiting for viewer to load...");
  await sleep(10000);

  const totalPages = await page.evaluate(() => {
    const input = document.querySelector(
      'input[aria-label*="Page"][aria-label*="of"]'
    );
    if (!input) return null;
    const m = input.getAttribute("aria-label").match(/of\s+(\d+)/i);
    return m ? parseInt(m[1], 10) : null;
  });
  if (!totalPages) {
    console.log("WARNING: Could not detect pages, using 200.");
    totalPages = 200;
  }
  console.log(`Total pages: ${totalPages}\n`);

  // Navigate to each page and track which NEW blob URLs appear.
  // Initial load may preload multiple blobs; queue them for sequential assignment.
  const pageBlobs = {};
  let knownBlobs = new Set();
  let blobQueue = []; // Blobs from initial load waiting to be assigned

  for (let p = 1; p <= totalPages; p++) {
    if (p > 1) {
      await goToPage(page, p);
    }
    const currentBlobs = await getBlobUrls(page);
    const newBlobs = currentBlobs.filter((b) => !knownBlobs.has(b));

    if (blobQueue.length > 0) {
      // Assign queued blob (from initial preload)
      pageBlobs[p] = [blobQueue.shift()];
    } else if (newBlobs.length > 0) {
      if (newBlobs.length > 1) {
        // Multiple blobs loaded: assign first, queue rest
        pageBlobs[p] = [newBlobs[0]];
        blobQueue = newBlobs.slice(1);
      } else {
        pageBlobs[p] = newBlobs;
      }
      knownBlobs = new Set(currentBlobs);
    } else {
      // No new blob loaded — page shares rendering with previous
      pageBlobs[p] = pageBlobs[p - 1];
    }
  }

  console.log(`Tracked blobs for ${Object.keys(pageBlobs).length} pages\n`);

  // Extract and save each page
  let captured = 0;
  for (let p = 1; p <= totalPages; p++) {
    console.log(`Page ${p}/${totalPages} ...`);
    const blobs = pageBlobs[p];
    if (!blobs || blobs.length === 0) {
      console.log("  No blob found, skipping.");
      continue;
    }

    const result = await extractFromBlobs(page, blobs);
    if (!result) {
      console.log("  Failed to extract, skipping.");
      continue;
    }

    const outFile = path.join(OUTPUT_DIR, `page_${String(p).padStart(3, "0")}.png`);
    const b64 = result.dataUrl.replace(/^data:image\/png;base64,/, "");
    fs.writeFileSync(outFile, Buffer.from(b64, "base64"));
    const size = fs.statSync(outFile).size;
    const orient = result.isLandscape ? "landscape" : "portrait";
    console.log(
      `  ${orient}: ${(size / 1024).toFixed(1)} KB (${result.width}x${result.height})`
    );
    captured++;
  }

  console.log(`\nDone! ${captured}/${totalPages} pages -> ${OUTPUT_DIR}`);
  await browser.close();
}

main().catch((err) => {
  console.error("Fatal:", err.message);
  process.exit(1);
});
