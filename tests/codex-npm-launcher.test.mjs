import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {npmLauncher} from '../plugins/codex-run/npm-launcher.mjs';

test('npm launcher changes only effectively duplicated null config and preserves args and exit status',{skip:process.platform==='win32'},async t=>{
  const directory=await mkdtemp(path.join(tmpdir(),'suna-npm-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const npm=path.join(directory,'fake npm.cjs'),node=path.join(directory,'node with space');
  const wrapper=path.join(directory,'npm'),isolated=path.join(directory,'task global.npmrc');
  await symlink(process.execPath,node);
  await writeFile(npm,`console.log(JSON.stringify({args:process.argv.slice(2),global:process.env.npm_config_globalconfig,upper:process.env.NPM_CONFIG_GLOBALCONFIG}));process.exit(7)`);
  await writeFile(wrapper,npmLauncher(node,npm,path.join(directory,'task user.npmrc'),isolated),{mode:0o700});
  const cases=[
    {
      env:{npm_config_userconfig:'/dev/null',npm_config_globalconfig:'/dev/null'},args:['test'],
      expected:{args:['test'],global:isolated},
    },
    {
      env:{NPM_CONFIG_USERCONFIG:'/dev/null',NPM_CONFIG_GLOBALCONFIG:'/dev/null'},args:['test'],
      expected:{args:['test'],upper:isolated},
    },
    {
      env:{npm_config_globalconfig:'/dev/null',NPM_CONFIG_GLOBALCONFIG:'/fixture/global'},args:['--userconfig=/dev/null','test'],
      expected:{args:['--userconfig=/dev/null','test'],global:'/dev/null',upper:'/fixture/global'},
    },
    {
      env:{npm_config_userconfig:'/dev/null',npm_config_globalconfig:'/dev/null'},args:['test','--globalconfig','/fixture/explicit','--','--globalconfig=/dev/null'],
      expected:{args:['test','--globalconfig','/fixture/explicit','--','--globalconfig=/dev/null']},
    },
    {
      env:{},args:['--userconfig','/dev/null','test','--globalconfig=/dev/null','--','--globalconfig=/dev/null'],
      expected:{args:['--userconfig','/dev/null','test','--globalconfig='+isolated,'--','--globalconfig=/dev/null']},
    },
    {
      env:{},args:['--userconfig=/dev/null','test','--globalconfig','/dev/null','--','--globalconfig','/dev/null'],
      expected:{args:['--userconfig=/dev/null','test','--globalconfig',isolated,'--','--globalconfig','/dev/null']},
    },
  ];
  for(const {env,args,expected} of cases){
    const result=spawnSync(wrapper,args,{env:{...env,PATH:'/usr/bin:/bin'},encoding:'utf8'});
    assert.equal(result.status,7,result.stderr);
    assert.deepEqual(JSON.parse(result.stdout),expected);
  }
});
