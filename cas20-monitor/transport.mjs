import WebSocket from 'ws';
import { createRpcControl } from '../shared/rpc-control.mjs';
import { FILTER, requireValid, quantity } from './events.mjs';

export const HTTP = 'https://bsc.api.pocket.network,https://public-bsc-mainnet.fastnode.io,https://bsc-rpc.publicnode.com';
export const WS = 'wss://bsc-rpc.publicnode.com,wss://bsc.publicnode.com';
export function endpoints(value, protocol) {
  const urls = [...new Set(value.split(',').map(url => url.trim()).filter(Boolean))];
  try {
    if (urls.length && urls.every(s => new URL(s).protocol === protocol)) return urls;
  } catch {}
  throw Error('CAS20 节点配置无效');
}

// Only use spare provider capacity. Do not publish module-specific failures
// into other monitors' cooldowns, or race duplicate requests across providers.
export function createReader({ urls, directory, fetchImpl = fetch, control = createRpcControl({ directory, concurrency: 2 }) }) {
  const nodes = urls.map(url => ({ url, verifiedUntil: 0, retry: 0, height: 0, slowUntil: 0 }));
  let seq = 0;
  async function request(url, method, params, history) {
    const payload = { id: ++seq, jsonrpc: '2.0', method, params };
    const opts = { payload, history, speculative: true, operationTimeoutMs: history ? 6000 : 3200 };
    return control.withEndpoint(url, async signal => {
      const res = await fetchImpl(url, { method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload) });
      requireValid(res.ok, 'HTTP ' + res.status);
      const body = await res.json();
      requireValid(body.id === payload.id && !body.error && body.result != null, 'RPC 响应无效');
      return body.result;
    }, undefined, opts);
  }
  return async function read(method, params, validate = value => value, history = false) {
    const now = Date.now();
    const ready = nodes.filter(n => n.retry <= now).sort((a, b) =>
      control.pressure(a.url, { history }) - control.pressure(b.url, { history })
      || Number(a.slowUntil > now) - Number(b.slowUntil > now));
    let reason = '节点退避中', empty = false;
    for (const node of ready) {
      try {
        if (node.verifiedUntil <= Date.now()) {
          requireValid(quantity(await request(node.url, 'eth_chainId', [], history)) === 56, '非 BSC 主网');
          node.verifiedUntil = Date.now() + 300_000;
        }
        // A lagging fallback may return [] for blocks it has never seen.
        // Only trust the height seen on the same endpoint.
        if (method === 'eth_getLogs' && node.height < quantity(params[0].toBlock)) {
          node.height = quantity(await request(node.url, 'eth_blockNumber', [], history));
          requireValid(node.height >= quantity(params[0].toBlock));
        }
        const started = Date.now();
        const value = await request(node.url, method, params, history);
        if (!history && Date.now() - started > 650) node.slowUntil = Date.now() + 120_000;
        const result = validate(value);
        if (method === 'eth_blockNumber') node.height = quantity(value);
        if (history && method === 'eth_getLogs' && !value.length && nodes.length > 1 && !empty) {
          empty = true;
          reason = '历史空日志待第二节点确认';
          continue;
        }
        return result;
      } catch (err) {
        if (!history && !err.rpcBudget && !err.rpcCooldown) node.slowUntil = Date.now() + 15_000;
        // A missing archive range or a receipt not propagated yet is local to
        // this read. Never quarantine the live lane for an archive miss.
        if (err.rpcBudget || err.rpcCooldown) reason = '让出 RPC 配额';
        else if (/^HTTP (429|401|403)$|^非 BSC 主网$/.test(err.message)) {
          node.retry = Date.now() + 30_000;
          reason = err.message;
        } else reason = err.name === 'TimeoutError' ? '请求超时' : '校验或请求失败';
      }
    }
    throw Error(method + ' ' + reason);
  };
}

// Subscriptions only provide hints. No WS message may move a scan cursor.
export function subscribe({ urls, hint, status, Socket = WebSocket }) {
  let socket, reconnect, stopped = false, next = 0, backoff = 1000;
  function connect() {
    let sub, pong = true;
    const ws = socket = new Socket(urls[next++ % urls.length], { handshakeTimeout: 8000, maxPayload: 2 ** 20 });
    const timeout = setTimeout(() => ws.terminate(), 14_000);
    const ping = setInterval(() => {
      if (!pong) return ws.terminate();
      if (ws.readyState === WebSocket.OPEN) { pong = false; ws.ping(); }
    }, 20_000);
    const send = (id, method, params) => ws.send(JSON.stringify({ id, method, params, jsonrpc: '2.0' }));
    ws.on('pong', () => { pong = true; });
    ws.on('open', () => send(1, 'eth_chainId', []));
    ws.on('message', raw => {
      try {
        const msg = JSON.parse(raw);
        if (msg.error) return ws.terminate();
        if (msg.id === 1 && quantity(msg.result) === 56) send(2, 'eth_subscribe', ['logs', FILTER]);
        else if (msg.id === 2 && typeof msg.result === 'string' && msg.result) {
          sub = msg.result;
          clearTimeout(timeout);
          backoff = 1000;
          status(true);
        } else if (sub && msg.method === 'eth_subscription' && msg.params?.subscription === sub) hint(msg.params.result);
        else if (msg.id) ws.terminate();
      } catch { ws.terminate(); }
    });
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      clearInterval(ping);
      clearTimeout(timeout);
      if (stopped) return;
      status(false);
      reconnect = setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 30_000);
    });
  }
  connect();
  return () => { stopped = true; clearTimeout(reconnect); socket.terminate(); };
}
