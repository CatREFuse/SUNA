import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import ts from 'typescript';
import {parse} from '@vue/compiler-sfc';
import {ref,watch,nextTick,effectScope} from 'vue';
import {createAccentPalette,isAccentColor} from '../src/ui/accent-color.mjs';

// Execute the actual theme function and its actual Vue watchers from each window.
for(const file of ['App.vue','ManagementApp.vue'])test(`${file}: scalar theme watchers ignore equal replacement snapshots and apply each mode change once`,async t=>{
 const {descriptor}=parse(await fs.readFile(new URL('../src/ui/'+file,import.meta.url),'utf8'));
 const source=ts.createSourceFile(file,descriptor.scriptSetup.content,ts.ScriptTarget.Latest,true,ts.ScriptKind.TS);
 const desktop=source.statements.find(node=>ts.isVariableStatement(node)&&node.declarationList.declarations.some(declaration=>declaration.name.getText(source)==='desktop'));
 const fn=source.statements.find(node=>ts.isFunctionDeclaration(node)&&node.name?.text==='theme');
 const watchers=source.statements.filter(node=>ts.isExpressionStatement(node)&&ts.isCallExpression(node.expression)&&node.expression.expression.getText(source)==='watch'&&node.expression.arguments[1]?.getText(source)==='theme');
 assert.ok(desktop);assert.ok(fn);assert.equal(watchers.length,1,'a single watcher batches theme/color/mode snapshot changes');
 const values=new Map(),nativeCalls=[],state=ref({settings:{theme:'dark',accentColor:'#6366f1',accentTextMode:'auto'}});
 const context=vm.createContext({state,watch,designPreview:false,createAccentPalette,isAccentColor,media:{matches:false},themeMedia:{matches:false},document:{documentElement:{dataset:{},style:{setProperty:(key,value)=>values.set(key,value),removeProperty:key=>values.delete(key)}}},window:{sandbook:{setTheme:async value=>{nativeCalls.push(value);}}}});
 const code=ts.transpileModule([desktop,fn,...watchers].map(node=>node.getText(source)).join('\n')+'\ntheme();',{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
 const scope=effectScope();t.after(()=>scope.stop());scope.run(()=>vm.runInContext(code,context));assert.equal(nativeCalls.length,1);assert.equal(values.get('--on-accent'),'#000000');
 for(let i=0;i<3;i++){state.value={settings:{...state.value.settings}};await nextTick();}assert.equal(nativeCalls.length,1,'snapshot identity alone causes no extra native/theme application');
 state.value.settings.accentTextMode='light';await nextTick();assert.equal(nativeCalls.length,2);assert.equal(values.get('--on-accent'),'#ffffff');assert.equal(values.get('--sand-bg-accent-primary'),'#6366f1');
 state.value.settings.accentTextMode='dark';await nextTick();assert.equal(nativeCalls.length,3);assert.equal(values.get('--on-accent'),'#000000');
 state.value={settings:{theme:'light',accentColor:'#000000',accentTextMode:'light'}};await nextTick();assert.equal(nativeCalls.length,4);assert.equal(values.get('--on-accent'),'#ffffff');assert.equal(context.document.documentElement.dataset.theme,'light');
 state.value={settings:{theme:'dark',accentColor:'#ffffff',accentTextMode:'dark'}};await nextTick();assert.equal(nativeCalls.length,5);assert.equal(values.get('--on-accent'),'#000000');
 delete state.value.settings.accentTextMode;await nextTick();assert.equal(nativeCalls.length,6);assert.equal(values.get('--on-accent'),'#000000');
 state.value.settings.accentColor='#000000';await nextTick();assert.equal(nativeCalls.length,7);assert.equal(values.get('--on-accent'),'#ffffff');
 state.value={settings:{...state.value.settings}};await nextTick();assert.equal(nativeCalls.length,7);
});
