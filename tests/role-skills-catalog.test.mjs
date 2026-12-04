import test from 'node:test';
import assert from 'node:assert/strict';
import { createRoleSkillSettings } from '../src/core/role-skills.mjs';
import { loadBuiltinSkills } from '../plugins/suna-dsh/role-skills.mjs';

test('bundled Hook remains enabled and read-only beside a full role catalog', async () => {
  const { row: builtin } = (await loadBuiltinSkills()).find(item => item.row.name === 'suna-hook-message');
  const managed = Array.from({ length: 64 }, (_, index) => ({
    id: 'skill:' + index.toString(16).padStart(64, '0'),
    kind: 'skill', name: 'custom-' + index, description: 'Managed skill',
  }));
  let record;
  const settings = createRoleSkillSettings({
    read: () => record,
    put: (_type, _character, data) => record = { ...data, version: 1 },
    assertMember() {},
    changed() {},
    getCatalog: async () => ({ status: 'ready', items: [...managed, builtin] }),
  });
  const view = await settings.get('conversation', 'character');
  assert.equal(view.items.length, 65);
  assert.deepEqual(view.items.at(-1), { ...builtin, enabled: true });
  assert.deepEqual(settings.selection('character'), []);
  await assert.rejects(settings.set('conversation', 'character', {
    id: builtin.id, enabled: false, expectedVersion: 0,
  }), { code: 'ROLE_SKILL_READ_ONLY' });
  assert.equal(record, undefined);
  const updated = await settings.set('conversation', 'character', {
    id: managed[0].id, enabled: true, expectedVersion: 0,
  });
  assert.equal(updated.items[0].enabled, true);
  assert.deepEqual(settings.selection('character'), [managed[0].id]);
});

test('installed runtime MCP projection uses declared connector identity and strips private configuration',async()=>{
  const {listInstalledMcp}=await import('../plugins/suna-dsh/installed-mcp.mjs');
  const connector='@deepseek-ai/dsh-mcp-client';
  const entries=[
    {id:'connected',options:{name:connector,config:{serverName:'game_1',command:'private',env:{token:'secret'},url:'https://hidden.invalid'}},fiber:{}},
    {id:'disabled',options:{name:connector,disabled:true,config:{serverName:'disabled-game'}}},
    {id:'failed',options:{name:connector,config:{serverName:'no-fiber'}}},
    {id:'bad-label',options:{name:connector,config:{serverName:'https://private.invalid'}}},
    {id:'intrinsic',options:{name:'@deepseek-ai/dsh-mcp-resources',config:{serverName:'intrinsic'}}},
    {id:'other',options:{name:'suna-game-tool',config:{serverName:'package'}}},
  ];
  const result=listInstalledMcp({entries:()=>entries});
  assert.deepEqual(result.map(({id,...item})=>{assert.match(id,/^mcp:[a-f0-9]{64}$/);return item;}),[
    {kind:'mcp',scope:'runtime',name:'game_1',description:'',status:'configured'},
    {kind:'mcp',scope:'runtime',name:'disabled-game',description:'',status:'disabled'},
    {kind:'mcp',scope:'runtime',name:'no-fiber',description:'',status:'unavailable'},
  ]);
  assert.deepEqual(listInstalledMcp({entries:()=>entries}),result);
});

test('MCP inventory stays read-only and does not affect skill CAS',async()=>{
  let record,writes=0;
  const managed={id:'skill:'+'a'.repeat(64),kind:'skill',name:'custom',description:'Managed skill'};
  const connector={id:'mcp:'+'a'.repeat(64),kind:'mcp',name:'Game',status:'configured',scope:'runtime',description:'must be removed',url:'fixture-secret',enabled:true};
  const settings=createRoleSkillSettings({
    read:()=>record,put:(_type,_character,data)=>(writes++,record={...data,version:writes}),assertMember(){},changed(){},
    getCatalog:async()=>({status:'ready',items:[managed,connector]}),
  });
  const catalog=await settings.get('conv','role');
  assert.deepEqual(catalog.items[1],{id:connector.id,kind:'mcp',name:'Game',status:'configured',scope:'runtime',description:''});
  await assert.rejects(settings.set('conv','role',{id:connector.id,enabled:true,expectedVersion:0}),{code:'ROLE_SKILL_INVALID'});
  assert.equal(writes,0);
  const saved=await settings.set('conv','role',{id:managed.id,enabled:true,expectedVersion:0});
  assert.equal(saved.version,1);
  assert.deepEqual(settings.selection('role'),[managed.id]);
  await assert.rejects(settings.set('conv','role',{id:managed.id,enabled:false,expectedVersion:0}),{code:'VERSION_CONFLICT'});
});
