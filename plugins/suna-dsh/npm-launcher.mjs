// Keep caller-provided configuration. Drop only injected defaults when the
// caller explicitly supplies that config path; npm 11's global setter can
// otherwise let the injected environment value hide the CLI path.
function launchNpm(){
  const [npm,emptyUser,emptyGlobal,...args]=process.argv.slice(1);
  const env={...process.env},defaults={userconfig:emptyUser,globalconfig:emptyGlobal},cli={};
  let replaceGlobal;
  for(let i=0;i<args.length&&args[i]!=='--';i++){
    const match=/^--(userconfig|globalconfig)(?:=(.*))?$/su.exec(args[i]);
    if(!match)continue;
    const [,name,inline]=match;
    const separate=inline===undefined;
    const next=args[i+1];
    cli[name]=separate&&next&&!next.startsWith('-')?args[++i]:inline;
    if(name==='globalconfig'){
      const index=i;
      replaceGlobal=()=>{args[index]=separate?emptyGlobal:'--globalconfig='+emptyGlobal;};
    }
  }
  const config={};
  for(const [name,value] of Object.entries(env)){
    const match=/^npm_config_(userconfig|globalconfig)$/iu.exec(name);
    if(!match||value==='')continue;
    const key=match[1].toLowerCase();
    if(cli[key]&&value===defaults[key])delete env[name];
    else config[key]=value;
  }
  if((cli.userconfig??config.userconfig)==='/dev/null'&&(config.globalconfig??cli.globalconfig)==='/dev/null'){
    if(cli.globalconfig==='/dev/null')replaceGlobal();
    for(const name of Object.keys(env)){
      if(!/^npm_config_globalconfig$/iu.test(name)||env[name]!=='/dev/null')continue;
      if(cli.globalconfig&&cli.globalconfig!=='/dev/null')delete env[name];
      else env[name]=emptyGlobal;
    }
  }
  // Replace the launcher, preserving npm's exact exit status and signal handling.
  process.execve(process.execPath,[process.execPath,npm,...args],env);
}

const shellQuote=value=>"'"+value.replaceAll("'","'\"'\"'")+"'";

export function npmLauncher(node,npm,emptyUser,emptyGlobal){
  return '#!/bin/sh\nexec '+[node,'-e','('+launchNpm.toString()+')()','--',npm,emptyUser,emptyGlobal].map(shellQuote).join(' ')+' "$@"\n';
}
