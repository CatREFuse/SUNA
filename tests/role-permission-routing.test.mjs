import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import ts from 'typescript';
import {componentFixture} from './vue-setup-fixture.mjs';
import {managementTargetFromSearch,normalizeManagementTarget} from '../src/ui/management-navigation.mjs';
import {managementFixture} from './fixtures/management-window.mjs';
const source=await fs.readFile(new URL('../src/ui/ManagementApp.vue',import.meta.url),'utf8');
const dispatch=source.slice(source.indexOf('async function dispatchTarget('),source.indexOf('watch(characterEditor,'));
const receive=source.slice(source.indexOf('function receiveTarget('),source.indexOf('function navigate('));
const code=ts.transpileModule(dispatch+'\n'+receive,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
function routing(handler=async()=>true){
 const calls=[];
 const c=vm.createContext({normalizeManagementTarget,ready:{value:true},closed:false,pendingTarget:null,dispatchSequence:0,permissionDispatch:undefined,lastRequest:0,section:{value:'plugins'},diagnosticsOpen:{value:false},state:{value:{characters:[{id:'a'},{id:'b'}]}},characterEditor:{value:{async openPermissionTarget(...args){calls.push(args);return handler(...args)}}},nextTick:async()=>{},refresh:async()=>{}});
 vm.runInContext(code,c);return{c,calls};
}
const drain=()=>new Promise(resolve=>setImmediate(resolve));
test('legacy links resolve to the same role panel as IPC and the numbered delivery drains once',async()=>{
 const expected=managementTargetFromSearch('?roleSettings=permissions&characterId=a&permissionTool=screenshot');
 const fixture=managementFixture();await fixture.navigation.openSettings({tab:'screen',characterId:'a'});const win=fixture.windows[0];win.finish();
 const target=win.sent[0][1];assert.equal(target.characterId,expected.characterId);assert.equal(target.roleSettingsTarget.tool,expected.roleSettingsTarget.tool);
 const {c,calls}=routing();c.receiveTarget(target);c.receiveTarget(target);await drain();
 assert.equal(calls.length,1);assert.equal(calls[0][0].characterId,'a');assert.equal(c.section.value,'characters');
});
test('latest role delivery runs after the previous dirty confirmation and a stale delivery is ignored',async()=>{
 let finish;const {c,calls}=routing(()=>new Promise(resolve=>{finish=resolve}));
 const request=(id,requestId)=>({section:'characters',characterId:id,roleSettingsTarget:{characterId:id,tab:'permissions',requestId},requestId});
 c.receiveTarget(request('a',1));await drain();
 c.receiveTarget(request('b',2));await drain();assert.equal(calls.length,1);assert.equal(calls[0][1](),false);
 finish(false);await drain();assert.equal(calls.length,2);assert.equal(calls[1][0].characterId,'b');assert.equal(calls[1][1](),true);finish(true);await drain();
 c.receiveTarget(request('a',1));await drain();assert.equal(calls.length,2);
});
test('unknown native role fails its ownership check before any manager opens',async()=>{
 const fixture=managementFixture();await assert.rejects(fixture.navigation.openRoleSettings({characterId:'missing',tab:'permissions'}),/角色不存在/);assert.equal(fixture.windows.length,0);
});
test('native role target cancellation or permission pending preserves selected role and target',async t=>{
 const {ui}=await componentFixture(t,'views/CharactersView.vue',{state:{characters:[{id:'a',name:'甲'},{id:'b',name:'乙'}],settings:{},conversations:[],prompts:[]}});
 ui.rolePermissionEditor.value={confirmLeave:async()=>false};
 assert.equal(await ui.openPermissionTarget({characterId:'b',tab:'permissions',tool:'screenshot'}),false);assert.equal(ui.selected.value,'a');assert.equal(ui.rolePermissionTarget.value,undefined);
 ui.rolePermissionEditor.value={confirmLeave:async()=>true};ui.rolePromptEditor.value={confirmLeave:async()=>false};
 assert.equal(await ui.openPermissionTarget({characterId:'b',tab:'permissions'}),false);assert.equal(ui.selected.value,'a');assert.equal(ui.rolePermissionTarget.value,undefined);
 ui.rolePromptEditor.value={confirmLeave:async()=>true};assert.equal(await ui.openPermissionTarget({characterId:'b',tab:'permissions'},()=>false),false);assert.equal(ui.selected.value,'a');
});
test('system settings contains no role permission component and retains shared native tools',async()=>{
 const settings=await fs.readFile(new URL('../src/ui/views/SettingsView.vue',import.meta.url),'utf8');assert.doesNotMatch(settings,/<PermissionSettings/);assert.match(settings,/<RuntimeNativeTools/);assert.doesNotMatch(settings,/id:'permissions',label/);
 const editor=await fs.readFile(new URL('../src/ui/components/PermissionSettings.vue',import.meta.url),'utf8');assert.doesNotMatch(editor,/aria-label="权限角色"/);assert.match(editor,/采用当前权限策略后，此会话可能恢复截图权限/);assert.match(editor,/确认采用当前权限策略/);
});
