// Local, optional fan-out. No Safe API keys, extra subscription, or pending
// transaction/signature files. A stopped receiver loses its lease automatically.
import { createServer, createConnection } from 'node:net';
import { mkdir, readFile, writeFile, rename, chmod } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../.rpc-cooldowns/', import.meta.url));
const pathFor = (dir, pid) => process.platform === 'win32'
  ? '\\\\.\\pipe\\monitor-suite-cas20-' + pid : join(dir, 'cas20-' + pid + '.sock');
const limit = 1024 * 1024;
const valid = v => /^0x[a-f0-9]{40}$/.test(v);

export async function listenFeed({ receive, dir = root, failure }) {
  await mkdir(dir, { recursive: true });
  const pid = process.pid, path = pathFor(dir, pid);
  const server = createServer(socket => {
    let body = '';
    socket.setTimeout(2000, () => socket.destroy());
    socket.setEncoding('utf8').on('error', () => {}).on('data', part => {
      body += part;
      if (body.length > limit) socket.destroy();
    }).on('end', () => {
      try { if (body.length <= limit) receive(JSON.parse(body)); } catch { failure(); }
    });
  });
  server.maxConnections = 6;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, resolve);
  });
  server.on('error', failure);
  try { if (process.platform !== 'win32') await chmod(path, 0o600); }
  catch (e) { server.close(); throw e; }
  const file = join(dir, 'cas20-watch.json');
  let watch, last = 0;
  return {
    async update(safe) {
      if (watch === safe && Date.now() - last < 15_000) return;
      const at = Date.now();
      await writeFile(file + '.tmp', JSON.stringify({ safe, at, pid }), { mode: 0o600 });
      await rename(file + '.tmp', file);
      watch = safe; last = at;
    },
    close: () => server.close(),
  };
}

export function followFeed(dir = root) {
  let target, fetching = false, busy = 0, pause = 0;
  async function refresh() {
    if (fetching) return;
    fetching = true;
    try {
      const { safe, pid, at } = JSON.parse(await readFile(join(dir, 'cas20-watch.json'), 'utf8'));
      target = valid(safe) && Number.isSafeInteger(pid) && pid > 0 && Number.isSafeInteger(at)
        ? { safe, path: pathFor(dir, pid), until: at + 45_000 } : null;
    } catch { target = null; }
    finally { fetching = false; }
  }
  void refresh();
  const timer = setInterval(refresh, 3000);
  timer.unref();
  function send(safe, msg) {
    if (!safe || busy >= 3 || target?.safe !== safe || Date.now() >= target.until) return;
    try {
      const body = JSON.stringify({ safe, ...msg });
      if (body.length > limit) return;
      const socket = createConnection(target.path);
      busy++;
      socket.on('error', () => {}).once('close', () => busy--);
      socket.setTimeout(1500, () => socket.destroy()).end(body);
      socket.unref();
    } catch { /* optional consumer */ }
  }
  return {
    refresh, close: () => clearInterval(timer),
    address: () => target && Date.now() < target.until && Date.now() >= pause ? target.safe : null,
    pause: () => { pause = Date.now() + 300_000; },
    queue: (safe, rows) => send(safe, { rows }),
    pending(tx) {
      if (target && typeof tx.to === 'string' && tx.to.toLowerCase() === target.safe) {
        const input = tx.input ?? tx.data;
        if (typeof input === 'string' && input.length <= 262144 && input.startsWith('0x6a761202'))
          send(target.safe, { hash: tx.hash, input });
      }
    },
  };
}
