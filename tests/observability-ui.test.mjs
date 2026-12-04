import test from 'node:test';
import assert from 'node:assert/strict';
import {numberText,rateText,costLines,estimateText,coverageText,statusText} from '../src/ui/observability-format.mjs';
import {componentFixture} from './vue-setup-fixture.mjs';
import * as format from '../src/ui/observability-format.mjs';
const modules={'../observability-format.mjs':format};
test('round picker lists distinct persisted identities, sorts records for reading and resets expansion',async t=>{
 const {ui,props}=await componentFixture(t,'components/ConversationObservability.vue',{items:[{id:'later',sequence:3},{id:'earlier',sequence:1}],rounds:[{roundId:'r2',startedAt:'2026-11-07T10:00:00Z'},{roundId:'r1',startedAt:'2026-11-07T10:00:00Z'}],roundSelection:'latest',unassignedCount:2},{modules});
 assert.deepEqual(Array.from(ui.roundOptions.value,option=>option.value),['latest','round:r2','round:r1','unassigned']);assert.deepEqual(Array.from(ui.orderedItems.value,row=>row.id),['earlier','later']);
 ui.toggle('later');props.roundSelection='round:r1';await import('vue').then(m=>m.nextTick());assert.equal(ui.expanded.value.size,0);
 const focused=[];ui.filterKey({key:'End',preventDefault(){},currentTarget:{parentElement:{querySelectorAll:()=>format.categories.map((_,i)=>({focus:()=>focused.push(i)}))}}},0);assert.deepEqual(focused,[format.categories.length-1]);
});
test('unknown metrics stay unknown while measured zero is visible',()=>{assert.equal(numberText(null),'—');assert.equal(numberText(undefined),'—');assert.equal(numberText(0),'0');assert.equal(rateText(null),'—');assert.equal(rateText(0),'0%');assert.equal(rateText(.307),'30.7%')});
test('cost preserves currencies and separates partial estimates and unconfigured calls',()=>{const group={calls:4,cost:{byCurrency:[{currency:'USD',amount:.12,knownSubtotal:.12},{currency:'CNY',amount:null,knownSubtotal:.3}],unpricedCalls:1}};const lines=costLines(group);assert.equal(lines.length,3);assert.match(lines[0],/^USD/);assert.match(lines[1],/^CNY.*部分估算/);assert.equal(lines[2],'1 次未配置');assert.equal(costLines({calls:0,cost:{byCurrency:[],unpricedCalls:0}})[0],'—')});
test('partial estimate never promotes amount to a complete bill',()=>{assert.match(estimateText({status:'partial',amount:100,knownSubtotal:2,currency:'USD'}),/^USD 2\.00 · 部分估算$/);assert.equal(estimateText({status:'unconfigured',amount:0}),'未配置');assert.equal(coverageText({calls:3,usageCoverage:{partial:0,unknown:1}}),'部分记录');assert.equal(coverageText({calls:1,usageCoverage:{partial:0,unknown:1}}),'未采集');assert.equal(statusText('delivered'),'已送达');assert.equal(statusText('future-status'),'future-status')});
test('log details prune old conversation records on replacement',async t=>{const {ui,props}=await componentFixture(t,'components/ConversationObservability.vue',{items:[{id:'old'}]}, {modules});ui.toggle('old');assert.equal(ui.expanded.value.has('old'),true);props.items=[{id:'new'}];await import('vue').then(m=>m.nextTick());assert.equal(ui.expanded.value.size,0)});
test('detail whitelist omits arbitrary raw payloads and retains safe receipt identity',async t=>{const {ui}=await componentFixture(t,'components/ConversationObservability.vue',{items:[]},{modules});const rows=ui.detailRows({runId:'run-a',receiptStatus:'delivered',messageId:'m1',apiKey:'secret',rawPrompt:'private'});assert.deepEqual(JSON.parse(JSON.stringify(rows)),[['运行','run-a'],['回执','已送达'],['消息','m1']])});

test('abandoned model results remain explicitly unknown instead of failed',()=>{assert.equal(statusText('unknown'),'结果未知');assert.notEqual(statusText('unknown'),statusText('failed'));});
test('the horizontal usage table handles left and right keys without intercepting other navigation',async t=>{const {ui}=await componentFixture(t,'components/UsageSummary.vue',{}, {modules});let prevented=0;const node={scrollLeft:0,scrollWidth:320,clientWidth:149};const key=(value,modifiers={})=>ui.scrollTable({key:value,currentTarget:node,preventDefault(){prevented++},...modifiers});key('ArrowRight');assert.equal(node.scrollLeft,40);key('ArrowLeft');assert.equal(node.scrollLeft,0);key('Tab');for(const modifier of ['altKey','ctrlKey','metaKey','shiftKey'])for(const value of ['ArrowLeft','ArrowRight'])key(value,{[modifier]:true});assert.equal(prevented,2);assert.equal(node.scrollLeft,0);key('ArrowLeft');assert.equal(node.scrollLeft,0);node.scrollLeft=170;key('ArrowRight');assert.equal(node.scrollLeft,171)});

test('per-call cache rate preserves recorded fractions, measured zero and missing counters',()=>{
 assert.equal(format.callCacheRate({cacheRate:.25}),.25);
 assert.equal(format.callCacheRate({input:50,cacheRead:50,cacheWrite:0}),.5);
 assert.equal(format.callCacheRate({input:10,cacheRead:0,cacheWrite:0}),0);
 for(const usage of [undefined,{}, {input:50,cacheRead:null,cacheWrite:0},{input:0,cacheRead:0,cacheWrite:0},{cacheRate:null},{input:1,cacheRead:1}])assert.equal(format.callCacheRate(usage),null);
});
