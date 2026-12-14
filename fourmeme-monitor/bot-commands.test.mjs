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
