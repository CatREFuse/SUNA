import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {createBookServer} from '../src/server.mjs';

// Real isolated server/router/store lifecycle, fake QQ/runtime ports only.
class Channels extends EventEmitter{
  records=new Map();calls=[];
  async init(){}listPlugins(){return [{id:'test-qq',platform:'qq',name:'fixture QQ',version:'1.0.0',configSchema:{},capabilities:['private','group'],administratorProtocol:{version:1,field:'administratorUid',scope:'character-account',managedBy:'host'}}];}
  listConnections(){return [...this.records.values()].map(r=>({accountId:r.accountId,pluginId:r.pluginId,status:r.status}));}
  connection(id){const r=this.records.get(id);if(!r)throw Error('not found');return r;}
  async createConnection(r){this.records.set(r.accountId,{...r,status:'disconnected',generation:0,enabled:true});}
  async connect(id){const r=this.connection(id);r.status='connected';r.generation++;this.emit('status',{accountId:id,status:'connected'});return {status:'connected'};}
  async execute(id,action,params){this.calls.push({id,action,params});if(action==='get_status')return {status:'ok',retcode:0,data:{online:true}};if(action==='get_login_info')return {status:'ok',retcode:0,data:{user_id:'999999',nickname:'fixture'}};if(action==='send_msg')return {status:'ok',retcode:0,data:{message_id:'native-fixture-'+this.calls.length}};return {status:'ok',retcode:0,data:[]};}
  async close(){}async importPlugin(){throw Error('fixture-no-import');}
}
async function waitFor(check){const until=Date.now()+8000;while(Date.now()<until){if(check())return;await new Promise(r=>setTimeout(r,20));}assert.fail('isolated notice did not settle');}
test('successful server startup notifies its bound QQ administrator once; UI requests/reconnect do not, next service startup does',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'suna-startup-server-')),dataDir=path.join(root,'data'),apps=[];await mkdir(path.join(root,'dist'),{recursive:true});await mkdir(path.join(dataDir,'channels'),{recursive:true});await mkdir(path.join(root,'src/server'),{recursive:true});
  await writeFile(path.join(root,'dist/index.html'),'<title>fixture</title>');await writeFile(path.join(root,'package.json'),JSON.stringify({version:'0.3.0'}));await writeFile(path.join(root,'src/server/startup-release-notes.json'),JSON.stringify({schemaVersion:1,version:'0.3.0',revision:'reviewed',changes:['fixture approved change']}));
  await writeFile(path.join(dataDir,'channels/accounts.json'),JSON.stringify({accounts:[{accountId:'account-a',pluginId:'test-qq',platform:'qq',characterId:'aiko',administratorUid:'123456',selfId:'999999',autoConnect:true,config:{expectedSelfId:'999999',autoReply:false}}]}));
  let modelCalls=0;const runtime={async start(){return {ok:true,status:'running'}},async stop(){},async run(){modelCalls++;throw Error('no model authorized');}};
  t.after(async()=>{await Promise.all(apps.map(a=>a.close()));await rm(root,{recursive:true,force:true});});
  const boot=async()=>{const host=new Channels(),app=await createBookServer({projectRoot:root,dataDir,port:0,runtime,channelHost:host,workerClient:{request:async()=>{modelCalls++;throw Error('no worker authorized');}}});apps.push(app);await waitFor(()=>host.calls.filter(c=>c.action==='send_msg').length===1);return {app,host};};
  const first=await boot();for(const endpoint of ['/api/bootstrap','/api/snapshot','/api/channels'])assert.equal((await fetch(first.app.url+endpoint)).status,200);
  await first.app.channelRouter.connect('account-a');assert.equal(first.host.calls.filter(c=>c.action==='send_msg').length,1);const params=first.host.calls.find(c=>c.action==='send_msg').params;assert.equal(params.message_type,'private');assert.equal(params.user_id,'123456');assert.match(params.message[0].data.text,/fixture approved change/);
  assert.equal(first.app.channelRouter.account('account-a').config.autoReply,false);await first.app.close();const second=await boot();assert.match(second.host.calls.find(c=>c.action==='send_msg').params.message[0].data.text,/没有新增已登记/);assert.equal(modelCalls,0);assert.equal(second.app.channelRouter.account('account-a').administratorUid,'123456');
  const db=new DatabaseSync(path.join(dataDir,'channels/startup-notifications.sqlite'),{readOnly:true});try{assert.equal(db.prepare('SELECT count(*) AS n FROM boots').get().n,2);assert.equal(db.prepare("SELECT count(*) AS n FROM notices WHERE status='confirmed' AND message_id IS NOT NULL").get().n,2);}finally{db.close();}
});
