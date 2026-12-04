import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';
import electron from 'electron';
import {createBookServer} from '../src/server.mjs';
const fixtureRuntime=()=>({health:async()=>({ok:true,status:'running'}),stop:async()=>{},run:async({tools,messages,onEvent})=>{onEvent?.({type:'input-admitted'});if(messages.filter(m=>m.role==='user').at(-1)?.text==='form')await tools.request_credentials({title:'连接服务',fields:[{key:'token',label:'访问令牌',type:'password'}]});await tools.send_message({text:'已收到'});}});
export async function runNativeCredentialSmoke({runtime=fixtureRuntime(),output,afterSubmitted=async()=>{}}){
 const dataDir=await fs.mkdtemp('/tmp/suna-credential-native-');let server;
 try{
  server=await createBookServer({dataDir,projectRoot:process.cwd(),port:0,runtime});server.book.setSettings({toneEnabled:false});const receipt=await server.book.sendMessage({conversationId:'welcome',text:'form'});if(receipt.runs.some(r=>r.status==='failed'))throw Error('Initial role run failed');
  const form=server.book.snapshot().messages.find(m=>m.interaction).interaction,interaction=server.book.getInteraction({conversationId:'welcome',id:form.id});
  const config=path.join(dataDir,'native-config.json');output=path.resolve(output);await fs.writeFile(config,JSON.stringify({url:server.url,nativeHeaders:server.nativeHeaders,userData:path.join(dataDir,'electron'),interaction,output}),{mode:0o600});
  const child=spawn(electron,['scripts/credential-native-smoke-electron.cjs',config],{stdio:['ignore','ignore','pipe'],env:{...process.env,ELECTRON_RUN_AS_NODE:''}});let errors='';child.stderr.on('data',b=>errors+=b);const timer=setTimeout(()=>child.kill('SIGTERM'),25000),code=await new Promise(resolve=>child.on('exit',resolve));clearTimeout(timer);await fs.writeFile(output+'.stderr.log',errors);if(code!==0)throw Error('Native fixture failed: '+errors.slice(-700));
  const report=JSON.parse(await fs.readFile(output));if(report.status!=='passed')throw Error('Native fixture did not pass');const raw=JSON.stringify(server.book.snapshot());if(raw.includes('native-fixture-value-only')||raw.includes('browser-fixture-denied'))throw Error('Credential value leaked to snapshot');report.snapshotHasValues=false;
  report.downstream=await afterSubmitted(server);await fs.writeFile(output,JSON.stringify(report,null,2)+'\n');return report;
 }finally{await server?.close();await fs.rm(dataDir,{recursive:true,force:true});}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){const report=await runNativeCredentialSmoke({output:process.argv[2]});console.log(JSON.stringify({status:report.status,csrfOnlyStatus:report.csrfOnlyStatus,credentialMutations:report.credentialMutations}));}
