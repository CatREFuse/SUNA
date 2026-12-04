import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import http from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createBookService} from '../src/core/book-service.mjs';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {createChannelRouter} from '../src/server/channel-router.mjs';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNY7coIAAKQAPLQ77/YAAAAAElFTkSuQmCC','base64');

class FixtureHost extends EventEmitter {
  connections=new Map();
  sends=[];
  confirmProgress=false;
  listPlugins(){return [{id:'suna-napcat',platform:'qq',configSchema:{autoReply:{type:'boolean',default:true}}}];}
  listConnections(){return [...this.connections.values()];}
  async createConnection({accountId}){this.connections.set(accountId,{accountId,status:'disconnected'});}
  async connect(id){const row=this.connections.get(id);row.status='connected';return row;}
  async close(){this.connections.clear();}
  async execute(account,operation,args){
    if(operation==='get_login_info')return {status:'ok',retcode:0,data:{user_id:account==='fixture'?'8001':'8002'}};
    if(operation==='get_friend_list'||operation==='get_group_list')return {status:'ok',retcode:0,data:[]};
    if(operation==='get_msg'){
      const send=this.sends[Number(args.message_id)-1];
      if(!this.confirmProgress||!send)return {status:'failed',retcode:100};
      return {status:'ok',retcode:0,data:{message_id:args.message_id,message_type:'private',
        target_id:send.args.user_id,user_id:'8001',message:send.args.message}};
    }
    assert.equal(operation,'send_msg');
    this.sends.push({account,args});
    if(args.user_id==='9002')throw new Error('network outcome unknown');
    return {status:'ok',retcode:0,data:{message_id:String(this.sends.length),
      ...(args.message[0]?.data?.text==='wire progress'?{accepted:true}:{})}};
  }
}

async function fixture(t,runtime,dataDir){
  const root=dataDir??await mkdtemp(path.join(tmpdir(),'suna-send-channels-')),host=new FixtureHost();
  const bookDir=path.join(root,'book');
  let router;
  const methods=['albumAccounts','canReply','replyLease','send','preflight','lookupDelivery'];
  const channels=Object.fromEntries(methods.map(name=>[name,(...args)=>router?.[name](...args)]));
  const book=createBookService({dataDir:bookDir,runtime,channels});
  router=await createChannelRouter({dataDir:root,book,host,log(){},changed(){}});
  t.after(async()=>{await book.close();await router.close();await rm(root,{recursive:true,force:true});});
  book.setSettings({toneEnabled:false});
  const accountId='fixture',characterId='aiko';
  await router.create({accountId,characterId,pluginId:'suna-napcat'});
  await router.connect(accountId);
  const qq=(remote,account=accountId)=>book.createConversation({title:'Private '+remote,channel:'onebot',
    participantIds:[characterId],channelTarget:{platform:'qq',accountId:account,kind:'private',
      targetId:'qq:private:'+remote,externalTargetId:remote}});
  const desktop=book.createConversation({title:'Local group',kind:'group',participantIds:[characterId],scheduler:{enabled:false}});
  const target=qq('9001'),uncertain=qq('9002'),unbound=qq('9003','another-account'),alias=qq('9004');
  return {root,book,host,desktop,target,uncertain,unbound,alias};
}

test('single conversation selector uses the same target restrictions as channel and preserves current routing',async t=>{
  let f;
  const runtime={run:async ({tools,conversation})=>{
    const inaccessible=await tools.send_message({conversationId:'missing-fixture-conversation',content:'no missing target',terminate:true});
    assert.deepEqual(inaccessible.error,{code:'CHANNEL_NOT_ACCESSIBLE',message:'目标会话不存在或当前不可发送。'});
    const denied=await tools.send_message({conversationId:f.unbound.id,content:'no unbound target',terminate:true});
    assert.equal(denied.error.code,'CHANNEL_NOT_ACCESSIBLE');
    const invalid=await tools.send_message({conversationId:23,content:'invalid selector',terminate:true});
    assert.equal(invalid.error.code,'INVALID_CHANNEL');
    const reference=await tools.send_message({conversationId:'welcome',replyToMessageId:'foreign',content:'no cross-quote',terminate:true});
    assert.equal(reference.error.code,'CHANNEL_REFERENCE_DENIED');
    const target=await tools.send_message({conversationId:'welcome',content:'local only',terminate:true});
    assert.equal(target.status,'completed');
    assert.equal(target.deliveries[0].channel,'welcome');
    const current=await tools.send_message({conversationId:conversation.id,content:'current only',terminate:true});
    assert.equal(current.status,'accepted');
  }};
  f=await fixture(t,runtime);
  const result=await f.book.ingestChannelEvent({conversationId:f.target.id,messageId:'single-target-fixture',text:'synthetic input',sender:{id:'9001'}});
  assert.equal(result.runs[0].status,'completed',result.runs[0].error);
  assert.equal(f.book.snapshot({conversationId:'welcome'}).messages.at(-1).text,'local only');
  assert.deepEqual(f.host.sends.map(item=>item.args.message),[[{type:'text',data:{text:'current only'}}]]);
});

test('current alias cannot clear an unknown explicit delivery and reuses its confirmed receipt',async t=>{
  let f;
  const runtime={run:async ({tools,conversation})=>{
    const progress={content:'wire progress',terminate:false};
    const explicit={...progress,channel:[conversation.id]};
    const alias={...progress,conversationId:conversation.id};
    assert.equal((await tools.send_message(explicit)).status,'unknown');
    f.host.confirmProgress=true;
    const pending=await tools.send_message(alias);
    assert.equal(pending.error?.code,'DELIVERY_UNCERTAIN');
    assert.match(pending.error?.message,/原 channel 数组/);
    assert.equal(pending.explicitDeliveryPending,true);
    assert.equal(pending.terminate,false);
    const confirmed=await tools.send_message(explicit);
    assert.equal(confirmed.status,'completed');
    assert.equal(confirmed.duplicate,true);
    const repeat=await tools.send_message(alias);
    assert.equal(repeat.duplicate,true);
    assert.deepEqual(repeat.deliveries,confirmed.deliveries);
    const final=await tools.send_message({conversationId:conversation.id,content:'final current reply',terminate:true});
    assert.equal(final.status,'accepted');
    assert.equal(final.duplicate,false);
  }};
  f=await fixture(t,runtime);
  const result=await f.book.ingestChannelEvent({conversationId:f.target.id,messageId:'replay-current-alias',text:'synthetic input',sender:{id:'9001'}});
  assert.equal(result.runs[0].status,'completed',result.runs[0].error);
  assert.deepEqual(f.host.sends.map(({args})=>args.message[0]?.data?.text),['wire progress','final current reply']);
});

test('explicit channels preflight atomically, preserve approved images and reconcile without resending',async t=>{
  let f,phase=0;
  const runtime={run:async request=>{
    assert.deepEqual(request.toolDefinitions.find(tool=>tool.name==='send_message').parameters.properties.channel,
      {type:'array',minItems:1,uniqueItems:true,items:{type:'string',minLength:1,maxLength:200}});
    const send=request.tools.send_message;
    const channel=[f.desktop.id,f.target.id];
    if(phase===2){
      const receipt=await send({content:'current only',terminate:true});
      assert.equal(receipt.status,'accepted');
      return {};
    }
    if(phase++===0){
      for(const [input,expected] of [
        [{channel:[]},'INVALID_CHANNEL'],
        [{conversationId:''},'INVALID_CHANNEL'],
        [{conversationId:'missing-fixture-conversation'},'CHANNEL_NOT_ACCESSIBLE'],
        [{conversationId:f.target.id,channel},'INVALID_CHANNEL'],
        [{channel:[f.target.id,f.target.id]},'INVALID_CHANNEL'],
        [{channel:[f.target.id,f.unbound.id]},'CHANNEL_NOT_ACCESSIBLE'],
        [{channel:[f.target.id,f.target.title]},'CHANNEL_NOT_ACCESSIBLE'],
        [{channel,replyToMessageId:'private-source-id'},'CHANNEL_REFERENCE_DENIED'],
        [{channel,mentionIds:['private-peer-id']},'CHANNEL_REFERENCE_DENIED'],
        [{channel,content:'<img src=".suna-source-private.png" alt="test"/>'},'CHANNEL_MEDIA_DENIED'],
        [{channel,content:'<img src="/private/a.png" alt="test"/>'},'MEDIA_PATH_INVALID'],
      ]){
        const receipt=await send({content:'no side effects',...input});
        assert.equal(receipt.error_code,expected,JSON.stringify(receipt));
        assert.equal(f.host.sends.length,0);
      }
      await mkdir(path.join(request.workspace,'generated'),{recursive:true});
      await writeFile(path.join(request.workspace,'generated','output.png'),png);
      const args={channel,content:'<dialog>explicit</dialog><img src="generated/output.png" alt="generated"/>',idempotencyKey:'first',terminate:true};
      const receipt=await send(args);
      assert.equal(receipt.status,'completed',JSON.stringify(receipt));
      assert.deepEqual(receipt.deliveries.map(x=>x.channel),channel);
      assert(receipt.deliveries.every(x=>x.status==='completed'&&x.published_message_ids.length===2));
      const duplicate=await send({...args,channel:[...channel].reverse(),idempotencyKey:'different'});
      assert.equal(duplicate.duplicate,true);
      assert.deepEqual(duplicate.deliveries,receipt.deliveries);
      assert.equal((await send({...args,content:'changed'})).error_code,'IDEMPOTENCY_CONFLICT');
      await assert.rejects(()=>send({content:args.content,idempotencyKey:'first',terminate:true}),{code:'IDEMPOTENCY_CONFLICT'});
      assert.equal(f.host.sends.length,2);
      assert.equal(f.host.sends[0].account,'fixture');
      assert.deepEqual(f.host.sends.map(row=>row.args.message.map(s=>s.type)),[['text'],['image']]);
      return {};
    }
    const args={channel:[f.target.id,f.uncertain.id],content:'partial test',terminate:true};
    const receipt=await send(args);
    assert.equal(receipt.status,'unknown',JSON.stringify(receipt));
    assert.deepEqual(receipt.deliveries.map(x=>x.status),['completed','unknown']);
    const count=f.host.sends.length;
    assert.equal((await send(args)).duplicate,true);
    const retry=await send({...args,channel:[f.target.id]});
    assert.equal(retry.error_code,'DELIVERY_UNCERTAIN');
    await assert.rejects(()=>send({content:'implicit resend'}),{code:'DELIVERY_UNCERTAIN'});
    assert.equal(f.host.sends.length,count);
    return {};
  }};
  f=await fixture(t,runtime);
  const first=await f.book.sendMessage({conversationId:'welcome',text:'source-only message'}); assert.equal(first.runs[0].status,'completed',first.runs[0].error);
  assert.equal(f.book.snapshot({conversationId:'welcome'}).messages.filter(message=>message.role==='assistant').length,0);
  assert.equal(f.book.snapshot({conversationId:f.desktop.id}).messages.length,2);
  await f.book.sendMessage({conversationId:'welcome',text:'second source'});
  assert.equal(f.host.sends.length,4);
  await f.book.sendMessage({conversationId:'welcome',text:'omitted selector'});
  assert.equal(f.book.snapshot({conversationId:'welcome'}).messages.at(-1).text,'current only');
  assert.equal(f.host.sends.length,4);
});

test('isolated DSH model wire forwards channel array and Book routes it to local and simulated QQ',
  {skip:process.env.SUNA_SEND_CHANNELS_DSH!=='1'},async t=>{
    const root=await mkdtemp(path.join(tmpdir(),'suna-send-channels-dsh-'));
    const runtime=createDshRuntime({projectRoot:path.resolve(import.meta.dirname,'..'),dataDir:root});
    let f,wireCalls=0,singleCalls=0,single=false;
    const server=http.createServer(async(req,res)=>{
      try{
        const chunks=[];for await(const chunk of req)chunks.push(chunk);
        const {tools,model,messages}=JSON.parse(Buffer.concat(chunks));
        const send=tools?.find(tool=>tool.function?.name==='send_message');
        let call={content:'Fixture'};
        if(send){
          assert.equal(send.function.parameters.properties.channel.type,'array');
          const lastTool=messages.findLast(message=>message.role==='tool');
          const output=JSON.stringify(lastTool?.content??'').replaceAll('\\','');
          if(single){
            assert.equal(send.function.parameters.properties.conversationId.type,'string');
            if(singleCalls===1)assert.match(output,/"code":"CHANNEL_NOT_ACCESSIBLE"/);
            if(singleCalls===2){
              assert.match(output,/"status":"unknown"/);
              assert.match(output,/"explicitDeliveryPending":true/);
              f.host.confirmProgress=true;
            }
            if(singleCalls===3){
              assert.match(output,/"status":"completed"/);
              assert.match(output,/"duplicate":true/);
              assert.equal(f.host.sends.length,3);
            }
            const progress=singleCalls===1||singleCalls===2;
            const conversationId=singleCalls===0?f.unbound.id:progress?f.alias.id:'welcome';
            call={tool_calls:[{index:0,id:'call_single_fixture_'+(++singleCalls),type:'function',function:{
              name:'send_message',arguments:JSON.stringify({conversationId,content:progress?'wire progress':'DSH local private fixture',terminate:!progress})}}]};
          }else{
          if(wireCalls===1){
            assert.match(output,/"status":"unknown"/);
            assert.match(output,/"explicitDeliveryPending":true/);
            assert.equal(f.host.sends.length,1);
            f.host.confirmProgress=true;
          }
          if(wireCalls===2){
            assert.match(output,/"status":"completed"/);
            assert.match(output,/"duplicate":true/);
            assert.match(output,/"terminate":false/);
            assert.equal(f.host.sends.length,1);
          }
          const progress=wireCalls<2;
          call={tool_calls:[{index:0,id:'call_channel_fixture_'+(++wireCalls),type:'function',function:{
            name:'send_message',arguments:JSON.stringify({channel:[f.desktop.id,f.target.id],
              content:progress?'wire progress':'wire fixture',terminate:!progress})}}]};
          }
        }
        res.writeHead(200,{'content-type':'text/event-stream'});
        const frame=(delta,reason)=>res.write('data: '+JSON.stringify({id:'fixture',object:'chat.completion.chunk',
          model,created:1,choices:[{index:0,delta,finish_reason:reason}]})+'\n\n');
        frame({role:'assistant',...call},null);frame({},send?'tool_calls':'stop');res.end('data: [DONE]\n\n');
      }catch(error){res.writeHead(500);res.end(String(error));}
    });
    await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
    t.after(async()=>{await runtime.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
    await runtime.setModelConfig({provider:'fixture',model:'fixture',baseURL:'http://127.0.0.1:'+server.address().port+'/v1',apiKey:'test-only'});
    f=await fixture(t,runtime,root);
    const result=await f.book.sendMessage({conversationId:'welcome',text:'send to the fixture channels'});
    assert.equal(result.runs[0].status,'completed',result.runs[0].error);
    assert.equal(wireCalls,3);
    assert.deepEqual(f.host.sends.map(row=>row.args.message),['wire progress','wire fixture'].map(text=>[{type:'text',data:{text}}]));
    assert.equal(f.book.snapshot({conversationId:f.desktop.id}).messages.at(-1).text,'wire fixture');
    f.host.confirmProgress=false;
    single=true;
    const incoming=await f.book.ingestChannelEvent({conversationId:f.target.id,messageId:'dsh-single-target',text:'synthetic Channel input',sender:{id:'9001'}});
    assert.equal(incoming.runs[0].status,'completed',incoming.runs[0].error);
    assert.equal(singleCalls,4);
    assert.equal(f.host.sends.length,3);
    assert.equal(f.book.snapshot({conversationId:'welcome'}).messages.at(-1).text,'DSH local private fixture');
  });
