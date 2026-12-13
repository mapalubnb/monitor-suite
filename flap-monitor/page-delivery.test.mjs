import test from 'node:test';
import assert from 'node:assert/strict';
import {createPageDelivery} from './page-delivery.mjs';

test('A→B→A 与待发同时提交，失败卡重启后沿原 ID、分片续发，不拖累其他页面', async () => {
  let disk={pages:{url:'A'}}, sent=[], fail=true;
  function start(){
    const snapshot=structuredClone(disk);
    return createPageDelivery({snapshot,save:s=>{disk=structuredClone(s);},
      saveQueue:q=>{disk.pageOutbox=structuredClone(q);},onError:()=>{},
      deliver:async (msg,options)=>{
        if(msg==='B' && fail) {
          await options.onPlan([{title:'frozen'}]);
          await options.onPartSent(['id1']);
          throw Error('network');
        }
        sent.push([msg,options.deliveryId,options.sentParts,options.cardParts]);
        return 'id';
      }});
  }
  const d=start();
  d.publish(['B','other'],[{key:'url',features:'B'}]);
  const id=disk.pageOutbox[0].id;
  assert.equal(disk.pages.url,'B');
  d.wake();await d.stop();
  assert.equal(sent[0][0],'other');
  d.publish(['A'],[{key:'url',features:'A'}]);
  assert.equal(disk.pages.url,'A');
  assert.equal(disk.pageOutbox.length,2);
  disk.pageOutbox[0].nextAttemptAt=0;
  fail=false;
  const restart=start();restart.wake();await restart.stop();
  assert.deepEqual(sent[1],['B',id,['id1'],[{title:'frozen'}]]);
  assert.equal(sent[2][0],'A');
  assert.equal(disk.pageOutbox.length,0);
});
test('写盘失败不推进页面或工厂基线，待发不生效',()=>{
  const snapshot={pages:{url:'A'},vaultFactories:{old:true}};
  const queue=createPageDelivery({snapshot,save:()=>{throw Error('disk');}});
  assert.throws(()=>queue.publish(['B'],[{key:'url',features:'B'}],{vaultFactories:{}}), /disk/);
  assert.equal(snapshot.pages.url,'A');assert.ok(snapshot.vaultFactories.old);assert.equal(queue.size(),0);
});
