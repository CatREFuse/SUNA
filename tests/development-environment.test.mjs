import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
import test from 'node:test';
import {createNativeBackends} from '../plugins/suna-dsh/native-backends.mjs';
import {installOfficialDevelopmentEnvironment} from '../plugins/suna-dsh/official-development-environment.mjs';
import {readOperatorLoginPath,resolveScopedDevelopmentEnvironment} from '../plugins/suna-dsh/toolchain.mjs';

const exec=promisify(execFile);

async function fixture(t){
 const root=await mkdtemp('/private/tmp/suna-dev-env-');
 t.after(()=>rm(root,{recursive:true,force:true}));
 const project=path.join(root,'project'),bin=path.join(root,'operator-bin'),empty=path.join(root,'outputs');
 await Promise.all([mkdir(project),mkdir(bin,{mode:0o700}),mkdir(empty)]);
 return {root,project,bin,empty};
}

test('shared developer environment resolves operator-owned commands, ignores project PATH and gives npm distinct config files',async t=>{
 const {project,bin,empty}=await fixture(t);
 const unsafe=path.join(project,'script-bin');
 await mkdir(unsafe);
 for(const directory of [bin,unsafe])for(const name of ['rg','codex'])
  await writeFile(path.join(directory,name),'#!/bin/sh\nprintf installed\n',{mode:0o700});
 const toolDirectory=path.join(empty,'tools');
 const environment=await resolveScopedDevelopmentEnvironment({project,toolDirectory,shellPath:[unsafe,bin,'bin','/usr/bin','/bin'].join(path.delimiter)});
 assert.equal(environment.commands.rg,path.join(bin,'rg'));
 assert.equal(environment.commands.codex,path.join(bin,'codex'));
 assert.ok(environment.commands.node);
 assert.ok(environment.commands.npm);
 assert.ok(environment.pathEntries.includes(bin));
 assert.ok(!environment.pathEntries.includes(unsafe));
 assert.ok(!environment.linkedExecutables.some(filename=>filename.startsWith(project+path.sep)));
 assert.notEqual(environment.shellEnv.NPM_CONFIG_USERCONFIG,environment.shellEnv.NPM_CONFIG_GLOBALCONFIG);
 assert.equal(environment.shellEnv.HTTPS_PROXY,undefined);
 assert.equal(environment.shellEnv.SSH_AUTH_SOCK,undefined);
});

test('login shell discovers an exact non-default directory with a Dock-like launcher PATH',async t=>{
 const {project,bin,empty}=await fixture(t);
 const home=path.join(empty,'login-home');
 await mkdir(home,{mode:0o700});
 await writeFile(path.join(home,'.zprofile'),'export PATH='+JSON.stringify(bin+':/usr/bin:/bin')+'\n',{mode:0o600});
 await writeFile(path.join(bin,'rg'),'#!/bin/sh\nprintf login-tool\n',{mode:0o700});
 const account={homedir:home,shell:'/bin/zsh',username:'fixture-user',uid:process.getuid()};
 const value=await readOperatorLoginPath(account);
 assert.ok(value.split(path.delimiter).includes(bin));
 const selected=await resolveScopedDevelopmentEnvironment({project,toolDirectory:path.join(empty,'tools'),shellPath:'/usr/bin:/bin:'+value});
 assert.equal(selected.commands.rg,path.join(bin,'rg'));
});

test('overlapping official plugin contexts share a host projection and preserve it until the last exit',async t=>{
 const {project,bin,empty}=await fixture(t);
 await writeFile(path.join(bin,'rg'),'#!/bin/sh\nprintf installed\n',{mode:0o700});
 const env={PATH:[bin,'/usr/bin','/bin'].join(path.delimiter),SYNTHETIC_PRIVATE_FIELD:'opaque'};
 const before={...env};
 const disposers=Array(2);
 await Promise.all(disposers.fill(null).map((_,index)=>installOfficialDevelopmentEnvironment(
  {on(name,call){assert.equal(name,'dispose');disposers[index]=call;}},
  {workspace:project,temporaryRoot:empty,environment:env})));
 const ready={...env};
 try{
  assert.notEqual(env.PATH,before.PATH);
  assert.notEqual(env.NPM_CONFIG_USERCONFIG,env.NPM_CONFIG_GLOBALCONFIG);
  assert.equal(env.SYNTHETIC_PRIVATE_FIELD,before.SYNTHETIC_PRIVATE_FIELD);
  await disposers[0]();
  assert.deepEqual(env,ready);
  assert.equal((await exec('rg',['--version'],{env,cwd:project})).stdout,'installed');
 }finally{await Promise.all(disposers.filter(Boolean).map(dispose=>dispose()));}
 assert.deepEqual(env,before);
});

test('offline native scoped development uses the same real Node/npm/Git path', {
 skip:process.env.SAND_NATIVE_BACKEND_SMOKE!=='1'||process.platform!=='darwin',
},async t=>{
 const {root,project}=await fixture(t);
 const git=await exec('/usr/bin/git',['init','-b','suna-env-test'],{cwd:project});
 assert.match(git.stdout,/Initialized/u);
 await writeFile(path.join(root,'outside.txt'),'PROTECTED_FIXTURE');
 await writeFile(path.join(project,'package.json'),JSON.stringify({scripts:{test:'node --test proof.test.cjs',build:'node -e "require(\'fs\').writeFileSync(\'proof-build.txt\',\'artifact-ok\')"'}}));
 await writeFile(path.join(project,'proof.test.cjs'),
  "require('node:test')('real offline npm test',()=>require('node:assert/strict').equal(require('fs').readFileSync('editable.txt','utf8'),'after'));");
 await exec('/usr/bin/git',['add','.'],{cwd:project});
 await exec('/usr/bin/git',['-c','user.name=Fixture','-c','user.email=fixture@invalid.test','commit','-m','offline fixture'],{cwd:project});
 const controller=new AbortController();
 const native=await createNativeBackends({workspaceRoot:project,signal:controller.signal,scopedDevelopment:true});
 try{
  const file=await native.fs.resolve('editable.txt');
  const created=await native.fs.writeText(file,'before',{kind:'createIfAbsent'});
  await native.fs.editText(file,{oldString:'before',newString:'after',replaceAll:false},{version:created.version});
  assert.equal(await native.fs.readText(file),'after');
  const run=async command=>(await native.shell.execute({command})).result();
  const verified=await run('set -e\nnode --version\nnpm --version\ngit status --porcelain\ngit log -1 --format=%s\nnpm test\nnpm run build\ntest "$(cat proof-build.txt)" = artifact-ok\n! cat ../outside.txt');
  assert.equal(verified.exitCode,0,verified.stdout.text+verified.stderr.text);
  assert.match(verified.stdout.text,/offline fixture/u);
  assert.match(verified.stdout.text,/pass 1/u);
  assert.equal(await readFile(path.join(project,'proof-build.txt'),'utf8'),'artifact-ok');
  for(const binary of ['rg','codex']){
   const commands=await resolveScopedDevelopmentEnvironment({project,toolDirectory:path.join(root,'trust-only')});
   if(commands.commands[binary]){
    const receipt=await run(binary+' --version');
    assert.equal(receipt.exitCode,0,receipt.stdout.text+receipt.stderr.text);
    assert.match(receipt.stdout.text,/[0-9]+\.[0-9]+/u);
   }
  }
  const blocked=await run("node -e 'const s=require(\"net\").connect(9,\"127.0.0.1\");s.on(\"error\",e=>{console.log(e.code);process.exitCode=e.code===\"EPERM\"?0:1})'");
  assert.equal(blocked.exitCode,0,blocked.stdout.text+blocked.stderr.text);
  assert.match(blocked.stdout.text,/EPERM/u);
 }finally{controller.abort();await native.close();}
});
