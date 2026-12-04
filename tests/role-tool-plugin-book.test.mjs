import assert from 'node:assert/strict';
import {link,mkdir,mkdtemp,rm,symlink,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createBookService} from '../src/core/book-service.mjs';
import {ROLE_TOOL_MANAGER,readRoleToolArchive} from '../src/core/role-tool-plugin-install.mjs';

async function waitFor(check){
  for(let i=0;i<300;i++){
    const ready=check();if(ready)return ready;
    await new Promise(resolve=>setTimeout(resolve,5));
  }
  assert.fail('role plugin turn did not complete');
}

test('role plugin archive reader keeps bytes within the current workspace',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'role-tool-archive-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const root=path.join(dir,'role'),other=path.join(dir,'other');
  await mkdir(root);await mkdir(other);
  await writeFile(path.join(other,'external.zip'),'other role data');
  await writeFile(path.join(root,'good.zip'),'valid input');
  await link(path.join(other,'external.zip'),path.join(root,'hard.zip'));
  await symlink(path.join(other,'external.zip'),path.join(root,'file.zip'));
  await symlink(other,path.join(root,'sibling'));
  const controller=new AbortController();
  const opts={signal:controller.signal,assertCurrent:()=>{}};
  for(const filename of [path.join(other,'external.zip'),'../other/external.zip','file.zip','hard.zip','sibling/external.zip']){
    await assert.rejects(readRoleToolArchive(root,filename,opts),{code:'ROLE_TOOL_ARCHIVE_INVALID'});
  }
  assert.equal((await readRoleToolArchive(root,'good.zip',opts)).toString(),'valid input');
  controller.abort();
  await assert.rejects(readRoleToolArchive(root,'good.zip',opts),{name:'AbortError'});
});

test('Book binds self-install and next-turn tools to its active role including authenticated Hook',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'role-tool-book-'));
  const installed=new Map(),calls=[],events=[];
  const principal={integrationId:'legacy-hook',revision:7,signal:new AbortController().signal,assertCurrent:()=>true};
  const pluginId='suna-rolefixture',name='suna_board_fixture',permissionId='plugin:'+pluginId+':'+name;
  const assertOwn=actor=>{actor.assertCurrent();assert.equal(actor.characterId,'aiko');return actor.characterId;};
  const service={
    list:async actor=>[...installed.values()].filter(row=>row.characterId===actor.characterId),
    install:async actor=>{
      assert.equal(actor.archive.toString(),'synthetic zip bytes');
      const characterId=assertOwn(actor);
      installed.set(characterId,{characterId,id:pluginId,enabled:false});
      return {id:pluginId};
    },
    enable:async actor=>{
      const row=installed.get(assertOwn(actor));
      assert.equal(actor.pluginId,pluginId);
      assert.deepEqual(actor.config,{label:'demo'});
      row.enabled=true;
      return {id:pluginId,enabled:true};
    },
    disable:async actor=>{
      const row=installed.get(assertOwn(actor));row.enabled=false;return {id:pluginId,enabled:false};
    },
    remove:async actor=>installed.delete(assertOwn(actor)),
    createBindings:actor=>installed.get(actor.characterId)?.enabled&&actor.allowed(permissionId)?{
      definitions:[{name,permissionId,description:'Read synthetic game state',parameters:{type:'object',properties:{},additionalProperties:false}}],
      handlers:{[name]:async()=>({activeRole:assertOwn(actor)})},dispose:async()=>{},
    }:{definitions:[],handlers:{},dispose:async()=>{}},
  };
  const book=createBookService({dataDir:dir,cancellationGraceMs:10,directInputTimers:{readReceiptMs:5,quietDelayMs:10},
    toolServices:{roleToolPlugins:service,resolveHookPrincipal:binding=>binding.integrationId===principal.integrationId&&binding.revision===principal.revision?principal:null},
    runtime:{run:async req=>{
      calls.push(req.character.id);
      const manage=req.tools[ROLE_TOOL_MANAGER];
      assert.equal(typeof manage,'function');
      assert.equal(req.toolDefinitions.find(tool=>tool.name===ROLE_TOOL_MANAGER).parameters.additionalProperties,false);
      if(req.character.id!=='aiko'){
        assert.equal(req.tools[name],undefined);
        assert.deepEqual(await manage({action:'list'}),[]);
      }else if(req.inputSource?.subKind==='hook-message'){
        assert.deepEqual(await req.tools[name]({}),{activeRole:'aiko'});
        await manage({action:'disable',plugin_id:pluginId});
      }else{
        assert.equal(req.tools[name],undefined);
        await assert.rejects(manage({action:'list',characterId:'another-role'}),{code:'ROLE_TOOL_INPUT_INVALID'});
        assert.deepEqual(await manage({action:'install',archive:'fixture.zip'}),{id:pluginId});
        await manage({action:'enable',plugin_id:pluginId,config:{label:'demo'}});
        assert.equal(req.tools[name],undefined);
      }
      return req.tools.send_message({content:'操作已完成',terminate:true});
    }}});
  book.setSettings({toneEnabled:false,background:{enabled:false,diaryEnabled:false}});
  book.subscribeHookRuns(event=>events.push(event));
  await book.start();
  t.after(async()=>{await book.close();await rm(dir,{recursive:true,force:true});});
  await mkdir(path.join(dir,'workspaces/aiko'),{recursive:true});

  await writeFile(path.join(dir,'workspaces/aiko/fixture.zip'),'synthetic zip bytes');
  await book.sendMessage({conversationId:'welcome',text:'请安装并启用自己的游戏工具'});
  assert(installed.get('aiko').enabled);
  const second=book.createCharacter({name:'另一个角色'});
  const conv=book.createConversation({kind:'direct',channel:'desktop',participantIds:[second.id]});
  await book.sendMessage({conversationId:conv.id,text:'请列出自己的工具'});
  await book.sendHookMessage({message_id:'tool-fixture',character_id:'aiko',channel_id:'welcome',visibility:'hidden',body:'请读取游戏状态，然后停用工具'},{hookPrincipal:principal});
  const completed=await waitFor(()=>events.find(event=>event.type==='run.completed'));
  assert.equal(completed.status,'completed');
  assert.equal(installed.get('aiko').enabled,false);
  assert.deepEqual(calls,['aiko',second.id,'aiko']);
});
