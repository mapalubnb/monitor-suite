import { updateSignals, signalLine } from './public-ui.mjs';
import { compareViews, pageCards } from './page-elements.mjs';
import { formatBeijingTime } from '../shared/display-format.cjs';

// One writer per response. Neither another HTTP response nor an asset download
// is a prerequisite for committing a visible change and its delivery record.
export function createPageRound({ snapshot, delivery, write, now = Date.now }) {
  const seen = new Set();
  return function observe({ url, key, features, requestedAt, observedAt }) {
    const view = features.pageView;
    if (!view) return;
    const previous = snapshot.pageViews?.[key] || snapshot.pages[key]?.pageView;
    if (previous === view) return;
    const changed = compareViews(previous, view);
    if (
      !changed.length &&
      previous?.version === view.version &&
      previous?.supplement === view.supplement &&
      previous?.count === view.count &&
      previous?.controls === view.controls &&
      previous?.items.length === view.items.length &&
      previous?.items.every((item, index) => item.key === view.items[index]?.key)
    )
      return;
    const fingerprint = (x) => JSON.stringify([x.location, x.from, x.to, x.href, x.tier]);
    const elements = changed.filter((x) => !seen.has(fingerprint(x)));
    const hidden = elements.filter((x) => x.tier === 'signal' && x.action !== '移除').map((x) => x.name);
    const extra = hidden.length
      ? { featureSignals: updateSignals(snapshot.featureSignals, hidden, observedAt) }
      : {};
    for (const item of elements) {
      if (item.tier === 'signal' || !item.entry) continue;
      const prior = signalLine(snapshot.featureSignals, item.name, observedAt);
      if (prior || (item.action === '新增' && item.disabled))
        item.stage = [item.disabled ? '入口已显示，当前禁用' : '入口已显示，实际操作尚未验证', prior]
          .filter(Boolean)
          .join('\n');
    }
    const detectedAt = now();
    const changes = elements.map((d) => [d.location, d.from, '→', d.to, d.href].filter(Boolean).join(' '));
    const meta = { elements, pageName: view.name, fullDiffLines: changes };
    const records = elements.length
      ? pageCards([{ url, changes, meta }], formatBeijingTime(observedAt)).map((card) => ({
          kind: 'page',
          card,
          timing: { requestedAt, observedAt, detectedAt, parsedAt: now() },
        }))
      : [];
    delivery.publishViews(records, { ...snapshot.pageViews, [key]: view }, extra);
    for (const x of elements) seen.add(fingerprint(x));
    if (records.length) {
      delivery.wake();
      write(
        '[页面首报] ' +
          view.name +
          ' ' +
          elements.length +
          ' 项，' +
          records.length +
          ' 张，采集至入队 ' +
          (now() - observedAt) +
          'ms',
      );
    } else if (previous?.version !== view.version)
      write('[页面基线] ' + view.name + ' 元素结构已更新，不补发历史');
  };
}

// A slow build can span many HTML polls. Keep the latest repeated sample of
// the same build, but preserve A -> B -> A revisions. Never run two asset
// writers concurrently or let an older result overwrite the fast view.
export function createResourceWorker(run, write) {
  let flight;
  const pending = [];
  async function drain() {
    while (pending.length) {
      const { pages, round } = pending.shift();
      try {
        await run(pages, round);
      } catch (error) {
        write('[页面资源异常] ' + error.message);
      }
    }
  }
  function submit(pages, round) {
    const signature = JSON.stringify(
      pages.map((p) => [p.url, p.features?.assetHash, p.error?.message, p.validationError?.message]),
    );
    const last = pending.at(-1);
    if (last?.signature === signature && pages.every((p) => !p.error && !p.validationError)) {
      // Preserve the scheduled i18n retry even when later samples arrive.
      last.pages = pages;
      if (last.round % 100 !== 0) last.round = round;
    } else {
      if (pending.length >= 8) {
        pending.splice(1, 1);
        write('[页面资源积压] 超过 8 批，合并中间采样，页面首报已独立处理');
      }
      pending.push({ signature, pages, round });
    }
    start();
  }
  function start() {
    if (!flight)
      flight = drain().finally(() => {
        flight = null;
        if (pending.length) start();
      });
  }
  return {
    submit,
    async stop() {
      while (flight) await flight;
    },
  };
}
