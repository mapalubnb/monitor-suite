// Optional private SSH transport. Only an anonymous public Advanced page is
// requested. The remote process never reads monitor configuration or state.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { createRenderClient, RENDER_URLS } from './frontend-render.mjs';

const valid = url => RENDER_URLS.includes(url) && url.endsWith('/advanced');
const version = 1;
export function advancedNode(host, { spawnFn = spawn, now = Date.now, timeoutMs = 35000 } = {}) {
  if (!host) return;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(host)) throw Error('独立渲染节点须使用 SSH 配置别名');
  let child, pending, seq = 0, offlineUntil = 0, closed = false;
  function reset() {
    const previous = child;
    child = null;
    previous?.kill();
    if (!pending) return;
    offlineUntil = now() + 120000;
    const task = pending;
    pending = null;
    clearTimeout(task.timer);
    task.reject(Error('独立渲染连接中断，转本机重试'));
  }
  function start() {
    const env = Object.fromEntries(['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'SSH_AUTH_SOCK'].filter(k => process.env[k]).map(k => [k, process.env[k]]));
    const proc = child = spawnFn('ssh', ['-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes',
      '-oClearAllForwardings=yes', '-oForwardAgent=no', '-oConnectTimeout=5', host,
      'node monitor-suite/fourmeme-monitor/frontend-render-node.mjs'], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const broken = () => { if (proc === child) reset(); };
    proc.on('error', broken).on('exit', broken);
    proc.stdin.on('error', broken);
    proc.stdout.on('error', broken);
    proc.stdout.setEncoding('utf8');
    let buffer = '';
    proc.stdout.on('data', chunk => {
      if (child !== proc) return;
      buffer += chunk;
      if (buffer.length > 1048576) return reset();
      if (!buffer.includes('\n')) return;
      try {
        const { id, result, protocol } = JSON.parse(buffer);
        buffer = '';
        if (!pending || id !== pending.id || protocol !== version || result?.url !== pending.url
            || (!result.data && !result.error)) return reset();
        clearTimeout(pending.timer);
        // Use the controller clock. A remote wall clock cannot advance confirmation.
        pending.resolve([{ url: result.url, data: result.data, error: result.error, timing: result.timing, observedAt: now() }]);
        pending = null;
      } catch { reset(); }
    });
  }
  return {
    ready: () => !closed && now() >= offlineUntil,
    scan(urls) {
      if (closed || pending || urls.length !== 1 || !valid(urls[0])) return Promise.reject(Error('独立渲染任务无效'));
      return new Promise((resolve, reject) => {
        const id = ++seq, url = urls[0];
        pending = { id, url, resolve, reject, timer: setTimeout(reset, timeoutMs) };
        try {
          if (!child) start();
          child.stdin.write(JSON.stringify({ id, url, protocol: version }) + '\n');
        } catch { reset(); }
      });
    },
    close() { closed = true; reset(); },
  };
}

async function serve() {
  const client = createRenderClient();
  const input = createInterface({ input: process.stdin });
  input.on('close', () => client.close());
  try {
    for await (const line of input) {
      const { id, url, protocol } = JSON.parse(line);
      if (!valid(url) || protocol !== version || !Number.isSafeInteger(id)) break;
      const [result] = await client.scan([url]);
      process.stdout.write(JSON.stringify({ id, result, protocol }) + '\n');
    }
  } finally { input.close(); client.close(); }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  serve().catch(() => { process.exitCode = 1; });
}
