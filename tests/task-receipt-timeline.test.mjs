import test from 'node:test';
import assert from 'node:assert/strict';
import {host,tick,message} from './timeline-render-host.mjs';

const initial={uid:'unique-task',kind:'image_tool',phase:'accepted',execution:'queued',callback:'pending',
  conversationId:'a',characterId:'role-a',triggerId:'request',revision:1,acceptedAt:'2026-11-06T00:01:00Z',updatedAt:'2026-11-06T00:01:00Z'};
const children=node=>[node,...(node.children??[]).flatMap(children)];

test('background task phases stay out of chat while ordinary result and failure messages remain',async t=>{
 const view=await host(t,{messages:[message('request'),message('result'),message('failure',{status:'failed'})],taskReceipts:[initial]});
 for(const phase of ['accepted','running','waiting','execution_failed','callback_failed','delivered']){
  view.props.taskReceipts=[{...initial,phase}];
  await tick();
  const nodes=children(view.root);
  assert.equal(nodes.some(node=>node.props?.['data-task-uid']),false);
  assert.deepEqual(nodes.flatMap(node=>node.props?.['data-message']?[node.props['data-message']]:[]),['request','result','failure']);
  assert.ok(nodes.some(node=>node.text==='消息发送失败'));
 }
});
