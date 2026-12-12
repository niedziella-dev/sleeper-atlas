// Load-time test: serves dist/ like GitHub Pages (gzip, base /sleeper-atlas/) and opens real views in Chromium
// on a throttled connection with an empty cache. Prints, per view, when the panel shows its answer.
// Usage: npm run build && node tests/perf.mjs [--net=4g|slow4g|none] [--cpu=4] [--runs=3]
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { extname, join, normalize } from 'node:path';
import { createRequire } from 'node:module';
// Playwright: the project's own copy if installed (npm i -D playwright), else a global one
const { chromium } = await import('playwright').catch(() => createRequire(import.meta.url)('playwright'));

const arg = (k, d) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split('=')[1] ?? d;
const NET = { none: null, '4g': { latency: 40, down: 9e6, up: 9e6 }, slow4g: { latency: 150, down: 1.6e6, up: 750e3 } }[arg('net', 'slow4g')];
const CPU = +arg('cpu', 4), RUNS = +arg('runs', 3);
const BASE = '/sleeper-atlas';
const DIST = new URL('../dist/', import.meta.url).pathname;
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.geojson': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };

const server = createServer(async (req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (!p.startsWith(BASE)) { res.writeHead(404).end(); return; }
  p = normalize(join(DIST, p.slice(BASE.length)));
  try { if ((await stat(p)).isDirectory()) p = join(p, 'index.html'); } catch { res.writeHead(404).end(); return; }
  let body = await readFile(p);
  const type = TYPES[extname(p)] ?? 'application/octet-stream';
  const h = { 'content-type': type, 'cache-control': 'max-age=600' }; // what GitHub Pages sends
  if (type !== 'font/woff2' && /gzip/.test(req.headers['accept-encoding'] ?? '')) { body = gzipSync(body); h['content-encoding'] = 'gzip'; }
  res.writeHead(200, h).end(body);
}).listen(0);
const ORIGIN = `http://127.0.0.1:${server.address().port}${BASE}/en/`;

const VIEWS = [
  ['Europe map', ''],
  ['From Copenhagen', 'from=kobenhavn-dk&date=2026-12-19'],
  ['From Vienna', 'from=wien-at&date=2026-12-19'],
  ['To Rome', 'to=roma-it&date=2026-12-19'],
  ['Copenhagen → Rome (change)', 'from=kobenhavn-dk&to=roma-it&date=2026-12-19'],
  ['Amsterdam → Bodø (change)', 'from=amsterdam-nl&to=bodo-no&date=2026-12-19'],
  ['From Paris', 'from=paris-fr&date=2026-12-19'],
  ['Trip ending in Paris', 'trip=kobenhavn-dk,wien-at:2,venezia-it:2,paris-fr:2&date=2026-12-19'],
  ['Trip 5 stops', 'trip=aarhus-dk,budapest-hu:2,zagreb-hr:2,ljubljana-si:2,munchen-de:2&date=2027-06-20'],
];

const browser = await chromium.launch();
const rows = [];
for (const [name, q] of VIEWS) {
  const runs = [];
  for (let r = 0; r < RUNS; r++) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    if (NET) await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: NET.latency, downloadThroughput: NET.down / 8, uploadThroughput: NET.up / 8 });
    if (CPU > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU });
    let reqs = 0, bytes = 0;
    page.on('requestfinished', async (rq) => { reqs++; try { bytes += (await rq.sizes()).responseBodySize; } catch {} });
    await page.addInitScript(() => {
      // time of the last change to the panel, and when the map has drawn
      window.__last = 0;
      window.__lt = 0;
      new PerformanceObserver((l) => l.getEntries().forEach((e) => (window.__lt += e.duration))).observe({ type: 'longtask', buffered: true });
      document.addEventListener('DOMContentLoaded', () => {
        new MutationObserver(() => (window.__last = performance.now())).observe(document.querySelector('.panel'), { subtree: true, childList: true, characterData: true });
      });
    });
    await page.goto(ORIGIN + (q ? `?${q}` : ''));
    // settled = panel unchanged for 1.5 s and not showing the loading text
    for (let i = 0; i < 600; i++) {
      await page.waitForTimeout(100);
      const ok = await page.evaluate(() => !/Loading/.test(document.querySelector('#view').textContent.slice(0, 40)) && performance.now() - window.__last > 1500);
      if (ok) break;
    }
    const m = await page.evaluate(() => ({ panel: Math.round(window.__last), lt: Math.round(window.__lt), dcl: Math.round(performance.getEntriesByType('navigation')[0].domContentLoadedEventEnd) }));
    runs.push({ ...m, reqs, kb: Math.round(bytes / 1024) });
    await ctx.close();
  }
  const med = (k) => runs.map((x) => x[k]).sort((a, b) => a - b)[Math.floor(runs.length / 2)];
  rows.push({ view: name, 'panel ready ms': med('panel'), 'long tasks ms': med('lt'), requests: med('reqs'), 'transferred KB': med('kb') });
}
const head = `network=${arg('net', 'slow4g')} cpu=${CPU}x runs=${RUNS} (median), empty cache`;
console.log(head);
console.table(rows);
// In GitHub Actions: a table in the job summary, and one notice per view (readable through the API)
if (process.env.GITHUB_STEP_SUMMARY) {
  const { appendFile } = await import('node:fs/promises');
  const cols = Object.keys(rows[0]);
  await appendFile(process.env.GITHUB_STEP_SUMMARY, `### Load times\n${head}\n\n| ${cols.join(' | ')} |\n| ${cols.map(() => '---').join(' | ')} |\n${rows.map((r) => `| ${cols.map((c) => r[c]).join(' | ')} |`).join('\n')}\n\n`);
  for (const r of rows) console.log(`::notice title=perf ${r.view}::${cols.slice(1).map((c) => `${c}=${r[c]}`).join(', ')} (${head})`);
}
await browser.close();
server.close();
