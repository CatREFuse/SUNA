import test from 'node:test';
import assert from 'node:assert/strict';
import {roundMessages} from '../src/ui/round-message-association.mjs';
const m=(id,extra={})=>({id,conversationId:'c',...extra});
const r=(roundId,triggerId)=>({roundId,triggerId});
test('complete summary identities keep history anchored while log records show another round',()=>{
 const rounds=[{...r('old','human'),conversationId:'c',runIds:['old-run']},{...r('new','next'),conversationId:'c',runIds:['new-run']}];
 const result=roundMessages([m('human'),m('old-reply',{runId:'old-run'}),m('next'),m('new-reply',{runId:'new-run'})],rounds,[{roundId:'new',runId:'new-run',conversationId:'c'}]);
 assert.deepEqual([...result.keys()],['old-reply','new-reply']);
 assert.equal(roundMessages([m('foreign',{runId:'old-run',conversationId:'other'})],rounds).size,0);
});
test('direct trigger and replies anchor a round once after last linked message',()=>{const round=r('r1','human');const result=roundMessages([m('human'),m('reply1',{replyToMessageId:'human'}),m('unrelated'),m('reply2',{replyToMessageId:'reply1'})],[round]);assert.deepEqual([...result.keys()],['reply2']);assert.equal(result.get('reply2')[0],round)});
test('no adjacency/time matching and unknown trigger without reply identity stays hidden',()=>{assert.equal(roundMessages([m('one'),m('two')],[r('missing','elsewhere')]).size,0)});
test('explicit run record associates even absent trigger, only within conversation',()=>{const rounds=[r('r1','missing')];assert.deepEqual([...roundMessages([m('reply',{runId:'run1'})],rounds,[{runId:'run1',roundId:'r1',conversationId:'c'}]).keys()],['reply']);assert.equal(roundMessages([m('reply',{runId:'run1'})],rounds,[{runId:'run1',roundId:'r1',conversationId:'other'}]).size,0)});
test('ambiguous run identities are not guessed',()=>{assert.equal(roundMessages([m('reply',{runId:'run'})],[r('r1','x'),r('r2','y')],[{runId:'run',roundId:'r1',conversationId:'c'},{runId:'run',roundId:'r2',conversationId:'c'}]).size,0)});
test('nested role trigger does not pull prior round summary after new round response',()=>{const rounds=[r('old','human'),r('new','role')];const result=roundMessages([m('human'),m('role',{replyToMessageId:'human',runId:'old-run'}),m('next',{replyToMessageId:'role',runId:'new-run'})],rounds,[{runId:'old-run',roundId:'old',conversationId:'c'},{runId:'new-run',roundId:'new',conversationId:'c'}]);assert.deepEqual(result.get('role').map(r=>r.roundId),['old']);assert.deepEqual(result.get('next').map(r=>r.roundId),['new'])});
test('reply cycles terminate and cross-conversation reply chains are ignored',()=>{assert.equal(roundMessages([m('a',{replyToMessageId:'b'}),m('b',{replyToMessageId:'a'})],[r('round','z')]).size,0);const result=roundMessages([m('foreign',{conversationId:'other'}),m('reply',{replyToMessageId:'foreign'})],[r('round','foreign')]);assert.equal(result.has('reply'),false)});
test('unscoped runtime records cannot infer a round association',()=>{assert.equal(roundMessages([m('reply',{runId:'run'})],[r('round','missing')],[{runId:'run',roundId:'round'}]).size,0)});
