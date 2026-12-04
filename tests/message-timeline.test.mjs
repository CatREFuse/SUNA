import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {componentFixture} from './vue-setup-fixture.mjs';
import * as association from '../src/ui/round-message-association.mjs';
import * as schedulerProjection from '../src/ui/channel-scheduler-projection.mjs';
test('round display is opt-in and uses latest exact identity mapping',async t=>{
 const round={roundId:'r',triggerId:'human'};
 const {ui,props}=await componentFixture(t,'components/MessageTimeline.vue',{messages:[{id:'human',conversationId:'c'}],characters:[],activeRuns:[],pending:[],active:true,rounds:[round],records:[],perRound:false},{modules:{'../round-message-association.mjs':association,'../channel-scheduler-projection.mjs':schedulerProjection}});
 assert.equal(ui.associatedRounds.value.size,0);
 props.perRound=true;await nextTick();assert.equal(ui.associatedRounds.value.get('human')[0].roundId,'r');
 props.messages=[{id:'unrelated',conversationId:'c'}];await nextTick();assert.equal(ui.associatedRounds.value.size,0);
});
