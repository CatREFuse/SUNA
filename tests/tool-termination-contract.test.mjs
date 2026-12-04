import test from 'node:test';
import assert from 'node:assert/strict';
import {toolTerminationDescription,toolTerminationSystemRules} from '../src/core/tool-termination-contract.mjs';

test('send_message without per-call capability explains the configured fallback and the visible output channel',()=>{
  const value=toolTerminationDescription({name:'send_message',description:'自定义消息格式与角色表达。',terminate:true});
  assert.ok(value.startsWith('自定义消息格式与角色表达。\n\n'));
  assert.match(value,/先完成所需工具及结果核对，再发送最终回复/);
  assert.match(value,/不要只预告尚未执行的操作/);assert.match(value,/当前配置默认结束本轮/);assert.match(value,/若真实工具回执显式声明终止或继续，则以回执为准/);
  assert.match(value,/普通模型 final 文本不会公开送达用户/);
});

test('other terminal tools explain the default and the precedence of an explicit real receipt',()=>{
  const value=toolTerminationDescription({name:'no_reply',description:'无需公开回复时使用。',terminate:true});
  assert.match(value,/成功调用且真实回执未另行声明时结束本轮/);assert.match(value,/若真实工具回执显式声明终止或继续，则以回执为准/);
  assert.doesNotMatch(value,/必须.*send_message/);
});

test('false and dynamic preserve their different configured receipt semantics',()=>{
  const continuing=toolTerminationDescription({name:'send_message',description:'原文',terminate:false});
  assert.match(continuing,/本次调用默认不要求结束本轮/);assert.match(continuing,/若真实工具回执显式声明终止或继续，则以回执为准/);assert.doesNotMatch(continuing,/本调用会结束本轮/);
  const dynamic=toolTerminationDescription({name:'interact_env',description:'原文',terminate:'dynamic'});
  assert.match(dynamic,/由本次真实工具回执动态决定/);assert.match(dynamic,/不要预设一定继续或一定结束/);
});

test('custom descriptions remain byte-identical prefixes regardless of their text or XML',()=>{
  const original='  自定义格式\n<dialog>操作已完成</dialog>\n只读规则与 persona 占位符 {{character_name}}。\n';
  for(const terminate of [true,false,'dynamic']){
    const input={name:'send_message',description:original,terminate};const before=structuredClone(input);
    const result=toolTerminationDescription(input);assert.equal(result.slice(0,original.length),original);assert.deepEqual(input,before);
  }
});

test('missing or unrecognized metadata never invents an ending policy or guesses from description',()=>{
  for(const terminate of [undefined,null,'true','false','worker',0,1])assert.equal(toolTerminationDescription({name:'send_message',description:'本工具执行完成后继续',terminate}),'本工具执行完成后继续');
  assert.equal(toolTerminationDescription({name:'no_reply',description:'原文'}),'原文');
});

test('optional system rules include only the supplied valid tool facts and mutate nothing',()=>{
  const input=[{name:'send_message',terminate:true},{name:'bash',terminate:false},{name:'interact_env',terminate:'dynamic'},{name:'undeclared'},{name:'invalid\nname',terminate:true}];
  const before=structuredClone(input),value=toolTerminationSystemRules(input);
  assert.match(value,/send_message：当前配置默认结束本轮/);assert.match(value,/bash：本工具配置默认继续处理/);assert.match(value,/interact_env：本工具是否结束本轮由本次真实工具回执动态决定/);
  assert.doesNotMatch(value,/undeclared|invalid/);assert.deepEqual(input,before);
  assert.equal(toolTerminationSystemRules([]),'');assert.equal(toolTerminationSystemRules(null),'');
});

test('per-call capable send lets the Agent select progress false or final true and discloses the configured fallback',()=>{
  for(const [terminate,fallback]of [[true,'当前配置默认结束本轮'],[false,'当前配置默认继续处理'],['dynamic','当前配置由真实工具回执动态决定'],[undefined,'使用本轮工具配置与运行时默认值']]){
    const original='自定义 XML 与角色措辞。';
    const value=toolTerminationDescription({name:'send_message',description:original,terminate,perCallTermination:true});
    assert.ok(value.startsWith(original+'\n\n'));assert.match(value,/由你判断当前任务是否已完成/);
    assert.match(value,/最终回复时，显式传 terminate:true/);assert.match(value,/只发送进度或仍需继续调用工具时，显式传 terminate:false/);
    assert.ok(value.includes(fallback));assert.match(value,/省略 terminate 时沿用配置默认值/);
    assert.doesNotMatch(value,/本调用会结束本轮/);
  }
});

test('per-call capability is explicit and scoped to send_message in both description and system contracts',()=>{
  const noReply=toolTerminationDescription({name:'no_reply',terminate:true,perCallTermination:true});assert.doesNotMatch(noReply,/terminate:false/);assert.match(noReply,/成功调用且真实回执未另行声明时结束本轮/);
  const notEnabled=toolTerminationDescription({name:'send_message',terminate:true,perCallTermination:'true'});assert.match(notEnabled,/当前配置默认结束本轮/);assert.doesNotMatch(notEnabled,/由你判断当前任务是否已完成/);
  const system=toolTerminationSystemRules([{name:'send_message',terminate:true,perCallTermination:true},{name:'no_reply',terminate:true}]);
  assert.match(system,/send_message：由你判断当前任务是否已完成/);assert.match(system,/no_reply：本工具配置默认终止/);
});
