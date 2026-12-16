import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shareLiveBatches, createRpcControl, rpcCacheTtl } from './rpc-control.mjs';

test('coalesces concurrent reads without retaining mutable block results', async () => {
  const rpc = createRpcControl(); let calls = 0;
  const read = () => rpc.coalesce('block', async () => { calls++; await new Promise(r => setTimeout(r, 5)); return { hash: calls }; });
  const [first, second] = await Promise.all([read(), read()]);
  assert.equal(calls, 1); first.hash = 'changed'; assert.equal(second.hash, 1);
  assert.equal((await read()).hash, 2);
  assert.equal(rpcCacheTtl({ method: 'eth_getBlockByNumber' }), 0);
  assert.equal(rpcCacheTtl({ method: 'eth_getTransactionReceipt' }), 0);
});

test('Retry-After crosses monitor instances, archive errors do not block live queries', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'rpc-control-')); let time = 10000;
  try {
    const first = createRpcControl({ directory, now: () => time }), second = createRpcControl({ directory, now: () => time });
    first.failure('https://node.test', new Error('header not found'));
    assert.equal(second.cooldown('https://node.test'), null);
    first.failure('https://node.test', new Error('HTTP 429'), { status: 429, headers: new Headers({ 'retry-after': '120' }) });
    time += 1001;
    await assert.rejects(second.withEndpoint('https://node.test', () => assert.fail('must not request')), /限流/);
    time += 120000;
    assert.equal(await second.withEndpoint('https://node.test', () => 42), 42);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('per-provider concurrency stays bounded and a cancelled waiter releases its queue entry', async () => {
  const rpc = createRpcControl({ concurrency: 1 }); let release;
  const first = rpc.withEndpoint('https://node.test', () => new Promise(r => { release = r; }));
  const controller = new AbortController();
  const cancelled = rpc.withEndpoint('https://node.test', () => assert.fail('cancelled request started'), controller.signal);
  controller.abort(); await assert.rejects(cancelled);
  const next = rpc.withEndpoint('https://node.test', () => 'next');
  release('first'); assert.equal(await first, 'first'); assert.equal(await next, 'next');
  assert.equal(rpc.summary().queued, 0);
});

test('method-scoped 403 and 429 do not cool working reads or recent logs', () => {
  const rpc = createRpcControl(); const url = 'https://node.test';
  const history = { payload: { method: 'eth_getLogs' }, history: true };
  rpc.failure(url, new Error('HTTP 403'), { status: 403 }, history);
  assert.ok(rpc.cooldown(url, history));
  assert.equal(rpc.cooldown(url, { payload: { method: 'eth_getLogs' }, history: false }), null);
  assert.equal(rpc.cooldown(url, { payload: { method: 'eth_blockNumber' } }), null);
  rpc.failure(url, new Error('HTTP 429'), { status: 429 }, { payload: { method: 'eth_getLogs' } });
  assert.equal(rpc.cooldown(url, { payload: { method: 'eth_call' } }), null);
  rpc.failure(url, new Error('invalid api key'), { status: 401 }, history);
  assert.ok(rpc.cooldown(url, { payload: { method: 'eth_call' } }));
});

test('critical work overtakes queued history and speculative work never queues', async () => {
  const rpc=createRpcControl({concurrency:1}); const order=[]; let release;
  const first=rpc.withEndpoint('https://node.test',()=>new Promise(r=>{release=r;}));
  const history=rpc.withEndpoint('https://node.test',()=>order.push('history'),undefined,{history:true});
  const critical=rpc.withEndpoint('https://node.test',()=>order.push('critical'),undefined,{critical:true});
  await assert.rejects(rpc.withEndpoint('https://node.test',()=>assert.fail(),undefined,{speculative:true}), e=>e.rpcBudget);
  release(); await Promise.all([first,history,critical]);
  assert.deepEqual(order,['critical','history']); assert.equal(rpc.summary().queued,0);
});

test('one waiting history request cannot occupy both local slots',async()=>{
  const rpc=createRpcControl({concurrency:2});let release;
  const first=rpc.withEndpoint('https://node.test',()=>new Promise(r=>{release=r;}),undefined,{history:true});
  const second=rpc.withEndpoint('https://node.test',()=>2,undefined,{history:true});
  assert.equal(await rpc.withEndpoint('https://node.test',()=>3),3);
  release();await first;assert.equal(await second,2);
});

test('expired queue deadline does not hide a later upstream timeout',async()=>{
 const rpc=createRpcControl(),queue=new AbortController();
 await assert.rejects(rpc.withEndpoint('https://node.test',async()=>{queue.abort();throw new DOMException('timeout','TimeoutError');},queue.signal,{payload:{method:'eth_getLogs'}}));
 assert.equal(rpc.summary().timeouts,1);
});

test('hung transport deadline releases local slot and shared lease; late result stays discarded', async () => {
 const directory=mkdtempSync(join(tmpdir(),'rpc-hang-'));
 try {
  const rpc=createRpcControl({directory,concurrency:1}); let finish,signal;
  const hung=rpc.withEndpoint('https://node.test', s=>{signal=s;return new Promise(resolve=>{finish=resolve;});},undefined,{operationTimeoutMs:30});
  await assert.rejects(hung,e=>e.name==='TimeoutError');
  assert.equal(signal.aborted,true); assert.equal(rpc.summary().active,0);
  assert.equal(await rpc.withEndpoint('https://node.test',()=>42),42);
  finish('late'); await new Promise(resolve=>setImmediate(resolve));
  assert.equal(rpc.summary().active,0); assert.equal(rpc.summary().timeouts,1);
 } finally {rmSync(directory,{recursive:true,force:true});}
});

test('losing hedge cancellation releases slot even when operation ignores abort',async()=>{
 const rpc=createRpcControl({concurrency:1}),parent=new AbortController();
 const hung=rpc.withEndpoint('https://node.test',()=>new Promise(()=>{}),undefined,{cancelSignal:parent.signal});
 const next=rpc.withEndpoint('https://node.test',()=>7);
 parent.abort(); await assert.rejects(hung); assert.equal(await next,7);
 assert.equal(rpc.summary().active,0);assert.equal(rpc.summary().queued,0);
});

test('already cancelled transport never starts or retains capacity',async()=>{
 const rpc=createRpcControl(),parent=new AbortController();parent.abort();
 await assert.rejects(rpc.withEndpoint('https://node.test',()=>assert.fail('must not start'),undefined,{cancelSignal:parent.signal}));
 assert.equal(rpc.summary().active,0);
});

test('RPC failure diagnostics expose filter shape without credentials or calldata', async () => {
  const rpc = createRpcControl();
  await assert.rejects(rpc.withEndpoint('https://node.test/private-key', async () => { throw Error('HTTP 403'); }, undefined,
    { payload: { method: 'eth_getLogs', params: [{ fromBlock: '0x10', toBlock: '0x20', address: ['private-address'], topics: [['secret-topic', 'another']] }] } }), /403/);
  const summary = rpc.summary(), info = summary.methods['node.test:eth_getLogs:realtime'].lastFailure;
  assert.equal(info.category, 'access_denied'); assert.equal(info.addressCount, 1);
  assert.deepEqual(info.topicChoices, [2]); assert.equal(info.fromBlock, '0x10');
  assert.doesNotMatch(JSON.stringify(summary), /private-key|private-address|secret-topic/);
});

test('live RPC overlaps only share strict in-flight full blocks and receipts, retaining input order', async () => {
  const seen = [], strict = { requireAllResults: true };
  const read = shareLiveBatches(async calls => {
    seen.push(calls.length);
    return calls.map(c => c.params[0]);
  });
  const block = { method: 'eth_getBlockByNumber', params: ['0xa', true] };
  const receipt = { method: 'eth_getTransactionReceipt', params: ['0x' + 'f'.repeat(64)] };
  const header = { method: block.method, params: ['0xa', false] };
  const [, both] = await Promise.all([read([block], strict), read([receipt, block], strict),
    read([block], { ...strict, history: true }), read([header], strict), read([header], strict)]);
  assert.deepEqual(both, [receipt.params[0], '0xa']);
  assert.deepEqual(seen, [1,1,1,1,1]);
  await read([block], strict);
  assert.equal(seen.length, 6);
  let attempts = 0;
  const retry = shareLiveBatches(async () => ++attempts === 1 ? [null] : ['ok']);
  await assert.rejects(retry([receipt], strict), /不完整/);
  assert.deepEqual(await retry([receipt], strict), ['ok']);
});

test('进度健康按业务上次成功和对应周期判断，空采样不伪造百分位数', async () => {
  const { progressHealth, percentiles } = await import('./runtime-health.mjs');
  assert.equal(progressHealth(null), '待验证');
  assert.equal(progressHealth(1000,0,1000,32000),'延迟');
  assert.equal(progressHealth(1000,0,1000,61000),'异常');
  assert.equal(progressHealth(1000,0,600000,61000),'正常');
  assert.equal(progressHealth(1000,1,1000,2000),'降级');
  assert.equal(percentiles([]).p95,undefined);
  assert.deepEqual(percentiles(Array.from({length:100},(_,i)=>100-i)),{count:100,p50:50,p95:95,p99:99});
});

test('三进程共用预算时后台拥塞不影响核心预留，超时会释放租约', async () => {
  const directory=mkdtempSync(join(tmpdir(),'rpc-stress-'));
  try {
    const url='https://node.test';
    const [fm,fl,cas]=Array.from({length:3},()=>createRpcControl({directory,limits:{'node.test':{concurrency:3,rps:30,burst:40}}}));
    let resume;
    const held=new Promise(resolve=>{resume=resolve;});
    const tasks=[fm,fl].map(c=>c.withEndpoint(url,()=>held,undefined,{background:true,cost:8,operationTimeoutMs:2000}));
    await new Promise(r=>setTimeout(r,50));
    await assert.rejects(cas.withEndpoint(url,()=>assert.fail(),undefined,{speculative:true}),e=>e.rpcBudget);
    assert.equal(await fl.withEndpoint(url,async()=>1,undefined,{critical:true}),1);
    resume(); await Promise.all(tasks);
    await assert.rejects(fm.withEndpoint(url,()=>new Promise(()=>{}),undefined,{operationTimeoutMs:20}));
    assert.equal(fm.summary().active,0);
    assert.equal(await cas.withEndpoint(url,async()=>2,undefined,{speculative:true}),2);
  } finally { rmSync(directory,{recursive:true,force:true}); }
});
