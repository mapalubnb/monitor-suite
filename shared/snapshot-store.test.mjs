import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSnapshotStore, readSnapshot } from './snapshot-store.cjs';

test('legacy migration, partial cursor writes and restart preserve the complete snapshot', () => {
  const dir = mkdtempSync(join(tmpdir(), 'snapshot-store-')), file = join(dir, 'snapshot.json');
  try {
    const state = { pages: { text: 'x'.repeat(200000) }, registryMonitor: { lastBlock: 10 }, _notificationOutbox: [{ id: 'pending' }] };
    writeFileSync(file, JSON.stringify(state));
    const store = createSnapshotStore(file);
    store.update({ registryMonitor: { lastBlock: 11 } });
    assert.ok(readFileSync(file).length < 1000);
    const blobs = readdirSync(file + '.parts');
    store.update({ registryMonitor: { lastBlock: 12 } });
    assert.deepEqual(readdirSync(file + '.parts'), blobs);
    assert.deepEqual(readSnapshot(file), { ...state, registryMonitor: { lastBlock: 12 } });
    const restarted = createSnapshotStore(file);
    restarted.update({ _notificationOutbox: [] });
    assert.deepEqual(readSnapshot(file)._notificationOutbox, []);
    assert.equal(readSnapshot(file).pages.text, state.pages.text);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('failed manifest publish retains the previous cursor and notification queue', () => {
  const dir = mkdtempSync(join(tmpdir(), 'snapshot-store-')), file = join(dir, 'snapshot.json');
  try {
    const store = createSnapshotStore(file, { threshold: 30 });
    const initial = { page: 'old'.repeat(100), cursor: 10, outbox: [{ id: 'one' }] };
    store.write(initial);
    mkdirSync(file + '.tmp');
    assert.throws(() => store.write({ page: 'new'.repeat(100), cursor: 11, outbox: [] }));
    assert.deepEqual(readSnapshot(file), initial);
    rmSync(file + '.tmp', { recursive: true });
    store.write({ page: 'new'.repeat(100), cursor: 11, outbox: [] });
    assert.equal(readSnapshot(file).cursor, 11);
    const manifest = JSON.parse(readFileSync(file));
    writeFileSync(join(file + '.parts', manifest._snapshotFields.page + '.json'), '"corrupt"');
    assert.throws(() => readSnapshot(file), /校验失败/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('unchanged data does not rewrite the manifest', () => {
  const dir = mkdtempSync(join(tmpdir(), 'snapshot-store-')), file = join(dir, 'snapshot.json');
  try {
    const store = createSnapshotStore(file);
    assert.equal(store.write({ cursor: 1 }), true);
    assert.equal(store.write({ cursor: 1 }), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('reuses unchanged large fields and rechecks size after a value changes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'snapshot-store-')), file = join(dir, 'snapshot.json');
  try {
    const store = createSnapshotStore(file, { threshold: 10 });
    const text = '北京时间', state = { text, cursor: 10 };
    store.write(state);
    const initial = JSON.parse(readFileSync(file))._snapshotFields.text;
    assert.ok(initial);
    const updated = { ...state, cursor: 11 };
    store.write(updated);
    assert.equal(JSON.parse(readFileSync(file))._snapshotFields.text, initial);
    assert.deepEqual(readSnapshot(file), updated);
    store.write({ ...updated, text: '短' });
    assert.equal(JSON.parse(readFileSync(file))._snapshotFields.text, undefined);
    store.write(updated);
    assert.deepEqual(readSnapshot(file), updated);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('无变化的游标不为心跳替换清单，真实变更原子提交时间与游标', () => {
  const dir = mkdtempSync(join(tmpdir(), 'snapshot-heartbeat-')), file = join(dir, 'snapshot.json');
  try {
    const store = createSnapshotStore(file);
    const state = { text: 'x'.repeat(100000), cursor: 100 };
    store.write({ state, lastCheck: 10 });
    assert.equal(store.update({state}, {lastCheck: 20}), false);
    assert.equal(store.read().lastCheck, 10);
    state.cursor++;
    assert.equal(store.update({state}, {lastCheck: 30}), true);
    assert.deepEqual(store.read(), {state, lastCheck: 30});
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
