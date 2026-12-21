import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('real Flap entry starts with enabled feeds after lifecycle state initialization', () => {
  // Exercise the production entry (not FLAP_MONITOR_TEST). Isolate I/O so this
  // smoke test cannot read credentials, write runtime state or send messages.
  const asModule = source => `data:text/javascript,${encodeURIComponent(source)}`;
  const wsMock = asModule(`
    export default class WebSocket {
      static OPEN = 1;
      on() { return this; }
      send() {} close() {} terminate() {} ping() {}
    }
  `);
  const loader = asModule(`
    export async function resolve(specifier, context, nextResolve) {
      if (specifier === 'ws') return { url: ${JSON.stringify(wsMock)}, shortCircuit: true };
      return nextResolve(specifier, context);
    }
  `);
  const bootstrap = `
    import { register, syncBuiltinESMExports } from 'node:module';
    import fs from 'node:fs';
    // The snapshot store uses CommonJS. An ESM-only loader leaves its writes live.
    fs.existsSync = () => false;
    fs.readdirSync = () => [];
    for (const key of ['writeFileSync','appendFileSync','renameSync','mkdirSync','unlinkSync','utimesSync']) fs[key] = () => {};
    syncBuiltinESMExports();
    register(${JSON.stringify(loader)}, import.meta.url);
    globalThis.fetch = () => new Promise(() => {});
    setTimeout(() => process.exit(0), 2500).unref();
  `;
  const entry = new URL('./monitor.mjs', import.meta.url);
  const run = (args, pm = '') => spawnSync(process.execPath, ['--import', asModule(bootstrap), ...args], {
    encoding: 'utf8', timeout: 10_000,
    env: {
      ...process.env, FLAP_MONITOR_TEST: '0', pm_exec_path: pm,
      FEISHU_APP_ID: '', FEISHU_APP_SECRET: '', FEISHU_CHAT_ID: '',
      FLAP_EARLY_SIGNAL_MONITOR: 'true', FLAP_EARLY_WS_ENABLED: 'true',
    },
  });
  const load = ['--input-type=module', '--eval', 'await import(' + JSON.stringify(entry.href) + ')'];
  const replay = run(load);
  assert.equal(replay.status, 0, replay.stdout + replay.stderr);
  assert.doesNotMatch(replay.stdout, /=== Flap 监控 v2 启动 ===/);
  const result = run([fileURLToPath(entry)]);
  const managed = run(load, fileURLToPath(entry));
  assert.equal(managed.status, 0, managed.stdout + managed.stderr);
  assert.match(managed.stdout, /=== Flap 监控 v2 启动 ===/);
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /=== Flap 监控 v2 启动 ===/);
  assert.match(result.stdout, /Flap 启动通知/);
  assert.match(result.stdout, /Flap Factory WSS.*正在连接/);
  assert.match(result.stdout, /Flap 合约完整性 WSS.*正在连接/);
  assert.ok(result.stdout.indexOf('Flap Factory WSS') < result.stdout.indexOf('首次运行，正在并行建立基线'));

  assert.doesNotMatch(result.stdout + result.stderr, /before initialization|监控启动异常/);
});
