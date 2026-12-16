import test from 'node:test';
import assert from 'node:assert/strict';
import { parseManagementCommand as parse } from './bot-commands.mjs';

test('机器人仅受理项目管理指令，日志行数有界', () => {
  assert.deepEqual(parse('fm-log 100'), { name:'fm-log', args:['100'], affectsBot:false });
  assert.equal(parse('mon-restart').affectsBot,true);
  assert.equal(parse('fl-check').name,'fl-check');
  for (const s of ['exec', '$', 'fl-check-manual', 'fm-status extra', 'fl-log 1001', 'mon-log 0', 'ai switch', 'bot-help'])
    assert.equal(parse(s),null);
});

test('CAS20 四个命令沿用管理通道，不触发机器人离线流程', () => {
  for (const name of ['cas-status', 'cas-log', 'cas-restart', 'cas-stop']) {
    assert.deepEqual(parse('  ' + name + ' '), { name, args: [], affectsBot: false });
  }
  for (const n of ['1', '80', '1000']) {
    assert.deepEqual(parse('cas-log  ' + n), { name: 'cas-log', args: [n], affectsBot: false });
  }
});

test('CAS20 不开放其他子命令及额外参数', () => {
  for (const text of ['cas-check', 'cas-start', 'cas-help', 'cas-status 1', 'cas-stop all',
    'cas-restart --update-env', 'cas-log 1 2', 'cas-log 0', 'cas-log -1', 'cas-log 1001',
    'cas-log 1.5', 'cas-log 10;cas-stop', 'cas-stop\ncas-restart']) assert.equal(parse(text), null, text);
});
