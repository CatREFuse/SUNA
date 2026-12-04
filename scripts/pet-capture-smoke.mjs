// Native source-app QA only. The local model fixture receives file references,
// never screenshot bytes. No normal user profile or existing app is modified.
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),require=createRequire(import.meta.url),electron=require('electron');
const cases=[{name:'live2d',file:'Haru-test.zip'},{name:'vrm',file:'VRM1_Constraint_Twist_Sample.vrm'},{name:'frames',file:'sprite-test.png',columns:2,rows:1,fps:4}].filter(item=>process.argv.length<3||process.argv.slice(2).includes(item.name));
const requests=[],receipts=[],checks=[];let active;
const fixture=http.createServer(async(req,res)=>{
  try{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);const body=JSON.parse(Buffer.concat(chunks).toString());requests.push(body);
    res.writeHead(200,{'content-type':'text/event-stream'});const frame=(delta,finish_reason=null)=>res.write(`data: ${JSON.stringify({id:'pet-fixture-'+requests.length,object:'chat.completion.chunk',created:1,model:'native-capture',choices:[{index:0,delta,finish_reason}]})}\n\n`);
    if(!body.tools?.length){frame({role:'assistant',content:'Local role capture'});frame({},'stop');}
    else{
      let name='get_selfie',args={};
      if(body.messages.at(-1)?.role==='tool'){
        let value=body.messages.at(-1).content;if(Array.isArray(value))value=value.map(block=>block.text||'').join('');value=JSON.parse(value);
        assert.match(value.src,/^selfie\/[a-f0-9]{64}\.png$/);assert.equal(value.model_image_input,false);assert.equal(value.data,undefined);assert.equal(value.source.assetType,active.name==='frames'?'frames':active.name);receipts.push({case:active.name,src:value.src,sha256:value.sha256,source:value.source});
        name='send_message';args={content:`<img src="${value.src}" alt="当前角色的真实画布截图"/>`};
      }
      frame({role:'assistant',tool_calls:[{index:0,id:'capture-'+requests.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]});frame({},'tool_calls');
    }
    res.end('data: [DONE]\n\n');
  }catch(error){console.error('Fixture:',error.message);if(!res.headersSent)res.writeHead(500,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:error.message}}));}
});
await new Promise(resolve=>fixture.listen(0,'127.0.0.1',resolve));
try{
  await mkdir(path.join(root,'artifacts'),{recursive:true});
  for(const item of cases){
    active=item;const reportPath=path.join(root,'artifacts',`native-selfie-${item.name}.json`),env={...process.env,SAND_DATA_DIR:path.join(root,'.qa',`native-selfie-${item.name}-${Date.now()}`),SAND_PORT:'0',SAND_SMOKE_REPORT:reportPath,SAND_SMOKE_PET:path.join(root,'artifacts/pet-fixtures',item.file),SAND_SMOKE_MODEL_URL:`http://127.0.0.1:${fixture.address().port}/v1`,SAND_SMOKE_CAPTURE_ONLY:'1',SAND_SMOKE_PET_COLUMNS:String(item.columns||1),SAND_SMOKE_PET_ROWS:String(item.rows||1),SAND_SMOKE_PET_FPS:String(item.fps||8)};
    for(const key of ['ELECTRON_RUN_AS_NODE','SAND_API_URL','SAND_RENDERER_URL','SAND_SMOKE_SETTINGS_ONLY'])delete env[key];
    await new Promise((resolve,reject)=>{const child=spawn(electron,['.'],{cwd:root,env,stdio:['ignore','pipe','pipe']});let tail='';for(const stream of [child.stdout,child.stderr])stream.on('data',part=>tail=(tail+part.toString()).slice(-3000));const timer=setTimeout(()=>{child.kill('SIGTERM');reject(Error('Native capture timed out: '+item.name));},100000);child.once('error',error=>{clearTimeout(timer);reject(error)});child.once('exit',code=>{clearTimeout(timer);code===0?resolve():reject(Error(`Native ${item.name} failed (${code}): ${tail}`))});});
    const report=JSON.parse(await readFile(reportPath,'utf8'));assert.equal(report.failed,undefined,report.error);assert.equal(report.messageCount,0);assert.equal(report.selfies.length,2);assert(report.selfies.every(image=>image.status==='delivered'&&image.taskStatus==='completed'&&image.coloredPixels>=100));if(item.name==='frames'){assert(new Set(report.pet.frameSamples.map(sample=>sample.frame)).size>=2);assert(new Set(report.pet.frameSamples.map(sample=>sample.sha256)).size>=2);}
    checks.push({name:item.name,passed:true,visibleAndHiddenCapture:true,frameSequence:item.name==='frames'?report.pet.frameSamples.map(sample=>sample.frame):undefined,report:path.relative(root,reportPath)});console.log('PASS native '+item.name+' canvas → get_selfie → workbench → send_message → media');
  }
  assert(!JSON.stringify(requests).includes('iVBORw0KGgo'),'Screenshot PNG bytes reached model fixture');
  await writeFile(path.join(root,'artifacts/native-selfie-smoke.json'),JSON.stringify({createdAt:new Date().toISOString(),packaged:false,checks,receipts,modelRequests:requests.length,screenshotBytesSentToModel:false,scope:'Only current character PetRenderer canvas; no desktop or other-window capture. Local model fixture; isolated QA profiles.'},null,2));
}finally{fixture.closeAllConnections();await new Promise(resolve=>fixture.close(resolve));}
