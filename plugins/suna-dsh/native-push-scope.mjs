import {AsyncLocalStorage} from 'node:async_hooks';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {realpath} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';

const runGit=promisify(execFile), rewrite=new AsyncLocalStorage();
const scopeMissing='本轮缺少对该仓库、远端和提交范围的推送授权。';
const changed='已授权的分支或目标已变化，请核对当前提交后重新授权。';
const unparsed='无法完整识别这条命令的执行范围，本次未执行。当前检查不提供确认放行入口；请保留引号和操作数，拆成可识别的单条命令后重试。';
const oid=value=>/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);
const quote=value=>"'"+value.replaceAll("'","'\"'\"'")+"'";
const withinPath=(root,cwd)=>cwd===root||cwd.startsWith(root+path.sep);

async function git(cwd,signal,...args){
  const {stdout}=await runGit('git',['-C',cwd,...args],{encoding:'utf8',signal,timeout:3000,maxBuffer:65536,env:{
    PATH:process.env.PATH,HOME:process.env.HOME,LC_ALL:'C',GIT_TERMINAL_PROMPT:'0',GIT_OPTIONAL_LOCKS:'0',
  }});
  return stdout.trim();
}

function intent(text){
  let value=text?.trim().replace(/[。！!]$/,'');
  if(!value)return;
  value=value.replace(/^(?:(?:好|行|可以)[，, ]+)?(?:(?:请|麻烦)\s*(?:你\s*)?)?(?:帮我\s*)?(?:把|将)?\s*/,'');
  const folder=value.match(/^「(\/[^」]+)」\s*的\s*/);
  if(folder)value=value.slice(folder[0].length);
  // Treat quoted, reported, hypothetical, and negative statements as context.
  if(/[「」『』“”‘’"'\`？?]/.test(value)||
     /(?:不要|别|不(?:推|用|必|需要|要|执行)|先不|暂不|无需|取消|停止|禁止|暂停|暂缓|推迟|如果|假如|假设|例如|提到|转述|引述|说过|曾说)/.test(value))return;
  value=value.replace(/(?:到|至)?(?:已配置的)?上游(?:分支)?(?:吧|就行|即可)?$/,'').trim();
  const commit=/^推送(?:提交)?\s+([a-f0-9]{7,64})$/i.exec(value);
  if(commit)return {folder:folder?.[1],commit:commit[1].toLowerCase(),whole:false};
  if(/^git\s+push$/i.test(value))return {folder:folder?.[1],whole:false};
  const action=/(?:提交(?:后|并)\s*)?推(?:送|上去|到|过去|一下|了吧|吧)?/.exec(value);
  if(!action)return;
  const subject=(value.slice(0,action.index)+' '+value.slice(action.index+action[0].length))
    .trim().replace(/(?:吧|一下|就行|就好|即可)$/,'').replace(/\s+/g,'');
  if(!subject)return {folder:folder?.[1],whole:false};
  const whole=/^(?:当前|这个|这条)分支(?:的)?(?:全部|所有)(?:的)?(?:提交|改动)?(?:都|一起|一并)?$/.test(subject);
  const single=/^(?:本次|这次|刚才|刚刚|刚提交)(?:的)?(?:这笔|这次|这个)?(?:变更|改动|提交|这版)(?:直接)?$/.test(subject);
  if(whole||single)return {folder:folder?.[1],whole};
}

async function upstream(root,signal){
  const branch=await git(root,signal,'symbolic-ref','--quiet','--short','HEAD');
  const [remote,ref,tracking]=(await git(root,signal,'for-each-ref','--format=%(upstream:remotename)%09%(upstream:remoteref)%09%(upstream)','refs/heads/'+branch)).split('\t');
  if(!remote||!ref?.startsWith('refs/heads/')||!tracking||remote==='.')return;
  const target=await git(root,signal,'remote','get-url','--push','--all',remote);
  if(!target||/[\r\n]/.test(target)||/^[A-Za-z][A-Za-z0-9+.-]*::/.test(target)||/^https?:\/\/[^/@]*@/i.test(target))return;
  const head=await git(root,signal,'rev-parse','--verify','HEAD^{commit}');
  const base=await git(root,signal,'rev-parse','--verify',tracking+'^{commit}');
  if(!oid(head)||!oid(base))return;
  return {branch,remote,ref,tracking,target,head,base};
}

export async function snapshotPushGrant(instruction,workspace,sandbox,signal){
  const selected=typeof instruction?.id==='string'&&instruction.id.length<=200&&typeof instruction.text==='string'&&intent(instruction.text);
  if(!selected||!path.isAbsolute(workspace??'')||signal.aborted)return;
  try{
    const containing=await realpath(workspace),root=await realpath(selected.folder??containing);
    if(sandbox!=='danger-full-access'&&!withinPath(containing,root))return;
    if(await git(root,signal,'rev-parse','--show-toplevel')!==root)return;
    const scope=await upstream(root,signal);
    if(!scope)return;
    const selectedCommit=selected.commit&&await git(root,signal,'rev-parse','--verify',selected.commit+'^{commit}');
    if(selectedCommit&&selectedCommit!==scope.head)return;
    return {root,...scope,whole:selected.whole,selectedCommit};
  }catch{return;}
}

function refersToApprovedBranch(refspec,grant){
  if(refspec===undefined)return true;
  const [source,destination,...extra]=refspec.split(':');
  const branch='refs/heads/'+grant.branch;
  return !extra.length&&[grant.head,'HEAD',grant.branch,branch].includes(source)&&
    (destination===grant.ref||destination===grant.ref.slice(11)||destination===undefined&&branch===grant.ref);
}

async function pinPush(push,{grant,workspace,signal},workdir){
  if(!grant)return {reason:scopeMissing};
  try{
    const cwd=await realpath(path.resolve(workspace,workdir??'.',push.repo??'.'));
    if(cwd!==grant.root||push.remote&&push.remote!==grant.remote||!refersToApprovedBranch(push.refspec,grant))return {reason:scopeMissing};
    const current=await upstream(cwd,signal);
    if(!current||['branch','remote','ref','tracking','target','base'].some(k=>current[k]!==grant[k]))return {reason:changed};
    const {head,base}=current;
    await git(cwd,signal,'merge-base','--is-ancestor',base,head);
    // Keep an existing change pinned to the commit the owner approved.
    // When the branch was up to date, a narrow grant can cover one new commit
    // created in this turn. Both paths reject any additional pending commits.
    if((grant.whole||grant.selectedCommit||grant.head!==grant.base)&&head!==grant.head)return {reason:changed};
    if(!grant.whole&&Number(await git(cwd,signal,'rev-list','--count',base+'..'+head))!==1)return {reason:changed};
    // Pin both ref ends. The ancestry check makes this a fast forward, and
    // the lease refuses any remote ref change since the known tracking tip.
    const alias='suna-'+randomUUID();
    const option='remote.'+alias;
    const argv=['git','-C',cwd,'-c',option+'.url='+grant.target,'-c',option+'.pushurl='+grant.target,
      '-c',option+'.fetch=+'+grant.ref+':'+grant.tracking,
      'push','--force-with-lease='+grant.ref+':'+base,'--',alias,head+':'+grant.ref];
    return {command:argv.map(quote).join(' ')};
  }catch{return {reason:changed};}
}

export function scopedPushCommand(command){
  const binding=rewrite.getStore();
  return binding?.original===command?binding.command:command;
}

export function installDirectCommandPolicy(ctx,{inspect,isClient}){
  const agents=new WeakMap(),admitted=new WeakMap();
  const shell=ctx.get('shell');
  if(typeof shell?.resolve!=='function')return null;
  const previousResolve=shell.resolve;
  function resolve(request){
    const command=scopedPushCommand(request.command);
    return previousResolve.call(this,command===request.command?request:{...request,command});
  }
  shell.resolve=resolve;
  ctx.on('dispose',()=>{if(shell.resolve===resolve)shell.resolve=previousResolve;});
  const deny=(reason,code)=>({kind:'deny',reason,info:{name:'NativeCommandDenied',code}});
  ctx.on('tools/pre-execute',async(exec,next)=>{
    if(exec.name!=='bash'||isClient(exec))return next();
    const agent=agents.get(exec.agent),args=exec.arguments;
    if(!agent)return next();
    const found=await inspect(args?.command);
    if(found.operation==='无法完整解析命令')return deny(unparsed,'SUNA_SHELL_UNVERIFIED');
    if(found.operation)return deny('命令已拒绝：'+found.operation+'。','SUNA_DESTRUCTIVE_COMMAND');
    if(found.push){
      const pinned=agent&&await pinPush(found.push,agent,args.workdir);
      if(!pinned?.command)return deny(pinned?.reason??scopeMissing,'SUNA_PUSH_SCOPE');
      admitted.set(exec.token,{original:args.command,command:pinned.command});
    }
    return next();
  },{prepend:true});
  ctx.on('tools/execute',(exec,next)=>{
    const binding=admitted.get(exec.token);
    return binding?rewrite.run(binding,next):next();
  },{prepend:true});
  ctx.on('tools/result',exec=>admitted.delete(exec.token));
  return (agent,scope)=>{agents.set(agent,scope);return()=>agents.delete(agent);};
}
