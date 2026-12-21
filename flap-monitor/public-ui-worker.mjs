import { chromium } from 'playwright-core';
import { existsSync } from 'node:fs';
import { setPriority } from 'node:os';
import { profileUrl } from './public-ui.mjs';

const networks = {
  bnb: ['https://bsc-dataseed.bnbchain.org/', 'https://bsc-dataseed.nariox.org/'],
  base: ['https://mainnet.base.org/'],
  xlayer: ['https://rpc.xlayer.tech/'],
  monad: ['https://7bc58mgate.execute-api.eu-west-3.amazonaws.com/monad-pri'],
  robinhood: ['https://rpc.mainnet.chain.robinhood.com/'],
};
export function readOnlyEndpoint(chain, u) {
  return Object.hasOwn(networks, chain) && networks[chain].includes(u.href);
}
export function taxEvidence(text) {
  return (
    !/未找到代[幣币]|代[幣币]不存在|token not found|加载失败|載入失敗|access denied/i.test(text) &&
    /[税稅][收率]|[买買賣卖]入?[税稅]|分[紅红]|tax\s*(?:info|vault|rate)/i.test(text)
  );
}
// Anonymous public UI only. Never follow a token link, connect, share or sign.
export async function inspect(page) {
  const sections = {};
  const issues = [];
  const sample = async (key, fn) => {
    try {
      const rows = await fn();
      if (!rows?.length) throw Error('empty');
      sections[key] = rows;
    } catch {
      issues.push(key);
    }
  };
  page.setDefaultTimeout(4000);
  await page.goto(profileUrl, { waitUntil: 'domcontentloaded', timeout: 15500 });
  await page
    .locator('main button:visible')
    .filter({ hasText: /^(资产|資產)$/ })
    .first()
    .waitFor({ timeout: 7500 });
  if (new URL(page.url()).pathname !== new URL(profileUrl).pathname) throw Error('profile');
  // Wait for the portfolio, not just its skeleton. An empty wallet is not proof
  // that the share feature was removed.
  const share = page
    .locator('main button[aria-label^="分享盈亏"]:visible,main button[aria-label^="分享盈虧"]:visible')
    .first();
  await share.waitFor({ timeout: 5500 }).catch(() => {});
  await sample('profile', async () => {
    const rows = await page.evaluate(() => {
      const tabs = [...document.querySelectorAll('main button,main [role=tab]')].filter(
        (e) => e.offsetWidth && /^(资产|資產|已收藏|创建的代币|創建的代幣)$/.test(e.innerText.trim()),
      );
      const bar = tabs.find((e) => /^(資產|资产)$/.test(e.innerText.trim()))?.parentElement;
      if (!bar || !bar.contains(tabs.find((e) => e.innerText.trim() === '已收藏') || null)) return [];
      return [...bar.querySelectorAll('button,[role=tab],a')]
        .filter((e) => e.offsetWidth)
        .map((e) => [
          e.innerText.replace(/\s*[(（][\d,.万萬KMB]+[)）]$/i, '').trim(),
          e.matches(':disabled,[aria-disabled=true]') ? 'disabled' : 'visible',
        ]);
    });
    if (rows.length < 3) throw Error('tabs');
    return rows;
  });
  await sample('nav', async () => {
    const more = page
      .locator('nav button:visible')
      .filter({ hasText: /^更多$/ })
      .first();
    if (await more.count()) await more.hover();
    const rows = await page.evaluate(() =>
      [...document.querySelectorAll('nav a,nav button,nav [role=menuitem]')]
        .filter(
          (e) =>
            e.offsetWidth &&
            !e.closest('[aria-hidden=true]') &&
            !e.closest('[style*="visibility: hidden"]') &&
            getComputedStyle(e).visibility === 'visible' &&
            !e.closest('button')?.hasAttribute('aria-haspopup'),
        )
        .map((e) => [
          e.innerText.trim() || e.ariaLabel,
          e.matches(':disabled,[aria-disabled=true]') ? 'disabled' : 'visible',
          e.localName === 'a' && e.origin === location.origin ? e.pathname : '',
        ]),
    );
    if (rows.length < 4) throw Error('nav');
    return rows;
  });
  await page.mouse.move(1, 400);
  const dialog = page.locator('[role=dialog]:visible,dialog:visible,[aria-modal=true]:visible').last();
  const closeDialog = async () => {
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden', timeout: 1400 }).catch(() => {});
  };
  if (await share.count()) {
    const disabled = await share.isDisabled();
    sections.share = [['分享盈亏', disabled ? 'disabled' : 'visible']];
    if (!disabled) {
      await sample('pnl', async () => {
        await share.click();
        await dialog
          .getByText(/^(复制|複製|保存|分享到 X)$/)
          .first()
          .waitFor();
        await dialog
          .locator('button:enabled')
          .filter({ hasText: /复制|複製/ })
          .first()
          .waitFor({ timeout: 2800 })
          .catch(() => {});
        const rows = await dialog.evaluate((root) => {
          if (!/分享/.test(root.innerText) || !/上传|上傳|自定义背景|自訂背景/.test(root.innerText))
            return [];
          return [...root.querySelectorAll('button,a,label,[role=button],h2,span,div')]
            .filter((e) => e.offsetWidth && (!e.childElementCount || e.matches('button,a,label')))
            .filter(
              (e) =>
                e.matches('button,a,label,[role=button],h2') ||
                /^(保存|上传|上傳|分享到 X|复制|複製)$/.test(e.innerText.trim()),
            )
            .map((e) => [e.innerText.trim(), 'visible']);
        });
        if (!rows.some(([s]) => /复制|複製|保存|分享到 X/.test(s))) throw Error('panel');
        const ready = await dialog.evaluate(
          (root) =>
            !/(暂无法|暫無法|无法获取|無法獲取|重试|重試|加载中)/.test(root.innerText) &&
            [...root.querySelectorAll('button')].some(
              (b) =>
                /^(复制|複製|保存|分享到 X)$/.test(b.innerText.trim()) &&
                b.offsetWidth &&
                !b.matches(':disabled,[aria-disabled=true]'),
            ),
        );
        sections.share = [['分享盈亏', ready ? 'ready' : 'open']];
        return rows;
      });
      await closeDialog();
    }
  } else {
    const hasAssets = await page
      .locator('main')
      .last()
      .evaluate(
        (el) => /总盈亏|總盈虧/.test(el.innerText) && !/暂无记录|暫無紀錄|正在加载/.test(el.innerText),
      );
    if (hasAssets) sections.share = [];
    else issues.push('share');
  }
  const search = page
    .locator('nav button[aria-label="搜尋"]:visible,nav button[aria-label="搜索"]:visible')
    .first();
  if (await search.count()) {
    sections.find = [['搜索', (await search.isDisabled()) ? 'disabled' : 'visible']];
    if (!(await search.isDisabled()))
      await sample('search', async () => {
        await search.click();
        await dialog.locator('input[placeholder]').first().waitFor();
        const rows = await dialog.evaluate((root) => {
          const box = root.querySelector('input[placeholder]');
          if (!/搜索|搜尋/.test(box.placeholder)) return [];
          // Restrict to form chrome. Results contain arbitrary tokens and prices.
          const bar = box.parentElement?.parentElement;
          return [
            box.placeholder,
            ...[...bar.querySelectorAll('button,[role=tab]')]
              .filter((e) => e.offsetWidth)
              .map((e) => e.innerText.trim()),
            ...[...root.querySelectorAll('h2,[role=tab]')]
              .filter((e) => e.offsetWidth)
              .map((e) => e.innerText.trim()),
          ].map((s) => [s, 'visible']);
        });
        if (!rows.length) throw Error('search');
        sections.find = [['搜索', 'open']];
        return rows;
      });
  } else if (sections.nav) sections.find = [];
  else issues.push('find');
  return { sections, issues };
}

if (process.send && process.argv[1]?.endsWith('public-ui-worker.mjs')) {
  try {
    setPriority(0, 5);
  } catch {}
  let browser;
  const done = async () => {
    await browser?.close().catch(() => {});
    process.exit(0);
  };
  process.once('disconnect', done);
  process.once('SIGTERM', done);
  let busy = false;
  process.on('message', async (request) => {
    const detail =
      typeof request === 'string' &&
      /^https:\/\/flap\.sh\/[a-z\d_-]+\/0x[\da-f]{40}\/taxinfo\?lang=zh$/i.test(request);
    if (busy || (request !== 'sample' && !detail)) return;
    busy = true;
    let page,
      result,
      phase = '浏览器启动';
    try {
      const executablePath = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'].find(
        existsSync,
      );
      if (!browser?.isConnected())
        browser = await chromium.launch({
          executablePath,
          ...(!executablePath && process.platform === 'win32' ? { channel: 'chrome' } : {}),
          headless: true,
          timeout: 22000,
          args: ['--disable-dev-shm-usage'],
        });
      phase = '匿名页面加载';
      page = await browser.newPage({
        locale: 'zh-CN',
        viewport: { width: 1440, height: 900 },
        serviceWorkers: 'block',
      });
      await page.routeWebSocket('**/*', (socket) => socket.close());
      const chain = detail ? new URL(request).pathname.split('/')[1] : 'bnb';
      let callsLeft = 12;
      await page.route('**/*', (route) => {
        const r = route.request(),
          u = new URL(r.url());
        if (/agent-bonding-curve|^\/robinhood\/CAstore/i.test(u.pathname)) return route.abort();
        const allowed =
          u.protocol === 'https:' &&
          (u.hostname === 'flap.sh' ||
            u.hostname.endsWith('.flap.sh') ||
            [
              'profile.taxed.fun',
              'bnb-dividends.taxed.fun',
              'bnb.taxed.fun',
              'base.taxed.fun',
              'xlayer.taxed.fun',
              'batman.taxed.fun',
            ].includes(u.hostname) ||
            u.hostname.endsWith('.flap.cool'));
        if (readOnlyEndpoint(chain, u)) {
          if (r.method() === 'OPTIONS') return route.continue();
          if (r.method() === 'POST')
            try {
              const calls = [].concat(r.postDataJSON());
              if (calls.length && calls.length <= callsLeft && calls.every((c) => c?.method === 'eth_call')) {
                callsLeft -= calls.length;
                return route.continue();
              }
            } catch {}
          return route.abort();
        }
        return allowed &&
          ['GET', 'HEAD', 'OPTIONS'].includes(r.method()) &&
          (!['image', 'media', 'font'].includes(r.resourceType()) ||
            u.pathname.startsWith('/ui20/pnl-share/')) &&
          (!r.isNavigationRequest() || u.hostname === 'flap.sh')
          ? route.continue()
          : route.abort();
      });
      if (detail) {
        phase = '税费详情加载';
        await page.goto(request, { waitUntil: 'domcontentloaded', timeout: 12000 });
        await page.waitForFunction(
          () =>
            /[税稅][收率]|分[紅红]|tax\s*(?:info|vault|rate)/i.test(
              document.querySelector('main')?.innerText || '',
            ),
          undefined,
          { timeout: 8500 },
        );
        if (!taxEvidence(await page.locator('main').first().innerText())) throw Error('缺少有效税费内容');
        if (page.url() !== request) throw Error('意外跳转');
        await page
          .waitForFunction(
            () =>
              /分[紅红]|查看工[厂廠]|此[鏈链]|[税稅]率/.test(document.querySelector('main')?.innerText || ''),
            undefined,
            { timeout: 1800 },
          )
          .catch(() => {});
        const rows = await page.evaluate(() => {
          const rows = new Set();
          const lines = document
            .querySelector('main')
            .innerText.split('\n')
            .map((s) => s.trim());
          for (const [i, t] of lines.entries()) {
            if (/^(?:[買买賣卖]入?|[賣卖]出)?[税稅]率|^此[鏈链]|^[税稅]收[金机機]/.test(t)) {
              const amount = /^[\d.]+%$/.test(lines[i + 1]) ? lines[i + 1] : '';
              rows.add((t + ' ' + amount).trim());
            }
          }
          for (const e of document.querySelectorAll(
            'main h2,main h3,main button,main [role=tab],main [role=switch],main input[placeholder],main label,main p',
          )) {
            if (!e.offsetWidth || e.closest('nav,[hidden],[aria-hidden=true]')) continue;
            const text = (e.placeholder || e.innerText || '').replace(/\s+/g, ' ').trim();
            if (
              text.length < 2 ||
              text.length > 420 ||
              /0x[\da-f]{3}|\$[\d,.]+|^\d|[\d,.]{6}|加载|載入|LOADING|连接钱包|連接錢包/i.test(text)
            )
              continue;
            rows.add(text);
          }
          return [...rows].map((text) => ['文案', text, false, '税费详情 · 浏览器实测']);
        });
        result = { url: request, rows };
      } else result = await inspect(page);
    } catch (error) {
      result = { error: phase + (error.name === 'TimeoutError' ? '超时' : '失败') };
    } finally {
      // browser.newPage creates a fresh context. Dispose it, including all cookies and local storage.
      await page
        ?.context()
        .close()
        .catch(() => {});
      busy = false;
      if (process.connected) process.send(result);
    }
  });
}
