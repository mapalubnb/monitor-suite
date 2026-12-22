import { chromium } from 'playwright-core';
import { existsSync } from 'node:fs';
import { setPriority } from 'node:os';
import { stableCapture } from './frontend-render-policy.mjs';
import { ADVANCED_FILTER, ADVANCED_PANEL, CREATE_OPEN_MODE, collectRenderedDom, normalizeRenderedDom, PUBLIC_RENDER_URLS, RENDER_URLS, publicDetail } from './frontend-render.mjs';

let server, browser, context, page, busy = false;
// Lower priority only for this worker and its subsequently spawned browser.
try { setPriority(0, 5); } catch {}
async function launch() {
  if (browser?.isConnected()) return;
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
  context = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
}

async function readInteractiveDetails(page, data, url, deadline) {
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
    // Additional popup checks have their own small budget. The original
    // navigation, page readiness and client-wide deadline still apply.
    const result = await page.evaluate(collectRenderedDom, { layer: 'advanced-filters', panelSelector: ADVANCED_PANEL, timeoutMs: 10000 });
    const labels = data.columns.map(column => column.label).join('\n');
    if (labels !== result.labelsAfter.join('\n') || labels !== result.columns.map(column => column.label).join('\n')) {
      throw Error('Advanced 市场栏目仍在加载');
    }
    data.columns = result.columns;
    data.filterUnverified = result.columns.filter(column => !column.filter && column.controls.some(name => ADVANCED_FILTER.test(name)))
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
    const stage = phase => {
      const { rss, heapUsed } = process.memoryUsage();
      process.send?.({ type: 'progress', id, url, phase, rss, heapUsed });
    };
    stage('navigate');
    if (!page || page.isClosed()) page = await context.newPage();
    try {
      const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 8000 });
      if (!response?.ok()) throw Error(`页面HTTP ${response?.status() || 0}`);
      stage('structure');
      let data;
      if (url.endsWith('/advanced')) {
        // Read the complete board before the live market feed fills in.
        // Column stability is checked during the popup audit below.
        const deadline = Date.now() + 10000;
        for (;;) {
          data = await page.evaluate(collectRenderedDom);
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
      await readInteractiveDetails(page, data, url, Date.now() + 5000);
      stage('complete');
      results.push({ url, data });
    } catch (error) { results.push({ url, error: error.message.split('\n')[0].slice(0, 300) }); }
    finally {
      const result = results.find(r => r.url === url);
      if (result) process.send?.({ id, type: 'page', result });
      // Stop market timers/WebSockets between jobs without discarding HTTP cache.
      await page.goto('about:blank', { timeout: 2000 }).catch(async () => { await page.close().catch(() => {}); });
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
