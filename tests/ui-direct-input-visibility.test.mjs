import test from 'node:test';import assert from 'node:assert/strict';import {nextTick} from 'vue';
import {host,message} from './timeline-render-host.mjs';
import {directInputVisible} from '../src/ui/direct-input-state.mjs';
const input=status=>({id:'input',conversationId:'a',messageId:'test',requestId:'request',characterId:'role',strategy:'steer',status,createdAt:'2026-11-07T00:00:00Z',updatedAt:'2026-11-07T00:00:00Z'});
const tick=async()=>{await nextTick();await nextTick()};
function all(root){const nodes=[];const visit=node=>{nodes.push(node);for(const child of node.children??[])visit(child)};visit(root);return nodes;}
const hasClass=(node,name)=>String(node.props?.class??'').split(' ').includes(name);
const receipts=f=>all(f.root).filter(node=>hasClass(node,'direct-input-receipt'));
const footers=f=>all(f.root).filter(node=>hasClass(node,'message-footer'));
async function create(t,status,extra={}){return host(t,{conversation:{id:'a',channel:'desktop',kind:'direct',participantIds:['role']},messages:[message('test',{requestId:'request',...extra})],directInputs:[input(status)],canQueryReceipt:true})}
test('completed admitted is silent and leaves no empty footer or legacy acceptance fallback',async t=>{for(const status of ['queued','sending','accepted','admitted','cancelled'])for(const extra of [{},{localPending:true,localStatus:'accepted',status:'sending'}]){const f=await create(t,status,extra);assert.equal(receipts(f).length,0);assert.equal(footers(f).length,extra.localPending&&status!=='cancelled'?1:0);assert.equal(f.entries().length,1,'the message itself stays visible')}});
test('only actionable failure/uncertainty states remain visible',async t=>{for(const status of ['failed','unknown','unconsumed']){const f=await create(t,status);assert.equal(directInputVisible(input(status)),true);assert.equal(receipts(f).length,1,status)}});
test('unknown to admitted removes only the error and retains the exact bubble node',async t=>{const f=await create(t,'unknown'),entry=f.entries()[0];assert.equal(receipts(f).length,1);f.props.directInputs=[input('admitted')];await tick();assert.equal(receipts(f).length,0);assert.equal(footers(f).length,0);assert.equal(f.entries()[0],entry)});
test('invisible success no longer breaks adjacent message connection',async t=>{const f=await create(t,'admitted');f.props.messages=[...f.props.messages,message('next')];await tick();assert.equal(f.entries()[0].parent.props.class.includes('connected'),true);assert.equal(footers(f).length,0)});
