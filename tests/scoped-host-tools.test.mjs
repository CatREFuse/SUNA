import assert from 'node:assert/strict';
import test from 'node:test';
import {scopedHostToolchain,validScopedHostTools} from '../plugins/suna-dsh/scoped-host-tools.mjs';

const valid={version:1,port:43001,files:{'transport.mjs':'', 'lease.json':'{}'},nodeLaunchers:{tool:{entry:'transport.mjs',config:'lease.json'}}};
test('scoped host tool wire admits fixed local Node launcher and no process or path injection',()=>{
  assert(validScopedHostTools(valid));
  for(const value of [
    {...valid,port:0},{...valid,host:'external.invalid'}, {...valid,files:{'../lease.json':'{}'}},
    {...valid,files:{...valid.files,large:'a'.repeat(16385)}},
    {...valid,nodeLaunchers:{tool:{entry:'../transport.mjs',config:'lease.json'}}},
    {...valid,nodeLaunchers:{tool:{entry:'transport.mjs',config:'lease.json',argv:['anything']}}},
  ])assert(!validScopedHostTools(value));
  const existing={commands:{node:'/system/node'},toolFiles:{'existing.json':'{}'},launchers:{}};
  const result=scopedHostToolchain(valid,{nodePath:"/trusted/node's path",toolDirectory:'/private task/bin',existing});
  assert.match(result.launchers.tool,/^#!\/bin\/sh\nexec '\/trusted\/node'\\''s path' '\/private task\/bin\/transport\.mjs' '\/private task\/bin\/lease\.json' "\$@"\n$/);
  assert.equal(result.toolFiles['existing.json'],'{}');
  assert.throws(()=>scopedHostToolchain(valid,{nodePath:'/system/node',toolDirectory:'/private-tools',existing:{...existing,commands:{tool:'/system/tool'}}}),/conflicts/);
});
