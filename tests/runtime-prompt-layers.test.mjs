import test from 'node:test';
import assert from 'node:assert/strict';
import {loadR601Config} from '../src/core/r601-config.mjs';
import {splitClientRuntimePrompts,projectClientPromptDefaults,planClientPromptLayerMigration,wrapClientDeveloperPrompt} from '../src/core/runtime-prompt-layers.mjs';

const sample='你是沙之书 中第 10 节设定的角色，当前通过沙之书的业务 Client 与真实 DeepSeek Harness（DSH）core 插件运行。\n你同时具有“DSH 角色 Agent 执行者”能力。\n## 5.2 DSH 运行环境与宿主授权\n只依据真实授权执行；不把 accepted 当作送达。\n\n# 6. 其他角色规则\n只以 send_message 公开发言。';
const row=(name,content,extra={})=>({scope:'runtime',name,label:name,content,draft:content,metadata:{enabled:name!=='dev'},draftMetadata:{enabled:name!=='dev'},revision:3,version:7,...extra});

test('wire XML keeps one complete wrapper and preserves literal closing tags as data',()=>{
  assert.equal(wrapClientDeveloperPrompt(''),'');
  assert.equal(wrapClientDeveloperPrompt('A </dev-prompt> & <dialog>'),'<'+'dev-prompt>\nA &lt;/dev-prompt&gt; &amp; &lt;dialog&gt;\n</dev-prompt>');
  assert.throws(()=>wrapClientDeveloperPrompt(null));
});

test('known Harness runtime guidance moves intact while business delivery and identity remain in system',()=>{
  const result=splitClientRuntimePrompts({system:sample,developer:'已有开发规则 {{literal}}'});
  assert.doesNotMatch(result.system,/DSH|DeepSeek|Harness/);
  assert.match(result.system,/你是沙之书 中第 10 节设定的角色。/);
  assert.match(result.system,/send_message/);
  assert.match(result.developerPrompt,/只依据真实授权执行；不把 accepted 当作送达。/);
  assert.match(result.developerPrompt,/DeepSeek Harness/);
  assert.equal(result.developer,'已有开发规则 {{literal}}');
  assert.ok(result.developerPrompt.startsWith(result.developer+'\n\n'));
  const again=splitClientRuntimePrompts({system:result.system,developer:result.developerPrompt});
  assert.equal(again.changed,false);assert.equal(again.developerPrompt,result.developerPrompt);
});

test('disabled custom developer stays disabled without dropping migrated host guidance',()=>{
  const result=splitClientRuntimePrompts({system:sample,developer:'停用的旧开发内容',developerEnabled:false});
  assert.equal(result.developer,'停用的旧开发内容');
  assert.ok(!result.developerPrompt.includes(result.developer));
  assert.equal(result.developerPrompt,result.migratedDeveloper);
  assert.match(result.developerPrompt,/真实授权/);
});

test('literal persona, role source and code examples are not bulk rewritten',()=>{
  const authored='，通过沙之书 Client 和真实 DSH 插件交流。';
  const snippets=[`<persona_immutable>${sample}${authored}</persona_immutable>`,`<source_persona>${sample}</source_persona>`,`\`\`\`markdown\n${sample}\n\`\`\``,`# 10. 当前角色设定\n${sample}`,'我喜欢 DeepSeek Harness 的名字，不是运行协议。'];
  for(const system of snippets){const result=splitClientRuntimePrompts({system});assert.equal(result.system,system);assert.equal(result.migratedDeveloper,'');}
});

test('executable defaults split without altering archived source metadata, original config or tool contracts',()=>{
  const entries=loadR601Config().entries,before=structuredClone(entries);
  const projected=projectClientPromptDefaults(entries);
  const system=projected.find(x=>x.scope==='runtime'&&x.name==='system'),dev=projected.find(x=>x.scope==='runtime'&&x.name==='dev');
  assert.doesNotMatch(system.content,/DeepSeek Harness|DSH 角色 Agent|## 5\.2 DSH/);
  assert.match(system.content,/send_message/);assert.match(dev.content,/Runtime 与模型 Provider 分别配置/);assert.equal(dev.metadata.enabled,true);
  assert.deepEqual(entries,before);
  assert.deepEqual(system.metadata.sourceRecord,before.find(x=>x.scope==='runtime'&&x.name==='system').metadata.sourceRecord);
  assert.deepEqual(projected.filter(x=>x.scope!=='runtime'),entries.filter(x=>x.scope!=='runtime'));
  assert.deepEqual(projectClientPromptDefaults(projected),projected);
});

test('CAS migration plan preserves dirty drafts and inherited developer content independently per observer',()=>{
  const records=[row('system',sample,{draft:sample+'\n草稿私有改动',draftLabel:'系统草稿'}),row('dev','已有开发正文',{metadata:{enabled:true},draft:'开发草稿',draftMetadata:{enabled:true}}),row('system','你是{{character_name}}，通过沙之书 Client 和真实 DSH 插件交流。\n<persona_immutable>{{persona_immutable}}</persona_immutable>',{characterId:'arona'})];
  const original=structuredClone(records),plan=planClientPromptLayerMigration(records);
  assert.deepEqual(records,original);assert.deepEqual(plan.blocked,[]);assert.equal(plan.changes.length,4);
  const system=plan.changes.find(x=>x.name==='system'&&!x.characterId),dev=plan.changes.find(x=>x.name==='dev'&&!x.characterId),roleDev=plan.changes.find(x=>x.name==='dev'&&x.characterId==='arona');
  assert.equal(system.expectedVersion,7);assert.equal(system.expectedRevision,3);assert.equal(system.draftLabel,'系统草稿');assert.match(system.draft,/草稿私有改动/);assert.ok(!system.content.includes('草稿私有改动'));
  assert.ok(dev.content.startsWith('已有开发正文\n\n'));assert.ok(dev.draft.startsWith('开发草稿\n\n'));assert.ok(!dev.content.includes('开发草稿'));
  assert.equal(roleDev.expectedRevision,0);assert.equal(roleDev.expectedVersion,0);assert.match(roleDev.content,/已有开发正文/);assert.match(roleDev.content,/真实 DSH 插件交流/);
  const migrated=records.map(record=>({...record,...plan.changes.find(change=>change.name===record.name&&change.characterId===record.characterId)}));
  migrated.push(...plan.changes.filter(change=>!records.some(record=>record.name===change.name&&record.characterId===change.characterId)).map(change=>({...change,revision:1,version:1})));
  assert.deepEqual(planClientPromptLayerMigration(migrated),{changes:[],blocked:[]});
});

test('migration refuses to implicitly enable previously disabled nonempty custom developer content',()=>{
  const records=[row('system',sample),row('dev','停用的自定义内容')];
  const plan=planClientPromptLayerMigration(records);
  assert.deepEqual(plan.changes,[]);assert.deepEqual(plan.blocked,[{characterId:null,reason:'disabled-developer-has-content'}]);
  assert.throws(()=>projectClientPromptDefaults(records),/不能自动启用/);
});
