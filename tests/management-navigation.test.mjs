import test from 'node:test';
import assert from 'node:assert/strict';
import {managementDestination,managementUrl,settingsDestination,validateManagementOwnership,requireApplicationFrame,conversationDestination} from '../desktop/management-target.mjs';
import {managementFixture} from './fixtures/management-window.mjs';

test('management targets are narrow plain records and reject arbitrary locations and accessors',()=>{
 assert.deepEqual(managementDestination(),{section:'characters'});
 let read=false;for(const input of [null,[],{section:'unknown'},{section:'channels',url:'https://evil.invalid'},{section:'settings',settingsTarget:{tab:'model',token:'secret'}},{section:'characters',characterId:''},{section:'channels',conversationId:'group-a'},{section:'characters',requestId:4},{section:'characters',get characterId(){read=true;return 'a'}},Object.assign(Object.create({inherited:true}),{section:'characters'})])assert.throws(()=>managementDestination(input));
 assert.equal(read,false);
 assert.throws(()=>conversationDestination('bad\n-id'));
 assert.equal(conversationDestination('group-a'),'group-a');
});
test('legacy permission settings become role management, preserving concrete source scope',()=>{
 assert.deepEqual(managementDestination({section:'settings',settingsTarget:{tab:'screen',characterId:'a',permissionAccountId:'acc-a',permissionConversationId:'group-a'}}),{section:'characters',characterId:'a',roleSettingsTarget:{characterId:'a',tab:'permissions',tool:'screenshot',accountId:'acc-a',conversationId:'group-a'}});
 assert.throws(()=>managementDestination({section:'settings',characterId:'b',settingsTarget:{tab:'screen',characterId:'a'}}));
 assert.throws(()=>managementDestination({section:'plugins',settingsTarget:{tab:'model'}}));
 assert.throws(()=>managementDestination({section:'settings',roleSettingsTarget:{characterId:'a',tab:'permissions'}}));
});
test('manager URL strips preview, credentials-shaped queries and hashes; nested targets use buffered IPC',()=>{
 const url=new URL(managementUrl('http://127.0.0.1:4260/?preview=1&roleSettings=permissions&characterId=stale#old'));
 assert.equal(url.search,'?window=management');assert.equal(url.hash,'');
 assert.deepEqual(settingsDestination({tab:'prompts',characterId:'a',scope:'worker',name:'dream'}),{tab:'prompts',characterId:'a',scope:'worker',name:'dream'});
});
test('actual role/account/conversation ownership rejects desktop records in channels and wrong account bindings',()=>{
 const f=managementFixture();const validate=input=>validateManagementOwnership(managementDestination(input),f.snapshot,f.channels.connections);
 assert.equal(validate({section:'channels',accountId:'acc-a',conversationId:'group-a'}).conversationId,'group-a');
 for(const input of [{section:'channels',accountId:'acc-a',conversationId:'group-b'},{section:'channels',accountId:'acc-a',conversationId:'local-a'},{section:'channels',accountId:'missing'},{section:'characters',characterId:'missing'},{section:'characters',characterId:'b',roleSettingsTarget:{characterId:'b',tab:'permissions',accountId:'acc-a'}},{section:'characters',characterId:'a',roleSettingsTarget:{characterId:'a',tab:'permissions',conversationId:'group-b'}}])assert.throws(()=>validate(input));
 const copy=structuredClone(f.snapshot);copy.conversations.find(c=>c.id==='group-a').channelTarget.accountId='missing';assert.throws(()=>validateManagementOwnership(managementDestination({section:'channels',accountId:'acc-a',conversationId:'group-a'}),copy,f.channels.connections));
});
test('native frame admission allows only current main/manager top frames at the renderer origin',()=>{
 const f=managementFixture(),main=new f.Window('main'),manager=new f.Window('management'),pet=new f.Window('pet'),dsh=new f.Window('dsh');
 const event=window=>({sender:window.webContents,senderFrame:window.webContents.mainFrame});
 for(const window of [main,manager])assert.equal(requireApplicationFrame(event(window),[main,manager],'http://127.0.0.1:4260'),window);
 for(const window of [pet,dsh])assert.throws(()=>requireApplicationFrame(event(window),[main,manager],'http://127.0.0.1:4260'));
 assert.throws(()=>requireApplicationFrame({...event(main),senderFrame:{url:'http://127.0.0.1:4260/plugin'}},[main,manager],'http://127.0.0.1:4260'));
 manager.webContents.mainFrame.url='http://127.0.0.1:4260/plugins/untrusted/index.html';assert.throws(()=>requireApplicationFrame(event(manager),[main,manager],'http://127.0.0.1:4260'));
 manager.webContents.mainFrame.url='https://evil.invalid/';assert.throws(()=>requireApplicationFrame(event(manager),[main,manager],'http://127.0.0.1:4260'));
 manager.webContents.mainFrame.url='file:///tmp/renderer.html';assert.throws(()=>requireApplicationFrame(event(manager),[main,manager],'file:///tmp/renderer.html'));
 main.destroy();assert.throws(()=>requireApplicationFrame(event(main),[main,manager],'http://127.0.0.1:4260'));
});
test('cold manager creation is one independent window; warm and hidden reopening preserves drafts and never reloads',async()=>{
 const f=managementFixture();await f.navigation.openManagement({section:'channels'});const win=f.windows[0];assert.equal(win.role,'management');assert.equal(f.getMain(),undefined);assert.equal(win.loads.length,1);assert.equal(new URL(win.loads[0]).search,'?window=management');assert.equal(win.sent.length,0);assert.equal(win.shows,0);
 win.finish();assert.equal(win.shows,1);assert.equal(win.sent[0][1].section,'channels');win.draft='unsaved channel draft';win.hide();win.minimized=true;
 await f.navigation.openSettings({tab:'model'});await f.navigation.openManagement({section:'plugins'});
 assert.equal(f.windows.length,1);assert.equal(win.loads.length,1);assert.equal(win.draft,'unsaved channel draft');assert.equal(win.restores,1);assert.equal(win.sent.at(-1)[1].section,'plugins');
});
test('loading targets keep only the latest route; reload/failure does not replay delivered target',async()=>{
 const f=managementFixture();await f.navigation.openSettings({tab:'model'});await f.navigation.openManagement({section:'channels'});const win=f.windows[0];assert.equal(win.sent.length,0);win.finish();assert.equal(win.sent.length,1);assert.equal(win.sent[0][1].section,'channels');
 win.finish();assert.equal(win.sent.length,1);await win.loadURL(win.loads[0]);await f.navigation.openSettings({tab:'runtime'});assert.equal(win.sent.length,1);win.finish();assert.equal(win.sent.length,2);assert.equal(win.sent.at(-1)[1].settingsTarget.tab,'runtime');
});
test('nested role and prompt settings retain exact character ownership and main-assigned request IDs',async()=>{
 const f=managementFixture();await f.navigation.openSettings({tab:'prompts',characterId:'a',scope:'worker',name:'dream'});const win=f.windows[0];win.finish();assert.deepEqual(win.sent[0][1].settingsTarget,{tab:'prompts',characterId:'a',scope:'worker',name:'dream'});
 await f.navigation.openRoleSettings({characterId:'a',tab:'permissions',accountId:'acc-a',conversationId:'group-a'});const target=win.sent.at(-1)[1];assert.equal(target.section,'characters');assert.equal(target.roleSettingsTarget.characterId,'a');assert.equal(target.roleSettingsTarget.requestId,target.requestId);assert(target.requestId>win.sent[0][1].requestId);
});
test('older async management validation cannot override a newer route or resurrect after shutdown',async()=>{
 const reads=[],f=managementFixture({readSnapshot:()=>new Promise(resolve=>reads.push(resolve))});const a=f.navigation.openManagement({section:'characters',characterId:'a'}),b=f.navigation.openManagement({section:'characters',characterId:'b'});
 reads[1](f.snapshot);await b;reads[0](f.snapshot);await a;const win=f.windows[0];win.finish();assert.equal(win.sent.length,1);assert.equal(win.sent[0][1].characterId,'b');
 const later=f.navigation.openManagement({section:'characters',characterId:'a'});f.setQuitting(true);reads[2](f.snapshot);await later;assert.equal(win.sent.length,1);
});
test('openConversation validates real IDs and sends to main without reloading either existing document',async()=>{
 const f=managementFixture();await f.navigation.openManagement();const manager=f.windows[0];manager.finish();await f.navigation.openConversation('local-a');const main=f.getMain();assert.equal(f.windows.length,2);assert.equal(main.sent.length,0);main.finish();assert.equal(main.sent[0][0],'sandbook:conversation-target');assert.equal(main.sent[0][1].conversationId,'local-a');main.draft='preserved main draft';f.navigation.attachMain(main);await f.navigation.openConversation('group-a');assert.equal(main.loads.length,1);assert.equal(main.draft,'preserved main draft');assert.equal(manager.loads.length,1);assert.equal(main.sent.length,2);await assert.rejects(f.navigation.openConversation('missing'));assert.equal(main.sent.length,2);
});
test('a destroyed manager is recreated exactly once and its late load cannot flush the replacement route',async()=>{
 const f=managementFixture();await f.navigation.openManagement({section:'plugins'});const old=f.windows[0];old.destroy();await f.navigation.openManagement({section:'channels'});const current=f.windows[1];old.finish();assert.equal(old.sent.length,0);current.finish();assert.equal(current.sent.length,1);assert.equal(current.sent[0][1].section,'channels');
});

test('a first failed empty manager can be safely reopened, while failure after a loaded draft never destroys it',async()=>{
 const f=managementFixture();await f.navigation.openManagement({section:'plugins'});const failed=f.windows[0];failed.fail();assert.equal(failed.isDestroyed(),true);assert.equal(f.navigation.getWindow(),undefined);await f.navigation.openManagement({section:'settings'});const current=f.windows[1];current.finish();current.draft='must retain';current.loading=true;current.fail();assert.equal(current.isDestroyed(),false);assert.equal(current.draft,'must retain');await f.navigation.openManagement({section:'channels'});assert.equal(f.windows.length,2);assert.equal(current.loads.length,1);
});

test('shared groups accept only authoritative current account memberships; private chats never cross accounts',()=>{
 const f=managementFixture(),group=f.snapshot.conversations.find(c=>c.id==='group-a');group.participantIds=['a','b'];group.channelAccountIds=['acc-a','acc-b'];
 assert.equal(validateManagementOwnership(managementDestination({section:'channels',accountId:'acc-b',conversationId:'group-a'}),f.snapshot,f.channels.connections).accountId,'acc-b');
 const privateChat={...group,id:'private-a',kind:'direct',channelTarget:{...group.channelTarget,kind:'private'},channelAccountIds:['acc-a','acc-b']};f.snapshot.conversations.push(privateChat);
 assert.throws(()=>validateManagementOwnership(managementDestination({section:'channels',accountId:'acc-b',conversationId:'private-a'}),f.snapshot,f.channels.connections));
 group.channelAccountIds=['unknown'];assert.throws(()=>validateManagementOwnership(managementDestination({section:'channels',accountId:'acc-a',conversationId:'group-a'}),f.snapshot,f.channels.connections));
 group.channelAccountIds=null;assert.throws(()=>validateManagementOwnership(managementDestination({section:'channels',accountId:'acc-a',conversationId:'group-a'}),f.snapshot,f.channels.connections));
 delete group.channelAccountIds;assert.throws(()=>validateManagementOwnership(managementDestination({section:'channels',accountId:'acc-b',conversationId:'group-a'}),f.snapshot,f.channels.connections));
 assert.throws(()=>managementDestination({section:'channels',accountId:'acc-b',conversationId:'group-a',channelAccountIds:['acc-b']}));
});

test('late conversation validation cannot replace a newer main-chat target',async()=>{
 const reads=[],f=managementFixture({readSnapshot:()=>new Promise(resolve=>reads.push(resolve))});const old=f.navigation.openConversation('local-a'),newer=f.navigation.openConversation('group-a');reads[1](f.snapshot);await newer;reads[0](f.snapshot);await old;const main=f.getMain();main.finish();assert.equal(main.sent.length,1);assert.equal(main.sent[0][1].conversationId,'group-a');
});
test('optional navigation observations contain routing metadata only and never control navigation',async()=>{
 const events=[],f=managementFixture({onNavigation:event=>events.push(event)});await f.navigation.openSettings({tab:'prompts',characterId:'a',scope:'tool',name:'PRIVATE_PROMPT_NAME'});f.windows[0].finish();assert.deepEqual(events.map(e=>e.phase),['queued','delivered']);assert(!JSON.stringify(events).includes('PRIVATE_PROMPT_NAME'));assert(events.every(e=>e.hasCharacterTarget===true));
 const failing=managementFixture({onNavigation:()=>{throw new Error('fixture observer failure')}});await failing.navigation.openManagement();failing.windows[0].finish();assert.equal(failing.windows[0].sent.length,1);
});

test('Electron finish-before-loading-clear drains only the latest manager target on did-stop-loading',async()=>{
 const events=[],f=managementFixture({onNavigation:event=>events.push(event)});await f.navigation.openManagement({section:'channels'});const manager=f.windows[0];manager.finish({stillLoading:true});assert.equal(manager.sent.length,0);assert.equal(manager.shows,0);await f.navigation.openManagement({section:'plugins'});assert.equal(manager.sent.length,0);assert.equal(manager.shows,0);manager.stopLoading();assert.equal(manager.sent.length,1);assert.equal(manager.sent[0][1].section,'plugins');assert.equal(manager.shows,1);assert.equal(manager.loads.length,1);assert.equal(events.filter(e=>e.phase==='delivered').length,1);manager.stopLoading();manager.finish();assert.equal(manager.sent.length,1);
});
test('main conversation targets survive Electron finish-before-loading-clear without replay or reload',async()=>{
 const f=managementFixture();await f.navigation.openConversation('local-a');const main=f.getMain();main.finish({stillLoading:true});assert.equal(main.sent.length,0);await f.navigation.openConversation('group-a');assert.equal(main.sent.length,0);main.stopLoading();assert.equal(main.sent.length,1);assert.equal(main.sent[0][1].conversationId,'group-a');main.stopLoading();assert.equal(main.sent.length,1);assert.equal(main.loads.length,1);
});
test('stop-loading before main-frame finish does not deliver early, and destroyed windows never flush late targets',async()=>{
 const f=managementFixture();await f.navigation.openManagement({section:'channels'});const manager=f.windows[0];manager.stopLoading();assert.equal(manager.sent.length,0);manager.finish({stillLoading:true});manager.destroy();manager.stopLoading();assert.equal(manager.sent.length,0);await f.navigation.openManagement({section:'plugins'});const next=f.windows[1];next.stopLoading();assert.equal(next.sent.length,0);next.finish();assert.equal(next.sent.length,1);assert.equal(next.sent[0][1].section,'plugins');
});
