import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {componentFixture,settle} from './vue-setup-fixture.mjs';
const settings=(version=4,appearance={transparency:50,blur:'system'},accentColor='#38bdf8')=>({version,appearance,accentColor,theme:'dark'});
async function fixture(t,value=settings()){return componentFixture(t,'views/SettingsView.vue',{state:{settings:value},runtime:{mode:'bundled'},active:false});}

test('appearance saves color separately from window effect fields with captured CAS and keeps drafts on failure',async t=>{
 const {ui,calls,events}=await fixture(t);ui.appearanceForm.value.transparency=75;ui.appearanceForm.value.accentColor='#a855f7';const saving=ui.saveAppearance();
 assert.deepEqual(calls[0].body,{appearance:{transparency:75,blur:'system'},accentColor:'#a855f7',expectedVersion:4});assert.equal(calls[0].method,'PATCH');assert.equal(await ui.saveAppearance(),false);assert.equal(calls.length,1);
 calls[0].reject(new Error('Version conflict'));assert.equal(await saving,false);assert.equal(ui.appearanceDirty.value,true);assert.equal(ui.appearanceForm.value.transparency,75);assert.equal(ui.appearanceForm.value.accentColor,'#a855f7');assert.equal(ui.appearanceVersion.value,4);assert.ok(ui.appearanceError.value);assert.equal(events.some(e=>e[0]==='refresh'),false);
});

test('unsupported or malformed save receipts never confirm color, effects or version',async t=>{
 const {ui,calls,events}=await fixture(t);ui.appearanceForm.value.accentColor='#22c55e';
 for(const response of [{version:5}, {...settings(5),accentColor:undefined},settings(5,undefined,'#bad'),settings(5,{transparency:101,blur:'system'}),settings(5,{transparency:-1,blur:'off'}),settings(5,{transparency:50.5,blur:'off'}),settings(5,{transparency:50,blur:'unknown'})]){
  const saving=ui.saveAppearance();await settle(calls.at(-1),response);assert.equal(await saving,false);assert.equal(ui.appearanceForm.value.accentColor,'#22c55e');assert.equal(ui.appearanceDirty.value,true);assert.equal(ui.appearanceVersion.value,4);assert.ok(ui.appearanceError.value);
 }
 assert.equal(events.some(e=>e[0]==='refresh'),false);
});

test('confirmed appearance values clear the draft and concurrent color edits remain pending',async t=>{
 const {ui,calls,props}=await fixture(t);ui.appearanceForm.value.blur='off';ui.appearanceForm.value.accentColor='#ef4444';const saving=ui.saveAppearance();ui.appearanceForm.value.transparency=80;ui.appearanceForm.value.accentColor='#22c55e';
 await settle(calls[0],settings(5,{transparency:50,blur:'off'},'#ef4444'));assert.equal(await saving,true);assert.equal(ui.appearanceForm.value.transparency,80);assert.equal(ui.appearanceForm.value.accentColor,'#22c55e');assert.equal(ui.appearanceDirty.value,true);assert.equal(ui.appearanceVersion.value,5);
 props.state={settings:settings(6,{transparency:35,blur:'system'},'#6366f1')};await nextTick();assert.equal(ui.appearanceForm.value.accentColor,'#22c55e');ui.discardAppearance();assert.equal(ui.appearanceForm.value.transparency,35);assert.equal(ui.appearanceForm.value.accentColor,'#6366f1');assert.equal(ui.appearanceVersion.value,6);assert.equal(ui.appearanceDirty.value,false);
 props.state={settings:settings(7,{transparency:60,blur:'off'},'#ec4899')};await nextTick();assert.equal(ui.appearanceForm.value.transparency,60);assert.equal(ui.appearanceForm.value.blur,'off');assert.equal(ui.appearanceForm.value.accentColor,'#ec4899');assert.equal(ui.appearanceVersion.value,7);
});

test('missing legacy color displays the default and saves only after the backend advertises color support',async t=>{
 const legacy=settings();delete legacy.accentColor;const {ui,calls,props}=await fixture(t,legacy);assert.equal(ui.appearanceForm.value.accentColor,'#38bdf8');assert.equal(ui.appearanceDirty.value,false);
 assert.equal(ui.accentSupported.value,false);assert.equal(await ui.saveAppearance(),false);assert.equal(calls.length,0);
 props.state={settings:settings()};await nextTick();assert.equal(ui.accentSupported.value,true);
 ui.appearanceForm.value.accentColor='#A855F7';const saving=ui.saveAppearance();await settle(calls[0],settings(5,{transparency:50,blur:'system'},'#a855f7'));assert.equal(await saving,true);assert.equal(ui.appearanceForm.value.accentColor,'#a855f7');assert.equal(ui.appearanceDirty.value,false);
});


test('old or malformed backend capabilities block all appearance writes and recovery preserves drafts',async t=>{
 const {ui,calls,props}=await fixture(t);ui.appearanceForm.value.accentColor='#22c55e';ui.appearanceForm.value.blur='off';ui.appearanceForm.value.transparency=83;
 for(const accentColor of [undefined,'#bad','invalid']){
  props.state={settings:{...settings(5),accentColor}};await nextTick();assert.equal(ui.accentSupported.value,false);
  assert.equal(await ui.saveAppearance(),false);assert.equal(calls.length,0);assert.match(ui.appearanceError.value,/不支持|更新|升级/);
  assert.equal(ui.appearanceForm.value.accentColor,'#22c55e');assert.equal(ui.appearanceForm.value.blur,'off');assert.equal(ui.appearanceForm.value.transparency,83);assert.equal(ui.appearanceDirty.value,true);assert.equal(ui.appearanceVersion.value,4);
 }
 props.state={settings:settings(6,{transparency:42,blur:'system'},'#6366f1')};await nextTick();assert.equal(ui.accentSupported.value,true);assert.equal(ui.appearanceForm.value.accentColor,'#22c55e');assert.equal(ui.appearanceForm.value.transparency,83);assert.equal(ui.appearanceVersion.value,4);
 ui.discardAppearance();assert.equal(ui.appearanceForm.value.accentColor,'#6366f1');assert.equal(ui.appearanceForm.value.transparency,42);assert.equal(ui.appearanceVersion.value,6);assert.equal(ui.appearanceDirty.value,false);
 ui.appearanceForm.value.accentColor='#ef4444';const saving=ui.saveAppearance();assert.equal(calls[0].body.expectedVersion,6);await settle(calls[0],settings(7,{transparency:42,blur:'system'},'#ef4444'));assert.equal(await saving,true);assert.equal(ui.appearanceDirty.value,false);
});

function editAppearance(ui){ui.appearanceForm.value={transparency:72,blur:'off',accentColor:'#22c55e',accentTextMode:'auto'};}
function unchangedDraft(ui,baseline,...versions){const version=versions.length?versions[0]:4;assert.equal(ui.appearanceBaseline.value,baseline);assert.equal(ui.appearanceVersion.value,version);assert.equal(ui.appearanceDirty.value,true);assert.deepEqual(JSON.parse(JSON.stringify(ui.appearanceForm.value)),{transparency:72,blur:'off',accentColor:'#22c55e',accentTextMode:'auto'});assert.match(ui.appearanceError.value,/未确认|重新读取/);}

test('valid but mismatched color, transparency or blur receipts never confirm a different submitted change',async t=>{
 for(const response of [settings(5,{transparency:72,blur:'off'},'#ef4444'),settings(5,{transparency:71,blur:'off'},'#22c55e'),settings(5,{transparency:72,blur:'system'},'#22c55e')]){
  const {ui,calls,events}=await fixture(t);editAppearance(ui);const baseline=ui.appearanceBaseline.value,saving=ui.saveAppearance();await settle(calls[0],response);assert.equal(await saving,false);unchangedDraft(ui,baseline);assert.equal(calls.length,1);assert.equal(events.some(([name])=>name==='refresh'),false);
 }
});

test('same, old, fractional, missing or unsafe receipt versions cannot confirm a pending appearance write',async t=>{
 for(const version of [4,3,4.5,undefined,Number.MAX_SAFE_INTEGER+1]){
  const {ui,calls,events}=await fixture(t);editAppearance(ui);const baseline=ui.appearanceBaseline.value,saving=ui.saveAppearance();const response=settings(5,{transparency:72,blur:'off'},'#22c55e');response.version=version;
  await settle(calls[0],response);assert.equal(await saving,false,`receipt version ${version}`);unchangedDraft(ui,baseline);assert.equal(calls.length,1);assert.equal(events.some(([name])=>name==='refresh'),false);
 }
});

test('an invalid captured CAS version prevents the appearance request entirely',async t=>{
 for(const version of [-1,1.5,undefined,Number.MAX_SAFE_INTEGER+1]){
  const value=settings();value.version=version;const {ui,calls}=await fixture(t,value);editAppearance(ui);const baseline=ui.appearanceBaseline.value;
  const saving=ui.saveAppearance();if(calls.length)await settle(calls[0],settings(5,{transparency:72,blur:'off'},'#22c55e'));assert.equal(await saving,false);assert.equal(calls.length,0);unchangedDraft(ui,baseline,version);
 }
});

test('capability loss or a newer snapshot while awaiting a receipt cannot erase the pending draft',async t=>{
 for(const latest of [{...settings(5),accentColor:undefined},settings(6,{transparency:72,blur:'off'},'#22c55e'),settings(5,{transparency:72,blur:'off'},'#ef4444'),settings(5,{transparency:71,blur:'off'},'#22c55e'),settings(5,{transparency:72,blur:'system'},'#22c55e')]){
  const {ui,calls,props,events}=await fixture(t);editAppearance(ui);const baseline=ui.appearanceBaseline.value,saving=ui.saveAppearance();props.state={settings:latest};await nextTick();
  await settle(calls[0],settings(5,{transparency:72,blur:'off'},'#22c55e'));assert.equal(await saving,false);unchangedDraft(ui,baseline);assert.equal(calls.length,1);assert.equal(events.some(([name])=>name==='refresh'),false);
 }
});

test('a matching same-version snapshot and canonical color receipt can confirm while later local edits stay dirty',async t=>{
 const {ui,calls,props,events}=await fixture(t);editAppearance(ui);ui.appearanceForm.value.accentColor='#22C55E';const saving=ui.saveAppearance();
 props.state={settings:settings(5,{transparency:72,blur:'off'},'#22c55e')};ui.appearanceForm.value.accentColor='#a855f7';ui.appearanceForm.value.transparency=64;await nextTick();
 await settle(calls[0],settings(5,{transparency:72,blur:'off'},'#22c55e'));assert.equal(await saving,true);assert.equal(ui.appearanceVersion.value,5);assert.equal(ui.appearanceForm.value.accentColor,'#a855f7');assert.equal(ui.appearanceForm.value.transparency,64);assert.equal(ui.appearanceDirty.value,true);assert.equal(events.filter(([name])=>name==='refresh').length,1);
});

const copy=value=>JSON.parse(JSON.stringify(value));
function appearanceSnapshot(ui){return {draft:copy(ui.appearanceForm.value),baseline:ui.appearanceBaseline.value,version:ui.appearanceVersion.value};}
function assertAppearanceUnchanged(ui,before){assert.deepEqual(copy(ui.appearanceForm.value),before.draft);assert.equal(ui.appearanceBaseline.value,before.baseline);assert.equal(ui.appearanceVersion.value,before.version);}

test('conflict recovery reads without adopting, then explicitly rebases only untouched fields before a separate save',async t=>{
 const {ui,calls,props,events}=await fixture(t);ui.appearanceForm.value.accentColor='#22c55e';props.state={settings:{...settings(5),theme:'light'}};await nextTick();const before=appearanceSnapshot(ui);
 const saving=ui.saveAppearance();assert.equal(calls[0].body.expectedVersion,4);calls[0].reject(Object.assign(new Error('版本冲突'),{status:409}));assert.equal(await saving,false);assertAppearanceUnchanged(ui,before);
 const reading=ui.reloadAppearance();assert.equal(calls[1].url,'/settings');assert.equal(calls[1].body,undefined);assert.equal(calls[1].method??'GET','GET');
 await settle(calls[1],settings(6,{transparency:35,blur:'off'},'#6366f1'));assert.equal(await reading,true);assertAppearanceUnchanged(ui,before);assert.equal(calls.length,2);assert.equal(events.filter(([name])=>name==='refresh').length,1);
 assert.equal(ui.keepAppearanceWithLatestVersion(),true);assert.deepEqual(copy(ui.appearanceForm.value),{transparency:35,blur:'off',accentColor:'#22c55e',accentTextMode:'auto'});assert.equal(ui.appearanceVersion.value,6);assert.equal(ui.appearanceError.value,'');assert.equal(ui.appearanceLatest.value,undefined);assert.equal(calls.length,2);
 const retry=ui.saveAppearance();assert.deepEqual(calls[2].body,{appearance:{transparency:35,blur:'off'},accentColor:'#22c55e',expectedVersion:6});await settle(calls[2],settings(7,{transparency:35,blur:'off'},'#22c55e'));assert.equal(await retry,true);assert.equal(ui.appearanceDirty.value,false);assert.equal(calls.length,3);
});

test('failed, invalid and stale reloads preserve the complete captured draft and never write',async t=>{
 const {ui,calls}=await fixture(t);editAppearance(ui);const before=appearanceSnapshot(ui);
 const failing=ui.reloadAppearance();calls.at(-1).reject(new Error('读取失败'));assert.equal(await failing,false);assertAppearanceUnchanged(ui,before);
 for(const response of [settings(3),settings(5,{transparency:50,blur:'off'},'bad'),settings(5,{transparency:101,blur:'off'}),settings(5,{transparency:50,blur:'bad'}),{...settings(5),version:4.5},{...settings(5),version:Number.MAX_SAFE_INTEGER+1}]){
  const reading=ui.reloadAppearance();await settle(calls.at(-1),response);assert.equal(await reading,false);assertAppearanceUnchanged(ui,before);assert.ok(ui.appearanceError.value);
 }
 assert.ok(calls.every(call=>call.url==='/settings'&&call.body===undefined&&(call.method??'GET')==='GET'));
});

test('edits made while a reload is pending are retained and participate in explicit field-level rebase',async t=>{
 const {ui,calls}=await fixture(t);ui.appearanceForm.value.accentColor='#22c55e';const reading=ui.reloadAppearance();ui.appearanceForm.value.transparency=83;const before=appearanceSnapshot(ui);
 await settle(calls[0],settings(6,{transparency:35,blur:'off'},'#6366f1'));assert.equal(await reading,true);assertAppearanceUnchanged(ui,before);
 assert.equal(ui.keepAppearanceWithLatestVersion(),true);assert.deepEqual(copy(ui.appearanceForm.value),{transparency:83,blur:'off',accentColor:'#22c55e',accentTextMode:'auto'});assert.equal(ui.appearanceVersion.value,6);assert.equal(ui.appearanceDirty.value,true);assert.equal(calls.length,1);assert.equal(calls[0].body,undefined);
});

test('a snapshot newer than the staged read blocks rebase until another explicit read',async t=>{
 const {ui,calls,props}=await fixture(t);ui.appearanceForm.value.accentColor='#22c55e';const reading=ui.reloadAppearance();await settle(calls[0],settings(6,{transparency:35,blur:'off'},'#6366f1'));assert.equal(await reading,true);
 props.state={settings:settings(7,{transparency:42,blur:'system'},'#ef4444')};await nextTick();const before=appearanceSnapshot(ui);
 assert.equal(ui.keepAppearanceWithLatestVersion(),false);assertAppearanceUnchanged(ui,before);assert.ok(ui.appearanceError.value);assert.equal(calls.length,1);
 const rereading=ui.reloadAppearance();await settle(calls[1],settings(7,{transparency:42,blur:'system'},'#ef4444'));assert.equal(await rereading,true);assert.equal(ui.keepAppearanceWithLatestVersion(),true);assert.deepEqual(copy(ui.appearanceForm.value),{transparency:42,blur:'system',accentColor:'#22c55e',accentTextMode:'auto'});assert.equal(ui.appearanceVersion.value,7);assert.ok(calls.every(call=>call.body===undefined));
});

test('discard takes the newer staged read or snapshot and clears recovery state',async t=>{
 const {ui,calls,props}=await fixture(t);ui.appearanceForm.value.accentColor='#22c55e';let reading=ui.reloadAppearance();await settle(calls[0],settings(6,{transparency:35,blur:'off'},'#6366f1'));assert.equal(await reading,true);ui.discardAppearance();
 assert.deepEqual(copy(ui.appearanceForm.value),{transparency:35,blur:'off',accentColor:'#6366f1',accentTextMode:'auto'});assert.equal(ui.appearanceVersion.value,6);assert.equal(ui.appearanceLatest.value,undefined);assert.equal(ui.appearanceDirty.value,false);
 ui.appearanceForm.value.accentColor='#22c55e';reading=ui.reloadAppearance();await settle(calls[1],settings(6,{transparency:35,blur:'off'},'#6366f1'));assert.equal(await reading,true);props.state={settings:settings(7,{transparency:42,blur:'system'},'#ef4444')};await nextTick();ui.discardAppearance();
 assert.deepEqual(copy(ui.appearanceForm.value),{transparency:42,blur:'system',accentColor:'#ef4444',accentTextMode:'auto'});assert.equal(ui.appearanceVersion.value,7);assert.equal(ui.appearanceLatest.value,undefined);assert.equal(ui.appearanceDirty.value,false);assert.ok(calls.every(call=>call.body===undefined));
});

const modeSettings=(mode='auto',version=4,theme='dark',accentColor='#38bdf8')=>({...settings(version,undefined,accentColor),theme,accentTextMode:mode});
test('all three foreground modes save with appearance CAS and survive a fresh editor and theme change',async t=>{
 for(const mode of ['dark','light','auto']){
  const {ui,calls,props}=await fixture(t,modeSettings());assert.equal(ui.accentTextModeSupported.value,true);
  ui.appearanceForm.value.accentTextMode=mode;ui.appearanceForm.value.accentColor='#a855f7';const saving=ui.saveAppearance();
  assert.deepEqual(calls[0].body,{appearance:{transparency:50,blur:'system'},accentColor:'#a855f7',accentTextMode:mode,expectedVersion:4});
  const receipt=modeSettings(mode,5,'light','#a855f7');await settle(calls[0],receipt);assert.equal(await saving,true);assert.equal(ui.appearanceDirty.value,false);
  const restored=await fixture(t,receipt);assert.equal(restored.ui.appearanceForm.value.accentTextMode,mode);
  props.state={settings:modeSettings(mode,6,'dark','#22c55e')};await nextTick();assert.equal(ui.appearanceForm.value.accentTextMode,mode);assert.equal(ui.appearanceForm.value.accentColor,'#22c55e');
 }
});
test('legacy or malformed mode support falls back to auto without attaching the new field to old appearance writes',async t=>{
 for(const mode of [undefined,null,'invalid']){
  const old={...settings(),...(mode===undefined?{}:{accentTextMode:mode})};const {ui,calls}=await fixture(t,old);
  assert.equal(ui.accentTextModeSupported.value,false);assert.equal(ui.appearanceForm.value.accentTextMode,'auto');
  ui.appearanceForm.value.transparency=61;const saving=ui.saveAppearance();assert.equal('accentTextMode' in calls[0].body,false);
  await settle(calls[0],{...old,version:5,appearance:{transparency:61,blur:'system'}});assert.equal(await saving,true);
  ui.appearanceForm.value.accentTextMode='light';assert.equal(await ui.saveAppearance(),false);assert.equal(calls.length,1);assert.equal(ui.appearanceForm.value.accentTextMode,'light');assert.equal(ui.appearanceDirty.value,true);
 }
});
test('canonical mode support requires an exact confirmed mode, never accepting missing or mismatched receipts',async t=>{
 for(const mode of [undefined,null,'invalid','auto','dark']){
  const {ui,calls,events}=await fixture(t,modeSettings());ui.appearanceForm.value.accentTextMode='light';const baseline=ui.appearanceBaseline.value,saving=ui.saveAppearance();
  const receipt=modeSettings(mode,5);if(mode===undefined)delete receipt.accentTextMode;
  await settle(calls[0],receipt);assert.equal(await saving,false);assert.equal(ui.appearanceForm.value.accentTextMode,'light');assert.equal(ui.appearanceDirty.value,true);assert.equal(ui.appearanceVersion.value,4);assert.equal(ui.appearanceBaseline.value,baseline);assert.equal(events.some(([name])=>name==='refresh'),false);
 }
 // Even auto needs explicit confirmation when the new backend advertised support.
 const {ui,calls}=await fixture(t,modeSettings());ui.appearanceForm.value.transparency=60;const saving=ui.saveAppearance();await settle(calls[0],settings(5,{transparency:60,blur:'system'}));assert.equal(await saving,false);
});
test('mode drafts survive network failure, support loss and edits made during a successful save',async t=>{
 const {ui,calls,props}=await fixture(t,modeSettings());ui.appearanceForm.value.accentTextMode='light';let saving=ui.saveAppearance();calls[0].reject(new Error('保存失败'));assert.equal(await saving,false);assert.equal(ui.appearanceForm.value.accentTextMode,'light');
 saving=ui.saveAppearance();props.state={settings:settings(5)};await nextTick();await settle(calls[1],modeSettings('light',5));assert.equal(await saving,false);assert.equal(ui.appearanceForm.value.accentTextMode,'light');assert.equal(ui.appearanceVersion.value,4);
 props.state={settings:modeSettings()};await nextTick();saving=ui.saveAppearance();ui.appearanceForm.value.accentTextMode='dark';await settle(calls[2],modeSettings('light',5));assert.equal(await saving,true);assert.equal(ui.appearanceForm.value.accentTextMode,'dark');assert.equal(ui.appearanceDirty.value,true);assert.equal(JSON.parse(ui.appearanceBaseline.value).accentTextMode,'light');
});
test('mode conflict recovery rebases only untouched fields and discard explicitly adopts the latest mode',async t=>{
 const {ui,calls,props}=await fixture(t,modeSettings());ui.appearanceForm.value.accentTextMode='light';let reading=ui.reloadAppearance();await settle(calls[0],modeSettings('dark',6,'light','#ef4444'));assert.equal(await reading,true);
 assert.equal(ui.keepAppearanceWithLatestVersion(),true);assert.equal(ui.appearanceForm.value.accentTextMode,'light');assert.equal(ui.appearanceForm.value.accentColor,'#ef4444');assert.equal(ui.appearanceVersion.value,6);
 props.state={settings:modeSettings('dark',6,'light','#ef4444')};await nextTick();ui.discardAppearance();assert.equal(ui.appearanceForm.value.accentTextMode,'dark');
 ui.appearanceForm.value.accentColor='#22c55e';reading=ui.reloadAppearance();await settle(calls[1],modeSettings('dark',7));assert.equal(await reading,true);assert.equal(ui.keepAppearanceWithLatestVersion(),true);assert.equal(ui.appearanceForm.value.accentTextMode,'dark');assert.equal(ui.appearanceForm.value.accentColor,'#22c55e');
});

test('a supported-mode reload cannot erase a manual baseline through a missing or malformed field',async t=>{
 for(const mode of [undefined,null,'invalid']){
  const {ui,calls,props}=await fixture(t,modeSettings('dark'));ui.appearanceForm.value.blur='off';const before=appearanceSnapshot(ui),reading=ui.reloadAppearance();
  props.state={settings:settings(6)};await nextTick();const receipt=modeSettings(mode,6);if(mode===undefined)delete receipt.accentTextMode;
  await settle(calls[0],receipt);assert.equal(await reading,false);assertAppearanceUnchanged(ui,before);assert.equal(ui.appearanceLatest.value,undefined);assert.equal(ui.appearanceForm.value.accentTextMode,'dark');
  ui.appearanceLatest.value=receipt;assert.equal(ui.keepAppearanceWithLatestVersion(),false);assertAppearanceUnchanged(ui,before);
 }
});
