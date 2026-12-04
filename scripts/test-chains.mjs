import {readdir, readFile, mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';

// Incremental feedback only. Release acceptance still requires the original full
// suite plus SDK/plugin and explicitly authorized real-account acceptance.
const definitions=[
 {id:'boundary',gate:['permission-boundary','runtime-native-permissions','client-credentials'],match:/permission|credential|security/},
 {id:'group',gate:['group-decision-window','group-decision-projection','group-decision-all-errors'],match:/group|wake|moderator/},
 {id:'client',gate:['worker-client-request'],match:/worker|tone|provider|model|image|selfie/},
 {id:'channel',gate:['channel-group-input','channels-webui'],match:/channel|napcat|onebot/},
 {id:'remaining',gate:['product-version'],match:/.*/},
];
export async function createPlan(root,{changed=[],full=false}={}){
 const files=(await readdir(path.join(root,'tests'))).filter(f=>f.endsWith('.test.mjs')).sort().map(f=>'tests/'+f);
 const chains=definitions.map(d=>({...d,files:[]}));
 for(const file of files){const name=path.basename(file,'.test.mjs');(chains.find(d=>d.gate.includes(name))??chains.find(d=>d.match.test(path.basename(file)))).files.push(file);}
 // Initial reviewed routing supports only these isolated group helpers. Shared
 // hosts, new files, configuration, deletions and unknown paths expand to all.
 const leaves=new Set(['src/core/group-decision-window.mjs','src/core/group-decision-projection.mjs','src/core/group-wake-words.mjs']);
 const groupOnly=!full&&changed.length>0&&changed.every(f=>leaves.has(f));
 // Trace literal imports and file reads recursively; this augments the reviewed
 // leaf rule, never authorizes exclusion for arbitrary/dynamic source changes.
 const cache=new Map();
 async function depends(file,seen=new Set()){
  if(changed.includes(file))return true;
  if(seen.has(file))return false;seen.add(file);
  let refs=cache.get(file);
  if(!refs){let source;try{source=await readFile(path.join(root,file),'utf8');}catch{return false;}
   refs=[...source.matchAll(/['"`](\.{1,2}\/[^'"`$]+)['"`]/g)].map(m=>path.posix.normalize(path.posix.join(path.posix.dirname(file),m[1])));cache.set(file,refs);
  }
  for(const ref of refs)if(await depends(ref,seen))return true;
  return false;
 }
 const affected=[];
 if(groupOnly)for(const file of files)if(await depends(file))affected.push(file);
 const ids=new Set(['boundary','group']);
 for(const chain of chains)if(chain.files.some(f=>affected.includes(f)))ids.add(chain.id);
 const selected=groupOnly?chains.filter(c=>ids.has(c.id)):chains;
 return {schemaVersion:1,scope:groupOnly?'reviewed-leaf-and-import-consumers':'all-chains',mode:full?'full':'gate',changed,affected,defaultFiles:files.length,chains:selected.map(c=>({id:c.id,gate:c.gate.map(f=>'tests/'+f+'.test.mjs'),diagnostic:[...new Set([...c.files,...(groupOnly&&c.id==='group'?affected:[])])]}))};
}
export function timeoutOptions({timeoutMs,gateTimeoutMs,regressionTimeoutMs}={}){
 const limits={gateTimeoutMs:gateTimeoutMs??timeoutMs??60000,regressionTimeoutMs:regressionTimeoutMs??timeoutMs??600000};
 for(const [name,value] of Object.entries(limits))if(!Number.isSafeInteger(value)||value<1||value>2147482647)throw new TypeError(name+' must be an integer from 1 through 2147482647');
 return limits;
}
export async function runPlan(plan,{root,node=process.execPath,output,...options}={}){
 const limits=timeoutOptions(options);
 const report={...plan,node,version:process.version,platform:process.platform,arch:process.arch,limits,steps:[],exitCode:0};
 async function run(chain,phase,files){
  if(!files.length)return 0;
  const started=performance.now(),timeoutMs=phase==='gate'?limits.gateTimeoutMs:limits.regressionTimeoutMs;let log='';
  const result=await new Promise(resolve=>{
   const env={...process.env};delete env.NODE_TEST_CONTEXT;
   const grouped=process.platform!=='win32';
   const child=spawn(node,['--test','--test-concurrency=1',...files],{cwd:root,env,detached:grouped,stdio:['ignore','pipe','pipe']});
   const kill=signal=>{try{if(grouped&&child.pid)process.kill(-child.pid,signal);else child.kill(signal);}catch(error){if(error.code!=='ESRCH')throw error;}};
   child.stdout.on('data',b=>{log+=b;});child.stderr.on('data',b=>{log+=b;});
   let timedOut=false,spawnError;const timer=setTimeout(()=>{timedOut=true;kill('SIGTERM');},timeoutMs);
   const hard=setTimeout(()=>kill('SIGKILL'),timeoutMs+1000);
   child.on('error',error=>{spawnError=error.code??'SPAWN_FAILED';log+=error.message;});
   child.on('close',(code,signal)=>{clearTimeout(timer);clearTimeout(hard);resolve({rawExitCode:code,signal,timedOut,exitCode:timedOut?124:code??1,outcome:timedOut?'timeout':spawnError?'spawn-error':code===0?'passed':'test-failure',...(spawnError?{spawnError}:{})});});
  });
  const step={chain,phase,files,timeoutMs,...result,durationMs:Math.round(performance.now()-started)};report.steps.push(step);
  if(output)await writeFile(path.join(output,`${report.steps.length}-${chain}-${phase}.log`),log);
  console.log(JSON.stringify(step));return result.exitCode;
 }
 if(output)await mkdir(output,{recursive:true});
 for(const chain of plan.chains){
  const failure=await run(chain.id,'gate',chain.gate);
  if(failure){report.exitCode=failure;await run(chain.id,'diagnostic',chain.diagnostic.filter(f=>!chain.gate.includes(f)));break;}
  if(plan.mode==='full'){
   const failure=await run(chain.id,'full',chain.diagnostic.filter(f=>!chain.gate.includes(f)));
   if(failure){report.exitCode=failure;break;}
  }
 }
 report.durationMs=report.steps.reduce((n,s)=>n+s.durationMs,0);
 if(output)await writeFile(path.join(output,'report.json'),JSON.stringify(report,null,2)+'\n');
 return report;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
 const root=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
 const args=process.argv.slice(2),changed=[];let full=false,output,dry=false;const limits={};
 for(let i=0;i<args.length;i++){
  if(args[i]==='--full')full=true;
  else if(['--gate-timeout-ms','--regression-timeout-ms'].includes(args[i])&&args[i+1]){const key=args[i]==='--gate-timeout-ms'?'gateTimeoutMs':'regressionTimeoutMs';const value=args[++i];if(!/^[0-9]+$/.test(value))throw new TypeError('Invalid timeout: '+value);limits[key]=Number(value);}
  else if(args[i]==='--plan')dry=true;
  else if(args[i]==='--output'&&args[i+1])output=path.resolve(args[++i]);
  else if(args[i]==='--changed'&&args[i+1])changed.push(args[++i]);
  else throw new Error('Unknown or incomplete argument: '+args[i]);
 }
 timeoutOptions(limits);
 const plan=await createPlan(root,{changed,full});
 if(dry)console.log(JSON.stringify(plan,null,2));else process.exitCode=(await runPlan(plan,{root,output,...limits})).exitCode;
}
