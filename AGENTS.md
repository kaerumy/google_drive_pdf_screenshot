# Google Drive PDF Screenshot

## Environment
- Linux (no GUI/headless Chrome)
- Node.js + Puppeteer

## Google Drive PDF Viewer Architecture

### Key Findings
1. **View-only**: The PDF is view-only. No download endpoint returns actual PDF data.
2. **Direct download URLs fail**: `/uc?export=download&id=...` and `/uc?export=view&id=...` return HTML confirmation/virus scan pages, not PDF data.
3. **Viewer iframe**: Google Drive embeds the PDF viewer inside an iframe (src contains `viewerng` or `drivesharing`). In headless mode, the iframe bounding boxes are often null or very small.
4. **Navigation**: Page navigation by inputting the page number directly in the toolbar's page number field, or via keyboard: `Ctrl+G` opens "Go to page" dialog, then type page number + Enter.
5. **Page count detection**: Search text content and `aria-label` attributes for the pattern "Page <current page number> of <total page numbers>" (e.g., "Page 1 of 12"). Also check toolbar text ("X of N pages") and page input values.
6. **Toolbar**: Google Drive has a toolbar at the top (~64px height). The toolbar can be detected via `header`, `[role='banner']`, or `nav` selectors.

### Page Image Structure
- Each PDF page renders as an `<img>` element with class `ndfHFb-c4YZDc-cYSp0e-DARUcf-RJLb9c`
- **Portrait pages**: one image, ~800x1131px (2400x3393 at 3x scale)
- **Landscape pages**: two images stacked vertically, each ~800x566px (2400x1697 at 3x scale)
- Images use blob URLs (`blob:https://drive.google.com/...`) as src
- The scrollable container (`.ndfHFb-c4YZDc-cYSp0e-Oz6c3e`) stacks all pages vertically (e.g., 27512px total height)

### Script Strategy
- Open Google Drive PDF viewer URL
- Navigate to each page by inputting page number in the toolbar's page input box (`input[aria-label*="Page"][aria-label*="of"]`), then pressing Enter
- Extract each page image using in-page canvas (`ctx.drawImage(img, 0, 0)`) to get full page regardless of viewport size
- For landscape pages: combine two halves side by side on a single canvas
- Save as PNG at 3x deviceScaleFactor

### File Structure
```
screenshot.js     - Main script
package.json      - Node.js project config
screenshots/      - Output directory for page screenshots
```

### Usage
```bash
node screenshot.js [output_dir]
```

### Known Limitations
- Landscape pages currently capture only one half (needs scroll + combine logic)
- Large PDFs require longer wait times between page navigations
