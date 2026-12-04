import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import ts from 'typescript';
const source=await readFile(new URL('../src/ui/App.vue',import.meta.url),'utf8');
const code=ts.transpileModule(source.slice(source.indexOf('function panelKey('),source.indexOf('function keydown(')),{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
test('drawer Escape respects composition and active modal ownership before closing a real overlay',()=>{
 let closed=0,prevented=0;
 const context={compact:{value:true},sideOverlay:{value:true},modalOpen:{value:false},closePanel(){closed++}};
 vm.runInNewContext(code,context);
 const event=patch=>({key:'Escape',preventDefault(){prevented++},...patch});
 context.panelKey(event({isComposing:true}));context.panelKey(event({keyCode:229}));assert.equal(closed,0);assert.equal(prevented,0);
 context.modalOpen.value=true;context.panelKey(event({}));assert.equal(closed,0,'the top modal owns Escape');
 context.modalOpen.value=false;context.panelKey(event({}));assert.equal(closed,1);assert.equal(prevented,1);
 context.sideOverlay.value=false;context.panelKey(event({}));assert.equal(closed,1);
});
