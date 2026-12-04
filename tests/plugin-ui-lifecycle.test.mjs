import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,mkdtemp,writeFile,rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import vm from 'node:vm';
import {createPluginUIService} from '../src/plugins/ui-service.mjs';
const source=await readFile(new URL('../src/plugins/ui-sdk.js',import.meta.url),'utf8');
function fixture(pluginId='suna-dsh-plugins'){
 const sent=[],timers=new Map();let timerId=0,receive;const parent={postMessage:value=>sent.push(value)},window={};
 vm.runInNewContext(source,{window,parent,location:{hash:'#fixture'},addEventListener:(_name,fn)=>{receive=fn},setTimeout:fn=>{timers.set(++timerId,fn);return timerId},clearTimeout:id=>timers.delete(id),document:{currentScript:{dataset:{sunaPluginId:pluginId}},createElement:()=>({}),head:{append(){}},documentElement:{style:{setProperty(){}}}}});
 const reply=(data,origin=parent)=>receive({source:origin,data:{protocol:'suna-ui-v1',token:'fixture',pluginId,...data}});
 return{window,parent,sent,timers,reply};
}
test('management lifecycle validates exact source/plugin/token and booleans before activating RPC',async()=>{
 const f=fixture(),events=[];const unsubscribe=f.window.suna.lifecycle.onActive(active=>events.push(active));assert.deepEqual(events,[false]);
 await assert.rejects(f.window.suna.request('context'),e=>e.code==='DSH_PLUGIN_INACTIVE');assert.equal(f.sent.length,1);assert.equal(f.sent[0].pluginId,'suna-dsh-plugins');
 for(const bad of[{active:'true'},{active:true,pluginId:'suna-napcat'},{active:true,token:'old-token'},{active:true,id:1},{active:true,method:'restart'}])f.reply(bad);
 f.reply({active:true},{});assert.equal(f.window.suna.lifecycle.active,false);
 f.reply({active:true});assert.deepEqual(events,[false,true]);
 const request=f.window.suna.request('context');const id=f.sent.at(-1).id;f.reply({id,result:{status:'connected'}});assert.equal((await request).status,'connected');unsubscribe();f.reply({active:false});assert.deepEqual(events,[false,true]);
});
test('hide settles pending mutation as unknown, rejects late replies, and restore sends no automatic mutation',async()=>{
 const f=fixture();f.reply({active:true});
 const operation=f.window.suna.request('dsh.configure',{requestId:'owned-request'}).then(value=>({value}),error=>({error}));
 const old=f.sent.at(-1);f.reply({active:false});const outcome=await operation;assert.equal(outcome.error.code,'DSH_PLUGIN_OPERATION_UNKNOWN');assert.equal(f.timers.size,0);
 f.reply({id:old.id,result:{state:'completed',application:'applied'}});f.reply({active:true});assert.equal(f.sent.length,2,'ready plus original request only');
 const read=f.window.suna.request('dsh.operation',{requestId:'owned-request'});f.reply({id:old.id,result:{stale:true}});f.reply({id:f.sent.at(-1).id,result:{state:'unknown'}});assert.equal((await read).state,'unknown');
 f.window.suna.lifecycle.setDirty(true);assert.equal(f.sent.at(-1).dirty,true);assert.equal(f.sent.at(-1).pluginId,'suna-dsh-plugins');assert.throws(()=>f.window.suna.lifecycle.setDirty('yes'));
});
test('a management mutation timeout reports unknown without retry while channel SDK semantics stay unchanged',async()=>{
 const f=fixture();f.reply({active:true});const request=f.window.suna.request('dsh.install',{inspectionId:'fixed'});[...f.timers.values()][0]();await assert.rejects(request,e=>e.code==='DSH_PLUGIN_OPERATION_UNKNOWN');assert.equal(f.sent.length,2);
 const channel=fixture('suna-napcat');assert.equal(channel.window.suna.lifecycle,undefined);const read=channel.window.suna.request('context');assert.equal(channel.sent.at(-1).pluginId,undefined);channel.reply({active:false});channel.reply({id:channel.sent.at(-1).id,result:{legacy:true}});assert.equal((await read).legacy,true);
});
test('document service marks only the installed management SDK bootstrap; opaque iframe CSP remains intact',async()=>{
 const directory=await mkdtemp('/private/tmp/suna-plugin-lifecycle-');try{
  const html='<!doctype html><html><head></head><body></body></html>';await writeFile(path.join(directory,'ui.html'),html);const manifest={id:'suna-dsh-plugins',kind:'client',ui:{entry:'ui.html'},files:{'ui.html':createHash('sha256').update(html).digest('hex')}};
  const plugins=new Map([['suna-dsh-plugins',{directory,manifest}],['suna-napcat',{directory,manifest:{...manifest,id:'suna-napcat',kind:'channel'}}]]);
  const service=createPluginUIService({channelHost:{plugins},pluginHost:{plugins:new Map()}});
  const management=await service.document('suna-dsh-plugins'),channel=await service.document('suna-napcat');assert(management.html.includes('<script data-suna-plugin-id="suna-dsh-plugins">'));assert(!channel.html.includes('data-suna-plugin-id='));assert(management.csp.includes('sandbox allow-scripts'));assert(management.csp.includes("connect-src 'none'"));
 }finally{await rm(directory,{recursive:true,force:true})}
});
