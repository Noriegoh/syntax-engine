// Records advert.html with headless Edge and captures every frame with its
// real timestamp (CDP screencast), so the output has no padding and the
// soundtrack can be aligned to the timeline.
//
//   node docs/presentations/record.js [--out <dir>]
//
// Writes <out>/frames/*.jpg + <out>/manifest.txt; encode with ffmpeg afterwards
// (see README.md).
const fs = require('fs');
const path = require('path');
const TIMELINE = require('./timeline.cjs');

let chromium;
try {
  ({ chromium } = require('playwright-core'));
} catch (e) {
  console.error('playwright-core not found. Run npm install first.');
  process.exit(1);
}

const EDGE = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const outArg = process.argv.indexOf('--out');
const outDir = outArg > -1 ? process.argv[outArg + 1] : path.join(__dirname, 'capture');
const W = 1280;
const H = 720;
const tl = TIMELINE.build();

(async () => {
  if (!fs.existsSync(EDGE)) {
    console.error(`Edge not found at ${EDGE} (set EDGE_PATH).`);
    process.exit(1);
  }
  const framesDir = path.join(outDir, 'frames');
  fs.rmSync(framesDir, { recursive: true, force: true });
  fs.mkdirSync(framesDir, { recursive: true });

  const browser = await chromium.launch({ executablePath: EDGE, headless: true });
  const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  const fileUrl = 'file:///' + path.join(__dirname, 'advert.html').replace(/\\/g, '/');
  await page.goto(fileUrl);
  await page.waitForFunction(() => window.__advertReady === true);

  const cdp = await page.context().newCDPSession(page);
  const frames = [];
  cdp.on('Page.screencastFrame', async f => {
    const file = `f${String(frames.length).padStart(5, '0')}.jpg`;
    frames.push({ t: f.metadata.timestamp, file });
    fs.writeFileSync(path.join(framesDir, file), Buffer.from(f.data, 'base64'));
    try { await cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }); } catch (e) {}
  });

  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 95, maxWidth: W, maxHeight: H });
  await page.evaluate(() => { void window.startAdvert(); });
  await page.waitForFunction(() => window.__advertDone === true, null, { timeout: 180000 });
  await page.waitForTimeout(400);
  await cdp.send('Page.stopScreencast');
  await browser.close();

  if (!frames.length) throw new Error('no frames captured');
  const t0 = frames[0].t;
  const end = tl.duration + 0.4;
  let manifest = '';
  for (let i = 0; i < frames.length; i++) {
    const t = frames[i].t - t0;
    const next = i + 1 < frames.length ? frames[i + 1].t - t0 : Math.max(end, t + 0.04);
    manifest += `file '${framesDir.replace(/\\/g, '/')}/${frames[i].file}'\n`;
    manifest += `duration ${Math.max(0.01, next - t).toFixed(4)}\n`;
  }
  // The concat demuxer ignores the final duration unless the last file repeats.
  manifest += `file '${framesDir.replace(/\\/g, '/')}/${frames[frames.length - 1].file}'\n`;
  fs.writeFileSync(path.join(outDir, 'manifest.txt'), manifest);
  console.log(`${frames.length} frames, ${(frames[frames.length - 1].t - t0).toFixed(2)}s captured of ${tl.duration.toFixed(2)}s timeline`);
  console.log(`manifest: ${path.join(outDir, 'manifest.txt')}`);
})().catch(e => { console.error(e); process.exit(1); });
