import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {createPetChatWindows} from '../desktop/pet-chat-window.mjs';
import {petChatConversation} from '../src/shared/pet-chat.mjs';

const conversation=(id,role,extra={})=>({
  id,channel:'desktop',kind:'direct',participantIds:[role],active:true,...extra,
});

function fixture() {
  let snapshot={
    characters:[{id:'plana'},{id:'arona'}],
    conversations:[conversation('plana-dm','plana'),conversation('arona-dm','arona')],
  };
  const created=[],shown=[],creates=[];
  const manager=createPetChatWindows({
    readSnapshot:async()=>snapshot,
    createConversation:async role=>{
      creates.push(role);
      const chat=conversation(role+'-new',role);
      snapshot.conversations.push(chat);
      return chat;
    },
    rendererUrl:()=> 'http://127.0.0.1:4260/?settings&preview=x#old',
    createWindow:target=>{
      const window=new EventEmitter();
      window.webContents={id:created.length+1};
      window.destroyed=false;
      window.isDestroyed=()=>window.destroyed;
      window.loadURL=async url=>{window.url=url;};
      window.close=()=>{window.destroyed=true;window.emit('closed');};
      created.push({window,target});
      return window;
    },
    showWindow:window=>shown.push(window),
  });
  return {manager,created,shown,creates,setSnapshot:value=>{snapshot=value;},snapshot:()=>snapshot};
}

test('pet chats reuse one native window per role and never reroute the main window',async()=>{
  const f=fixture();
  const [a,b]=await Promise.all([f.manager.open('plana'),f.manager.open('plana')]);
  assert.deepEqual(a,b);
  assert.equal(f.created.length,1);
  assert.deepEqual(f.manager.targetFor(f.created[0].window.webContents),{characterId:'plana',conversationId:'plana-dm'});
  const url=new URL(f.created[0].window.url);
  assert.equal(url.searchParams.get('window'),'pet-chat');
  assert.equal(url.searchParams.get('conversationId'),'plana-dm');
  assert.equal(url.searchParams.get('character'),'plana');
  assert.equal(url.searchParams.has('settings'),false);
  assert.equal(url.searchParams.has('preview'),false);
  assert.equal(url.hash,'');
  await f.manager.open('arona');
  assert.equal(f.created.length,2);
  assert.equal(new URL(f.created[0].window.url).searchParams.get('character'),'plana');
  assert.equal(new URL(f.created[1].window.url).searchParams.get('character'),'arona');
});

test('unknown roles cannot create a conversation or native window',async()=>{
  const f=fixture();
  await assert.rejects(f.manager.open('missing'),/角色不存在/);
  assert.equal(f.created.length,0);
  assert.deepEqual(f.creates,[]);
});

test('only an active desktop one-to-one conversation can be selected',async()=>{
  const f=fixture();
  f.setSnapshot({characters:[{id:'plana'}],conversations:[
    conversation('old','plana',{active:false}),
    conversation('qq','plana',{channel:'onebot'}),
    conversation('group','plana',{kind:'group'}),
  ]});
  const selected=await f.manager.open('plana');
  assert.equal(selected.conversationId,'plana-new');
  assert.deepEqual(f.creates,['plana']);
  assert.equal(petChatConversation(f.snapshot().conversations,'plana').id,'plana-new');
});

test('a closed or failed mini window can reopen without stale ownership',async()=>{
  const f=fixture();
  await f.manager.open('plana');
  const first=f.created[0].window;
  first.close();
  assert.equal(f.manager.targetFor(first.webContents),undefined);
  await f.manager.open('plana');
  assert.equal(f.created.length,2);
  assert.notEqual(f.created[1].window,first);
});

test('a changed active conversation is validated before reusing the role window',async()=>{
  const f=fixture();
  await f.manager.open('plana');
  f.setSnapshot({characters:[{id:'plana'}],conversations:[conversation('new-session','plana')]});
  await f.manager.open('plana');
  assert.equal(f.created.length,1);
  assert.equal(f.manager.targetFor(f.created[0].window.webContents).conversationId,'new-session');
});

test('load failure disposes native ownership and does not poison the next open',async()=>{
  const windows=[];
  let fail=true;
  const manager=createPetChatWindows({
    readSnapshot:async()=>({characters:[{id:'plana'}],conversations:[conversation('plana-dm','plana')]}),
    createConversation:async()=>assert.fail('must reuse main private chat'),
    rendererUrl:()=> 'http://127.0.0.1:4260/',
    showWindow:()=>{},
    createWindow:()=>{
      const window=new EventEmitter();window.webContents={};window.dead=false;
      window.isDestroyed=()=>window.dead;
      window.destroy=()=>{window.dead=true;window.emit('closed');};
      window.loadURL=async()=>{if(fail)throw Error('isolated load failed');};
      windows.push(window);return window;
    },
  });
  await assert.rejects(manager.open('plana'),/isolated load failed/);
  assert.equal(windows[0].dead,true);
  assert.equal(manager.targetFor(windows[0].webContents),undefined);
  fail=false;
  assert.equal((await manager.open('plana')).conversationId,'plana-dm');
  assert.equal(windows.length,2);
});
