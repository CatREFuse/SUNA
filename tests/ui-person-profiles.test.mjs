import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {nextTick} from 'vue';
import {componentFixture,settle} from './vue-setup-fixture.mjs';
const flush=async()=>{await nextTick();await Promise.resolve();await nextTick();};
const entry=(characterId,id='profile-one',extra={})=>({id,characterId,subject:{kind:'human',platform:'qq',id:'123',name:'同名联系人'},profile:'完整认知',addressNames:['老师','Sensei'],version:1,createdAt:'2026-11-02T00:00:00Z',updatedAt:'2026-11-02T00:00:00Z',source:{kind:'sunabot',time:'2026-10-20T00:00:00Z'},...extra});
const page=(items=[],extra={})=>({items,total:items.length,offset:0,limit:30,...extra});
async function fixture(t,props={}){const signals=[];class Controller extends AbortController{constructor(){super();signals.push(this.signal);}}return {...await componentFixture(t,'components/PersonProfiles.vue',{characterId:'one',active:true,characters:[],...props},{globals:{AbortController:Controller}}),signals};}

test('late list responses cannot overwrite a different observer, and hidden views abort their reads',async t=>{
 const {ui,props,calls,signals}=await fixture(t);assert.equal(calls[0].url,'/characters/one/profiles?offset=0&limit=30');
 props.characterId='two';await flush();assert.equal(signals[0].aborted,true);assert.equal(ui.result.value,undefined);
 await settle(calls[1],page([entry('two','two-profile')]));await settle(calls[0],page([entry('one')]));assert.equal(ui.result.value.items[0].id,'two-profile');
 ui.refresh();props.active=false;await flush();assert.equal(signals.at(-1).aborted,true);await settle(calls[2],page([entry('two','late')]));assert.equal(ui.result.value.items[0].id,'two-profile');
});

test('list failures remain errors, and a refresh can retain the last result from the same observer',async t=>{
 const {ui,calls}=await fixture(t);calls[0].reject(new Error('存储暂时不可读'));await flush();assert.equal(ui.result.value,undefined);assert.equal(ui.error.value,'存储暂时不可读');
 ui.refresh();await settle(calls[1],page([entry('one')]));ui.refresh();calls[2].reject(new Error('刷新失败'));await flush();assert.equal(ui.result.value.items[0].id,'profile-one');assert.equal(ui.error.value,'刷新失败');
});

test('search, kind and pagination are GET-only and remain separate for each observer',async t=>{
 const {ui,props,calls}=await fixture(t);await settle(calls[0],page([entry('one')],{total:65}));
 ui.search.value=' 老师 ';ui.runSearch();assert.equal(calls[1].url,'/characters/one/profiles?offset=0&limit=30&query=%E8%80%81%E5%B8%88');await settle(calls[1],page([entry('one')],{total:65}));
 ui.kind.value='human';ui.changeKind();assert.match(calls[2].url,/kind=human/);await settle(calls[2],page([entry('one')],{total:65}));
 ui.changePage(1);assert.match(calls[3].url,/offset=30/);await settle(calls[3],page([entry('one')],{offset:30,total:65}));
 props.characterId='two';await flush();assert.equal(ui.search.value,'');assert.equal(ui.offset.value,0);await settle(calls[4],page());
 props.characterId='one';await flush();assert.equal(ui.search.value,' 老师 ');assert.equal(ui.kind.value,'human');assert.equal(ui.offset.value,30);assert.match(calls[5].url,/offset=30/);
 assert.ok(calls.every(call=>call.body===undefined&&call.method===undefined));
});

test('detail cancellation and late bodies never display another person or observer',async t=>{
 const {ui,props,calls,signals}=await fixture(t);const first=entry('one'),second=entry('one','second',{subject:{kind:'human',platform:'qq',id:'456',name:'同名联系人'}});await settle(calls[0],page([first,second]));
 const reading=ui.openEntry(first);await flush();const firstRead=calls[1];const next=ui.openEntry(second);await flush();assert.equal(signals[1].aborted,true);assert.equal(ui.detail.value,undefined);
 await settle(calls[2],second);await settle(firstRead,first);await Promise.all([reading,next]);assert.equal(ui.detail.value.id,'second');
 const again=ui.openEntry(second);await flush();props.characterId='two';await flush();assert.equal(ui.selected.value,undefined);assert.equal(ui.detail.value,undefined);await settle(calls[3],second);await again;assert.equal(ui.detail.value,undefined);
});

test('wrong observer and wrong profile projections are rejected before displaying content',async t=>{
 const {ui,calls}=await fixture(t);await settle(calls[0],page([entry('other')]));assert.equal(ui.result.value,undefined);assert.equal(ui.error.value,'人物画像所属角色不一致');
 ui.refresh();const target=entry('one');await settle(calls[1],page([target]));const reading=ui.openEntry(target);await flush();await settle(calls[2],entry('one','other-profile'));await reading;assert.equal(ui.detail.value,undefined);assert.equal(ui.detailError.value,'人物画像所属对象不一致');
});

test('returning to the list restores its scroll and source row focus without a write or fetch',async t=>{
 const actions=[],scroll={scrollTop:240,scrollTo:({top})=>{actions.push(['scroll',top]);scroll.scrollTop=top;}};const {ui,calls}=await fixture(t,{scrollContainer:scroll});const target=entry('one');await settle(calls[0],page([target]));await flush();scroll.scrollTop=240;
 ui.detailHeading.value={focus:()=>actions.push(['detail-focus'])};const reading=ui.openEntry(target);await flush();await settle(calls[1],target);await reading;assert.equal(scroll.scrollTop,0);
 ui.setRowRef(target.id,{focus:()=>actions.push(['row-focus'])});const count=calls.length;await ui.closeDetail();assert.equal(scroll.scrollTop,240);assert.equal(ui.selected.value,undefined);assert.ok(actions.some(([type])=>type==='row-focus'));assert.equal(calls.length,count);
});

test('missing details show the real absence and preserve the list for returning',async t=>{
 const {ui,calls}=await fixture(t),target=entry('one');await settle(calls[0],page([target]));const reading=ui.openEntry(target);await flush();calls[1].reject(Object.assign(new Error('not found'),{status:404}));await reading;assert.equal(ui.detailError.value,'人物画像已不存在');assert.equal(ui.result.value.items[0].id,target.id);
 await ui.closeDetail();assert.equal(ui.result.value.items[0].id,target.id);
});

test('a pending list refresh cannot scroll an open detail back to the list position',async t=>{
 const scroll={scrollTop:0,scrollTo:({top})=>{scroll.scrollTop=top;}};const {ui,calls}=await fixture(t,{scrollContainer:scroll}),target=entry('one');await settle(calls[0],page([target]));await flush();scroll.scrollTop=360;
 ui.refresh();const reading=ui.openEntry(target);await flush();assert.equal(scroll.scrollTop,0);await settle(calls[1],page([target]));await flush();assert.equal(scroll.scrollTop,0);await settle(calls[2],target);await reading;
});

test('role avatars use explicit SUNA character identity, and source time stays distinct from write time',async t=>{
 const character={id:'arona',name:'同行者A',avatarUrl:'/assets/arona.png'}, {ui,calls}=await fixture(t,{characters:[character]});await settle(calls[0],page());
 assert.equal(ui.personFor(entry('one')),undefined);assert.equal(ui.personFor(entry('one','role',{subject:{kind:'character',platform:'suna',id:'arona',name:'同行者A'}})).id,'arona');assert.equal(ui.personFor(entry('one','qq-role',{subject:{kind:'character',platform:'qq',id:'arona',name:'同行者A'}})),undefined);
 assert.equal(ui.subjectType(entry('one')),'联系人');assert.equal(ui.sourceName(entry('one')),'Sunabot 导入');assert.match(ui.rowDate(entry('one')),/^导入 /);assert.equal(ui.date('invalid'),'未记录');
});

test('host-bound profile tool stays listed without an empty permission navigation entry',async t=>{
 const state={characters:[{id:'one',name:'One',persona:'',version:1,capabilities:{tools:['send_message','no_reply','add_user_profile','screenshot','bash']}}],settings:{toneEnabled:true},conversations:[]};
 const {ui,calls}=await componentFixture(t,'views/CharactersView.vue',{state});
 assert.ok(ui.selectedPerson.value.capabilities.tools.includes('add_user_profile'));
 for(const tool of ['send_message','no_reply','add_user_profile'])assert.equal(ui.hasToolPermissionEntry(tool),false);
 for(const tool of ['screenshot','bash'])assert.equal(ui.hasToolPermissionEntry(tool),true);
 const source=await readFile(new URL('../src/ui/views/CharactersView.vue',import.meta.url),'utf8');assert.match(source,/v-if="hasToolPermissionEntry\(tool\)"/);assert.match(source,/openRoleSettings\('prompts','tool'\)/);assert.equal(calls.length,0);
});

test('only an explicit backend capability exposes and mounts person profiles',async t=>{
 const state={characters:[{id:'one',name:'One',persona:'背景',version:1}],settings:{toneEnabled:true},conversations:[]};
 const {ui,props,calls}=await componentFixture(t,'views/CharactersView.vue',{state});
 assert.equal(ui.supportsPersonProfiles.value,false);assert.equal(ui.detailPages.value.some(page=>page.id==='profiles'),false);await ui.selectDetailTab('profiles');assert.equal(ui.detailTab.value,'identity');
 for(const personProfiles of [false,'true',1,null]){props.state.capabilities={tools:[],workers:'production',personProfiles};await flush();assert.equal(ui.supportsPersonProfiles.value,false);assert.equal(ui.detailPages.value.some(page=>page.id==='profiles'),false);}
 props.state.capabilities={tools:[],workers:'production',personProfiles:true};await flush();assert.equal(ui.supportsPersonProfiles.value,true);assert.equal(ui.detailPages.value.find(page=>page.id==='profiles').group,'记忆与梦境');await ui.selectDetailTab('profiles');assert.equal(ui.detailTab.value,'profiles');
 const source=await readFile(new URL('../src/ui/views/CharactersView.vue',import.meta.url),'utf8');assert.match(source,/<PersonProfiles\s+v-if="supportsPersonProfiles"/);assert.equal(calls.length,0);
});

test('capability loss returns to identity without altering an unsaved role draft or issuing writes',async t=>{
 const state={capabilities:{tools:[],workers:'production',personProfiles:true},characters:[{id:'one',name:'One',persona:'背景',version:1}],settings:{toneEnabled:true},conversations:[]};
 const {ui,props,calls}=await componentFixture(t,'views/CharactersView.vue',{state});ui.name.value='未保存名字';ui.personality.value.mutable.trait='未保存特质';const before=JSON.stringify(ui.formValue());await ui.selectDetailTab('profiles');assert.equal(ui.detailTab.value,'profiles');assert.equal(ui.dirty.value,true);
 props.state.capabilities.personProfiles=false;await flush();assert.equal(ui.detailTab.value,'identity');assert.equal(JSON.stringify(ui.formValue()),before);assert.equal(ui.dirty.value,true);assert.equal(calls.length,0);
 props.state.capabilities.personProfiles=true;await flush();const late=ui.selectDetailTab('profiles');props.state.capabilities.personProfiles=false;await late;assert.equal(ui.detailTab.value,'identity');assert.equal(JSON.stringify(ui.formValue()),before);
});

test('linked identities are an optional read-only server projection and never rename or merge subjects in the UI',async t=>{
 const {ui,calls}=await fixture(t);const plain=entry('one');await settle(calls[0],page([plain]));const plainRead=ui.openEntry(plain);await flush();await settle(calls[1],plain);await plainRead;assert.deepEqual([...ui.profileAliases.value],[]);
 const aliases=[{kind:'human',platform:'qq',id:'100009001',name:'频道管理员'},{kind:'human',platform:'weixin',id:'explicit-contact-id'}];const owner=entry('one','owner',{subject:{kind:'human',platform:'desktop',id:'local-owner',name:'主用户'},aliases});
 const reading=ui.openEntry(owner);await flush();assert.deepEqual([...ui.profileAliases.value],[]);await settle(calls[2],owner);await reading;assert.deepEqual([...ui.profileAliases.value],aliases);assert.equal(ui.title.value,'主用户');assert.equal(ui.subjectName(entry('one','ordinary',{aliases})),'同名联系人');assert.equal(ui.platformName(ui.profileAliases.value[0].platform),'QQ');
 const emptyRead=ui.openEntry({...plain,aliases:[]});await flush();await settle(calls[3],{...plain,aliases:[]});await emptyRead;assert.deepEqual([...ui.profileAliases.value],[]);assert.ok(calls.every(call=>call.body===undefined&&call.method===undefined));
 const source=await readFile(new URL('../src/ui/components/PersonProfiles.vue',import.meta.url),'utf8');assert.match(source,/v-if="profileAliases.length"><dt>关联身份<\/dt>/);assert.match(source,/platformName\(alias.platform\)/);assert.match(source,/\{\{alias.id\}\}/);
});

test('linked identities from a late detail cannot leak into a different observer or a profile without aliases',async t=>{
 const {ui,props,calls}=await fixture(t),owner=entry('one','owner',{subject:{kind:'human',platform:'desktop',id:'local-owner',name:'主用户'},aliases:[{kind:'human',platform:'qq',id:'100009001'}]});await settle(calls[0],page([owner]));
 const oldRead=ui.openEntry(owner);await flush();props.characterId='two';await flush();assert.deepEqual([...ui.profileAliases.value],[]);const other=entry('two','ordinary');await settle(calls[2],page([other]));const newRead=ui.openEntry(other);await flush();await settle(calls[3],other);await newRead;await settle(calls[1],owner);await oldRead;
 assert.equal(ui.detail.value.characterId,'two');assert.equal(ui.detail.value.id,'ordinary');assert.deepEqual([...ui.profileAliases.value],[]);assert.ok(calls.every(call=>call.body===undefined&&call.method===undefined));
});
