import test from 'node:test';import assert from 'node:assert/strict';
import {adoptMessageText} from '../src/ui/message-text-entity.mjs';
const host=()=>({childNodes:[],get firstChild(){return this.childNodes[0]},replaceChildren(...nodes){this.childNodes=nodes}});
test('the same entity is adopted after flight, preserved through ACK HTML updates and never stolen while flying',()=>{
 let writes=0;const entity={style:{},set innerHTML(v){this.html=v;writes++}},a=host(),b=host();
 adoptMessageText(a,{node:entity,active:false,html:'<p>text</p>'});assert.equal(a.childNodes.length,0);assert.equal(writes,0);
 adoptMessageText(a,{node:entity,active:true,html:'<p>text</p>'});assert.equal(a.firstChild,entity);assert.equal(writes,1);
 a.childNodes=['Vue ACK render'];adoptMessageText(a,{node:entity,active:true,html:'<p>text</p>'});assert.equal(a.firstChild,entity);assert.equal(writes,1,'same content does not recreate inner glyph nodes');
 adoptMessageText(b,{node:entity,active:true,html:'<p><strong>text</strong></p>'});assert.equal(b.firstChild,entity);assert.equal(writes,2);assert.equal(entity.html,'<p><strong>text</strong></p>');
});

test('plain multiline text preserves its original glyph node at landing',()=>{let writes=0;const glyph={},entity={style:{},textContent:'one\ntwo',childNodes:[glyph],set innerHTML(value){writes++;this.childNodes=[]}},target=host();adoptMessageText(target,{node:entity,active:true,text:'one\ntwo',html:'<p>one<br>\ntwo</p>\n'});assert.equal(target.firstChild,entity);assert.equal(entity.childNodes[0],glyph);assert.equal(writes,0);assert.equal(entity.style.whiteSpace,'pre-wrap')});
