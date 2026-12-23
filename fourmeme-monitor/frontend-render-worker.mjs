import { chromium } from 'playwright-core';
import { existsSync, readFileSync } from 'node:fs';
import { setPriority } from 'node:os';
import { captureComponents, componentOf, waitForComponent } from './frontend-components.mjs';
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

async function readInteractiveDetails(page, data, url, deadline, timing, baseline) {
  const timeLeft = () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw Error('公开控件核验超过页面时限');
    return { timeout: remaining };
  };
  if (/\/create-token$/.test(url) && data.tabs.some(name => CREATE_OPEN_MODE.test(name))) {
    const tab = page.locator('main').getByRole('tab', { name: CREATE_OPEN_MODE });
    await tab.dispatchEvent('click', {}, timeLeft());
    await tab.and(page.locator('[aria-selected="true"]')).waitFor(timeLeft());
    // A ready tab does not prove that its form and template picker arrived.
    // Reuse the open tab; do not dispatch another click on a late catalogue.
    const check = data.componentCheck;
    const prior = baseline.filter(s => ['openForm', 'presets'].includes(componentOf(s, 'create')));
    const started = Date.now();
    let openMode, usable, missing;
    for (;;) {
      openMode = await page.evaluate(collectRenderedDom, { layer: 'open-form' });
      usable = CREATE_OPEN_MODE.test(openMode.selectedTab) && openMode.detailFields.length >= 3 && openMode.headings.length;
      if (usable) {
        data.openMode = openMode;
        const observed = new Set(normalizeRenderedDom(data, url).signals);
        missing = prior.filter(s => !observed.has(s));
        if (openMode.templates?.length && !missing.length && !openMode.componentHints.loading) break;
      }
      const beforeWait = Date.now();
      const ms = Math.min(550, deadline - beforeWait);
      if (ms <= 0) break;
      await page.evaluate(waitForComponent, { ms });
      const remaining = Math.min(200, ms) - (Date.now() - beforeWait);
      if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
    }
    check.waitMs += Date.now() - started;
    if (!usable) {
      delete data.openMode;
      check.states.openForm = check.states.presets = 'UNKNOWN';
    } else {
      check.states.openForm = openMode.componentHints.loading && missing.some(s => componentOf(s, 'create') === 'openForm') ? 'UNKNOWN' : 'PRESENT';
      check.states.presets = openMode.componentHints.loading ? 'UNKNOWN'
        : openMode.templates?.length ? 'PRESENT' : openMode.componentHints.empty ? 'ABSENT' : 'UNKNOWN';
      check.firstSeen.openForm = check.elapsedMs + Date.now() - started;
      if (openMode.templates?.length) check.firstSeen.presets = check.firstSeen.openForm;
      const { selectedTab, headings, tabs, labels, buttons, detailFields, switches, templates } = openMode;
      data.openMode = { selectedTab, headings, tabs, labels, buttons, detailFields, switches, templates };
    }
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
    data.filterUnverified = data.columns.filter(unverified).map(column => column.label);
    const observed = normalizeRenderedDom(data, url).signals;
    const states = {}, firstSeen = {};
    for (const signal of baseline) states[componentOf(signal, 'advanced')] = 'ABSENT';
    for (const signal of observed) {
      const id = componentOf(signal, 'advanced');
      states[id] = 'PRESENT';
      firstSeen[id] = timing.structure + (id.startsWith('filter:') ? elapsed : 0);
    }
    if (data.componentHints.loading) {
      for (const signal of baseline) if (!observed.includes(signal)) states[componentOf(signal, 'advanced')] = 'UNKNOWN';
    }
    for (const label of data.filterUnverified) states['filter:' + label] = 'UNKNOWN';
    for (const id of data.componentHints.unknown) states[id] = 'UNKNOWN';
    data.componentCheck = { states, firstSeen, waitMs: elapsed, elapsedMs: timing.structure + elapsed };
  }
  data.captureVersion = 2;
}

async function scan(urls, id, baselines) {
  if (urls.some(url => !RENDER_URLS.includes(url) && !PUBLIC_RENDER_URLS.includes(url) && !publicDetail.test(url))) throw Error('拒绝非公开监控目标');
  await launch();
  // Reuse only this worker's anonymous context and normal HTTP cache. Routing
  // every request disables Chromium's cache and repeatedly cold-loads ~50 JS
  // chunks/page. HTML/API freshness remains controlled by the origin.
  const results = [], queue = [...urls];
  while (queue.length) {
    const url = queue.shift();
    const baseline = baselines?.[url] || [];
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
        data = await captureComponents(() => page.evaluate(collectRenderedDom),
          sample => normalizeRenderedDom(sample, url), baseline,
          { wait: options => page.evaluate(waitForComponent, options) });
      }
      data.stableCapture = true;
      stage('details');
      try {
        await readInteractiveDetails(page, data, url, Date.now() + 8500, timing, baseline);
      } catch (error) {
        if (!url.endsWith('/create-token') || page.isClosed() || page.url() !== data.url) throw error;
        // An inaccessible secondary tab cannot erase the verified primary form.
        delete data.openMode;
        data.componentCheck.states.openForm = data.componentCheck.states.presets = 'UNKNOWN';
        data.componentCheck.openFormError = true;
        data.captureVersion = 2;
      }
      stage('complete');
      if (timing.filterElapsed) timing.details += timing.filterElapsed;
      const quality = data.componentCheck;
      if (quality) {
        if (data.tabs?.some(name => CREATE_OPEN_MODE.test(name)) === false && url.endsWith('/create-token')) {
          const state = quality.states.tabs === 'UNKNOWN' || data.componentHints.loading ? 'UNKNOWN' : 'ABSENT';
          quality.states.openForm = quality.states.presets = state;
        }
        quality.elapsedMs = timing.structure + timing.details;
        const values = Object.values(quality.states);
        quality.checked = values.length - values.filter(s => s === 'UNKNOWN').length;
        quality.total = values.length;
      }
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

process.on('message', async ({ id, urls, baselines }) => {
  if (busy) { process.send?.({ id, error: '渲染工作器忙碌' }); return; }
  busy = true;
  try { process.send?.({ id, results: await scan(urls, id, baselines) }); }
  catch (error) { process.send?.({ id, error: error.message.split('\n')[0].slice(0, 300) }); }
  finally { busy = false; }
});
const close = async () => { try { await server?.close(); } finally { process.exit(0); } };
process.on('disconnect', close);
process.on('SIGTERM', close);
