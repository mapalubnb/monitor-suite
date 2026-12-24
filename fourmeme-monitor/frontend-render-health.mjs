import { cardStatus, cardTime } from './card-style.mjs';

// Distinguish a missing observation from an observed, empty component.
export function unresolved(page) {
  const states = page?.components?.states || {};
  const ids = Object.keys(states).filter(key => states[key] === 'UNKNOWN');
  if (page?.templatesPending && !states.presets) ids.push('presets');
  return ids;
}

// Each incident belongs to one URL. The two notification streams stay
// grouped, so a Chromium outage cannot produce one card per page.
export function updateRenderHealth(state, core, extra, sampled, at, notice) {
  const { pages, health } = state;
  const active = new Set([...core, ...extra]);
  const incidents = health.incidents ||= {};
  const notices = [];
  for (const url of Object.keys(incidents)) if (!active.has(url)) delete incidents[url];
  for (const url of active) {
    const page = pages[url];
    if (!page) continue; // staggered startup is not an outage
    const unknown = unresolved(page);
    const error = page.lastError;
    if (!error && !unknown.length) {
      if (sampled.has(url) && page.hash) delete incidents[url];
      continue;
    }
    const observed = page.finishedAt ?? at;
    const item = incidents[url] ??= { since: observed, failures: 0 };
    if (sampled.has(url)) {
      item.failures = error ? item.failures + 1 : 0;
      item.lastAt = observed;
    }
    item.reason = error || '组件未核验 ' + unknown.join('、').slice(0, 180);
  }
  const failures = Object.values(incidents);
  const widespread = failures.filter(i => i.failures && at - i.lastAt <= 60000).length >= 3;
  const deadlines = [];
  for (const [targets, optional] of [[core, false], [extra, true]]) {
    const alert = optional ? 'optionalAlerted' : 'alerted';
    const healthy = optional ? 'optionalHealthySince' : 'healthySince';
    const title = optional ? 'Four.meme 公开页面核验' : 'Four.meme 页面渲染核验';
    const affected = targets.filter(url => incidents[url]);
    const errors = affected.map(url => new URL(url).pathname + ' · ' + incidents[url].reason);
    if (optional) health.optionalFailed = affected.length;
    else {
      health.failedPages = affected.length;
      health.completePages = targets.filter(url => pages[url]?.hash && !incidents[url]).length;
      health.lastError = errors.join('；').slice(0, 2500);
      health.firstFailureAt = affected.length ? Math.min(...affected.map(url => incidents[url].since)) : null;
      if (health.completePages === targets.length && targets.some(url => sampled.has(url))) health.lastSuccessAt = at;
    }
    if (affected.length) {
      health[healthy] = null;
      if (health[alert]) continue;
      const due = Math.min(...affected.map(url => incidents[url].since + 120000));
      if (!widespread && at < due && !affected.some(url => incidents[url].failures >= 2)) {
        deadlines.push(due);
        continue;
      }
      health[alert] = true;
      notices.push(notice(title + '异常', [
        cardStatus('warning', '核验异常 / 影响 ' + affected.length + ' 页'),
        ...errors.slice(0, 8), '未核验部分保留旧基线，自动重试。', cardTime(at),
      ].join('\n'), 'yellow'));
    } else if (health[alert]) {
      health[healthy] ??= at;
      if (at - health[healthy] < 30000) deadlines.push(health[healthy] + 30000);
      else {
        health[alert] = false;
        notices.push(notice(title + '恢复', cardStatus('healthy', '受影响页面已完成核验，30 秒内无新增异常') + '\n' + cardTime(at), 'green'));
      }
    }
  }
  health.nextCheckAt = deadlines.length ? Math.min(...deadlines) : null;
  return notices;
}

// Worker heap and Chromium metrics are separate. A single ordinary GC peak
// must not repeatedly restart the browser. Keep only a bounded idle trend.
export function workerPressure(history, { heapUsed, rss, oldUsed }) {
  const mib = bytes => Math.round(bytes / 1048576);
  const sample = { heapMiB: mib(heapUsed), oldMiB: mib(oldUsed), rssMiB: mib(rss) };
  history.push(sample);
  if (history.length > 8) history.shift();
  const growthMiB = sample.oldMiB - history[0].oldMiB;
  const high = point => point.oldMiB >= 84 || point.heapMiB >= 92;
  const recycle = sample.oldMiB >= 94 || sample.heapMiB >= 100 ||
    (history.length >= 2 && history.slice(-2).every(high)) ||
    (history.length === 8 && growthMiB >= 24 && sample.oldMiB >= 76);
  return { ...sample, growthMiB, samples: history.length, recycle };
}
