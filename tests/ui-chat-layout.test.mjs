import test from 'node:test';
import assert from 'node:assert/strict';
import {readChatLayout,writeChatLayout,CHAT_LAYOUT_KEY} from '../src/ui/chat-layout.mjs';
test('layout preferences recover from unavailable/corrupt storage and normalize obsolete panels',()=>{for(const storage of [undefined,{getItem(){throw Error()}},{getItem:()=>'{bad'},{getItem:()=>JSON.stringify({layout:'browser',collapsed:{logs:true},perRound:1,open:false})}]){const v=readChatLayout(storage);assert.equal(v.layout,'tabs');assert.equal(v.perRound,false);assert.equal('browser' in v.collapsed,false);}assert.doesNotThrow(()=>writeChatLayout({setItem(){throw Error()}},{}));});
test('layout storage keeps preference fields without copying logs or message content',()=>{let row;writeChatLayout({setItem:(k,v)=>row=[k,JSON.parse(v)]},{layout:'horizontal',collapsed:{logs:true},perRound:true,open:false,message:'secret',logs:['private']});assert.equal(row[0],CHAT_LAYOUT_KEY);assert.deepEqual(Object.keys(row[1]),['layout','collapsed','perRound','open']);assert.equal(readChatLayout({getItem:()=>JSON.stringify(row[1])}).layout,'horizontal');});

test('fresh details use the source closed tabs profile while valid existing layouts remain intact',()=>{
 const fresh=readChatLayout();assert.equal(fresh.layout,'tabs');assert.equal(fresh.open,false);
 for(const layout of ['vertical','horizontal','tabs']){const prior=readChatLayout({getItem:()=>JSON.stringify({layout,open:true,collapsed:{appearance:true},perRound:true})});assert.equal(prior.layout,layout);assert.equal(prior.open,true);assert.equal(prior.collapsed.appearance,true);assert.equal(prior.perRound,true)}
});
