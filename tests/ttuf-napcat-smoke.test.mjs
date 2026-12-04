import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {randomUUID} from 'node:crypto';
import {runTtufNapcatSmoke} from '../scripts/ttuf-napcat-live-smoke.mjs';

test('one-shot smoke traverses real HTTP, TTUF child, Core outbox and adapter and refuses a second attempt',async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'ttuf-napcat-smoke-test-'));let sends=0,content;
  const server=http.createServer(async(req,res)=>{const chunks=[];for await(const chunk of req)chunks.push(chunk);const body=JSON.parse(Buffer.concat(chunks));let data;
    if(req.url==='/api/auth/login')data={Credential:'fixture-session'};
    else if(req.url==='/api/QQLogin/CheckLoginStatus')data={isLogin:true};
    else if(req.url==='/api/QQLogin/GetQQLoginInfo')data={online:true,uin:'1001'};
    else if(req.url==='/api/Debug/call'){
      if(body.action==='get_login_info')data={status:'ok',retcode:0,data:{user_id:'1001',nickname:'fixture'}};
      else if(body.action==='send_msg'){sends++;assert.equal(body.params.user_id,'2002');content=body.params.message[0].data.text;data={status:'ok',retcode:0,data:{message_id:'18446744073709551615'}};}
      else if(body.action==='get_msg')data={status:'ok',retcode:0,data:{message_id:'18446744073709551615',user_id:'2002',sender:{user_id:'1001'},message_type:'private',raw_message:content}};
    }
    if(!data){res.writeHead(404);res.end('{}');return}res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({code:0,data}));
  });await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await new Promise(resolve=>{server.closeAllConnections();server.close(resolve)});await fs.rm(directory,{recursive:true,force:true})});
  const webuiConfig=path.join(directory,'webui.json');await fs.writeFile(webuiConfig,JSON.stringify({token:'fixture-private-key'}));await fs.writeFile(path.join(directory,'onebot11_1001.json'),JSON.stringify({network:{websocketClients:[{enable:true,url:'ws://127.0.0.1:1'}]}}));
  const args={webuiUrl:`http://127.0.0.1:${server.address().port}`,webuiConfig,selfId:'1001',targetId:'2002',characterName:'Fixture only',deliveryId:randomUUID(),content:'【沙之书 TTUF 测试】本地模拟链路。',reportFile:path.join(directory,'report.json'),fixture:true};
  const report=await runTtufNapcatSmoke(args);
  assert.equal(report.error,undefined);assert.equal(report.chainVerified,true);assert.equal(report.outcome,'accepted');assert.equal(report.externalSendAttempts,1);assert.equal(sends,1);assert.equal(report.modelCalls,0);assert.equal(report.platformReceipt.messageId,'18446744073709551615');assert.equal(report.persistedMessages[0].externalId,'18446744073709551615');assert.equal(report.readback.content,args.content);assert.equal(report.sourceConfigModified,false);assert.equal(report.existingTransportModified,false);assert.equal(report.temporaryDataRemoved,true);
  assert.equal(JSON.stringify(report).includes('fixture-private-key'),false);assert.equal(JSON.stringify(report).includes('fixture-session'),false);
  await assert.rejects(runTtufNapcatSmoke(args),/PRIOR_SEND_ATTEMPT_DO_NOT_REPEAT/);assert.equal(sends,1);
});
