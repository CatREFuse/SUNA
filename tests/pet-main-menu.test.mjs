import test from 'node:test';import assert from 'node:assert/strict';import{mkdtemp,writeFile,rm}from'node:fs/promises';import path from'node:path';import{tmpdir}from'node:os';
import{createPetPreferences}from'../desktop/pet-preferences.mjs';
import{petMenuTemplate}from'../desktop/pet-context-menu.mjs';
test('main panel is the first single independent menu entry',()=>{
 let opens=0;const menu=petMenuTemplate({settings:{state:null,expression:null,scale:1,idle:[]},capabilities:{states:[],expressions:[],animations:[]},change(){},chat(){},showMain(){opens++},toggleThrough(){},hide(){},clickThrough:false});
 assert.equal(menu[0].label,'启动主面板');assert.equal(menu.filter(item=>['启动主面板','打开主窗口'].includes(item.label)).length,1);menu[0].click();assert.equal(opens,1);
});
test('peek never performs I/O, retains last success after corrupt data, and cannot mutate cache',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'suna-pet-pref-cache-'));t.after(()=>rm(dir,{recursive:true,force:true}));const file=path.join(dir,'prefs.json'),prefs=createPetPreferences(file);
 assert.equal(prefs.peek('plana').scale,1);await prefs.update('plana',{scale:1.5});assert.equal(prefs.peek('plana').scale,1.5);
 await writeFile(file,'{');await assert.rejects(prefs.get('plana'));assert.equal(prefs.peek('plana').scale,1.5);prefs.peek('plana').scale=2;assert.equal(prefs.peek('plana').scale,1.5);
});
test('unresponsive recovery entry is visible only while explicitly reported',()=>{
 const base={settings:{state:null,expression:null,scale:1,idle:[]},capabilities:{states:[],expressions:[],animations:[]},change(){},chat(){},showMain(){},toggleThrough(){},hide(){},clickThrough:false};
 assert(!petMenuTemplate(base).some(item=>item.label==='重新加载无响应的主面板'));
 let reloads=0;const menu=petMenuTemplate({...base,mainUnresponsive:true,reloadMain:()=>reloads++});assert.equal(menu[0].label,'启动主面板');menu.find(item=>item.label==='重新加载无响应的主面板').click();assert.equal(reloads,1);
});
