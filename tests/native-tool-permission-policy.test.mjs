import test from 'node:test';
import assert from 'node:assert/strict';
import {managedTool,permissionChange,permissionRecordKey,resolveToolPolicy,evaluateToolPermission} from '../src/core/tool-permissions.mjs';
const role='r',tool='webfetch',owner={type:'human',id:'local-owner',source:'desktop'},peer={type:'human',id:'peer',source:'onebot'},local={id:'local',channel:'desktop',kind:'direct'},group={id:'group',channel:'onebot',kind:'group',channelTarget:{accountId:'account'}},direct={...group,id:'direct',kind:'direct'};
const row=(scope,policy,extra={})=>({characterId:role,tool,scope,policy,...extra}),change=extra=>({expectedVersion:0,characterId:role,tool,scope:'role',field:'local',value:'allow',...extra});
const decide=(extra={})=>evaluateToolPermission({characterId:role,tool,conversation:local,sender:owner,...extra});
test('native runtime and protocol tools are outside the Client permission setter',()=>{for(const name of ['native:read','native:bash','native:future','bash','add_user_profile','send_message','no_reply','end_a2a_session']){assert.equal(managedTool(name),false);assert.throws(()=>permissionChange(change({tool:name})),{code:'PERMISSION_INVALID'});}for(const name of ['webfetch','websearch','cron','preview_workspace','plugin:suna-codex-image:suna_selfie'])assert.equal(managedTool(name),true);});
test('Client mutation validation preserves strict scopes, own data fields, bounded values and CAS',()=>{
 for(const patch of [{scope:'account',accountId:'account',field:'group',value:'everyone'},{scope:'conversation',conversationId:'group',field:'group',value:null},{field:'direct',value:'admins'}])assert.deepEqual(permissionChange(change(patch)),change(patch));
 for(const patch of [{expectedVersion:-1},{scope:'account',field:'group',value:'everyone'},{scope:'role',accountId:'account'},{scope:'conversation',conversationId:'group',accountId:'account'},{field:'direct',value:'deny'},{field:'local',value:'everyone'},{extra:true},{characterId:'__proto__'}])assert.throws(()=>permissionChange(change(patch)),{code:'PERMISSION_INVALID'});
 const accessor=change();Object.defineProperty(accessor,'value',{get(){assert.fail('must not execute getter');},enumerable:true});assert.throws(()=>permissionChange(accessor),{code:'PERMISSION_INVALID'});const symbol=change();symbol[Symbol('extra')]=true;assert.throws(()=>permissionChange(symbol),{code:'PERMISSION_INVALID'});
});
test('Client inheritance stays role then exact account then exact conversation, field by field',()=>{
 const records=[row('role',{local:'deny',group:'everyone',direct:'admins'}),row('account',{group:'admins',direct:'everyone'},{accountId:'account'}),row('conversation',{group:'deny'},{conversationId:'group'}),row('role',{local:'allow',group:'everyone'},{characterId:'other'}),row('role',{local:'allow'},{tool:'native:bash'})];
 const policy=conversation=>resolveToolPolicy({characterId:role,tool,records,conversation});assert.deepEqual(policy(group),{local:'deny',group:'deny',direct:'everyone'});assert.deepEqual(policy({...group,id:'sibling'}),{local:'deny',group:'admins',direct:'everyone'});assert.deepEqual(policy(local),{local:'deny',group:'everyone',direct:'admins'});assert.deepEqual(policy({...group,id:'other',channelTarget:{accountId:'different'}}),{local:'deny',group:'everyone',direct:'admins'});
});
test('Client defaults and trusted identity do not change with Runtime grants or sender display labels',()=>{
 assert.equal(decide(),true);for(const conversation of [group,direct]){assert.equal(decide({conversation,sender:peer}),true);const administratorOnly=row('role',{group:'admins',direct:'admins'});for(const extra of [{tool:'screenshot'},{records:[administratorOnly]}]){assert.equal(decide({conversation,sender:peer,...extra}),false);assert.equal(decide({conversation,sender:{...peer,isOwner:true,isAdmin:true,name:'owner'},...extra}),false);assert.equal(decide({conversation,sender:peer,isAdministrator:true,...extra}),true);}}for(const extra of [{restricted:true},{internal:true},{sender:{type:'character',id:'local-owner',source:'desktop'}},{sender:{type:'human',id:'local-owner',source:'onebot'}}])assert.equal(decide(extra),false);
 const deny=row('role',{local:'deny'}),native=row('role',{local:'allow'},{tool:'native:read'});assert.equal(decide({records:[deny,native]}),false);assert.equal(decide({records:[{...native,policy:{local:'deny'}}]}),true);
});
test('image plugin and historical image Client capability remain conjunctive within the Client owner',()=>{
 const plugin='plugin:suna-codex-image:suna_selfie';assert.equal(decide({tool:plugin,records:[row('role',{local:'deny'},{tool:'image_gen'})]}),false);assert.equal(decide({tool:plugin,records:[row('role',{local:'deny'},{tool:plugin})]}),false);assert.equal(decide({tool:plugin,records:[row('role',{local:'deny'},{tool:'native:image_gen'})]}),true);
});
test('legacy and current record keys remain distinct for lossless archival without authorizing native calls',()=>{
 assert.notEqual(permissionRecordKey(row('role',{}, {tool:'native:bash'})),permissionRecordKey(row('role',{}, {tool:'bash'})));for(const name of ['native:read','native:','native: bad'])assert.equal(decide({tool:name}),false);
});
