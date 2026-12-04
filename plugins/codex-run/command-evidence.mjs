import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import path from 'node:path';

function commandArgs(command){
  if(typeof command!=='string')return [];
  let shell=command.trim();
  const wrapped=/^(?:\S+\/)?(?:zsh|bash|sh)\s+-[al]*c\s+(['"])([\s\S]*)\1$/u.exec(shell);
  if(wrapped)shell=wrapped[2];
  if(/[;&|\n`]/u.test(shell)||/\$\(/u.test(shell))return [];
  return shell.split(/\s+/u);
}
function npmScript(command){
  const [entry,...args]=commandArgs(command);
  if(!entry||!['npm','pnpm','yarn'].includes(path.basename(entry)))return;
  return args[0]==='run'||args[0]==='run-script'?args[1]:args[0];
}
function phaseOf(command){
  const [entry,...args]=commandArgs(command);
  if(!entry)return 'command';
  const tool=path.basename(entry);
  if(args[0]==='--version'||tool==='ssh'&&args[0]==='-V')return 'probe';
  if(tool==='git')return 'repository';
  if(tool==='npm'||tool==='pnpm'||tool==='yarn'){
    const operation=args[0]==='run'||args[0]==='run-script'?args[1]:args[0];
    if(/^test(?:[:_-].+)?$/u.test(operation??''))return 'test';
    if(/^build(?:[:_-].+)?$/u.test(operation??''))return 'build';
  }
  if(['vitest','jest','pytest','tap'].includes(tool)||tool==='node'&&args[0]==='--test')return 'test';
  return 'command';
}

function failureOf(exitCode,output){
  if(typeof output==='string'){
    if(/permission denied|operation not permitted/iu.test(output))return 'permission-denied';
    if(exitCode===127&&/command not found|not recognized as .* command/iu.test(output))return 'command-not-found';
    if(/not a git repository/iu.test(output))return 'git-repository-unavailable';
  }
  return 'nonzero-exit';
}
const identity=info=>[info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs].join(':');
const invalid=()=>Object.assign(new Error('The verification file must be inside the approved project.'),{code:'TASK_ARGUMENTS_INVALID'});

function tally(output){
  if(typeof output!=='string')return {};
  const lines=output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu,'').split(/\r?\n/u);
  const vitest=[],node=[];
  let nodeReport;
  for(const line of lines){
    const v=/^\s*Tests\s+(.*?)\s*\((\d+)\)\s*$/u.exec(line);
    if(v){
      let passed=0,failed=0,skipped=0;
      for(const [,count,kind] of v[1].matchAll(/(\d+) (passed|failed|skipped|todo)/gu)){
        if(kind==='passed')passed+=Number(count);
        else if(kind==='failed')failed+=Number(count);
        else skipped+=Number(count);
      }
      if(passed+failed+skipped===Number(v[2]))vitest.push({passed,failed,skipped});
    }
    const n=/^\s*(?:#|ℹ)\s+(tests|pass|fail|cancelled|skipped|todo)\s+(\d+)\s*$/u.exec(line);
    if(!n)continue;
    if(n[1]==='tests'){
      if(nodeReport)node.push(nodeReport);
      nodeReport={};
    }
    if(nodeReport)nodeReport[n[1]]=Number(n[2]);
  }
  if(nodeReport)node.push(nodeReport);
  const validNode=node.flatMap(({tests,pass,fail,cancelled=0,skipped=0,todo=0})=>{
    const notPassed=cancelled+skipped+todo;
    return Number.isSafeInteger(pass)&&Number.isSafeInteger(fail)&&tests===pass+fail+notPassed?
      [{passed:pass,failed:fail,skipped:notPassed}]:[];
  });
  return {vitest,node:validNode};
}
function writesReport(command,relative){
  const args=commandArgs(command);
  const unquote=value=>value?.replace(/^(['"])(.*)\1$/u,'$2');
  return args.some((value,index)=>value==='--outputFile'&&unquote(args[index+1])===relative||
    value.startsWith('--outputFile=')&&unquote(value.slice('--outputFile='.length))===relative);
}
function expectedSuites(scripts,command){
  const name=npmScript(command);
  const script=name&&scripts?.[name];
  if(typeof script!=='string'||scripts['pre'+name]||scripts['post'+name])return;
  const stages=script.split('&&').map(part=>{
    const [entry,...args]=commandArgs(part);
    if(entry&&path.basename(entry)==='vitest')return 'vitest';
    if(entry&&path.basename(entry)==='node'&&args[0]==='--test')return 'node';
  });
  if(stages.length&&stages.every(Boolean))return stages;
}
function attachSummary(scripts,step){
  const expected=expectedSuites(scripts,step.command);
  if(!expected||!step.summaries||step.exitCode===undefined)return;
  const families=['vitest','node'];
  const complete=families.every(kind=>step.summaries[kind]?.length===expected.filter(x=>x===kind).length);
  const observed=families.flatMap(kind=>(step.summaries[kind]??[]).map(counts=>({format:kind,...counts})));
  if(!observed.length&&expected.length===1)return;
  step.testCoverage={status:complete?'complete':'partial',expected,observed};
  if(complete)step.tests=observed.reduce((total,row)=>({
    passed:total.passed+row.passed,failed:total.failed+row.failed,skipped:total.skipped+row.skipped,
  }),{passed:0,failed:0,skipped:0});
  else if(!step.errorCode)step.errorCode='test-counts-partial';
}

export async function prepareVerification(project,selectors,check){
  const paths={};
  const packageFile=path.join(project,'package.json');
  const metadata=await open(packageFile,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK).catch(()=>undefined);
  let scripts,packageIdentity;
  if(metadata)try{
    const stat=await metadata.stat({bigint:true});
    if(stat.isFile()&&stat.nlink===1n&&stat.size<=1_048_576n){
      scripts=JSON.parse(await metadata.readFile('utf8'))?.scripts;
      packageIdentity=identity(stat);
    }
  }catch{/* A non-Node project has no package-script evidence. */}finally{await metadata.close();}
  for(const key of ['testReport','buildArtifact']){
    if(selectors?.[key]===undefined)continue;
    const relative=selectors[key];
    if(typeof relative!=='string'||!relative||relative.length>2048||path.isAbsolute(relative)||
      relative.split('/').some(component=>!component||component==='.'||component==='..'||/^(?:\.git|\.ssh|\.aws|\.codex|\.dsh|\.data|\.suna(?:-dev)?|credentials?|secrets?|auth\.json|\.npmrc|\.env(?:\..*)?|.*\.(?:pem|key|p12))$/iu.test(component))||
      /[\0-\x1f\x7f]/u.test(relative))throw invalid();
    const filename=path.join(project,relative);
    // Safe bounds: only expected regular project files are opened, and every
    // existing ancestor must already be canonical.
    async function assertPath(){
      let current=path.dirname(filename);
      while(current!==project){
        const existing=await lstat(current).catch(error=>{if(error.code==='ENOENT')return;throw error;});
        if(existing&&(!existing.isDirectory()||await realpath(current)!==current))throw invalid();
        current=path.dirname(current);
      }
    }
    await assertPath();
    const previous=await lstat(filename,{bigint:true}).catch(error=>{if(error.code==='ENOENT')return;throw error;});
    if(previous&&(!previous.isFile()||previous.nlink!==1n))throw invalid();
    paths[key]={filename,relative,before:previous&&identity(previous),assertPath};
  }
  const read=async(key,step,accept)=>{
    const selected=paths[key];
    if(!selected||!step?.completedAt)return;
    check();
    await selected.assertPath();
    const file=await open(selected.filename,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK).catch(()=>undefined);
    if(!file)return;
    try{
      const before=await file.stat({bigint:true});
      const modified=Number(before.mtimeNs/1_000_000n);
      if(!before.isFile()||before.nlink!==1n||identity(before)===selected.before||
        modified<step.startedAt||modified>step.completedAt||await realpath(selected.filename)!==selected.filename)return;
      const value=await accept(file,before);
      if(identity(before)!==identity(await file.stat({bigint:true}))||
        identity(before)!==identity(await lstat(selected.filename,{bigint:true})))return;
      check();
      return value;
    }finally{await file.close();}
  };
  return async steps=>{
    if(scripts&&packageIdentity===await lstat(packageFile,{bigint:true}).then(identity,()=>undefined))
      for(const step of steps)if(step.phase==='test')attachSummary(scripts,step);
    const test=steps.findLast(step=>step.phase==='test'&&paths.testReport&&writesReport(step.command,paths.testReport.relative));
    const build=steps.findLast(step=>step.phase==='build'&&step.exitCode===0);
    if(test&&!test.testCoverage)try{test.tests=await read('testReport',test,async(file,info)=>{
      if(info.size>16_777_216n)return;
      const result=JSON.parse(await file.readFile('utf8'));
      const passed=result.numPassedTests,failed=result.numFailedTests,skipped=(result.numPendingTests??0)+(result.numTodoTests??0);
      if([passed,failed,skipped].every(value=>Number.isSafeInteger(value)&&value>=0)&&passed+failed+skipped===result.numTotalTests)
        return {passed,failed,skipped};
    });}catch{/* Missing, malformed and stale reports supply no evidence. */}
    if(build)try{build.artifact=await read('buildArtifact',build,async(file,info)=>{
      if(info.size>BigInt(Number.MAX_SAFE_INTEGER))return;
      const hash=createHash('sha256');
      for await(const bytes of file.createReadStream({autoClose:false})){check();hash.update(bytes);}
      return {sha256:hash.digest('hex'),bytes:Number(info.size)};
    });}catch{/* Missing, changed and stale files supply no evidence. */}
    check();
  };
}

export function observedCommand(item,now){
  return {id:item.id,phase:phaseOf(item.command),command:typeof item.command==='string'?item.command:'',startedAt:now};
}

export function completeCommand(step,item,now){
  if(!step||step.completedAt)return;
  step.completedAt=now;
  const code=item.exit_code;
  if(Number.isInteger(code)&&code>=0&&code<=255){
    step.exitCode=code;
    if(code)step.errorCode=failureOf(code,item.aggregated_output);
    if(step.phase==='test')step.summaries=tally(item.aggregated_output);
  }
}
