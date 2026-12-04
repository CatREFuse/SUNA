import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {nextTick} from 'vue';
import {componentFixture} from './vue-setup-fixture.mjs';

async function fixture(t, patch={}) {
 return componentFixture(t,'components/CharacterActivity.vue',{
   pane:'moments',person:{id:'a',name:'角色甲'},conversationId:'group',
   active:false,developerMode:true,draft:{text:'正文',location:'地点',open:true,busy:false,error:''},...patch
 },{globals:{crypto:{randomUUID},AbortController}});
}
async function activate(f) {
 f.props.active=true;
 await nextTick();
 f.calls[0].resolve({items:[]});
 await Promise.resolve();
}
test('developer gate, single in-flight publish and failure retries reuse the same request identity',async t=>{
 const f=await fixture(t);
 await activate(f);
 f.props.developerMode=false;
 await nextTick();
 await f.ui.publishDraft();
 assert.equal(f.calls.length,1);
 f.props.developerMode=true;
 await nextTick();
 const first=f.ui.publishDraft();
 await f.ui.publishDraft();
 assert.equal(f.calls.length,2);
 assert.equal(f.calls[1].method,'POST');
 assert.equal(f.calls[1].url,'/characters/a/moments');
 f.calls[1].reject(Error('断线'));
 await first;
 assert.equal(f.props.draft.text,'正文');
 assert.equal(f.props.draft.location,'地点');
 const retry=f.ui.publishDraft();
 assert.deepEqual(f.calls[2].body,f.calls[1].body);
 f.calls[2].resolve({id:'saved',characterId:'a',text:'正文',location:'地点',images:[],createdAt:'2026-11-11T08:00:00Z'});
 await retry;
 assert.equal(f.props.draft.text,'');
 assert.equal(f.props.draft.open,false);
 assert.equal(f.ui.moments.value[0].id,'saved');
 f.calls[3].resolve({items:f.ui.moments.value});
});
test('late receipt clears only the role draft captured at submission',async t=>{
 const f=await fixture(t);
 await activate(f);
 const original=f.props.draft, pending=f.ui.publishDraft();
 f.props.person={id:'b',name:'角色乙'};
 f.props.draft={text:'第二份草稿',location:'',open:true,busy:false,error:''};
 await nextTick();
 f.calls[1].resolve({id:'saved',characterId:'a',text:'正文',location:'地点',images:[],createdAt:'2026-11-11T08:00:00Z'});
 await pending;
 assert.equal(original.text,'');
 assert.equal(f.props.draft.text,'第二份草稿');
 assert.equal(f.ui.moments.value.length,0);
});
