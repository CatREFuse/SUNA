import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {componentFixture} from './vue-setup-fixture.mjs';
import * as outfits from '../src/core/character-outfits.mjs';

test('an equivalent snapshot refresh does not cancel a role outfit import',async t=>{
 const person={id:'test-role',version:1};
 const imported={type:'frames',url:'/assets-local/12345678-1234-1234-1234-123456789abc/image.png',name:'新形象',columns:1,rows:1,fps:8};
 let release;
 const f=await componentFixture(t,'components/CharacterOutfits.vue',{person,active:true},{
   modules:{'../../core/character-outfits.mjs':outfits},upload:()=>new Promise(resolve=>{release=resolve}),
 });
 const uploading=f.ui.add({target:{files:[{name:'新形象.png'}]}});
 f.props.person={...person};
 await nextTick();
 release(imported);
 await Promise.resolve();
 await Promise.resolve();
 assert.equal(f.calls.length,1);
 assert.equal(f.calls[0].body.expectedVersion,1);
 assert.equal(f.calls[0].body.outfit.imported.url,imported.url);
 f.calls[0].resolve({...person,version:2,pet:imported,outfits:[imported]});
 await uploading;
 assert.equal(f.ui.person.value.pet.url,imported.url);
});

test('an outfit import finishing after a role change cannot save to either role',async t=>{
 let release;
 const f=await componentFixture(t,'components/CharacterOutfits.vue',{person:{id:'a',version:1},active:true},{
   modules:{'../../core/character-outfits.mjs':outfits},upload:()=>new Promise(resolve=>{release=resolve}),
 });
 const uploading=f.ui.add({target:{files:[{name:'新形象.png'}]}});
 f.props.person={id:'b',version:1};
 await nextTick();
 release({type:'frames',url:'/assets-local/12345678-1234-1234-1234-123456789abc/image.png',columns:1,rows:1,fps:8});
 await uploading;
 assert.equal(f.calls.length,0);
});
