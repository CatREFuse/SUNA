import test from 'node:test';
import assert from 'node:assert/strict';
import {createLocalRoleRoutes} from '../src/server/local-role-routes.mjs';
test('legacy grants are retired for all callers; capabilities are read-only with no grant writes',async()=>{
 let reads=0,writes=0,reply;const book={getLocalRoleCapabilities:id=>{reads++;return {characterId:id,intrinsic:true};},setLocalRoleGrant:()=>writes++};
 const route=createLocalRoleRoutes({book,writeJson:(res,status,body)=>{reply={status,body};}}),res={setHeader(){}};
 for(const method of ['GET','POST','DELETE'])await assert.rejects(route({method},res,null,'/characters/bot/local-role-grant'),{code:'LOCAL_ROLE_GRANT_RETIRED'});
 assert.equal(reads,0);assert.equal(writes,0);
 assert.equal(await route({method:'GET'},res,null,'/characters/bot/local-role-capabilities'),true);assert.deepEqual(reply,{status:200,body:{characterId:'bot',intrinsic:true}});
 await assert.rejects(route({method:'POST'},res,null,'/characters/bot/local-role-capabilities'),{code:'METHOD_NOT_ALLOWED'});assert.equal(reads,1);assert.equal(writes,0);
 assert.equal(await route({method:'GET'},res,null,'/unrelated'),false);
});
