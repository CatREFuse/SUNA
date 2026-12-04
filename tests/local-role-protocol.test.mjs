import test from 'node:test';
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {createInterface} from 'node:readline';
import {createLocalRoleMcpBinding} from '../src/mcp/local-role-client.mjs';
const waitFor=async fn=>{const end=Date.now()+2000;while(!fn()){if(Date.now()>end)throw Error('MCP test timeout');await new Promise(r=>setTimeout(r,5));}};
test('real stdio enforces lifecycle, recovers from malformed/oversize frames, and only exposes bound tools',async t=>{
 const child=fork(new URL('../src/mcp/local-role-server.mjs',import.meta.url),[],{silent:true,execArgv:[],env:{PATH:process.env.PATH,ELECTRON_RUN_AS_NODE:'1'}});const exited=new Promise(r=>child.on('exit',r));t.after(async()=>{child.kill();await exited;});
 let ready=false,hostCalls=0;const messages=[];child.on('message',m=>{if(m.kind==='ready')ready=true;if(m.kind==='call'){hostCalls++;child.send({kind:'result',id:m.id,result:{content:[{type:'text',text:'ok'}]}});}});createInterface({input:child.stdout}).on('line',line=>messages.push(JSON.parse(line)));
 child.send({kind:'bind',tools:[{name:'only_bound',inputSchema:{type:'object',properties:{},additionalProperties:false}}]});await waitFor(()=>ready);
 const send=(id,method,params)=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
 send(1,'tools/call',{name:'only_bound'});await waitFor(()=>messages.some(m=>m.id===1));assert.equal(messages.find(m=>m.id===1).error.code,-32002);assert.equal(hostCalls,0);
 child.stdin.write('{broken\n');await waitFor(()=>messages.some(m=>m.error?.code===-32700));
 child.stdin.write('x'.repeat(600000));await waitFor(()=>messages.some(m=>m.error?.code===-32600));child.stdin.write('\n');
 send(2,'initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'fixture',version:'1'}});await waitFor(()=>messages.some(m=>m.id===2));assert.equal(messages.find(m=>m.id===2).result.protocolVersion,'2025-11-25');
 send(3,'tools/list',{});await waitFor(()=>messages.some(m=>m.id===3));assert.equal(messages.find(m=>m.id===3).error.code,-32002);
 child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');send(4,'tools/call',{name:'not_bound'});await waitFor(()=>messages.some(m=>m.id===4));assert.equal(messages.find(m=>m.id===4).error.code,-32602);assert.equal(hostCalls,0);
 send(5,'tools/list',{});await waitFor(()=>messages.some(m=>m.id===5));assert.deepEqual(messages.find(m=>m.id===5).result.tools.map(t=>t.name),['only_bound']);
 send(6,'tools/call',{name:'only_bound'});await waitFor(()=>messages.some(m=>m.id===6));assert.equal(hostCalls,1);assert.equal(messages.find(m=>m.id===6).result.content[0].text,'ok');
 send(8,'tools/call',{name:'only_bound',arguments:null});await waitFor(()=>messages.some(m=>m.id===8));assert.equal(messages.find(m=>m.id===8).error.code,-32602);assert.equal(hostCalls,1);
 send(7,'initialize',{protocolVersion:'2025-11-25'});await waitFor(()=>messages.some(m=>m.id===7));assert.equal(messages.find(m=>m.id===7).error.code,-32600);
});
test('real MCP unexpected child exit and stalled call timeout revoke capability and reject pending calls',async()=>{
 for(const mode of ['exit','timeout']){
  let child,release,entered,revoked=0;const hold=new Promise(r=>release=r),ready=new Promise(r=>entered=r);
  const port={definitions:[{name:'only',inputSchema:{type:'object'}}],execute:async()=>{entered();await hold;return {ok:true};},dispose:()=>revoked++};
  const binding=await createLocalRoleMcpBinding({port,timeoutMs:mode==='timeout'?150:1000,forkServer:(...args)=>(child=fork(...args))});
  const pending=binding.handlers.only({});await ready;if(mode==='exit')child.kill('SIGKILL');await assert.rejects(pending,{code:mode==='exit'?'LOCAL_ROLE_MCP_CLOSED':'LOCAL_ROLE_MCP_TIMEOUT'});release();await binding.dispose();assert(revoked>0);assert.equal(child.exitCode!==null||child.signalCode!==null,true);
 }
});
test('synchronous MCP subprocess startup failure disposes the Host capability',async()=>{
 let disposed=0;await assert.rejects(createLocalRoleMcpBinding({port:{definitions:[],execute:async()=>({}),dispose:()=>disposed++},forkServer:()=>{throw Error('spawn failure');}}),{code:'LOCAL_ROLE_MCP_FAILED'});assert.equal(disposed,1);
});
test('A2A MCP preserves explicit per-call termination; ordinary role tools remain nonterminal',async()=>{
 for(const preserveTermination of [false,true]){const binding=await createLocalRoleMcpBinding({preserveTermination,port:{definitions:[{name:'send_message',inputSchema:{type:'object'}}],execute:async()=>({ok:true,terminate:true}),dispose:()=>{}}});try{assert.equal((await binding.handlers.send_message({})).terminate,preserveTermination);}finally{await binding.dispose();}}
});
