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

async function screenshotPdf(browser, viewerUrl, outputDir, fileLabel = "") {
  const page = await browser.newPage();
  await page.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 3 });

  const label = fileLabel ? ` (${fileLabel})` : "";
  console.log(`  Screenshotting${label}: ${viewerUrl}`);

  try {
    await page.goto(viewerUrl, { waitUntil: "networkidle2", timeout: 60000 });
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
      console.log(`    WARNING: Could not detect pages, skipping.`);
      await page.close();
      return;
    }
    console.log(`    Total pages: ${totalPages}`);

    const pageBlobs = {};
    let knownBlobs = new Set();
    let blobQueue = [];

    for (let p = 1; p <= totalPages; p++) {
      if (p > 1) {
        await goToPage(page, p);
      }
      const currentBlobs = await getBlobUrls(page);
      const newBlobs = currentBlobs.filter((b) => !knownBlobs.has(b));

      if (blobQueue.length > 0) {
        pageBlobs[p] = [blobQueue.shift()];
      } else if (newBlobs.length > 0) {
        if (newBlobs.length > 1) {
          pageBlobs[p] = [newBlobs[0]];
          blobQueue = newBlobs.slice(1);
        } else {
          pageBlobs[p] = newBlobs;
        }
        knownBlobs = new Set(currentBlobs);
      } else {
        pageBlobs[p] = pageBlobs[p - 1];
      }
    }

    console.log(`    Tracked blobs for ${Object.keys(pageBlobs).length} pages\n`);

    let captured = 0;
    for (let p = 1; p <= totalPages; p++) {
      const blobs = pageBlobs[p];
      if (!blobs || blobs.length === 0) continue;

      const result = await extractFromBlobs(page, blobs);
      if (!result) continue;

      const outFile = path.join(outputDir, `page_${String(p).padStart(3, "0")}.png`);
      const b64 = result.dataUrl.replace(/^data:image\/png;base64,/, "");
      fs.writeFileSync(outFile, Buffer.from(b64, "base64"));
      const size = fs.statSync(outFile).size;
      const orient = result.isLandscape ? "landscape" : "portrait";
      console.log(`    Page ${p}: ${orient} ${(size / 1024).toFixed(1)} KB (${result.width}x${result.height})`);
      captured++;
    }

    console.log(`    Done! ${captured}/${totalPages} pages -> ${outputDir}\n`);
  } catch (err) {
    console.log(`    Error: ${err.message}\n`);
  }

  await page.close();
}

function isFolderUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.pathname.includes("/drive/folders/");
  } catch {
    return false;
  }
}

async function scanFolder(page, folderUrl) {
  console.log(`Navigating to folder: ${folderUrl}`);
  await page.goto(folderUrl, { waitUntil: "networkidle2", timeout: 60000 });
  await sleep(8000);

  const files = [];
  let hasMore = true;
  let pageId = 0;

  while (hasMore) {
    console.log(`  Scanning page ${pageId + 1}...`);

    const batch = await page.evaluate(() => {
      const items = [];
      const rows = document.querySelectorAll('[role="row"]');

      rows.forEach((row) => {
        const fileId = row.getAttribute("data-id");
        const targetType = row.getAttribute("data-target");

        // Only process files, skip folders
        if (!fileId || targetType === "folder") return;

        const firstCell = row.querySelector("td:first-child");
        let name = firstCell ? firstCell.textContent.trim() : "";
        // Remove "Shared" suffix that Google Drive appends
        name = name.replace(/Shared\s*$/, "").trim();

        items.push({ name, id: fileId });
      });

      return items;
    });

    for (const item of batch) {
      if (!files.some((f) => f.id === item.id)) {
        files.push(item);
      }
    }

    // Try to scroll to load more items
    const scrollResult = await page.evaluate(() => {
      const container = document.querySelector('[role="grid"]') ||
                        document.querySelector('[data-id-list]') ||
                        document.querySelector('body');
      const maxScroll = container.scrollHeight;
      const currentScroll = container.scrollTop || document.documentElement.scrollTop;
      const viewportHeight = window.innerHeight || document.documentElement.clientHeight;

      if (currentScroll + viewportHeight >= maxScroll - 100) {
        return { hasMore: false, scrollTop: maxScroll };
      }

      const newScroll = Math.min(currentScroll + viewportHeight * 2, maxScroll);
      return { hasMore: true, scrollTop: newScroll };
    });

    if (!scrollResult.hasMore) {
      hasMore = false;
    } else {
      await page.evaluate((scrollTop) => {
        const container = document.querySelector('[role="grid"]') ||
                          document.querySelector('[data-id-list]') ||
                          document.querySelector('body');
        container.scrollTop = scrollTop;
      }, scrollResult.scrollTop);
      await sleep(2000);
      pageId++;

      // Safety limit to avoid infinite loops
      if (pageId > 50) {
        hasMore = false;
      }
    }
  }

   console.log(`  Found ${files.length} files in folder\n`);
  return files;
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

  if (isFolderUrl(VIEW_URL)) {
    // Folder mode
    const folderPage = await browser.newPage();
    await folderPage.setViewport({ width: 1920, height: 1080 });
    const folderFiles = await scanFolder(folderPage, VIEW_URL);
    await folderPage.close();

    if (folderFiles.length === 0) {
      console.log("No files found in folder.");
      await browser.close();
      return;
    }

    for (let i = 0; i < folderFiles.length; i++) {
      const file = folderFiles[i];
      const safeName = file.name.replace(/[^a-zA-Z0-9_\-\.]/g, "_");
      const fileOutputDir = path.join(OUTPUT_DIR, safeName);
      fs.mkdirSync(fileOutputDir, { recursive: true });

      const viewerUrl = `https://drive.google.com/file/d/${file.id}/view`;
      await screenshotPdf(browser, viewerUrl, fileOutputDir, file.name);
    }

    console.log(`\nAll files processed. Output: ${OUTPUT_DIR}`);
  } else {
    // Single file mode (existing behavior)
    await screenshotPdf(browser, VIEW_URL, OUTPUT_DIR);
  }

  await browser.close();
}

main().catch((err) => {
  console.error("Fatal:", err.message);
  process.exit(1);
});
