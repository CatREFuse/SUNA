import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {createChannelRouter} from '../src/server/channel-router.mjs';

const protocol={version:1,field:'administratorUid',scope:'character-account',managedBy:'host'};
const oldUid='111111',nextUid='222222';
function deferred(){let resolve;const promise=new Promise(done=>{resolve=done});return {promise,resolve};}
async function fixture(t,{saved=[]}={}){
  const dataDir=await mkdtemp(path.join(tmpdir(),'suna-primary-aliases-')),filename=path.join(dataDir,'channels/accounts.json'),characters=new Set(['a','b']),notifications=[],holds=[];
  if(saved.length){await mkdir(path.dirname(filename),{recursive:true});await writeFile(filename,JSON.stringify({accounts:saved}));}
  class Host extends EventEmitter{
    listPlugins(){return [{id:'qq',platform:'qq',administratorProtocol:protocol,configSchema:{}},{id:'legacy',platform:'qq',configSchema:{}}];}
    listConnections(){return [];}
    async createConnection(){}
    async removeConnection(){}
    async close(){}
  }
  const host=new Host(),book={hasCharacter:id=>characters.has(id),snapshot:()=>({characters:[...characters].map(id=>({id,role:'administrator'})),conversations:[]}),updateCharacter(){},setChannelDetails(){}};
  let revoke=()=>{};
  const router=await createChannelRouter({dataDir,host,book,log(){},changed(){},onPermissionsChanged:input=>{notifications.push(input);return revoke(input);}});
  t.after(async()=>{for(const hold of holds)hold.resolve();await router.close();await rm(dataDir,{recursive:true,force:true});});
  await router.create({accountId:'account-a',pluginId:'qq',characterId:'a'});
  const conversation={id:'group',channel:'onebot',kind:'group',participantIds:['a','b'],channelTarget:{kind:'group',platform:'qq',accountId:'account-a'}};
  const administrator=uid=>router.isAdministrator({conversation,character:{id:'a'},sender:{type:'human',id:uid,source:'channel'}});
  return {router,characters,filename,notifications,administrator,setRevoke:callback=>{revoke=callback},hold(){const hold=deferred();holds.push(hold);return hold;}};
}
const aliases=f=>f.router.primaryUserAliases({characterId:'a'});
const expected=uid=>[{accountId:'account-a',platform:'qq',id:uid}];

test('pending persistence and pending revocation expose neither new aliases nor administrator authority',{timeout:5000},async t=>{
  const f=await fixture(t);await f.router.setAdministrator('account-a',{characterId:'a',administratorUid:oldUid});
  const entered=f.hold(),hold=f.hold();let revoking=false;
  f.setRevoke(async()=>{revoking=true;entered.resolve();await hold.promise;});
  const saving=f.router.setAdministrator('account-a',{characterId:'a',administratorUid:nextUid});
  // Advance promise scheduling only: no I/O completion can interleave this microtask drain.
  for(let i=0;i<16&&f.router.account('account-a').administratorUid!==nextUid;i++)await Promise.resolve();
  assert.equal(f.router.account('account-a').administratorUid,nextUid);assert.equal(revoking,false);
  assert.deepEqual(aliases(f),[]);assert.equal(f.administrator(oldUid),false);assert.equal(f.administrator(nextUid),false);
  assert.equal(f.router.permissionStatus({accountId:'account-a',characterId:'a'}).reason,'account-changing');
  await entered.promise;
  assert.equal(JSON.parse(await readFile(f.filename,'utf8')).accounts.find(item=>item.accountId==='account-a').administratorUid,nextUid);
  assert.deepEqual(aliases(f),[]);assert.equal(f.administrator(nextUid),false,'persistence alone cannot grant authority');
  hold.resolve();await saving;assert.deepEqual(aliases(f),expected(nextUid));assert.equal(f.administrator(nextUid),true);assert.equal(f.administrator(oldUid),false);
});

test('failed persistence restores the previous trusted aliases and can be retried',{timeout:5000},async t=>{
  const f=await fixture(t);await f.router.setAdministrator('account-a',{characterId:'a',administratorUid:oldUid});f.notifications.length=0;
  // atomicJson must write this temporary path before replacing the existing file.
  await mkdir(f.filename+'.part');
  const failed=f.router.setAdministrator('account-a',{characterId:'a',administratorUid:nextUid});
  await assert.rejects(failed,error=>['EISDIR','EPERM','EACCES'].includes(error.code));
  assert.deepEqual(aliases(f),expected(oldUid));assert.equal(f.administrator(oldUid),true);assert.equal(f.administrator(nextUid),false);assert.equal(f.notifications.length,0);
  assert.equal(JSON.parse(await readFile(f.filename,'utf8')).accounts.find(item=>item.accountId==='account-a').administratorUid,oldUid);
  await rm(f.filename+'.part',{recursive:true});await f.router.setAdministrator('account-a',{characterId:'a',administratorUid:nextUid});assert.deepEqual(aliases(f),expected(nextUid));
});

test('another account queued save cannot persist an administrator whose own save rolled back',{timeout:5000},async t=>{
  const f=await fixture(t);await f.router.create({accountId:'account-b',pluginId:'qq',characterId:'b'});
  await f.router.setAdministrator('account-a',{characterId:'a',administratorUid:oldUid});await mkdir(f.filename+'.part');
  const saving=f.router.setAdministrator('account-a',{characterId:'a',administratorUid:nextUid});
  for(let i=0;i<16&&f.router.account('account-a').administratorUid!==nextUid;i++)await Promise.resolve();
  assert.equal(f.router.account('account-a').administratorUid,nextUid);
  const otherSaving=f.router.saveConfig('account-b',{marker:'must-survive'});
  try{await assert.rejects(saving,error=>error.code==='EISDIR');}
  finally{
    // Remove the test obstacle during this microtask, before queued I/O can resume.
    rmSync(f.filename+'.part',{recursive:true,force:true});
  }
  await otherSaving;
  const disk=JSON.parse(await readFile(f.filename,'utf8')).accounts;
  assert.equal(disk.find(item=>item.accountId==='account-b').config.marker,'must-survive');
  assert.equal(disk.find(item=>item.accountId==='account-a').administratorUid,oldUid,'queued writes must not resurrect an unconfirmed UID on next startup');
  assert.deepEqual(aliases(f),expected(oldUid));assert.equal(f.administrator(nextUid),false);
});

test('failed permission revocation keeps the saved administrator untrusted until same-UID retry succeeds',{timeout:5000},async t=>{
  const f=await fixture(t);await f.router.setAdministrator('account-a',{characterId:'a',administratorUid:oldUid});
  const failure=Object.assign(new Error('test revocation failed'),{code:'TEST_REVOCATION_FAILED'});f.setRevoke(()=>{throw failure;});
  await assert.rejects(f.router.setAdministrator('account-a',{characterId:'a',administratorUid:nextUid}),error=>error===failure);
  assert.equal(JSON.parse(await readFile(f.filename,'utf8')).accounts.find(item=>item.accountId==='account-a').administratorUid,nextUid);
  assert.deepEqual(aliases(f),[]);assert.equal(f.administrator(oldUid),false);assert.equal(f.administrator(nextUid),false);
  assert.equal(f.router.permissionStatus({accountId:'account-a',characterId:'a'}).reason,'account-changing');
  let retried=false;f.setRevoke(()=>{retried=true;});await f.router.setAdministrator('account-a',{characterId:'a',administratorUid:nextUid});
  assert.equal(retried,true,'same UID must retry revocation rather than returning a no-op');assert.deepEqual(aliases(f),expected(nextUid));assert.equal(f.administrator(nextUid),true);
});

test('administrator changes serialize per account and queued mutations do not publish an alias early',{timeout:5000},async t=>{
  const f=await fixture(t);await f.router.setAdministrator('account-a',{characterId:'a',administratorUid:oldUid});
  const entered=f.hold(),hold=f.hold();let calls=0;
  f.setRevoke(async()=>{if(++calls===1){entered.resolve();await hold.promise;}});
  const first=f.router.setAdministrator('account-a',{characterId:'a',administratorUid:nextUid});await entered.promise;
  const second=f.router.setAdministrator('account-a',{characterId:'a',administratorUid:'333333'});
  await Promise.resolve();assert.equal(calls,1);assert.equal(f.router.account('account-a').administratorUid,nextUid);assert.deepEqual(aliases(f),[]);
  hold.resolve();await Promise.all([first,second]);assert.equal(calls,2);assert.deepEqual(aliases(f),expected('333333'));assert.equal(f.administrator(nextUid),false);
});

test('only ready matching-role bindings yield aliases; connector fields and QQ group roles do not',{timeout:5000},async t=>{
  const f=await fixture(t,{saved:[{accountId:'legacy',pluginId:'legacy',platform:'qq',characterId:'a',administratorUid:'999999',config:{}}]});
  assert.deepEqual(aliases(f),[]);assert.deepEqual(f.router.primaryUserAliases({}),[]);
  for(const sender of [{type:'human',id:oldUid,role:'admin',isAdmin:true,name:'主用户'},{type:'human',id:oldUid,role:'owner'},{type:'character',id:oldUid}])assert.equal(f.router.isAdministrator({conversation:{id:'g',channel:'onebot',participantIds:['a'],channelTarget:{kind:'group',platform:'qq',accountId:'account-a'}},character:{id:'a'},sender}),false);
  await f.router.saveConfig('account-a',{administratorUid:oldUid,administratorUids:[oldUid]});assert.deepEqual(aliases(f),[]);
  await f.router.setAdministrator('account-a',{characterId:'a',administratorUid:oldUid});assert.deepEqual(aliases(f),expected(oldUid));assert.deepEqual(f.router.primaryUserAliases({characterId:'b'}),[]);
  await f.router.create({accountId:'account-b',pluginId:'qq',characterId:'b'});await f.router.setAdministrator('account-b',{characterId:'b',administratorUid:nextUid});
  assert.deepEqual(f.router.primaryUserAliases({characterId:'b'}),[{accountId:'account-b',platform:'qq',id:nextUid}]);
  await f.router.saveConfig('account-a',{disabled:true});assert.deepEqual(aliases(f),[]);assert.equal(f.administrator(oldUid),false);
  await f.router.saveConfig('account-a',{disabled:false});f.characters.delete('a');assert.deepEqual(aliases(f),[]);assert.equal(f.administrator(oldUid),false);
});
