import { appendFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';

// All samples are process-local and bounded. No URLs, chat IDs or payloads.
const timings = new Map();
let delay, previous;
export function sample(name, ms) {
  if (!Number.isFinite(ms) || ms < 0) return;
  const series = timings.get(name) || [];
  if (series.length >= 240) series.shift();
  series.push(Math.round(ms));
  timings.set(name, series);
}
export function percentiles(values = []) {
  if (!values.length) return { count: 0 };
  const sorted = [...values].sort((a,b) => a-b);
  const at = p => sorted[Math.ceil(sorted.length * p) - 1];
  return { count: sorted.length, p50: at(.5), p95: at(.95), p99: at(.99) };
}
const delivery = { acknowledgedParts: 0 };
export function acknowledged() {
  delivery.acknowledgedParts++;
  delivery.lastAckAt = Date.now();
}
export function progressHealth(last, failures = 0, period = 1000, now = Date.now()) {
  if (!last) return failures ? '异常' : '待验证';
  const age = now - (typeof last === 'string' ? Date.parse(last) : last);
  if (!Number.isFinite(age) || age < 0) return '待验证';
  if (age >= Math.max(60000, 3 * period)) return '异常';
  if (age >= Math.max(30000, 2 * period)) return '延迟';
  return failures ? '降级' : '正常';
}
export function runtimeHealth() {
  if (!delay) {
    delay = monitorEventLoopDelay({ resolution: 50 });
    delay.enable();
  }
  const cpu = process.cpuUsage(), at = performance.now();
  const cpuPercent = previous && at > previous.at
    ? Math.round((cpu.user + cpu.system - previous.cpu.user - previous.cpu.system) / (at - previous.at)) / 10 : null;
  previous = { cpu, at };
  const loopExcessP99Ms = delay.count ? Math.max(0, Math.round(delay.percentile(99) / 1e6) - 50) : null;
  delay.reset();
  return { cpuPercent, loopExcessP99Ms, delivery: { ...delivery },
    timingsMs: Object.fromEntries(Array.from(timings, ([key, series]) => [key, percentiles(series)])) };
}

// One small, append-only sample per minute, eight rotating Beijing days.
// Diagnostic I/O must never invalidate a successful scan or delivery.
const lastMinute = new Map();
export function recordHealth(directory, performance, fields, at = Date.now()) {
  const minute = Math.floor(at / 60000);
  if (lastMinute.get(directory) === minute) return;
  lastMinute.set(directory, minute);
  const day = Math.floor((at + 28800000) / 86400000);
  const file = join(directory, 'runtime-health-' + day % 8 + '.jsonl');
  try {
    const previous = statSync(file, { throwIfNoEntry: false });
    const write = previous && Math.floor((previous.mtimeMs + 28800000) / 86400000) !== day ? writeFileSync : appendFileSync;
    write(file, JSON.stringify({ at, pid: process.pid, rss: process.memoryUsage().rss,
      cpu: performance.cpuPercent, loop: performance.loopExcessP99Ms, ack: performance.delivery.acknowledgedParts,
      timing: performance.timingsMs, ...fields }) + '\n', { mode: 0o600 });
  } catch (error) { console.warn('[运行采样] ' + error.code); }
}
