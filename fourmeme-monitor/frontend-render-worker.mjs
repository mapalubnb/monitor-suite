import { getHeapSpaceStatistics } from 'node:v8';
import { workerPressure } from './frontend-render-health.mjs';
import { withDeadline } from '../shared/request-deadline.mjs';
import { chromium } from 'playwright-core';
import { existsSync, readFileSync } from 'node:fs';
import { setPriority } from 'node:os';
import { captureComponents, componentOf, waitForComponent } from './frontend-components.mjs';
import { CREATE_OPEN_MODE, collectRenderedDom, normalizeRenderedDom, PUBLIC_RENDER_URLS, RENDER_URLS, publicDetail } from './frontend-render.mjs';

let server, browser, context, page, busy = false;
const heapHistory = [];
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

// Chromium's event loop can stall, so enforce the remaining wall time
// from Node as well. Navigating away in finally cancels the in-page work.
function evaluateUntil(target, deadline, fn, arg) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw Error('页面核验预算已用尽');
  return withDeadline(() => target.evaluate(fn, arg), remaining, undefined, '页面核验预算已用尽');
}

async function readInteractiveDetails(page, data, url, pageDeadline, baseline) {
  // Allow the last sample to return after its wait timer. Racing both
  // timers at exactly 8.5 s would make a genuine removal always UNKNOWN.
  const deadline = Math.min(pageDeadline, Date.now() + 8500);
  const readBy = Math.min(pageDeadline, deadline + 500);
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
      openMode = await evaluateUntil(page, readBy, collectRenderedDom, { layer: 'open-form' });
      usable = CREATE_OPEN_MODE.test(openMode.selectedTab) && openMode.detailFields.length >= 3 && openMode.headings.length;
      if (usable) {
        data.openMode = openMode;
        const observed = new Set(normalizeRenderedDom(data, url).signals);
        missing = prior.filter(s => !observed.has(s));
        if (openMode.templates?.length && !missing.length && !openMode.componentHints.loading) break;
      }
      const beforeWait = Date.now();
      const ms = Math.min(550, deadline - beforeWait);
      if (ms <= 0) {
        if (deadline === pageDeadline) throw Error('开放模式等待预算不足');
        break;
      }
      await evaluateUntil(page, readBy, waitForComponent, { ms });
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
  data.captureVersion = 2;
}

async function scan(url, id, baseline, deadline) {
  if (!RENDER_URLS.includes(url) && !PUBLIC_RENDER_URLS.includes(url) && !publicDetail.test(url)) throw Error('拒绝非公开监控目标');
  const started = Date.now();
  await launch();
  const timing = { idle: health, launch: Date.now() - started };
  let result;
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
    if (deadline <= Date.now()) throw Error('页面核验预算已用尽');
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: Math.max(1, Math.min(8000, deadline - Date.now())) });
    if (!response?.ok()) throw Error(`页面HTTP ${response?.status() || 0}`);
    stage('structure');
    const data = await captureComponents(() => evaluateUntil(page, deadline, collectRenderedDom),
      sample => normalizeRenderedDom(sample, url), baseline,
      { deadline, wait: options => evaluateUntil(page, deadline, waitForComponent, options) });
    data.stableCapture = true;
    stage('details');
    try {
      await readInteractiveDetails(page, data, url, deadline, baseline);
    } catch (error) {
      if (!url.endsWith('/create-token') || page.isClosed() || page.url() !== data.url) throw error;
      // An inaccessible secondary tab cannot erase the verified primary form.
      delete data.openMode;
      data.componentCheck.states.openForm = data.componentCheck.states.presets = 'UNKNOWN';
      data.componentCheck.openFormError = true;
      data.captureVersion = 2;
    }
    stage('complete');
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
    result = { url, data, timing, observedAt: Date.now() };
  } catch (error) {
    timing[previous] = Date.now() - last;
    timing.failure = /页面HTTP/.test(error.message) ? 'http' : previous;
    result = { url, timing, error: error.message.split('\n')[0].slice(0, 300) };
  }
  finally {
    if (result) process.send?.({ id, type: 'page', result });
    // Stop market timers/WebSockets between jobs without discarding HTTP cache.
    if (page && !page.isClosed()) {
      await page.goto('about:blank', { timeout: 2000 }).catch(async () => { await page.close().catch(() => {}); });
      await inspectIdle().catch(() => {});
    }
  }
}

process.on('message', async ({ id, url, baseline, deadline }) => {
  if (busy) { process.send?.({ id, error: '渲染工作器忙碌' }); return; }
  busy = true;
  try {
    await scan(url, id, baseline, deadline);
    const oldUsed = getHeapSpaceStatistics()
      .filter(space => ['old_space', 'large_object_space'].includes(space.space_name))
      .reduce((sum, space) => sum + space.space_used_size, 0);
    const worker = workerPressure(heapHistory, { ...process.memoryUsage(), oldUsed });
    process.send?.({ id, worker });
  }
  catch (error) { process.send?.({ id, error: error.message.split('\n')[0].slice(0, 300) }); }
  finally { busy = false; }
});
const close = async () => { try { await server?.close(); } finally { process.exit(0); } };
process.on('disconnect', close);
process.on('SIGTERM', close);
