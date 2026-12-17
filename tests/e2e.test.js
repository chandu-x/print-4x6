/*
 * End-to-end tests. Run:  npm install && npx playwright install chromium && npm test
 * (Set PW_CHANNEL=chrome to use an installed Google Chrome instead of the downloaded Chromium.)
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
let server, browser, base;

before(async () => {
  server = http.createServer((req, res) => {
    const p = path.join(ROOT, decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/\/$/, '/index.html'));
    if (!p.startsWith(ROOT) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': MIME[path.extname(p)] || 'application/octet-stream' });
    fs.createReadStream(p).pipe(res);
  });
  await new Promise((r) => server.listen(0, r));
  base = 'http://localhost:' + server.address().port + '/';
  browser = await chromium.launch(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {});
});
after(async () => { await browser.close(); server.close(); });

async function newPage() {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  await page.goto(base);
  // Helpers that run inside the page.
  await page.evaluate(() => {
    /** Build a JPEG/PNG File of three horizontal bands (red, green, blue), optionally with an EXIF orientation tag. */
    window.__mk = async ({ w, h, type = 'image/jpeg', noise = false, orientation = 0, transparent = false, name = 'test' }) => {
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const g = c.getContext('2d');
      if (!transparent) {
        g.fillStyle = '#dc1e1e'; g.fillRect(0, 0, w, h / 3);
        g.fillStyle = '#1ec83c'; g.fillRect(0, h / 3, w, h / 3);
        g.fillStyle = '#1e3cdc'; g.fillRect(0, (2 * h) / 3, w, h / 3);
      } else {
        g.fillStyle = '#f00'; g.beginPath(); g.ellipse(w / 2, h / 2, w * 0.3, h * 0.3, 0, 0, 7); g.fill();
      }
      if (noise) {
        const id = g.getImageData(0, 0, w, h);
        for (let i = 0; i < id.data.length; i += 4) { const n = (Math.random() - 0.5) * 80; id.data[i] += n; id.data[i + 1] += n; id.data[i + 2] += n; }
        g.putImageData(id, 0, 0);
      }
      let bytes = new Uint8Array(await (await new Promise((r) => c.toBlob(r, type, 0.95))).arrayBuffer());
      if (orientation && type === 'image/jpeg') {
        const exif = new Uint8Array([0xff, 0xe1, 0, 0x22, 0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0]);
        const out = new Uint8Array(bytes.length + exif.length);
        out.set(bytes.subarray(0, 2), 0); out.set(exif, 2); out.set(bytes.subarray(2), 2 + exif.length);
        bytes = out;
      }
      return new File([bytes], name + (type === 'image/png' ? '.png' : '.jpg'), { type });
    };
    /** Decode the current result and sample pixels at fractional coordinates. */
    window.__probe = async (points) => {
      const r = window.__app.state.result;
      const bmp = await createImageBitmap(r.blob);
      const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
      const g = c.getContext('2d'); g.drawImage(bmp, 0, 0);
      return { w: bmp.width, h: bmp.height, size: r.blob.size, quality: r.quality, px: points.map(([fx, fy]) => Array.from(g.getImageData(Math.floor(fx * (bmp.width - 1)), Math.floor(fy * (bmp.height - 1)), 1, 1).data.slice(0, 3))) };
    };
  });
  return page;
}

const ready = (page) => page.waitForFunction(() => document.getElementById('badge').dataset.state === 'ok' && !document.getElementById('downloadBtn').disabled, null, { timeout: 90000 });
const loadSpec = async (page, spec) => {
  await page.evaluate(async (s) => window.__app.loadFile(await window.__mk(s)), spec);
};
const isRed = ([r, g, b]) => r > 150 && g < 90 && b < 90;
const isBlue = ([r, g, b]) => b > 150 && r < 90 && g < 120;

test('output is exactly 2:3 and strictly under 2 MB for a large noisy photo', async () => {
  const page = await newPage();
  await loadSpec(page, { w: 4000, h: 3000, noise: true });
  await ready(page);
  const r = await page.evaluate(() => window.__probe([]));
  assert.equal(r.w * 3, r.h * 2, 'aspect must be exactly 2:3, got ' + r.w + 'x' + r.h);
  assert.ok(r.size < 2_000_000, 'size ' + r.size);
  assert.deepEqual(page.errors, []);
});

test('each preset stays under 2 MB', async () => {
  const page = await newPage();
  await loadSpec(page, { w: 3000, h: 4000, noise: true });
  for (const v of ['best', 'std', 'high', 'max']) {
    await page.selectOption('#preset', v);
    await page.waitForTimeout(150);
    await ready(page);
    const r = await page.evaluate(() => window.__probe([]));
    assert.ok(r.size < 2_000_000, v + ' size ' + r.size);
    assert.equal(r.w * 3, r.h * 2, v);
  }
});

test('a JPEG stored sideways (EXIF orientation 6) is shown upright', async () => {
  const page = await newPage();
  // pixels stored rotated: landscape 800x600 whose EXIF says "rotate 90 CW" -> upright it is 600x800.
  // Draw the upright scene, then rotate it into storage orientation inside the page.
  await page.evaluate(async () => {
    const up = await window.__mk({ w: 600, h: 800, type: 'image/png' });
    const bmp = await createImageBitmap(up);
    const c = document.createElement('canvas'); c.width = 800; c.height = 600;
    const g = c.getContext('2d'); g.translate(400, 300); g.rotate(-Math.PI / 2); g.drawImage(bmp, -300, -400);
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.95));
    const jpg = new Uint8Array(await blob.arrayBuffer());
    const exif = new Uint8Array([0xff, 0xe1, 0, 0x22, 0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0]);
    const out = new Uint8Array(jpg.length + exif.length); out.set(jpg.subarray(0, 2)); out.set(exif, 2); out.set(jpg.subarray(2), 2 + exif.length);
    await window.__app.loadFile(new File([out], 'sideways.jpg', { type: 'image/jpeg' }));
  });
  await ready(page);
  const r = await page.evaluate(() => window.__probe([[0.5, 0.05], [0.5, 0.95]]));
  assert.ok(isRed(r.px[0]), 'top should be red, got ' + r.px[0]);
  assert.ok(isBlue(r.px[1]), 'bottom should be blue, got ' + r.px[1]);
});

test('a HEIC with an irot rotation box is decoded upright', async () => {
  const page = await newPage();
  const file = path.join(__dirname, 'fixtures', 'sideways_irot.heic');
  await page.setInputFiles('#fileInput', file);
  await ready(page);
  const r = await page.evaluate(() => window.__probe([[0.5, 0.05], [0.5, 0.95]]));
  assert.ok(isRed(r.px[0]), 'top should be red, got ' + r.px[0]);
  assert.ok(isBlue(r.px[1]), 'bottom should be blue, got ' + r.px[1]);
});

test('transparent PNG is flattened to white, not black', async () => {
  const page = await newPage();
  await loadSpec(page, { w: 800, h: 600, type: 'image/png', transparent: true });
  await ready(page);
  const r = await page.evaluate(() => window.__probe([[0.02, 0.02]]));
  assert.ok(r.px[0].every((v) => v > 240), 'corner should be white, got ' + r.px[0]);
});

test('non-photo files give a friendly error and keep the upload screen', async () => {
  const page = await newPage();
  await page.setInputFiles('#fileInput', { name: 'doc.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 hello') });
  await page.waitForSelector('#intro-error:not([hidden])');
  assert.match(await page.locator('#intro-error').innerText(), /PDF/);
  assert.ok(await page.locator('#workspace').isHidden());
  await page.setInputFiles('#fileInput', { name: 'empty.jpg', mimeType: 'image/jpeg', buffer: Buffer.alloc(0) });
  await page.waitForSelector('#intro-error:not([hidden])');
  await page.setInputFiles('#fileInput', { name: 'lie.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('this is not a jpeg at all') });
  await page.waitForSelector('#intro-error:not([hidden])');
  assert.ok(await page.locator('#workspace').isHidden());
});

test('Fit mode keeps a very wide panorama whole at exactly 2:3', async () => {
  const page = await newPage();
  await loadSpec(page, { w: 6000, h: 1000 });
  await ready(page);
  await page.click('#modeFit');
  await page.waitForTimeout(150);
  await ready(page);
  const r = await page.evaluate(() => window.__probe([[0.5, 0.02], [0.5, 0.5]]));
  assert.equal(r.w * 3, r.h * 2);
  assert.ok(r.size < 2_000_000);
});

test('every size in the picker produces its exact aspect ratio under 2 MB', async () => {
  const page = await newPage();
  await loadSpec(page, { w: 3500, h: 2600, noise: true });
  await ready(page);
  const ratios = { '4x6': [2, 3], '5x7': [5, 7], passport: [7, 9], ig45: [4, 5], story: [9, 16], square: [1, 1] };
  for (const [key, [w, h]] of Object.entries(ratios)) {
    await page.selectOption('#sizeSel', key);
    await page.waitForTimeout(150);
    await ready(page);
    const r = await page.evaluate(() => window.__probe([]));
    assert.equal(r.w * h, r.h * w, key + ' got ' + r.w + 'x' + r.h);
    assert.ok(r.size < 2_000_000, key);
  }
  assert.deepEqual(page.errors, []);
});

test('the before/after dialog opens once a result is ready', async () => {
  const page = await newPage();
  await loadSpec(page, { w: 1600, h: 1200 });
  await ready(page);
  await page.click('#compareBtn');
  assert.ok(await page.locator('#cmpDlg').isVisible());
  await page.click('#cmpClose');
  assert.ok(await page.locator('#cmpDlg').isHidden());
});

test('app shell is installable (manifest and service worker are served)', async () => {
  const page = await newPage();
  const manifest = await page.evaluate(() => fetch('manifest.webmanifest').then((r) => r.json()));
  assert.equal(manifest.display, 'standalone');
  await page.waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.controller !== undefined, null, { timeout: 10000 });
  const reg = await page.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => !!r));
  assert.ok(reg);
});

test('the How to use dialog opens and closes', async () => {
  const page = await newPage();
  await page.click('#helpBtn');
  assert.ok(await page.locator('#helpDlg').isVisible());
  assert.match(await page.locator('#helpDlg').innerText(), /Upload/);
  await page.click('#helpClose');
  assert.ok(await page.locator('#helpDlg').isHidden());
});
