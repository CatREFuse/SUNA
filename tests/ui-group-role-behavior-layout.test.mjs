import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs/promises';import {parse} from '@vue/compiler-dom';
const ast=parse((await fs.readFile(new URL('../src/ui/views/CharactersView.vue',import.meta.url),'utf8')).match(/<template>([\s\S]*?)<\/template>\s*<style/)[1]);
function all(node,out=[]){out.push(node);for(const child of node.children??[])all(child,out);return out}
test('the existing quotation control belongs to the named group with once-per-turn copy',()=>{
 const group=all(ast).find(n=>n.tag==='fieldset'&&n.props.some(p=>p.name==='if'&&p.exp?.content==='supportsGroupReply'));assert.ok(group);const nodes=all(group),legend=nodes.find(n=>n.tag==='legend');assert.equal(legend.children[0].content,'群聊行为');const toggles=nodes.filter(n=>n.tag==='ToggleSwitch');assert.equal(toggles.length,1);assert.ok(toggles[0].props.some(p=>p.name==='model'&&p.exp?.content==='replyToTrigger'));assert.ok(toggles[0].props.some(p=>p.name==='aria-label'&&p.value?.content==='引用触发消息'));assert.ok(nodes.some(n=>n.type===2&&n.content==='每轮回复仅引用一次触发消息。'));
});
