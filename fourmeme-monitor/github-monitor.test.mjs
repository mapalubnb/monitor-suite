import test from "node:test";
import assert from "node:assert/strict";
import { createTransactionalOutbox } from "../shared/transactional-outbox.mjs";
import { createGithubApi, createGithubMonitor, createGithubTransport, GITHUB_REPOSITORIES, buildHeadQuery } from "./github-monitor.mjs";

function fixture(initial = {}, options = {}) {
  let timestamp = 1_800_000_000_000;
  let failPersist = false;
  let persisted = structuredClone(initial);
  const sent = [];
  const requests = [];
  const heads = new Map(GITHUB_REPOSITORIES.map((name, index) => [name, { id: `node${index}`, nameWithOwner: name, defaultBranchRef: { name: "main", target: { oid: "old", messageHeadline: "message", committedDate: "2026-10-22T00:00:00Z", url: `https://github.com/${name}/commit/old` } } }]));
  const api = {
    async heads(names) {
      requests.push(names);
      return { data: Object.fromEntries(names.map((name, index) => [`repo${index}`, heads.get(name)])) };
    },
    async rest(path) { requests.push(path); throw new Error("未设置 REST 测试响应"); },
    summary: () => ({}),
  };
  const store = createTransactionalOutbox({ initial, persist: value => { if (failPersist) throw new Error("disk full"); persisted = structuredClone(value); }, deliver: async payload => { sent.push(payload); return "message-id"; } });
  const monitor = createGithubMonitor({ store, api, now: () => timestamp, ...options });
  return { monitor, api, store, heads, requests, sent, get persisted() { return persisted; }, set failPersist(value) { failPersist = value; }, advance: value => { timestamp += value; }, change: (name = GITHUB_REPOSITORIES[0], sha = "new") => { heads.get(name).defaultBranchRef.target.oid = sha; } };
}

async function changedFixture(options = {}) {
  const context = fixture({}, options);
  await context.monitor.pollHeads();
  context.change();
  await context.monitor.pollHeads();
  return context;
}

test('GitHub bnb-chain 217 仓库静默建基线，重启后只接入新增并继续监控提交', async () => {
  let c = fixture();
  await c.monitor.pollHeads();
  const existing = { full_name: GITHUB_REPOSITORIES[4], node_id: 'node4' };
  let repos = [existing, ...Array.from({ length: 216 }, (_, i) => ({ full_name: `bnb-chain/old-${i}`, node_id: `bnb-${i}` }))];
  const list = async path => {
    if (!path.includes('/users/bnb-chain/')) return { data: [] };
    const page = Number(new URL(path, 'https://api.github.com').searchParams.get('page'));
    return { data: repos.slice((page - 1) * 100, page * 100), hasNext: page * 100 < repos.length };
  };
  c.api.rest = list;
  await c.monitor.discover();
  assert.equal(Object.keys(c.persisted.githubMonitor.repos).length, 8);
  assert.equal(c.persisted.githubMonitor.repos[existing.full_name].head, 'old');
  assert.equal(c.persisted.githubMonitor.discoveryBaselines['bnb-chain'].excludedNodeIds.length, 216);
  assert.equal(c.persisted._notificationOutbox?.length || 0, 0);
  c = fixture(c.persisted);
  c.api.rest = list;
  repos = [existing, { ...repos[1], full_name: 'bnb-chain/renamed-old', description: 'changed' }];
  await c.monitor.discover(); // old entries disappear without noise
  const added = { full_name: 'bnb-chain/new-project', node_id: 'bnb-new' };
  repos.push(added, { full_name: 'bnb-chain/old-5', node_id: 'bnb-5' });
  await c.monitor.discover();
  await c.monitor.discover();
  assert.equal(Object.keys(c.persisted.githubMonitor.repos).length, 9);
  assert.equal(c.persisted._notificationOutbox.length, 1);
  assert.match(c.persisted._notificationOutbox[0].payload.content, /bnb-chain\/new-project/);
  c.heads.set(added.full_name, { id: added.node_id, nameWithOwner: added.full_name, defaultBranchRef: { name: 'main', target: { oid: 'first' } } });
  await c.monitor.pollHeads();
  assert.equal(c.persisted._notificationOutbox.length, 1);
  c.change(added.full_name, 'second');
  await c.monitor.pollHeads();
  assert.equal(c.persisted._notificationOutbox.length, 2);
  assert.equal(c.persisted._notificationOutbox[1].payload.github.repo, added.full_name);
  assert.equal(c.persisted._notificationOutbox[1].payload.skipAi, true);
});

test('GitHub bnb-chain 后续分页或持久化失败不提交基线，恢复后新增通知原子去重', async () => {
  const c = fixture();
  await c.monitor.pollHeads();
  let failPage = true;
  let added = false;
  c.api.rest = async path => {
    if (!path.includes('/users/bnb-chain/')) return { data: [] };
    if (path.endsWith('page=1')) return { data: [{ full_name: 'bnb-chain/old', node_id: 'old-bnb' }], hasNext: true };
    if (failPage) throw Error('bnb page timeout');
    return { data: added ? [{ full_name: 'bnb-chain/new', node_id: 'new-bnb' }] : [] };
  };
  const before = structuredClone(c.persisted);
  await assert.rejects(c.monitor.discover(), /bnb page timeout/);
  assert.deepEqual(c.persisted, before);
  failPage = false;
  c.failPersist = true;
  await assert.rejects(c.monitor.discover(), /disk full/);
  assert.deepEqual(c.store.state, before);
  c.failPersist = false;
  await c.monitor.discover();
  added = true;
  const baseline = structuredClone(c.persisted);
  c.failPersist = true;
  await assert.rejects(c.monitor.discover(), /disk full/);
  assert.deepEqual(c.store.state, baseline);
  c.failPersist = false;
  await c.monitor.discover();
  await c.monitor.discover();
  assert.equal(c.persisted._notificationOutbox.length, 1);
});

test('GitHub 旧目录中的 bnb-chain 历史仓库不会绕过首次基线进入提交轮询', async () => {
  const c = fixture({ githubRepos: { 'bnb-chain/legacy': { full_name: 'bnb-chain/legacy', node_id: 'legacy' } } });
  await c.monitor.pollHeads();
  assert.equal(c.persisted.githubMonitor.repos['bnb-chain/legacy'], undefined);
  c.api.rest = async path => ({ data: path.includes('/users/bnb-chain/') ? [{ full_name: 'bnb-chain/legacy', node_id: 'legacy' }] : [] });
  await c.monitor.discover();
  assert.equal(c.persisted.githubMonitor.repos['bnb-chain/legacy'], undefined);
  assert.equal(c.persisted._notificationOutbox?.length || 0, 0);
});

test("GitHub 旧五仓库状态接入flap-sh，保留游标，新仓库翻页纳入且只提醒一次", async () => {
  const old = fixture();
  await old.monitor.pollHeads();
  old.change();
  await old.monitor.pollHeads();
  const initial = structuredClone(old.persisted);
  for (const name of GITHUB_REPOSITORIES.slice(5)) delete initial.githubMonitor.repos[name];
  const context = fixture(initial);
  const catalog = GITHUB_REPOSITORIES.map((full_name, i) => ({ full_name, node_id: `node${i}` }));
  const extra = { full_name: 'flap-sh/new-project', node_id: 'new-project' };
  const paths = [];
  context.api.rest = async path => {
    paths.push(path);
    if (path.includes('/users/bnb-chain/')) return { data: [catalog[4]] };
    if (path.includes('/users/four-meme-community/')) return { data: catalog.slice(0, 4) };
    return path.endsWith('page=1') ? { data: catalog.slice(5), hasNext: true } : { data: [extra] };
  };
  await context.monitor.discover();
  await context.monitor.discover();
  assert.equal(Object.keys(context.persisted.githubMonitor.repos).length, 9);
  assert.equal(context.persisted.githubMonitor.repos[GITHUB_REPOSITORIES[0]].head, 'new');
  assert.equal(context.persisted._notificationOutbox.length, 5); // original + four additions
  assert.equal(paths.filter(p => p.includes('/users/flap-sh/') && p.endsWith('page=2')).length, 2);
  context.change(GITHUB_REPOSITORIES[0]);
  context.heads.set(extra.full_name, { id: extra.node_id, nameWithOwner: extra.full_name, defaultBranchRef: { name: 'master', target: { oid: 'first' } } });
  await context.monitor.pollHeads();
  assert.equal(context.persisted._notificationOutbox.length, 5); // no historical replay
  context.change(extra.full_name, 'second');
  await context.monitor.pollHeads();
  const notice = context.persisted._notificationOutbox.at(-1).payload;
  assert.equal(notice.github.repo, extra.full_name);
  assert.match(notice.content, /first → second/);
});

test("GitHub 第二账号失败不提交半份目录、不误报其他账号移除", async () => {
  const context = fixture();
  context.api.rest = async path => ({ data: GITHUB_REPOSITORIES.filter(n => n.startsWith(path.split('/')[2] + '/')).map(full_name => ({ full_name, node_id: full_name })) });
  await context.monitor.discover();
  const before = structuredClone(context.persisted);
  context.api.rest = async path => {
    if (path.includes('/users/flap-sh/')) throw Error('flap unavailable');
    return { data: [] };
  };
  await assert.rejects(context.monitor.discover(), /flap unavailable/);
  assert.deepEqual(context.persisted, before);
  context.api.rest = async () => ({ data: [{ full_name: 'unexpected/repo', node_id: 'bad' }] });
  await assert.rejects(context.monitor.discover(), /账号不匹配/);
  assert.deepEqual(context.persisted, before);
});

test("GitHub 八仓库单次 GraphQL 建立基线，不回放历史", async () => {
  const context = fixture();
  await context.monitor.pollHeads();
  assert.equal(context.requests.length, 1);
  assert.deepEqual(context.requests[0], GITHUB_REPOSITORIES);
  assert.equal(Object.keys(context.persisted.githubMonitor.repos).length, 8);
  assert.equal(context.persisted._notificationOutbox, undefined);
  assert.match(buildHeadQuery(GITHUB_REPOSITORIES), /repo7: repository/);
});

test("GitHub 每个仓库都提醒，只发分支通知，不请求详情或 AI，重复探测不重复推送", async () => {
  const context = fixture();
  await context.monitor.pollHeads();
  for (const name of GITHUB_REPOSITORIES) context.change(name);
  await context.monitor.pollHeads();
  await context.monitor.pollHeads();
  assert.equal(context.persisted._notificationOutbox.length, 8);
  assert.equal(context.persisted.githubMonitor.jobs, undefined);
  for (const { payload } of context.persisted._notificationOutbox) {
    assert.equal(payload.skipAi, true);
    assert.match(payload.content, /默认分支变化/);
    assert.doesNotMatch(payload.content, /文件 diff|待补/);
    assert.equal(payload.diffFilePath, undefined);
  }
  assert.ok(context.requests.every(Array.isArray));
  await context.store.drain();
  assert.equal(context.requests.length, 3);
  assert.equal(context.sent.length, 8);
});

test("GitHub 游标与分支提醒原子落盘，磁盘失败不丢失", async () => {
  const context = fixture();
  await context.monitor.pollHeads();
  context.change();
  context.failPersist = true;
  await assert.rejects(context.monitor.pollHeads(), /disk full/);
  assert.equal(context.store.state.githubMonitor.repos[GITHUB_REPOSITORIES[0]].head, "old");
  context.failPersist = false;
  await context.monitor.pollHeads();
  assert.equal(context.persisted._notificationOutbox.length, 1);
});

test("GitHub 迁移旧主仓库 SHA，其他仓库不误报历史", async () => {
  const context = fixture({ githubSha: "previous" });
  await context.monitor.pollHeads();
  assert.match(context.persisted._notificationOutbox[0].payload.content, /previous → old/);
  assert.equal(context.persisted._notificationOutbox.length, 1);
});

test("GitHub GraphQL 局部错误不推进失败仓库，成功仓库仍提醒", async () => {
  const context = fixture();
  await context.monitor.pollHeads();
  context.change();
  const getHeads = context.api.heads;
  context.api.heads = async names => ({ ...await getHeads(names), errors: [{ path: ["repo1"], message: "unavailable" }] });
  assert.deepEqual(await context.monitor.pollHeads(), { checked: 7, failed: 1 });
  assert.equal(context.persisted._notificationOutbox.length, 1);
  assert.equal(context.persisted.githubMonitor.repos[GITHUB_REPOSITORIES[1]].head, "old");
});

test("GitHub 仓库发现完整翻页、自动纳入，下轮监测提交", async () => {
  const context = fixture();
  await context.monitor.pollHeads();
  const name = "four-meme-community/new-repo";
  context.api.rest = async path => !path.includes('/users/four-meme-community/') ? { data: [] } : ({ data: path.endsWith("page=1") ? [] : [{ node_id: "new-id", full_name: name }], hasNext: path.endsWith("page=1") });
  await context.monitor.discover();
  context.heads.set(name, { id: "new-id", nameWithOwner: name, defaultBranchRef: { name: "master", target: { oid: "first" } } });
  await context.monitor.pollHeads();
  context.change(name, "second");
  await context.monitor.pollHeads();
  assert.equal(context.persisted._notificationOutbox[1].payload.github.repo, name);
  assert.match(context.persisted._notificationOutbox[1].payload.content, /分支：master/);
  assert.equal(context.persisted._notificationOutbox.length, 2);
});

test("GitHub 仓库列表翻页失败不发布不完整结果", async () => {
  const context = fixture();
  await context.monitor.pollHeads();
  context.api.rest = async path => {
    if (path.endsWith("page=2")) throw new Error("timeout");
    return { data: [{ node_id: "new-id", full_name: "four-meme-community/new" }], hasNext: true };
  };
  await assert.rejects(context.monitor.discover(), /timeout/);
  assert.equal(Object.keys(context.persisted.githubMonitor.repos).length, 8);
});

test("GitHub 更名按 node ID 迁移，不丢失基线", async () => {
  const context = fixture();
  await context.monitor.pollHeads();
  context.api.rest = async path => ({ data: !path.includes('/users/four-meme-community/') ? [] : [{ node_id: "node0", full_name: "four-meme-community/renamed" }] });
  await context.monitor.discover();
  assert.equal(context.persisted.githubMonitor.repos["four-meme-community/renamed"].head, "old");
  assert.equal(context.persisted.githubMonitor.repos[GITHUB_REPOSITORIES[0]], undefined);
});

test("GitHub 分支回退不伪造新提交，空仓库后首次提交也监控", async () => {
  const context = await changedFixture();
  await context.store.drain();
  context.change(GITHUB_REPOSITORIES[0], "old");
  await context.monitor.pollHeads();
  const notice = context.persisted._notificationOutbox[0].payload;
  assert.equal(notice.title, "GitHub 代码更新");
  assert.match(notice.content, /new → old/);
  assert.match(notice.content, /回退或切换/);
  assert.ok(context.requests.every(Array.isArray));
  const empty = fixture();
  empty.heads.get(GITHUB_REPOSITORIES[0]).defaultBranchRef = null;
  await empty.monitor.pollHeads();
  empty.heads.get(GITHUB_REPOSITORIES[0]).defaultBranchRef = { name: "main", target: { oid: "first" } };
  await empty.monitor.pollHeads();
  assert.match(empty.persisted._notificationOutbox[0].payload.content, /无 → first/);
});

test("GitHub 无 token 不发匿名请求", async () => {
  const api = createGithubApi({ token: "", fetchImpl: () => assert.fail("不得联网") });
  await assert.rejects(api.heads(GITHUB_REPOSITORIES), /GITHUB_TOKEN/);
});

test("GitHub REST 额度不足退避，但 GraphQL 独立预算不被阻塞", async () => {
  let count = 0;
  const api = createGithubApi({ token: "test", now: () => 1000, fetchImpl: async () => {
    count++;
    return new Response("{}", { headers: count === 1 ? { "x-ratelimit-remaining": "99", "x-ratelimit-reset": "60" } : {} });
  } });
  await api.rest("/test");
  await assert.rejects(api.rest("/test"), /退避中/);
  await api.heads(GITHUB_REPOSITORIES);
  assert.equal(count, 2);
});

test("GitHub 二级限流 Retry-After 同时暂停 REST 和 GraphQL", async () => {
  let count = 0;
  const api = createGithubApi({ token: "test", now: () => 1000, fetchImpl: async () => { count++; return new Response("{}", { status: 429, headers: { "retry-after": "120" } }); } });
  await assert.rejects(api.rest("/test"), /429/);
  await assert.rejects(api.heads(GITHUB_REPOSITORIES), /退避中/);
  assert.equal(count, 1);
  assert.equal(api.summary().sharedRetryAt, 121000);
});

test("GitHub GraphQL HTTP 200 限流错误不可当成功", async () => {
  const api = createGithubApi({ token: "test", fetchImpl: async () => new Response(JSON.stringify({ errors: [{ type: "RATE_LIMITED", message: "rate limited" }] })) });
  await assert.rejects(api.heads(GITHUB_REPOSITORIES), /限流/);
});

test("GitHub GraphQL 保存真实 cost 并按 remaining/reset 暂停", async () => {
  const api = createGithubApi({ token: "test", now: () => 1000, fetchImpl: async () => new Response(JSON.stringify({ data: { rateLimit: { cost: 2, remaining: 50, resetAt: "2026-10-22T00:00:00Z" } } })) });
  await api.heads(GITHUB_REPOSITORIES);
  assert.equal(api.summary().budgets.graphql.cost, 2);
  await assert.rejects(api.heads(GITHUB_REPOSITORIES), /退避中/);
});

test("GitHub 默认分支更换即使 SHA 一致也提醒", async () => {
  const context = fixture();
  await context.monitor.pollHeads();
  context.heads.get(GITHUB_REPOSITORIES[0]).defaultBranchRef.name = "develop";
  await context.monitor.pollHeads();
  assert.equal(context.persisted._notificationOutbox.length, 1);
  assert.match(context.persisted._notificationOutbox[0].payload.content, /main → develop/);
});

test("GitHub 保留仓库元数据变化，pushed_at 不重复发项目提醒", async () => {
  const context = fixture();
  let description = "old";
  let pushed = "old";
  context.api.rest = async path => ({ data: !path.includes('/users/four-meme-community/') ? [] : [{ node_id: "node0", full_name: GITHUB_REPOSITORIES[0], description, pushed_at: pushed }] });
  await context.monitor.discover();
  pushed = "new";
  await context.monitor.discover();
  assert.equal(context.persisted._notificationOutbox, undefined);
  description = "new";
  await context.monitor.discover();
  assert.equal(context.persisted._notificationOutbox.length, 1);
  assert.match(context.persisted._notificationOutbox[0].payload.content, /description：old → new/);
});

test("GitHub 大于 25 仓库跨轮分批，持久化轮转不遗漏", async () => {
  const names = Array.from({ length: 27 }, (_, index) => `four-meme-community/repo${index}`);
  const context = fixture({ githubRepos: Object.fromEntries(names.map(name => [name, {}])) });
  for (const name of names) context.heads.set(name, { nameWithOwner: name, id: name, defaultBranchRef: { name: "main", target: { oid: "first" } } });
  await context.monitor.pollHeads();
  assert.equal(context.persisted.githubMonitor.headOffset, 25);
  await context.monitor.pollHeads();
  assert.equal(context.requests.length, 2);
  assert.equal(Object.keys(context.persisted.githubMonitor.repos).length, 35);
  assert.equal(new Set(context.requests.flat()).size, 35);
  assert.ok(Object.values(context.persisted.githubMonitor.repos).every(repo => repo.initialized));
});

test("GitHub 停止后不再请求或写入", async () => {
  const context = fixture();
  const monitor = createGithubMonitor({ store: context.store, api: context.api, stopped: () => true });
  await Promise.all([monitor.pollHeads(), monitor.discover()]);
  assert.equal(context.requests.length, 0);
  assert.deepEqual(context.persisted, {});
});

for (const duration of [300, 1500, 2500]) test(`GitHub ${duration}ms 响应耗时不重复叠加预算等待`, async () => {
  let timestamp = 0;
  let calls = 0;
  const api = createGithubApi({ token: "test", now: () => timestamp, fetchImpl: async () => {
    calls++;
    timestamp += duration;
    return new Response(JSON.stringify({ data: { rateLimit: { cost: 1, remaining: 4900, resetAt: new Date(3600000).toISOString() } } }));
  } });
  await api.heads(GITHUB_REPOSITORIES);
  assert.equal(api.summary().budgetReadyAt, 750);
  timestamp = duration > 2000 ? 4000 : 2000;
  await api.heads(GITHUB_REPOSITORIES);
  assert.equal(calls, 2);
  assert.equal(api.summary().budgetWaits, 0);
});

test("GitHub 预算等待区别于服务端限流，额度不足仍暂停", async () => {
  let timestamp = 0;
  const api = createGithubApi({ token: "test", now: () => timestamp, fetchImpl: async () => new Response(JSON.stringify({ data: { rateLimit: { cost: 2, remaining: 200, resetAt: new Date(3600000).toISOString() } } })) });
  await api.heads(GITHUB_REPOSITORIES);
  timestamp = 2000;
  await assert.rejects(api.heads(GITHUB_REPOSITORIES), error => error.code === "GITHUB_BUDGET_WAIT");
  assert.equal(api.summary().sharedRetryAt, 0);
  assert.equal(api.summary().budgetWaits, 1);
});

test("GitHub 首次十秒超时不再额外等待，连续失败退避且成功后复位", async () => {
  let timestamp = 0;
  let failing = true;
  let calls = 0;
  const api = createGithubApi({ token: "test", now: () => timestamp, fetchImpl: async () => {
    calls++;
    timestamp += 10_000;
    if (failing) throw new DOMException("timeout", "TimeoutError");
    return new Response("{}");
  } });
  await assert.rejects(api.heads(GITHUB_REPOSITORIES), error => error.kind === "timeout" && error.retryAt === 10000);
  await assert.rejects(api.heads(GITHUB_REPOSITORIES), error => error.retryAt === 24000);
  await assert.rejects(api.heads(GITHUB_REPOSITORIES), error => error.code === "GITHUB_COOLDOWN");
  assert.equal(calls, 2);
  assert.equal(api.summary().diagnostics.graphql.failureCount, 2);
  timestamp = 24000;
  failing = false;
  await api.heads(GITHUB_REPOSITORIES);
  assert.equal(api.summary().diagnostics.graphql.consecutiveFailures, 0);
  failing = true;
  await assert.rejects(api.heads(GITHUB_REPOSITORIES), error => error.retryAt === 44000);
});

test("GitHub 快速断连仍至少间隔两秒，不泄露原始错误内容", async () => {
  let timestamp = 1000;
  let calls = 0;
  const api = createGithubApi({ token: "secret-token", now: () => timestamp, fetchImpl: async () => {
    calls++;
    throw new TypeError("secret-token https://private.example", { cause: { code: "ECONNRESET" } });
  } });
  await assert.rejects(api.heads(GITHUB_REPOSITORIES), error => {
    assert.equal(error.retryAt, 3000);
    assert.equal(error.errorCode, "ECONNRESET");
    assert.doesNotMatch(error.message, /secret-token|private/);
    return error.kind === "network";
  });
  timestamp = 2999;
  await assert.rejects(api.heads(GITHUB_REPOSITORIES), error => error.code === "GITHUB_COOLDOWN");
  assert.equal(calls, 1);
  assert.equal(api.summary().sharedRetryAt, 0);
});

test("GitHub REST 网络失败不冻结 GraphQL，响应体失败记录阶段", async () => {
  const api = createGithubApi({ token: "test", now: () => 1000, fetchImpl: async (_url, options) => {
    if (options.method === "POST") return new Response("{}");
    return { status: 200, ok: true, headers: new Headers(), json: async () => { throw new TypeError("fetch failed", { cause: { code: "UND_ERR_SOCKET" } }); } };
  } });
  await assert.rejects(api.rest("/test"), error => error.phase === "body" && error.errorCode === "UND_ERR_SOCKET");
  await api.heads(GITHUB_REPOSITORIES);
  assert.equal(api.summary().sharedRetryAt, 0);
});

test("GitHub 连续二级限流扩大等待，不被网络快速恢复绕过", async () => {
  let timestamp = 1000;
  let calls = 0;
  const api = createGithubApi({ token: "test", now: () => timestamp, fetchImpl: async () => { calls++; return new Response("{}", { status: 429 }); } });
  await assert.rejects(api.heads(GITHUB_REPOSITORIES));
  assert.equal(api.summary().sharedRetryAt, 61000);
  timestamp = 61000;
  await assert.rejects(api.heads(GITHUB_REPOSITORIES));
  assert.equal(api.summary().sharedRetryAt, 181000);
  timestamp = 180999;
  await assert.rejects(api.rest("/test"), error => error.code === "GITHUB_COOLDOWN");
  assert.equal(calls, 2);
});

test("GitHub HTTP 403 原因未知与认证失败保持保护且不伪装网络超时", async () => {
  for (const [status, kind, wait] of [[403, "forbidden", 60000], [401, "auth", 300000]]) {
    const api = createGithubApi({ token: "test", now: () => 1000, fetchImpl: async () => new Response("{}", { status }) });
    await assert.rejects(api.rest("/test"), error => error.kind === kind);
    assert.equal(api.summary().sharedRetryAt, 1000 + wait);
    await assert.rejects(api.heads(GITHUB_REPOSITORIES), error => error.code === "GITHUB_COOLDOWN");
  }
});

test("GitHub 主额度和 X-Poll-Interval 等待不因网络恢复缩短", async () => {
  for (const [headers, readyAt] of [[{ "x-ratelimit-remaining": "0", "x-ratelimit-reset": "120" }, 121000], [{ "x-poll-interval": "45" }, 46000]]) {
    const api = createGithubApi({ token: "test", now: () => 1000, fetchImpl: async () => new Response("{}", { status: 503, headers }) });
    await assert.rejects(api.rest("/test"));
    assert.equal(api.summary().retryAt.rest, readyAt);
    await assert.rejects(api.rest("/test"), error => error.retryAt === readyAt);
  }
});

test("GitHub Retry-After 日期和无效值不污染冷却时间", async () => {
  for (const [header, expected] of [[new Date(180000).toUTCString(), 180000], ["invalid", 61000]]) {
    const api = createGithubApi({ token: "test", now: () => 1000, fetchImpl: async () => new Response("{}", { status: 429, headers: { "retry-after": header } }) });
    await assert.rejects(api.rest("/test"));
    assert.equal(api.summary().sharedRetryAt, expected);
  }
});

test("GitHub 耗时样本有界且仅记录成功请求，诊断副本不可改内部状态", async () => {
  let timestamp = 0;
  const api = createGithubApi({ token: "test", now: () => timestamp, fetchImpl: async () => { timestamp += 750; return new Response("{}"); } });
  for (let index = 0; index < 125; index++) await api.heads(GITHUB_REPOSITORIES);
  const summary = api.summary();
  assert.equal(summary.diagnostics.graphql.successSamples, 120);
  assert.equal(summary.diagnostics.graphql.successP95Ms, 750);
  summary.diagnostics.graphql.successSamples = 0;
  assert.equal(api.summary().diagnostics.graphql.successSamples, 120);
});

test("GitHub 探测网络中断不推进游标，恢复后仍推送新提交", async () => {
  const context = fixture();
  await context.monitor.pollHeads();
  const heads = context.api.heads;
  context.change();
  context.api.heads = async () => { throw Object.assign(new Error("timeout"), { code: "GITHUB_REQUEST_FAILED", kind: "timeout" }); };
  await assert.rejects(context.monitor.pollHeads());
  assert.equal(context.persisted.githubMonitor.repos[GITHUB_REPOSITORIES[0]].head, "old");
  context.api.heads = heads;
  await context.monitor.pollHeads();
  await context.monitor.pollHeads();
  assert.equal(context.persisted._notificationOutbox.length, 1);
});

test('GitHub 404/409/410/422不冻结正常REST，也不扩大网络失败计数', async () => {
  for (const status of [404,409,410,422]) {
    let calls=0;
    const api=createGithubApi({token:'test',now:()=>1000,fetchImpl:async()=>new Response('{}',{status:++calls===1?status:200})});
    await assert.rejects(api.rest('/missing'), e=>e.code==='GITHUB_RESOURCE_UNAVAILABLE');
    await api.rest('/healthy');
    assert.equal(calls,2);
    assert.equal(api.summary().retryAt.rest,0);
    assert.equal(api.summary().diagnostics.rest.consecutiveFailures,0);
  }
});

test('GitHub 资源404仍遵守服务端Retry-After和额度保护', async () => {
  const api=createGithubApi({token:'test',now:()=>1000,fetchImpl:async()=>new Response('{}',{status:404,headers:{'retry-after':'60'}})});
  await assert.rejects(api.rest('/missing'));
  await assert.rejects(api.heads(GITHUB_REPOSITORIES),e=>e.code==='GITHUB_COOLDOWN'&&e.retryAt===61000);
});

test('GitHub 不可见仓库隔离后正常仓库继续更新，恢复沿用旧基线且故障仅通知一次', async () => {
  const c=await changedFixture();await c.store.drain();
  const bad=GITHUB_REPOSITORIES[0];
  const heads=c.api.heads;let missing=true;
  c.api.heads=async names=>{const r=await heads(names);const i=names.indexOf(bad);if(missing&&i>=0){r.data['repo'+i]=null;r.errors=[{type:'NOT_FOUND',path:['repo'+i]}];}return r;};
  await c.monitor.pollHeads();await c.monitor.pollHeads();
  assert.equal(c.persisted.githubMonitor.repos[bad].availability,'unavailable');
  assert.equal(c.persisted.githubMonitor.repos[bad].head,"new");
  c.change(GITHUB_REPOSITORIES[1],'healthy-new');await c.monitor.pollHeads();
  assert.ok(!c.requests.at(-1).includes(bad));
  assert.equal(c.persisted.githubMonitor.repos[GITHUB_REPOSITORIES[1]].head,'healthy-new');
  assert.equal(c.persisted._notificationOutbox.filter(e=>e.payload.title==='GitHub 单仓库监控异常').length,1);
  c.advance(60000);await c.monitor.pollHeads();
  assert.equal(c.persisted._notificationOutbox.filter(e=>e.payload.title==='GitHub 单仓库监控异常').length,1);
  missing=false;c.change(bad,'after-recovery');c.advance(60000);await c.monitor.pollHeads();
  assert.equal(c.persisted.githubMonitor.repos[bad].availability,'healthy');
  assert.match(c.persisted._notificationOutbox.find(e=>e.payload.github?.repo===bad).payload.content,/new → after-recovery/);
  assert.equal(c.persisted._notificationOutbox.filter(e=>e.payload.title==='GitHub 单仓库监控恢复').length,1);
  await c.monitor.pollHeads();
  assert.equal(c.persisted._notificationOutbox.filter(e=>e.payload.github?.repo===bad).length,1);
});

test('GitHub 仓库隔离状态重启保留，全部不可见时不伪造成功检查',async()=>{
  const c=await changedFixture();await c.store.drain();
  c.api.heads=async names=>({data:Object.fromEntries(names.map((_,i)=>['repo'+i,null]))});
  await c.monitor.pollHeads();await c.monitor.pollHeads();
  const last=c.persisted.githubMonitor.lastHeadAt;
  const resumed=fixture(c.persisted);resumed.advance(2000);
  assert.deepEqual(await resumed.monitor.pollHeads(),{checked:0,failed:0});
  assert.equal(resumed.persisted.githubMonitor.lastHeadAt,last);
  assert.deepEqual(resumed.persisted.githubMonitor.repos,c.persisted.githubMonitor.repos);
});

test('GitHub 完整目录重现立即恢复探测，持续目录不反复清除隔离',async()=>{
  const c=fixture();await c.monitor.pollHeads();
  const bad=GITHUB_REPOSITORIES[0];
  c.api.rest=async path=>({data:GITHUB_REPOSITORIES.filter(n=>n.startsWith(path.split('/')[2]+'/')).map(n=>({full_name:n,node_id:c.heads.get(n).id}))});
  await c.monitor.discover();
  c.api.heads=async names=>({data:Object.fromEntries(names.map((n,i)=>['repo'+i,n===bad?null:c.heads.get(n)]))});
  await c.monitor.pollHeads();await c.monitor.pollHeads();
  const retry=c.persisted.githubMonitor.repos[bad].headRetryAt;
  await c.monitor.discover();assert.equal(c.persisted.githubMonitor.repos[bad].headRetryAt,retry);
  const list=c.api.rest;c.api.rest=async path=>{const r=await list(path);r.data=r.data.filter(x=>x.full_name!==bad);return r;};
  await c.monitor.discover();c.api.rest=list;await c.monitor.discover();
  assert.equal(c.persisted.githubMonitor.repos[bad].headRetryAt,0);
});

test('GitHub 隔离写盘失败不提交健康状态或通知',async()=>{
  const c=fixture();await c.monitor.pollHeads();c.api.heads=async()=>({data:{}});await c.monitor.pollHeads();
  const before=structuredClone(c.persisted);c.failPersist=true;
  await assert.rejects(c.monitor.pollHeads(),/disk full/);assert.deepEqual(c.persisted,before);
});

test('GitHub 超时只重建故障通道连接，不产生额外重试且下轮仍复用健康通道',async()=>{
  const made=[],used=[];let fail=false,t=1000;
  const transport=createGithubTransport({makeAgent:()=>{const a={destroyed:false,destroy:async()=>{a.destroyed=true;}};made.push(a);return a;},fetchImpl:async(_url,opts)=>{used.push(opts.dispatcher);if(fail&&opts.method==='POST'){t+=10000;throw Object.assign(new Error('timeout'),{name:'TimeoutError'});}return new Response('{}');}});
  const api=createGithubApi({token:'test',now:()=>t,transport});
  await api.heads([]);await api.rest('/test');fail=true;await assert.rejects(api.heads([]));
  assert.equal(used.length,3);assert.equal(made[0].destroyed,true);assert.equal(made[1].destroyed,false);
  await api.rest('/test');assert.equal(used.at(-1),made[1]);fail=false;await api.heads([]);
  assert.notEqual(used.at(-1),made[0]);assert.equal(api.summary().connectionResets.graphql,1);
  await transport.close();assert.ok(made.every(x=>x.destroyed));
});

test('GitHub 响应体断连也重建对应连接并记录阶段耗时',async()=>{
  let t=1000,resets=[];
  const api=createGithubApi({token:'test',now:()=>t,transport:{fetch:async()=>{t+=300;return {ok:true,status:200,headers:new Headers(),json:async()=>{t+=700;throw Object.assign(new Error('socket'),{code:'UND_ERR_SOCKET'});}};},reset:lane=>resets.push(lane),summary:()=>({})}});
  await assert.rejects(api.heads([]));assert.deepEqual(resets,['graphql']);
  const d=api.summary().diagnostics.graphql;assert.equal(d.headersMs,300);assert.equal(d.bodyMs,700);assert.equal(d.phase,'body');
});

test('GitHub 检查间隔与发现至送达分别统计，首条不等详情及AI',async()=>{
  const c=fixture();await c.monitor.pollHeads();c.advance(2000);c.change();await c.monitor.pollHeads();
  const payload=c.persisted._notificationOutbox[0].payload;assert.equal(payload.skipAi,true);assert.equal(payload.github.kind,'head');
  assert.equal(c.monitor.summary().delivery.pending,1);c.advance(450);c.monitor.recordDelivery(payload);await c.store.drain();
  assert.equal(c.monitor.summary().delivery.pending,0);assert.equal(c.monitor.summary().delivery.last.delayMs,450);assert.equal(c.monitor.summary().headIntervals.p95Ms,2000);
});

test('GitHub 缺失字段响应不误判仓库已不可见，不推进有效SHA',async()=>{
  const c=fixture();await c.monitor.pollHeads();c.api.heads=async()=>({data:{repo0:{id:'node0',nameWithOwner:GITHUB_REPOSITORIES[0]}}});
  const result=await c.monitor.pollHeads();assert.equal(result.checked,0);assert.equal(c.persisted.githubMonitor.repos[GITHUB_REPOSITORIES[0]].head,'old');assert.equal(c.persisted.githubMonitor.repos[GITHUB_REPOSITORIES[0]].availability,'degraded');
});

const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

test('GitHub 不响应abort的fetch仍强制结束，REST队列释放且GraphQL独立', { timeout: 2000 }, async () => {
  let t = 1000, blocked = true, aborted = false;
  const api = createGithubApi({ token: 'fixture', now: () => t, requestTimeoutMs: 20, queueTimeoutMs: 200,
    fetchImpl: async (_url, options) => {
      if (options.method === 'GET' && blocked) { options.signal.addEventListener('abort', () => { aborted = true; }); return new Promise(() => {}); }
      return new Response('{}');
    } });
  const first = assert.rejects(api.rest('/stuck'), e => e.kind === 'timeout');
  const second = assert.rejects(api.rest('/following'), e => e.code === 'GITHUB_COOLDOWN');
  await api.heads([]); await Promise.all([first, second]);
  assert.equal(aborted, true); assert.equal(api.summary().requests.restPending, 0);
  blocked = false; t = api.summary().retryAt.rest; await api.rest('/recovered');
  assert.equal(api.summary().requests.hardTimeouts, 1);
});

test('GitHub HTTP404的body.cancel永不返回也不阻塞，保留资源错误与限流头', { timeout: 2000 }, async () => {
  let calls = 0, t = 1000, resets = 0;
  const api = createGithubApi({ token: 'fixture', now: () => t, requestTimeoutMs: 20,
    transport: { reset: () => { resets++; }, fetch: async () => {
      calls++; return calls === 1 ? { status: 404, ok: false, headers: new Headers({ 'retry-after': '2' }), body: { cancel: () => new Promise(() => {}) } } : new Response('{}');
    } } });
  await assert.rejects(api.rest('/gone'), e => e.code === 'GITHUB_RESOURCE_UNAVAILABLE');
  await assert.rejects(api.rest('/waiting'), e => e.code === 'GITHUB_COOLDOWN');
  assert.equal(calls, 1); assert.equal(resets, 1);
  t = 3000; await api.rest('/healthy'); assert.equal(calls, 2);
});

test('GitHub迟到响应体不能改写新请求额度、成功时间和诊断', { timeout: 2000 }, async () => {
  const late = deferred(); let first = true, t = 1000;
  const api = createGithubApi({ token: 'fixture', requestTimeoutMs: 20, now: () => t, fetchImpl: async () => {
    if (first) { first = false; return { ok: true, status: 200, headers: new Headers(), json: () => late.promise }; }
    return new Response(JSON.stringify({ data: { rateLimit: { cost: 1, remaining: 4900, resetAt: new Date(3600000).toISOString() } } }));
  } });
  await assert.rejects(api.heads([]), e => e.kind === 'timeout' && e.phase === 'body');
  t = api.summary().retryAt.graphql; await api.heads([]);
  const before = api.summary();
  late.resolve({ data: { rateLimit: { remaining: 0, resetAt: new Date(999999999).toISOString() } } }); await tick();
  assert.deepEqual(api.summary(), before);
});

test('GitHub未开始的排队超时任务不会偷偷发请求', { timeout: 2000 }, async () => {
  const response = deferred(); const started = deferred(); const paths = [];
  const api = createGithubApi({ token: 'fixture', requestTimeoutMs: 1000, queueTimeoutMs: 20, fetchImpl: async url => {
    paths.push(url); if (url.endsWith('/first')) { started.resolve(); return response.promise; } return new Response('{}');
  } });
  const first = api.rest('/first'); await started.promise;
  await assert.rejects(api.rest('/cancelled'), e => e.code === 'GITHUB_QUEUE_TIMEOUT');
  response.resolve(new Response('{}')); await first; await api.rest('/third');
  assert.equal(paths.length, 2); assert.ok(paths.every(p => !p.endsWith('/cancelled')));
  assert.equal(api.summary().requests.queueTimeouts, 1); assert.equal(api.summary().requests.restPending, 0);
});

test('GitHub迟到响应头不能发布旧额度或覆盖新请求诊断', { timeout: 2000 }, async () => {
  const late = deferred(); let first = true, t = 1000;
  const api = createGithubApi({ token: 'fixture', requestTimeoutMs: 20, now: () => t, fetchImpl: async () => {
    if (first) { first = false; return late.promise; } return new Response('{}', { headers: { 'x-ratelimit-remaining': '4900', 'x-ratelimit-reset': '3600' } });
  } });
  await assert.rejects(api.rest('/old'), e => e.kind === 'timeout'); t = api.summary().retryAt.rest;
  await api.rest('/new'); const before = api.summary();
  late.resolve(new Response('{}', { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '9999999' } })); await tick();
  assert.deepEqual(api.summary(), before);
});

test('GitHub工作轮次取消能够释放实际REST请求，销毁连接永不返回也不阻塞', { timeout: 2000 }, async () => {
  const started = deferred(); const controller = new AbortController(); let t = 1000, fail = true, made = 0;
  const transport = createGithubTransport({ makeAgent: () => { made++; return { destroy: () => new Promise(() => {}) }; }, fetchImpl: async () => {
    if (fail) { started.resolve(); return new Promise(() => {}); } return new Response('{}');
  } });
  const api = createGithubApi({ token: 'fixture', transport, now: () => t });
  const work = assert.rejects(api.rest('/stuck', { signal: controller.signal }), e => e.kind === 'timeout');
  await started.promise; controller.abort(new DOMException('task deadline', 'TimeoutError')); await work;
  fail = false; t = api.summary().retryAt.rest; await api.rest('/healthy');
  assert.equal(made, 2); assert.equal(api.summary().requests.restPending, 0);
});

test('GitHub仓库发现超时不能发布半份目录，下一轮可恢复且迟到目录不覆盖', { timeout: 2000 }, async () => {
  const c = fixture({}, { taskTimeouts: { discovery: 20 } }); await c.monitor.pollHeads();
  const late = deferred(); c.api.rest = path => path.includes('flap-sh') ? late.promise : Promise.resolve({ data: [] });
  const repos = structuredClone(c.persisted.githubMonitor.repos);
  await assert.rejects(c.monitor.discover(), e => e.code === 'GITHUB_TASK_TIMEOUT');
  assert.deepEqual(c.persisted.githubMonitor.repos, repos);
  c.api.rest = async () => ({ data: [] }); await c.monitor.discover();
  const after = structuredClone(c.persisted); late.resolve({ data: [{ full_name: 'flap-sh/late', node_id: 'late' }] }); await tick();
  assert.deepEqual(c.persisted, after); assert.equal(c.persisted.githubMonitor.health.discovery.active, false);
});
