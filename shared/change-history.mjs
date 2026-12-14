import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

// Each service owns its history file. Keep the existing JSONL format and
// rotate atomically so readers never observe a partially rewritten history.
export function createHistoryLog(file, { log, limit = 500 }) {
  let queue = Promise.resolve(), count;
  const lines = () => readFileSync(file, 'utf8').split('\n').filter(Boolean);
  return function append(module, title, summary, diff, signal) {
    const record = { ts: new Date().toISOString(), module, title,
      summary: (summary || '').slice(0, 500), diff: (diff || '').slice(0, 1000) };
    queue = queue.then(() => {
      if (signal?.aborted) return;
      try {
        appendFileSync(file, JSON.stringify(record) + '\n', 'utf8');
        count = count == null ? lines().length : count + 1;
        if (count <= limit) return;
        const keep = lines().slice(-Math.floor(limit / 2));
        writeFileSync(file + '.tmp', keep.join('\n') + '\n', 'utf8');
        renameSync(file + '.tmp', file);
        count = keep.length;
        log(`[历史] 已截断至 ${count} 条`);
      } catch (err) {
        count = undefined;
        log(`[历史] 写入失败：${err.message}`);
      }
    });
    return queue;
  };
}
