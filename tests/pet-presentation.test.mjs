import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createPetPreferences} from '../desktop/pet-preferences.mjs';
import {petMenuTemplate} from '../desktop/pet-context-menu.mjs';
import {defaultPetPresentation,normalizePetPresentation,sideForPet,isPersistentPetState} from '../src/shared/pet-presentation.mjs';
test('preferences serialize changes and persist per-role state, expression, scale and idle order',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'suna-pet-prefs-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const file=path.join(dir,'prefs.json'),store=createPetPreferences(file);
 assert.deepEqual(await store.get('plana'),defaultPetPresentation());
 await Promise.all([store.update('plana',{scale:1.5}),store.update('plana',{state:'MacBook',expression:'happy'}),store.update('arona',{scale:.75}),store.update('plana',{idle:[{animation:'Idle',seconds:5},{animation:'Listen',seconds:30}]})]);
 assert.deepEqual(await createPetPreferences(file).get('plana'),{state:'MacBook',expression:'happy',scale:1.5,idle:[{animation:'Idle',seconds:5},{animation:'Listen',seconds:30}]});
 assert.equal((await store.get('arona')).scale,.75);
 await assert.rejects(store.update('plana',{scale:Infinity}));
 await store.update('plana',{expression:null});assert.equal((await store.get('plana')).expression,null);
 assert.equal(JSON.parse(await readFile(file,'utf8')).arona.scale,.75);
});
test('workArea side detection uses DIP and negative multi-display coordinates',()=>{
 const area={x:-1920,y:-1080,width:1920,height:1055};
 assert.equal(sideForPet({x:-1910,y:-800,width:340,height:420},area),'st_side_left');
 assert.equal(sideForPet({x:-350,y:-800,width:340,height:420},area),'st_side_right');
 assert.equal(sideForPet({x:-900,y:-800,width:340,height:420},area),null);
 assert.equal(sideForPet({x:1280,y:20,width:680,height:840},{x:1280,y:0,width:2560,height:1440}),'st_side_left');
});
test('persistent states exclude touch reactions and side states',()=>{
 for(const name of ['MacBook','Plana_Personal_BedSleep','st_work','state_sleep'])assert.equal(isPersistentPetState(name),true);
 for(const name of ['Headpat','Pickup','st_side_left','Plana_Personal_st_side_right'])assert.equal(isPersistentPetState(name),false);
});
test('native menu exposes supported options and persists reorder/frequency/size changes',()=>{
 let settings=normalizePetPresentation({idle:[{animation:'Idle',seconds:5},{animation:'Listen',seconds:30}]});
 const capabilities={states:[{id:'MacBook',label:'用电脑'},{id:'st_side_left',label:'贴边'}],expressions:[{id:'happy',label:'开心'}],animations:[{id:'Idle',label:'待机'},{id:'Listen',label:'倾听'},{id:'st_side_right',label:'贴边'}]};
 const make=()=>petMenuTemplate({settings,capabilities,change:patch=>{settings=normalizePetPresentation(typeof patch==='function'?patch(settings):{...settings,...patch})}});
 let menu=make();assert.deepEqual(menu.find(i=>i.label==='持续状态').submenu.map(i=>i.label),['自动','用电脑']);
 menu.find(i=>i.label==='持续状态').submenu[1].click();assert.equal(settings.state,'MacBook');
 menu.find(i=>i.label==='表情').submenu[1].click();assert.equal(settings.expression,'happy');
 menu.find(i=>i.label==='大小').submenu.find(i=>i.label==='150%').click();assert.equal(settings.scale,1.5);
 menu=make();const idle=menu.find(i=>i.label==='待机编排').submenu;assert.equal(idle.length,3);
 idle[2].submenu.find(i=>i.label==='向前移动').click();assert.equal(settings.idle[0].animation,'Listen');
 menu=make();menu.find(i=>i.label==='待机编排').submenu[1].submenu.find(i=>i.label==='间隔').submenu.find(i=>i.label==='60 秒').click();assert.equal(settings.idle[0].seconds,60);
 menu=make();menu.find(i=>i.label==='待机编排').submenu[0].click();assert.deepEqual(settings.idle,[]);
});

test('leaving mapped side or manual state resumes idle immediately; stale outfit mappings fall back',async()=>{
 const {createPetMotionSelector}=await import('../src/shared/pet-presentation.mjs');const choose=createPetMotionSelector();
 const has=id=>['Idle','Listen','MacBook','st_side_left'].includes(id),config={state:null,idle:[{animation:'Idle',seconds:30},{animation:'Listen',seconds:60}]};
 assert.equal(choose(config,null,has,0),'Idle');assert.equal(choose(config,null,has,29),'Idle');assert.equal(choose(config,'st_side_left',has,29.1),'st_side_left');
 assert.equal(choose(config,null,has,29.2),'Idle');assert.equal(choose(config,null,has,59.3),'Listen');
 assert.equal(choose({...config,state:'MacBook'},null,has,59.4),'MacBook');assert.equal(choose(config,null,has,59.5),'Idle');
 assert.equal(choose({...config,state:'lost-outfit'},'st_side_right',has,60),'Idle');
 assert.equal(choose({state:'lost',idle:[{animation:'missing',seconds:30}]},null,has,60),null);
});

test('edge stays active after overshoot and chooses the matching monitor work area',()=>{
 const area={x:0,y:0,width:1920,height:1080};
 assert.equal(sideForPet({x:-160,y:300,width:340,height:420},area),'st_side_left');
 assert.equal(sideForPet({x:1840,y:300,width:340,height:420},area),'st_side_right');
 assert.equal(sideForPet({x:1920,y:300,width:340,height:420},{x:1920,y:0,width:1920,height:1080}),'st_side_left');
 assert.equal(sideForPet({x:-2080,y:300,width:340,height:420},{x:-1920,y:0,width:1920,height:1080}),'st_side_left');
 assert.equal(sideForPet({x:30,y:300,width:340,height:420},area),null);
});
