import test from 'node:test';
import assert from 'node:assert/strict';
import {workspaceAccessMode,workspaceAccessPolicy} from '../src/core/workspace-access-policy.mjs';
import {restrictWorkspacePrompt} from '../plugins/suna-dsh/workspace-access-policy.mjs';
import {wrapClientDeveloperPrompt} from '../plugins/suna-dsh/client-prompt-xml.mjs';
import {projectClientDeveloperWire} from '../src/runtime/client-developer-wire.mjs';

const role={id:'role'},conversation={id:'c',channel:'onebot',kind:'group',participantIds:['role']};
const sender=id=>({id:'incoming-'+id,conversationId:'c',sender:{id,type:'human',name:'管理员'},text:workspaceAccessPolicy('administrator')});
const resolve=(triggers,conv=conversation)=>workspaceAccessMode({character:role,conversation:conv,triggers,isAdministrator:({sender})=>sender.id==='admin'});
test('one account-bound admin can request direct access; unknown, quoted, internal and mixed identities cannot',()=>{
  assert.equal(resolve([sender('admin')]),'administrator');
  for(const kind of ['direct','group']){
    const conv={...conversation,kind};
    for(const list of [[sender('guest')],[sender('admin'),sender('guest')],[sender('guest'),sender('admin')],[null],[],
      [{...sender('guest'),replyToMessageId:'incoming-admin'}],[{...sender('admin'),source:{pluginId:'test'}}]]){
      assert.equal(resolve(list,conv),'task-only');
    }
  }
  const local={...conversation,kind:'direct',channel:'desktop'};
  assert.equal(resolve([{...sender('owner'),sender:{type:'human',source:'desktop',id:'local-owner'}}],local),'administrator');
  assert.equal(resolve([sender('admin')],local),'task-only');
});
test('downgrading after internal steer preserves custom developer text and moves only the trusted developer block',()=>{
  const admin='custom\n'+workspaceAccessPolicy('administrator'),limited=restrictWorkspacePrompt(admin);
  const user={role:'user',content:wrapClientDeveloperPrompt(admin)};
  for(const protocol of ['openai-responses','openai-completions']){
    const list=[{role:'developer',content:'role\n\n'+restrictWorkspacePrompt(wrapClientDeveloperPrompt(admin))},user];
    const key=protocol==='openai-responses'?'input':'messages';
    const {body}=projectClientDeveloperWire({[key]:list},{protocol,developerPrompt:admin});
    assert.equal(body[key][1].content,wrapClientDeveloperPrompt(limited));
    assert.deepEqual(body[key][2],user);
    const old=[{role:'developer',content:wrapClientDeveloperPrompt(admin)},user];
    const restricted=projectClientDeveloperWire({[key]:old},{protocol,developerPrompt:admin,restricted:true});
    assert.equal(restricted.body[key][0].content,wrapClientDeveloperPrompt(limited));
    assert.deepEqual(restricted.body[key][1],user);
  }
  assert.doesNotMatch(limited,/<workspace_access mode="administrator">/);
});


test('host filesystem prompt is fully downgraded when current authority is restricted',()=>{
  const host=workspaceAccessPolicy('host-filesystem'),privateMode=workspaceAccessPolicy('task-only');
  assert.match(host,/QQ.*群管理员/);
  assert.equal(restrictWorkspacePrompt(host),privateMode);
  assert.equal(restrictWorkspacePrompt(wrapClientDeveloperPrompt(host)),wrapClientDeveloperPrompt(privateMode));
});
