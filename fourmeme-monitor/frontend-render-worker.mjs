import { chromium } from 'playwright-core';
import { existsSync, readFileSync } from 'node:fs';
import { setPriority } from 'node:os';
import { stableCapture } from './frontend-render-policy.mjs';
import { ADVANCED_FILTER, ADVANCED_PANEL, CREATE_OPEN_MODE, collectRenderedDom, normalizeRenderedDom, PUBLIC_RENDER_URLS, RENDER_URLS, publicDetail } from './frontend-render.mjs';

let server, browser, context, page, busy = false;
const firstFilter = new Map();
let health = {}, pressure = 0, lastHealth = 0, lastRecycle = 0, recycle = '';
function pssKiB(pid) {
  if (process.platform !== 'linux') return 0;
  const root = '/proc/' + pid;
  try {
    const own = Number(readFileSync(root + '/smaps_rollup', 'utf8').match(/^Pss:\s+(\d+)/m)?.[1]) || 0;
    const children = readFileSync(root + '/task/' + pid + '/children', 'utf8').match(/\d+/g) || [];
    return children.reduce((sum, id) => sum + pssKiB(id), own);
  } catch { return 0; } // Short-lived utility process.
}
async function inspectIdle() {
  if (Date.now() - lastHealth < 30000 || !page || page.isClosed()) return;
  lastHealth = Date.now();
  const session = await context.newCDPSession(page);
  try {
    const { documents, nodes } = await session.send('Memory.getDOMCounters');
    const { usedSize } = await session.send('Runtime.getHeapUsage');
    const pssMiB = Math.round(pssKiB(server.process().pid) / 1024);
    const heapMiB = Math.round(usedSize / 1048576);
    pressure = pssMiB > 800 || heapMiB > 160 || documents > 32 || nodes > 100000 ? pressure + 1 : 0;
    health = { pssMiB, heapMiB, documents, nodes, at: lastHealth, lastRecycle };
    if (pressure >= 3 && lastHealth - lastRecycle > 300000) recycle = pssMiB > 1000 ? 'browser' : 'context';
  } finally { await session.detach().catch(() => {}); }
}
const newContext = () => browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
// Lower priority only for this worker and its subsequently spawned browser.
try { setPriority(0, 5); } catch {}
async function launch() {
  if (recycle && browser?.isConnected()) {
    const full = recycle === 'browser';
    recycle = ''; pressure = 0; lastRecycle = Date.now();
    if (full) await server.close();
    else await context.close();
    page = context = undefined;
    if (full) server = browser = undefined;
  }
  if (browser?.isConnected()) { context ||= await newContext(); return; }
  const executablePath = process.env.FOURMEME_CHROMIUM_PATH || ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'].find(existsSync);
  // A disconnected browser can leave a live server and stale page objects.
  if (server) await server.close().catch(() => {});
  page = context = browser = undefined;
  server = await chromium.launchServer({ executablePath, headless: true, host: '127.0.0.1', timeout: 20000,
    // The headless host has no hardware GPU. Avoid compositing the live
    // market feed through a software GPU. Keep DOM, layout and scripts live.
    args: ['--disable-dev-shm-usage', '--disable-gpu-compositing', '--blink-settings=imagesEnabled=false'], });
  process.send?.({ type: 'browser', pid: server.process().pid });
  browser = await chromium.connect(server.wsEndpoint(), { timeout: 5000 });
  context = await newContext();
}

// Rasterise the full CSS viewport at lower output resolution. Do not change
// layout size, DPR, breakpoint matching or the visible area. DOM-only worker.
async function openPage() {
  const target = await context.newPage();
  try {
    const session = await context.newCDPSession(target);
    await session.send('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 1000, screenWidth: 1440, screenHeight: 1000, deviceScaleFactor: 1, mobile: false,
      viewport: { x: 0, y: 0, width: 1440, height: 1000, scale: 0.35 },
    });
    // Chromium resets the override on detach. The session closes with the page.
  } catch { /* Unsupported Chromium versions retain the original viewport. */ }
  return target;
}

async function readInteractiveDetails(page, data, url, deadline, timing) {
  const timeLeft = () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw Error('公开控件核验超过页面时限');
    return { timeout: remaining };
  };
  if (/\/create-token$/.test(url) && data.tabs.some(name => CREATE_OPEN_MODE.test(name))) {
    const tab = page.locator('main').getByRole('tab', { name: CREATE_OPEN_MODE });
    await tab.dispatchEvent('click', {}, timeLeft());
    await tab.and(page.locator('[aria-selected="true"]')).waitFor(timeLeft());
    // The shared form mounts before the asynchronous preset catalogue.
    // Give it a bounded wait, without suppressing changes to the form on failure.
    await page.locator('main button [title]').first().waitFor({ state: 'attached',
      timeout: Math.min(2200, timeLeft().timeout) }).catch(() => {});
    const openMode = await page.evaluate(collectRenderedDom, { layer: 'open-form' });
    if (!CREATE_OPEN_MODE.test(openMode.selectedTab) || openMode.detailFields.length < 3 || !openMode.headings.length) {
      throw Error('创建页开放模式尚未完整渲染');
    }
    const { selectedTab, headings, tabs, labels, buttons, detailFields, switches } = openMode;
    data.openMode = { selectedTab, headings, tabs, labels, buttons, detailFields, switches, templates: openMode.templates };
  }
  if (/\/advanced$/.test(url)) {
    if (!data.filterDurations) throw Error('Advanced 筛选尚未核验');
    timing.filters = data.filterDurations;
    // The in-page audit is included in the preceding evaluate call.
    const elapsed = Math.min(timing.structure, data.filterElapsed);
    timing.structure -= elapsed;
    timing.filterElapsed = elapsed;
    delete data.filterElapsed;
    delete data.filterDurations;
    const unverified = column => !column.filter && column.controls.some(name => ADVANCED_FILTER.test(name));
    firstFilter.set(url, Math.max(0, data.columns.findIndex(unverified)));
    data.filterUnverified = data.columns.filter(unverified)
      .map(column => column.label);
  }
  data.captureVersion = 2;
}

async function scan(urls, id) {
  if (urls.some(url => !RENDER_URLS.includes(url) && !PUBLIC_RENDER_URLS.includes(url) && !publicDetail.test(url))) throw Error('拒绝非公开监控目标');
  await launch();
  // Reuse only this worker's anonymous context and normal HTTP cache. Routing
  // every request disables Chromium's cache and repeatedly cold-loads ~50 JS
  // chunks/page. HTML/API freshness remains controlled by the origin.
  const results = [], queue = [...urls];
  while (queue.length) {
    const url = queue.shift();
    const timing = { idle: health };
    let previous, last = Date.now();
    const stage = phase => {
      const at = Date.now();
      if (previous) timing[previous] = at - last;
      previous = phase; last = at;
      const { rss, heapUsed } = process.memoryUsage();
      process.send?.({ type: 'progress', id, url, phase, rss, heapUsed });
    };
    stage('navigate');
    try {
      if (!page || page.isClosed()) page = await openPage();
      const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 8000 });
      if (!response?.ok()) throw Error(`页面HTTP ${response?.status() || 0}`);
      stage('structure');
      let data;
      if (url.endsWith('/advanced')) {
        // Read the complete board before the live market feed fills in.
        // Column stability is checked during the popup audit below.
        const deadline = Date.now() + 10000;
        for (;;) {
          data = await page.evaluate(collectRenderedDom, { layer: 'advanced-filters', panelSelector: ADVANCED_PANEL,
            firstFilter: firstFilter.get(url) || 0, timeoutMs: 10000 });
          try { normalizeRenderedDom(data, url); break; }
          catch (error) { if (Date.now() >= deadline) throw error; }
          await new Promise(resolve => setTimeout(resolve, 200));
        }
      } else {
        // Token tabs hydrate before the trade panel and bubble chart.
        data = await stableCapture(() => page.evaluate(collectRenderedDom), sample => normalizeRenderedDom(sample, url),
          { settleMs: url.includes('/token/') ? 7000 : 3000 });
      }
      data.stableCapture = true;
      stage('details');
      await readInteractiveDetails(page, data, url, Date.now() + 5000, timing);
      stage('complete');
      if (timing.filterElapsed) timing.details += timing.filterElapsed;
      results.push({ url, data, timing, observedAt: Date.now() });
    } catch (error) {
      timing[previous] = Date.now() - last;
      timing.failure = /页面HTTP/.test(error.message) ? 'http' : previous;
      results.push({ url, timing, error: error.message.split('\n')[0].slice(0, 300) });
    }
    finally {
      const result = results.find(r => r.url === url);
      if (result) process.send?.({ id, type: 'page', result });
      // Stop market timers/WebSockets between jobs without discarding HTTP cache.
      if (page && !page.isClosed()) {
        await page.goto('about:blank', { timeout: 2000 }).catch(async () => { await page.close().catch(() => {}); });
        await inspectIdle().catch(() => {});
      }
    }
  }
  return results;
}

process.on('message', async ({ id, urls }) => {
  if (busy) { process.send?.({ id, error: '渲染工作器忙碌' }); return; }
  busy = true;
  try { process.send?.({ id, results: await scan(urls, id) }); }
  catch (error) { process.send?.({ id, error: error.message.split('\n')[0].slice(0, 300) }); }
  finally { busy = false; }
});
const close = async () => { try { await server?.close(); } finally { process.exit(0); } };
process.on('disconnect', close);
process.on('SIGTERM', close);
