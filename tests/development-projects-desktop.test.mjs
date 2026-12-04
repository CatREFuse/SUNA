import assert from 'node:assert/strict';
import test from 'node:test';
import {createDevelopmentProjectsHandler} from '../desktop/development-projects.mjs';
import {requireApplicationFrame} from '../desktop/management-target.mjs';

const origin='http://127.0.0.1:4260/';
const project={id:'project-one',label:'Old project',directory:'/workspace/old-project'};

function fixture() {
  const frame={url:origin},otherFrame={url:origin+'?window=management'};
  const make=mainFrame=>({isDestroyed:()=>false,webContents:{mainFrame}});
  const main=make(frame),management=make(otherFrame),calls=[],dialogs=[];
  const records=new Map([['aiko',{characterId:'aiko',version:1,projects:[project]}],['plana',{characterId:'plana',version:0,projects:[]}]]);
  let native=true;
  const handler=createDevelopmentProjectsHandler({
    applicationFrame:event=>requireApplicationFrame(event,[main,management],origin),
    nativeAvailable:()=>native,
    dialog:{async showOpenDialog(owner,options){dialogs.push({owner,options});return {canceled:false,filePaths:['/workspace/picked-project']};}},
    async api(route,body,options){
      calls.push({route,body,options});
      const id=route.split('/')[2];
      const saved=records.get(id);
      if(!saved)throw Object.assign(new Error('role not found'),{status:404});
      if(!body)return structuredClone(saved);
      const result={characterId:id,version:saved.version+1,projects:body.projects.map((row,index)=>({...row,id:`stored-${index}`}))};
      records.set(id,result);return structuredClone(result);
    },
  });
  return {handler,calls,dialogs,main,management,frame,read:{action:'read',characterId:'aiko'},choose:{action:'choose',characterId:'aiko'},
    event:{sender:main.webContents,senderFrame:frame},other:{sender:management.webContents,senderFrame:otherFrame},disable:()=>{native=false;}};
}

test('native IPC grants a user-picked folder and sends only the fixed same-role endpoint and canonical request',async()=>{
  const f=fixture();
  const loaded=await f.handler(f.event,f.read);
  assert.deepEqual(loaded,{ok:true,value:{characterId:'aiko',version:1,projects:[project]}});
  const selection=await f.handler(f.event,f.choose);
  assert.deepEqual(f.dialogs,[{owner:f.main,options:{title:'选择开发项目目录',properties:['openDirectory']}}]);
  assert.equal(selection.value.directory,'/workspace/picked-project');
  const saved=await f.handler(f.event,{action:'save',characterId:'aiko',expectedVersion:1,projectIds:[project.id,selection.value.id]});
  assert.equal(saved.value.version,2);
  assert.deepEqual(f.calls.at(-1),{route:'/characters/aiko/development-projects',body:{expectedVersion:1,projects:[{label:project.label,directory:project.directory},{label:'picked-project',directory:'/workspace/picked-project'}]},options:{method:'PATCH',redirect:'error'}});
  assert.equal((await f.handler(f.event,{action:'save',characterId:'aiko',expectedVersion:2,projectIds:[selection.value.id]})).status,400,'selection is consumed');
  const revoked=await f.handler(f.other,{action:'save',characterId:'aiko',expectedVersion:2,projectIds:[]});
  assert.equal(revoked.value.version,3);assert.deepEqual(revoked.value.projects,[]);
});

test('native IPC rejects subframes, foreign origins, arbitrary paths and cross-role selections',async()=>{
  const f=fixture();
  assert.equal((await f.handler({sender:f.main.webContents,senderFrame:{url:origin}},f.read)).status,403);
  f.frame.url='https://example.test/';
  assert.equal((await f.handler(f.event,f.read)).status,403);
  f.frame.url=origin;
  assert.equal((await f.handler(f.event,{...f.read,characterId:'../settings'})).status,400);
  assert.equal((await f.handler(f.event,{...f.choose,directory:'/workspace/unpicked'})).status,400);
  assert.equal((await f.handler(f.event,{action:'save',characterId:'aiko',expectedVersion:1,projectIds:[],path:'/settings'})).status,400);
  assert.equal(f.calls.length,0);
  const id=(await f.handler(f.event,f.choose)).value.id;
  for(const [event,characterId,expectedVersion,projectIds] of [
    [f.event,'plana',0,[id]], [f.other,'aiko',1,[id]], [f.event,'aiko',1,['/workspace/unpicked']],
  ])assert.equal((await f.handler(event,{action:'save',characterId,expectedVersion,projectIds})).status,400);
  assert.equal((await f.handler(f.event,{action:'save',characterId:'aiko',expectedVersion:0,projectIds:[]})).status,409);
  assert.equal(f.calls.some(item=>item.options.method==='PATCH'),false);
  f.disable();assert.equal((await f.handler(f.event,f.choose)).status,403);assert.equal(f.dialogs.length,1);
});
