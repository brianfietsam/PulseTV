'use strict';
// Renders the PulseTV SVG logos (assets/brand/*.svg, made by build-brand.py) to PNG with Chromium.
// Run through build-brand.py; needs Playwright with Chromium (dev tool only, not an app dependency).
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..', '..');
const BRAND = path.join(ROOT, 'assets', 'brand');
const PNG = path.join(BRAND, 'png');

// [source svg, output file, width in px (height follows the SVG's aspect ratio)]
const JOBS = [
  // web app (PWA manifest, browser tab, iOS home screen)
  ['pulsetv-app-icon.svg', 'public/icons/icon-192.png', 192],
  ['pulsetv-app-icon.svg', 'public/icons/icon-512.png', 512],
  ['pulsetv-app-icon-maskable.svg', 'public/icons/maskable-512.png', 512],
  ['pulsetv-app-icon.svg', 'public/icons/apple-touch-icon.png', 180],
  ['pulsetv-icon-16.svg', 'public/icons/favicon-32.png', 32],
  ['pulsetv-icon-16.svg', 'public/icons/favicon-16.png', 16],
  // Windows server app: window icon, tray (16 px + @2x), installer icon frames
  ['pulsetv-app-icon.svg', 'assets/icon.png', 512],
  ['pulsetv-icon-16.svg', 'assets/tray.png', 16],
  ['pulsetv-icon-16.svg', 'assets/tray@2x.png', 32],
  ...[16, 32].map((n) => ['pulsetv-icon-16.svg', `assets/brand/png/ico-${n}.png`, n]),
  ...[24, 48].map((n) => ['pulsetv-app-icon-small.svg', `assets/brand/png/ico-${n}.png`, n]),
  ...[64, 128, 256].map((n) => ['pulsetv-app-icon.svg', `assets/brand/png/ico-${n}.png`, n]),
];
// Every logo also as a PNG for documents, slides and social posts.
for (const f of fs.readdirSync(BRAND).filter((n) => n.endsWith('.svg')).sort()) {
  const w = f.includes('icon-16') ? 256 : f.includes('app-icon') ? 1024 : f.includes('wordmark') ? 1200 : 1600;
  JOBS.push([f, `assets/brand/png/${f.replace(/\.svg$/, '.png')}`, w]);
}

(async () => {
  fs.mkdirSync(PNG, { recursive: true });
  const browser = await chromium.launch();
  try {
    for (const [src, out, width] of JOBS) {
      const text = fs.readFileSync(path.join(BRAND, src), 'utf8');
      const m = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(text);
      if (!m) throw new Error(`${src}: no viewBox`);
      const height = Math.round(width * (+m[2] / +m[1]));
      const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
      const url = 'data:image/svg+xml;base64,' + Buffer.from(text).toString('base64');
      await page.setContent(`<style>html,body{margin:0;background:transparent}img{display:block}</style><img src="${url}" width="${width}" height="${height}">`);
      await page.waitForFunction(() => document.images[0].complete);
      await page.screenshot({ path: path.join(ROOT, out), omitBackground: true, clip: { x: 0, y: 0, width, height } });
      await page.close();
      console.log(`  ${out}  ${width}x${height}`);
    }
  } finally {
    await browser.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
