// Transport liveness and actual full-transaction delivery are independent.
export function pendingStreamFailure(health, started, lastFrame, now) {
  if (health.status !== 'subscribed') return now - started > 15000 ? '订阅确认超时' : '';
  if (now - lastFrame > 45000) return '连接心跳超时';
  if (now - Math.max(started, health.lastTransactionAtMs || 0) > 60000) return '超过60秒未收到有效待执行交易';
  return '';
}
