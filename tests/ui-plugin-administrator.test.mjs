import test from 'node:test';
import assert from 'node:assert/strict';
import {componentFixture} from './vue-setup-fixture.mjs';

async function frameFixture(t,sandbook){
 const posts=[],fixture=await componentFixture(t,'components/PluginFrame.vue',{pluginId:'suna-owned',version:'1.0.0'},{window:{sandbook},globals:{crypto:{randomUUID:()=> 'fixture-frame-token'},setTimeout,clearTimeout,MutationObserver:class {observe(){}disconnect(){}}}});
 const contentWindow={postMessage:data=>posts.push(data)};fixture.ui.frame.value={contentWindow};
 return {...fixture,posts,send:params=>fixture.ui.receive({source:fixture.ui.frame.value.contentWindow,origin:'null',data:{protocol:'suna-ui-v1',token:'fixture-frame-token',id:1,method:'channels.administrator.save',params}})};
}
test('plugin administrator writes use native host method and fixed installed plugin identity, never generic HTTP',async t=>{
 const calls=[],fixture=await frameFixture(t,{async setChannelAdministrator(value){calls.push(value);return {administratorUid:value.administratorUid};}});
 await fixture.send({pluginId:'spoofed-plugin',accountId:'owned-account',characterId:'role',administratorUid:'123456'});
 assert.deepEqual(JSON.parse(JSON.stringify(calls)),[{pluginId:'suna-owned',accountId:'owned-account',characterId:'role',administratorUid:'123456'}]);assert.equal(fixture.calls.length,0);assert.equal(fixture.posts[0].result.administratorUid,'123456');
});
test('browser plugin administrator form cannot write without native bridge',async t=>{
 const fixture=await frameFixture(t,undefined);await fixture.send({accountId:'owned',characterId:'role',administratorUid:'123456'});
 assert.equal(fixture.calls.length,0);assert.equal(fixture.posts[0].error,'请在桌面应用中设置管理员');
});
