import {execFile} from 'node:child_process';
import {lstat,mkdir,open,realpath,symlink,writeFile} from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';

const exec=promisify(execFile);
const under=(root,file)=>root===file||file.startsWith(root+path.sep);
const invalid=()=>Object.assign(new Error('The project Git metadata could not be safely verified.'),{code:'PROJECT_GIT_METADATA_INVALID'});
const signature=entry=>[entry.dev,entry.ino,entry.size,entry.mtimeNs,entry.ctimeNs].join(':');
const shellQuote=value=>"'"+value.replaceAll("'","'\"'\"'")+"'";

async function stableFile(filename,max=65536){
  const file=await open(filename,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
    const before=await file.stat({bigint:true});
    if(!before.isFile()||before.nlink!==1n||before.size>BigInt(max))throw invalid();
    const bytes=await file.readFile({encoding:'utf8'});
    if(signature(before)!==signature(await file.stat({bigint:true})))throw invalid();
    return {bytes,signature:signature(before)};
  }finally{await file.close();}
}

function gitPointer(value){
  const line=value.trimEnd();
  if(!line||/[\r\n\0]/u.test(line))throw invalid();
  return line;
}

function safeRemote(value){
  if(/[\x00-\x20\x7f]/u.test(value))return;
  if(/^(?:ssh|https?):\/\//iu.test(value)){
    try{
      const url=new URL(value);
      if(url.search||url.hash||url.password&&url.protocol==='ssh:')return;
      if(url.protocol!=='ssh:'){url.username='';url.password='';}
      return url.href;
    }catch{return;}
  }
  // OpenSSH's normal scp-style syntax. The SSH integration separately
  // checks configured target identity and repository when Git connects.
  if(/^(?:[A-Za-z0-9_.-]+@)?[A-Za-z0-9_.-]+:[A-Za-z0-9_./+-]+$/u.test(value))return value;
}

const preserveValue=new Map([
  ['core.repositoryformatversion',/^[01]$/u],
  ['core.filemode',/^(?:true|false)$/iu],
  ['core.bare',/^false$/iu],
  ['core.ignorecase',/^(?:true|false)$/iu],
  ['core.precomposeunicode',/^(?:true|false)$/iu],
  ['core.symlinks',/^(?:true|false)$/iu],
  ['core.logallrefupdates',/^(?:true|false|always)$/iu],
  ['extensions.objectformat',/^(?:sha1|sha256)$/u],
  ['extensions.refstorage',/^(?:files|reftable)$/u],
]);

async function sanitizeConfig(git,filename){
  const stable=await stableFile(filename,256*1024);
  // Use Git's own config parser against only this regular file, never include
  // or make any configured remote/helper executable on the host.
  const env={PATH:'/usr/bin:/bin',LANG:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'};
  const {stdout}=await exec(git,['config','--file',filename,'--no-includes','--null','--list'],{env,maxBuffer:262144,timeout:5000}).catch(()=>{throw invalid();});
  if(signature(await lstat(filename,{bigint:true}))!==stable.signature)throw invalid();
  const options=[];
  for(const record of stdout.split('\0')){
    const end=record.indexOf('\n');
    if(end===-1)continue;
    const key=record.slice(0,end),value=record.slice(end+1);
    if(preserveValue.get(key)?.test(value)){options.push([key,value]);continue;}
    if(/^remote\.[A-Za-z0-9_.-]{1,128}\.url$/u.test(key)){
      const remote=safeRemote(value);
      if(remote)options.push([key,remote]);
    }
    if(/^remote\.[A-Za-z0-9_.-]{1,128}\.fetch$/u.test(key)&&/^\+?refs\/[A-Za-z0-9_./*-]+:refs\/[A-Za-z0-9_./*-]+$/u.test(value))options.push([key,value]);
  }
  return {options,signature:stable.signature};
}

// Only put the private common-dir view into the Git subprocess that targets
// this exact worktree. git -C, nested repositories and git init keep Git's
// normal discovery when they refer to a different repository.
function runGit(){
  const [git,project,gitDirectory,commonView,...argv]=process.argv.slice(1);
  const fs=process.getBuiltinModule('node:fs'),path=process.getBuiltinModule('node:path');
  const env={...process.env};
  let cwd=process.cwd(),gitDir,workTree,verb,unknown=false;
  for(let i=0;i<argv.length;i++){
    const arg=argv[i];
    if(arg==='-C'){const value=argv[++i];if(value)cwd=path.resolve(cwd,value);continue;}
    if(arg.startsWith('-C')&&arg.length>2){cwd=path.resolve(cwd,arg.slice(2));continue;}
    if(arg==='-c'||arg==='--config-env'||arg==='--namespace'){i++;continue;}
    if(arg==='--git-dir'||arg==='--work-tree'){const value=argv[++i];if(arg==='--git-dir')gitDir=value;else workTree=value;continue;}
    if(arg.startsWith('--git-dir=')){gitDir=arg.slice(10);continue;}
    if(arg.startsWith('--work-tree=')){workTree=arg.slice(12);continue;}
    if(/^(?:--config-env=|--namespace=)/.test(arg)||['--no-pager','--paginate','--literal-pathspecs','--glob-pathspecs','--noglob-pathspecs','--icase-pathspecs','--no-optional-locks'].includes(arg))continue;
    if(!arg.startsWith('-'))verb=arg;else unknown=true;
    break;
  }
  function current(){
    try{
      if(workTree&&fs.realpathSync(path.resolve(cwd,workTree))!==project)return false;
      if(gitDir)return fs.realpathSync(path.resolve(cwd,gitDir))===gitDirectory;
      for(let directory=fs.realpathSync(cwd);directory!=='/';directory=path.dirname(directory)){
        if(directory!==project&&!directory.startsWith(project+path.sep))return false;
        if(directory===project)return true;
        if(fs.existsSync(path.join(directory,'.git')))return false;
      }
    }catch{return false;}
    return false;
  }
  if(!unknown&&verb&&!['init','clone'].includes(verb)&&!env.GIT_DIR&&!env.GIT_COMMON_DIR&&!env.GIT_WORK_TREE&&current()){
    env.GIT_COMMON_DIR=commonView;
  }
  process.execve(git,[git,...argv],env);
}

export async function prepareProjectGitMetadata({project,state,git,node,assertCurrent=()=>true}){
  const marker=path.join(project,'.git');
  const isPresent=await lstat(marker).catch(error=>{if(error.code==='ENOENT')return;throw invalid();});
  if(!isPresent||!git||!node)return;
  if(await realpath(project)!==project||await realpath(marker)!==marker)throw invalid();
  const checks=new Map();
  async function directory(filename){
    if(await realpath(filename)!==filename)throw invalid();
    const info=await lstat(filename,{bigint:true});
    if(!info.isDirectory())throw invalid();
    checks.set(filename,{kind:'directory',identity:`${info.dev}:${info.ino}`});
    return filename;
  }
  const bind=(filename,value)=>checks.set(filename,{kind:'file',identity:value.signature});
  let worktree,common;
  if(isPresent.isDirectory()){
    worktree=common=await directory(marker);
  }else if(isPresent.isFile()){
    const pointer=await stableFile(marker);
    const match=/^gitdir: (.*)$/u.exec(gitPointer(pointer.bytes));
    if(!match)throw invalid();
    worktree=await directory(path.resolve(project,match[1]));
    const reciprocal=await stableFile(path.join(worktree,'gitdir'));
    if(path.resolve(worktree,gitPointer(reciprocal.bytes))!==marker)throw invalid();
    const commonPointer=await stableFile(path.join(worktree,'commondir'));
    common=await directory(path.resolve(worktree,gitPointer(commonPointer.bytes)));
    if(common===project||under(project,common)||path.dirname(worktree)!==path.join(common,'worktrees')||path.basename(common)!=='.git')throw invalid();
    bind(marker,pointer);
    bind(path.join(worktree,'gitdir'),reciprocal);
    bind(path.join(worktree,'commondir'),commonPointer);
  }else throw invalid();

  const configFile=path.join(common,'config');
  const config=await sanitizeConfig(git,configFile);
  bind(configFile,config);
  // No raw config file, hooks, unrelated worktree index, or credential
  // directory is made readable by these projected rules.
  const privateView=path.join(state,'git-metadata');
  await mkdir(privateView,{mode:0o700});
  const directories=[],files=[marker];
  if(worktree!==common)files.push(path.join(worktree,'gitdir'),path.join(worktree,'commondir'));
  for(const relative of ['HEAD','index','logs/HEAD','shallow','MERGE_HEAD','CHERRY_PICK_HEAD','REBASE_HEAD','ORIG_HEAD']){
    files.push(path.join(worktree,relative));
  }
  for(const name of ['objects','refs','logs/refs','reftable','info/exclude','info/refs','packed-refs','shallow','description']){
    const filename=path.join(common,name);
    const info=await lstat(filename).catch(error=>{if(error.code==='ENOENT')return;throw invalid();});
    if(!info)continue;
    if(await realpath(filename)!==filename)throw invalid();
    if(info.isDirectory()){await directory(filename);directories.push(filename);}
    else if(info.isFile())files.push(filename);
    else throw invalid();
    const link=path.join(privateView,name);
    if(name.includes('/'))await mkdir(path.dirname(link),{recursive:true,mode:0o700});
    await symlink(filename,link);
  }
  // Preserve the actual worktree HEAD. The projected config is separately
  // rendered by Git to avoid home includes, helper commands, and secret URLs.
  for(const [key,value] of config.options){
    await exec(git,['config','--file',path.join(privateView,'config'),'--add',key,value],{env:{PATH:'/usr/bin:/bin'},timeout:5000,maxBuffer:1024}).catch(()=>{throw invalid();});
  }
  if(!config.options.length)await writeFile(path.join(privateView,'config'),'[core]\n\tbare = false\n',{flag:'wx',mode:0o400});
  const valid=async()=>{
    if(assertCurrent()===false)return false;
    for(const [filename,{kind,identity}] of checks){
      if(await realpath(filename)!==filename)return false;
      const info=await lstat(filename,{bigint:true});
      if((kind==='directory'?`${info.dev}:${info.ino}`:signature(info))!==identity)return false;
    }
    return true;
  };
  if(!await valid())throw invalid();
  const launcher='#!/bin/sh\nexec '+[node,'-e','('+runGit.toString()+')()','--',git,project,worktree,privateView].map(shellQuote).join(' ')+' "$@"\n';
  return {files,directories,denyConfig:[...new Set([configFile,path.join(worktree,'config.worktree')])],writeDenied:[worktree,common,privateView],assertCurrent:valid,launcher};
}
