import assert from 'node:assert/strict';

// Explicit opt-in for legacy scheduler/transport fixtures. This accepts only
// the new participation stage; existing Tone and Worker mocks stay authoritative.
export function acceptGroupDecision(workerClient){
 return {request:async input=>{
  if(input.name!=='group_scheduler'){
   if(typeof workerClient?.request!=='function')throw new Error(`Unexpected fixture Client stage: ${input.name}`);
   return workerClient.request(input);
  }
  assert.equal(input.telemetryContext?.stage,'group_scheduler');
  const dto=JSON.parse(input.messages.findLast(message=>message.role==='user').content);
  assert.ok(Array.isArray(dto.candidates)&&dto.candidates.length>0);
  const characterIds=dto.candidates.map(candidate=>candidate.characterId);
  assert.ok(characterIds.every(id=>typeof id==='string'&&id.length>0));
  assert.equal(new Set(characterIds).size,characterIds.length);
  if(dto.decisionWindow){
   return {result:{decisions:characterIds.map(characterId=>({characterId,shouldReply:true,reason:'fixture',resolvedReferences:[],replySourceId:null}))}};
  }
  return {result:{characterIds}};
 }};
}
