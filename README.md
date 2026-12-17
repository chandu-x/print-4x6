# Print 4×6

Upload any photo, get a 2:3 portrait JPEG under 2 MB. Static site, no backend; all processing happens in the browser.

## Run

    cd photo-crop-tool
    python3 -m http.server 8080      # open http://localhost:8080

Serve it over http(s). Opening `index.html` directly works for JPEG/PNG/WebP, but the HEIC decoder is an ES module and needs a server.

## Deploy (live link)

Any static host works: drag the folder onto https://app.netlify.com/drop, or push to GitHub and enable Pages. For Render, create a new Blueprint from this repository; `render.yaml` configures the static site. Nothing to build.

## How a 10 MB sideways HEIC is handled

1. **Sniff** the first bytes (`ftyp` brand heic/heix/mif1…), not the extension or MIME type.
2. **Decode**: try the browser (Safari can). Otherwise load the libheif WASM decoder on demand (~3 MB, only for HEIC). libheif applies the file's `irot`/`imir` boxes, so a sideways iPhone shot comes out upright. JPEG EXIF orientation is applied by the browser.
3. **Cap** the working canvas at 16 MP so iOS Safari does not fail on large photos.
4. **Crop** to exactly 2:3 (smart crop, drag, zoom, rotate, or Fit mode with a soft backdrop for panoramas).
5. **Compress**: try JPEG 92%; else binary-search quality down to 62%; else shrink pixels and repeat. Result is always < 1,999,000 bytes.
6. **Strip** all metadata (GPS included); flatten transparency to white.

Tested with a 9 MB HEIC stored sideways with an `irot` box: output is upright, 1200×1800, ~860 KB. Decoding that file via WASM takes about 8 s on a laptop, during which a progress message is shown.

## Edge cases covered

Wrong extension, empty file, PDF, SVG, corrupt/fake HEIC, >80 MB files, multiple files dropped, PNG/WebP transparency, tiny images (no upscaling, low-dpi warning), extreme panoramas (warning plus Fit mode), photos too detailed for 2 MB at the chosen size (resolution reduced automatically), huge images, rapid edits (stale encodes cancelled), paste from clipboard, drag anywhere, keyboard control, touch pinch, light/dark theme.

## Licence note

`vendor/heic-to.js` is heic-to (LGPL-3.0, wraps libheif). It is shipped as a separate, unmodified file.

## Added features

- **Print sizes:** 4×6 (default), 5×7, passport 35×45 mm, Instagram 4:5 and 9:16, square. Every size is exact to the pixel ratio and under 2 MB.
- **Output size:** "Best possible quality" (default), Standard, High, Maximum.
- **Before/after:** slider comparing the uncompressed crop with the final JPEG, with a 100% inspect mode.
- **Print safe area:** dashed guide showing the ~1/8 in a printer may trim.
- **Offline / installable:** `manifest.webmanifest` + `sw.js`. The HEIC decoder is cached too, so HEIC works offline after the first visit.

## Tests

    npm install
    npx playwright install chromium   # or set PW_CHANNEL=chrome to use installed Chrome
    npm test

Covers: exact 2:3 and under-2 MB output, every preset, EXIF-sideways JPEG, `irot` HEIC, transparent PNG, bad files, Fit mode, all sizes, the compare dialog and the service worker.
