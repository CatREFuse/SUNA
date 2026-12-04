import {execFile} from 'node:child_process';
import {constants} from 'node:fs';
import {access,lstat,mkdir,readdir,realpath,stat,symlink,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {homedir,userInfo} from 'node:os';
import {promisify} from 'node:util';
import {npmLauncher} from './npm-launcher.mjs';

const exec=promisify(execFile);
const commandLineTools='/Library/Developer/CommandLineTools';
const systemPaths=Object.freeze(['/usr/bin','/bin','/usr/sbin','/sbin']);
const desktopTools='/Applications/ChatGPT.app/Contents/Resources/codex-cli';
const protectedPath=/(?:^|\/)(?:\.ssh|\.aws|\.gnupg|\.config|\.codex|\.dsh|\.suna(?:-dev)?|\.data|credentials?|secrets?)(?:\/|$)/iu;
const within=(file,directory)=>file===directory||file.startsWith(directory+path.sep);
const hostCommandDirectories=()=>[path.join(homedir(),'.local/bin'),'/opt/homebrew/bin','/usr/local/bin',...systemPaths];

async function trustedPath(filename,{system=false,directory=false}={}){
  if(typeof filename!=='string'||!path.isAbsolute(filename)||filename.includes('\0'))return;
  try{
    const canonical=await realpath(filename);
    const info=await stat(canonical);
    if(directory?!info.isDirectory():!info.isFile())return;
    await access(canonical,constants.X_OK);
    for(let current=canonical;current!=='/';current=path.dirname(current)){
      const {uid,gid,mode}=await stat(current);
      if(current==='/private/tmp'&&uid===0&&(mode&0o1000))continue;
      const applications=current==='/Applications'&&uid===0&&gid===80;
      if((system?uid!==0:uid!==0&&uid!==process.getuid())||mode&(applications?0o002:0o022))return;
    }
    return canonical;
  }catch{ /* A selected installation may have no such executable. */ }
}

// Read the operator's login PATH once from a fixed cwd and native shell.
// The workspace, a role prompt and inherited ZDOTDIR/BASH_ENV never choose
// the command, startup files or values used by this probe.
const loginShells=new Map([
  ['/bin/zsh',['.zshenv','.zprofile','.zlogin']],['/bin/bash',['.bash_profile','.bash_login','.profile']],
  ['/bin/sh',['.profile']],
]);
export async function readOperatorLoginPath(account=userInfo()){
  const {homedir:home,shell,username,uid}=account;
  if(!loginShells.has(shell)||typeof home!=='string'||!path.isAbsolute(home)||typeof username!=='string')return '';
  try{
    const directory=await trustedPath(home,{directory:true});
    if(directory!==home||uid!==process.getuid())return '';
    for(const name of loginShells.get(shell)){
      const item=await lstat(path.join(home,name)).catch(error=>error.code==='ENOENT'?undefined:Promise.reject(error));
      if(item&&(!item.isFile()||item.uid!==uid||item.mode&0o022))return '';
    }
    const {stdout}=await exec(shell,['-l','-c',String.raw`builtin printf "\0SUNA_LOGIN_PATH:%s\0" "$PATH"`],{
      cwd:'/',env:{HOME:directory,USER:username,LOGNAME:username,PATH:systemPaths.join(path.delimiter),LANG:'C'},
      timeout:3000,maxBuffer:32*1024,
    });
    const value=stdout.match(/\0SUNA_LOGIN_PATH:([^\0\r\n]*)\0/u)?.[1];
    return typeof value==='string'?value:'';
  }catch{return '';}
}
let loginPath;
async function operatorSearchPath(shellPath){
  if(shellPath!==undefined)return shellPath;
  loginPath??=readOperatorLoginPath();
  return [process.env.PATH,await loginPath].filter(Boolean).join(path.delimiter);
}

async function selectedGit(){
  const selected=await exec('/usr/bin/xcode-select',['-p'],{env:{PATH:'/usr/bin:/bin',LANG:'C'},timeout:3000,maxBuffer:4096})
    .then(({stdout})=>stdout.trim(),()=>null);
  if(selected!==commandLineTools&&!/^\/Applications\/[^/]+\.app\/Contents\/Developer$/u.test(selected??''))return;
  const git=await trustedPath(path.join(selected,'usr/bin/git'),{system:true});
  if(git&&within(git,selected))return {git,developerDir:selected};
}

export async function resolveDevelopmentExecutable({command,project,explicit,shellPath,allowProject=false}){
  if(!/^[a-zA-Z][a-zA-Z0-9_-]*$/u.test(command))return;
  const desktop=command==='codex'?[path.join(desktopTools,'CodexCLI.app/Contents/MacOS/codex')]:
    command==='rg'?[path.join(desktopTools,'codex-path/rg')]:[];
  const search=explicit===undefined?await operatorSearchPath(shellPath):'';
  const candidates=explicit!==undefined?[explicit]:
    [...search.split(path.delimiter),...hostCommandDirectories()].filter(item=>path.isAbsolute(item)).map(item=>path.join(item,command)).concat(desktop);
  return firstTrusted(candidates,file=>!protectedPath.test(file)&&(allowProject||!project||!within(file,project)));
}

async function firstTrusted(candidates,predicate=()=>true){
  for(const candidate of new Set(candidates)){
    const selected=await trustedPath(candidate);
    if(selected&&predicate(selected))return selected;
  }
}

const npmRootFor=node=>path.resolve(path.dirname(node),'../lib/node_modules/npm');
async function selectedNode({runtimeDir,nodePath,project,accountFilesystem,shellPath}){
  const outside=file=>accountFilesystem||!within(file,project);
  const hostCandidates=[...shellPath.split(path.delimiter),...hostCommandDirectories()]
    .filter(directory=>path.isAbsolute(directory)).map(directory=>path.join(directory,'node'));
  const candidates=[...(runtimeDir?[[path.join(runtimeDir,'bin/node'),path.join(runtimeDir,'package-managers/npm')]]:[]),
    ...[nodePath,process.execPath,...hostCandidates].filter(Boolean).map(filename=>[filename,npmRootFor(filename)])];
  let selected;
  for(const [filename,npmRoot] of candidates){
    const node=await trustedPath(filename);
    if(!node||!outside(node))continue;
    selected??={node};
    for(const root of new Set([npmRoot,npmRootFor(node)])){
      const npm=await trustedPath(path.join(root,'bin/npm-cli.js'));
      const distribution=npm&&path.dirname(path.dirname(npm));
      if(!distribution||path.basename(distribution)!=='npm'||!outside(distribution)||!accountFilesystem&&within(project,distribution))continue;
      return {node,npm,distribution};
    }
  }
  return selected;
}

async function resolveToolchain({project,accountFilesystem=false,toolDirectory,runtimeDir,nodePath,shellPath,additionalCommands={}}){
  const [git,selected,rg,codex]=await Promise.all([
    selectedGit(),selectedNode({runtimeDir,nodePath,project,accountFilesystem,shellPath}),
    ...['rg','codex'].map(command=>resolveDevelopmentExecutable({command,project,shellPath,allowProject:accountFilesystem})),
  ]);
  const commands={},readDirectories=[],readFiles=[],toolFiles={},launchers={},shellEnv={
    ...(git?{DEVELOPER_DIR:git.developerDir}:{}),
    ...(accountFilesystem?{SUNA_ACCOUNT_HOME:await realpath(homedir())}:{}),
    GIT_OPTIONAL_LOCKS:'0',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_ATTR_NOSYSTEM:'1',
    npm_config_script_shell:'/bin/bash',
  };
  for(const [name,binary] of Object.entries({git:git?.git,rg,codex,node:selected?.node,npm:selected?.npm})){
    if(binary)commands[name]=binary;
  }
  for(const [command,explicit] of Object.entries(additionalCommands)){
    const binary=await resolveDevelopmentExecutable({command,project,explicit,allowProject:accountFilesystem});
    if(binary&&!Object.hasOwn(commands,command))commands[command]=binary;
  }
  if(selected?.npm){
    readDirectories.push(selected.distribution);
    const user='npm-user.npmrc',global='npm-global.npmrc';
    const userPath=path.join(toolDirectory,user),globalPath=path.join(toolDirectory,global);
    toolFiles[user]='';
    toolFiles[global]='';
    launchers.npm=npmLauncher(selected.node,selected.npm,userPath,globalPath);
    Object.assign(shellEnv,{npm_config_userconfig:userPath,NPM_CONFIG_USERCONFIG:userPath,
      npm_config_globalconfig:globalPath,NPM_CONFIG_GLOBALCONFIG:globalPath});
  }
  return {commands,readDirectories,readFiles,toolFiles,launchers,shellEnv};
}

export function createCodexToolchain({runtimeDir}={}){
  return async options=>{
    const value=await resolveToolchain({runtimeDir,...options,shellPath:await operatorSearchPath(options.shellPath)});
    return {...value,shellEnv:{...value.shellEnv,npm_config_offline:'true'}};
  };
}

// The application supplies PATH, never a login script, project setting, or tool argument.
export async function resolveScopedDevelopmentEnvironment({project,toolDirectory,nodePath=process.execPath,runtimeDir,
  shellPath,additionalCommands}){
  const search=await operatorSearchPath(shellPath);
  const selected=await resolveToolchain({project,toolDirectory,nodePath,runtimeDir,shellPath:search,additionalCommands});
  const pathEntries=[],linkedExecutables=new Set();
  for(const entry of new Set([...search.split(path.delimiter),...hostCommandDirectories()])){
    if(!path.isAbsolute(entry))continue;
    const directory=await trustedPath(entry,{directory:true});
    if(!directory||within(directory,project)||within(entry,project)||protectedPath.test(directory))continue;
    if(!systemPaths.includes(directory)){
      for(const item of await readdir(directory,{withFileTypes:true}).catch(()=>[])){
        if(!item.isSymbolicLink()&&!item.isFile())continue;
        const target=await trustedPath(path.join(directory,item.name));
        if(target&&!protectedPath.test(target)&&!within(target,project))linkedExecutables.add(target);
      }
    }
    pathEntries.push(entry);
  }
  return {...selected,pathEntries,linkedExecutables:[...linkedExecutables],executableRoots:[...systemPaths]};
}

export async function materializeDevelopmentTools(environment,toolDirectory){
  await mkdir(toolDirectory,{mode:0o700});
  for(const [name,contents] of Object.entries(environment.toolFiles))
    await writeFile(path.join(toolDirectory,name),contents,{flag:'wx',mode:0o400});
  const launcherFiles=[];
  for(const [name,binary] of Object.entries(environment.commands)){
    if(!Object.hasOwn(environment.launchers,name))await symlink(binary,path.join(toolDirectory,name));
  }
  for(const [name,launcher] of Object.entries(environment.launchers)){
    const filename=path.join(toolDirectory,name);
    await writeFile(filename,launcher,{flag:'wx',mode:0o500});
    launcherFiles.push(filename);
  }
  return launcherFiles;
}
