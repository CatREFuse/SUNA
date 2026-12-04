import test from 'node:test';import assert from 'node:assert/strict';import {petUnreadLayout} from '../src/shared/pet-unread-layout.mjs';
test('edge preview fits the actual visible portion on both sides',()=>{
 for(const [side,edgeX,start,end] of [['st_side_left',70,70,340],['st_side_right',270,0,270]]){
  const v=petUnreadLayout({width:340,height:420,side,edgeX});assert.ok(v.left>=start);assert.ok(v.left+v.width<=end);assert.equal(v.bottom,336);assert.equal(v.lines,2);assert.equal(v.visible,true);
 }
});
test('near edges, scale and narrow visible widths retain readable or compact clickable content',()=>{
 const near=petUnreadLayout({width:170,height:210,side:'st_side_right',edgeX:180});assert.equal(near.lines,1);assert.ok(near.left+near.width<=170);assert.equal(near.bottom,168);
 const narrow=petUnreadLayout({width:340,height:420,side:'st_side_left',edgeX:290});assert.equal(narrow.compact,true);assert.equal(narrow.visible,true);assert.ok(narrow.left+narrow.width<=340);
 assert.equal(petUnreadLayout({width:340,height:420,side:'st_side_right',edgeX:-2}).visible,false);
 assert.equal(petUnreadLayout({width:340,height:420,side:null,edgeX:null}),null);
});
