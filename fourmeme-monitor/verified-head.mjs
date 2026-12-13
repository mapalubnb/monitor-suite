// Subscription frames can be live yet describe a backlogged chain. Bound the
// lifetime of the independent comparison, including while WSS is connected.
export function createHeadReader({ feed, read, now = Date.now, intervalMs = 5000 }) {
  let checked = -Infinity, pending, http = 0;
  return async function latest() {
    const socket = feed();
    const ws = socket.connected && now() - socket.lastHeadAt < 120000 ? socket.latestHeadBlock : 0;
    if (!ws || now() - checked >= intervalMs || (http && ws > http + 128)) {
      pending ||= Promise.resolve().then(read).then(n => {
        if (!Number.isSafeInteger(n) || n <= 0) throw Error('HTTP 区块高度无效');
        http = n; checked = now();
        socket.httpHead = n; socket.httpCheckedAt = checked;
      }).finally(() => { pending = null; });
      try { await pending; }
      catch (error) {
        if (!ws || !socket.chainTime || Math.abs(now() - socket.chainTime) > 15000) throw error;
        return ws;
      }
    }
    const age = socket.chainTime ? now() - socket.chainTime : 0;
    socket.feedLag = Math.max(0, http - ws);
    if (!ws || ws > http + 128 || age > 15000 || age < -15000) return http;
    return Math.max(ws, http);
  };
}
