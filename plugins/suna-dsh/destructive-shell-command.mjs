const wrappers = new Set(['command','exec','sudo','env','nohup','time','builtin','xargs']);
const shells = new Set(['bash','sh','zsh','dash','ksh']);
const destructivePrograms = /^(?:mkfs(?:\.[a-z0-9]+)?|mke2fs|wipefs|newfs(?:_[a-z0-9]+)?|blkdiscard|shred)$/i;
const parseError='无法完整解析命令';
const shortFlags=flag=>/^-[a-zA-Z]+$/.test(flag??'');
const executable=word=>word?.split('/').at(-1);
const ambiguous={operation:parseError};

function wordText(parts, quoted=false) {
  let text='';
  for(const part of parts){
    if(part.type==='Lit')text+=part.value.replace(quoted?/\\(["\\$`\n])/g:/\\([\s\S])/g,(_,ch)=>ch==='\n'?'':ch);
    else if(part.type==='SglQuoted'&&!part.dollar)text+=part.value;
    else if(part.type==='DblQuoted'&&!part.dollar){
      const value=wordText(part.parts,true);if(value===undefined)return;
      text+=value;
    }else return;
  }
  return text;
}

// Model an opaque, quoted path exactly like its existing split-argument form.
// This is syntax projection only: it neither resolves nor authorizes the path,
// and the original command still goes through DSH approval and confinement.
function quotedPathOption(word){
  const [prefix,quoted,...extra]=word.parts;
  if(prefix?.type!=='Lit'||!['--git-dir=','--work-tree='].includes(prefix.value)||extra.length||quoted?.type!=='DblQuoted'||quoted.dollar||quoted.parts.length!==1)return;
  const item=quoted.parts[0];
  if(item.type==='ParamExp'&&/^[A-Za-z_][A-Za-z0-9_]*$/.test(item.param?.value??'')&&
    !item.excl&&!item.length&&!item.width&&!item.isSet&&!item.split&&!item.globSubst&&!item.rcExpand&&!item.flags&&!item.nestedParam&&!item.index&&
    !item.subscripts?.length&&!item.modifiers?.length&&!item.slice&&!item.repl&&!item.names&&!item.exp)return prefix.value.slice(0,-1);
}
function diagnosticStatusArgs(args){
  const options=new Set(['--short','--porcelain','--porcelain=v1','--porcelain=v2','--branch','-z','--null']);
  for(let i=0;i<args.length;i++){
    if(args[i]==='--')return args.slice(i+1).every(arg=>typeof arg==='string');
    if(!options.has(args[i])&&!/^-[sbz]+$/.test(args[i]??''))return false;
  }
  return true;
}
function commandWords(node){
  const words=node.args.map(word=>wordText(word.parts));
  if(executable(words[0])!=='git')return words;
  const result=[words[0]];let projected=false,unsupportedGlobal=false;
  for(let i=1;i<words.length;i++){
    const value=words[i],option=value===undefined&&quotedPathOption(node.args[i]);
    if(option){result.push(option,undefined);projected=true;continue;}
    result.push(value);
    if(['-C','--git-dir','--work-tree'].includes(value)){
      if(i+1<words.length)result.push(words[++i]);
    }else if(value?.startsWith('-')){
      if(!['--no-pager','--no-optional-locks'].includes(value))unsupportedGlobal=true;
      if(['-c','--namespace','--config-env'].includes(value)&&i+1<words.length)result.push(words[++i]);
    }else{
      result.push(...words.slice(i+1));
      return projected&&!unsupportedGlobal&&value==='status'&&diagnosticStatusArgs(words.slice(i+1))?result:words;
    }
  }
  return words;
}

function matchCommand(words) {
  let index=0;
  while(index<words.length){
    const program=executable(words[index++]);
    if(program===undefined)return ambiguous;
    if(wrappers.has(program)){
      if(program==='command'&&['-v','-V'].includes(words[index]))return;
      while(words[index]?.startsWith('-')){
        const flag=words[index++];
        if(['-u','--unset','-C','--chdir','-g','--group','--user','-I','-n','-P','-L','--replace','--max-args','--max-procs','--max-lines'].includes(flag))index++;
        if(flag==='--')break;
      }
      while(/^[a-zA-Z_][a-zA-Z_0-9]*=/.test(words[index]??''))index++;
      continue;
    }
    const args=words.slice(index);
    if(shells.has(program)||program==='eval'){
      const option=args.findIndex(arg=>shortFlags(arg)&&arg.includes('c'));
      if(program==='eval')return args.includes(undefined)?ambiguous:{nested:args.join(' ')};
      if(option!==-1)return args[option+1]===undefined?ambiguous:{nested:args[option+1]};
    }
    if(program==='rm'){
      const end=args.indexOf('--'),flags=end===-1?args:args.slice(0,end);
      const short=flags.filter(shortFlags);
      if((flags.includes('--recursive')||short.some(flag=>/[rR]/.test(flag)))&&(flags.includes('--force')||short.some(flag=>flag.includes('f'))))return {operation:'递归强制删除'};
      if(flags.includes(undefined))return ambiguous;
    }
    if(program==='git'){
      let position=0, repo;
      while(args[position]?.startsWith('-')){
        const flag=args[position++];
        if(flag==='-C')repo=args[position++];
        else if(['-c','--git-dir','--work-tree','--namespace','--config-env'].includes(flag))position++;
      }
      if(position<args.length&&args[position]===undefined)return ambiguous;
      const flags=args.slice(position+1);
      if(args[position]==='push'){
        if(flags.some(flag=>shortFlags(flag)&&/[fd]/.test(flag)||['--force','--mirror','--delete','--prune'].includes(flag)||/^--force-(?:with-lease|if-includes)(?:=|$)/.test(flag??'')||/^\+|^:[^:]+$/.test(flag??'')))return {operation:'强制推送或删除远端引用'};
        const supported=index===1&&((position===0)||(position===2&&args[0]==='-C'&&!!repo))&&flags.every(flag=>typeof flag==='string');
        const destination=flags.filter(flag=>!flag?.startsWith('-'));
        const plainFlags=flags.every(flag=>!flag?.startsWith('-')||flag==='-u'||flag==='--set-upstream');
        return supported&&plainFlags&&destination.length<=2?{push:{repo,remote:destination[0],refspec:destination[1]}}:ambiguous;
      }
      if(args[position]==='reset'&&flags.includes('--hard'))return {operation:'强制重置工作区'};
      if(args[position]==='clean'&&flags.some(flag=>flag==='--force'||shortFlags(flag)&&flag.includes('f')))return {operation:'强制清理工作区'};
    }
    if(program==='find'){
      if(args.includes('-delete'))return {operation:'批量删除文件'};
      for(const [position,flag] of args.entries()){
        if(!['-exec','-execdir','-ok','-okdir'].includes(flag))continue;
        const end=args.findIndex((word,i)=>i>position&&(word===';'||word==='+'));
        const match=matchCommand(args.slice(position+1,end===-1?undefined:end));
        if(match?.push)return ambiguous;
        if(match)return match;
      }
    }
    if(destructivePrograms.test(program)||program==='diskutil'&&/^(?:erase|partition)/.test(args[0]??'')||
        program==='dd'&&args.some(arg=>/^of=\/dev\/(?:r?disk|sd|vd|nvme|mmcblk)/.test(arg??'')))return {operation:'擦除或覆写磁盘'};
    return;
  }
}

export async function inspectShellCommand(parse,command,depth=0) {
  if(typeof command!=='string'||depth>8)return ambiguous;
  try{
    const ast=await parse(command);
    if(ast.type!=='File'||!Array.isArray(ast.stmts))return ambiguous;
    const stack=[ast];
    let push,unknown=false;
    while(stack.length){
      const node=stack.pop();
      if(node.type==='CallExpr'){
        const matched=matchCommand(commandWords(node));
        if(matched?.operation){if(matched.operation===parseError)unknown=true;else return matched;}
        if(matched?.nested!==undefined){
          const nested=await inspectShellCommand(parse,matched.nested,depth+1);
          if(nested.operation){if(nested.operation===parseError)unknown=true;else return nested;}
          if(nested.push)unknown=true;
        }
        if(matched?.push){
          const stmt=ast.stmts[0];
          if(ast.stmts.length!==1||stmt.cmd!==node||stmt.background||stmt.negated||stmt.redirs.length||node.assigns.length)unknown=true;
          else push=matched.push;
        }
      }
      for(const child of Object.values(node)){
        if(Array.isArray(child))stack.push(...child.filter(item=>item&&typeof item==='object'));
        else if(child&&typeof child==='object')stack.push(child);
      }
    }
    return unknown?ambiguous:{push};
  }catch{return ambiguous;}
}
