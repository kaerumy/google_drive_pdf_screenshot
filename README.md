# Google Drive PDF Screenshot

Captures individual pages from a Google Drive PDF viewer as PNG images using Puppeteer.

## Usage

```bash
npm install
node screenshot.js [output_dir]
```

Defaults to `screenshots/` if no output directory is specified.

## How It Works

1. Opens the Google Drive PDF viewer URL in a headless Chrome browser
2. Navigates to each page sequentially using the toolbar's page number input
3. Tracks newly loaded blob URLs per page to handle lazy-loading
4. Extracts page images via canvas to get full-resolution screenshots (3x scale)
5. Saves each page as `page_NNN.png`

## Configuration

Change the `FILE_ID` constant in `screenshot.js` (line 7) to target a different PDF.

## Output

PNG files named `page_001.png`, `page_002.png`, etc. in the output directory.
