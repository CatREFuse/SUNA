import {runtimeReviewInstructionFor} from './runtime-review-instruction.mjs';

export function workspaceAccessMode({character,conversation,triggers,isAdministrator}={}){
  const trusted=Array.isArray(triggers)&&triggers.length>0&&triggers.every(trigger=>
    runtimeReviewInstructionFor({character,conversation,trigger,isAdministrator})!==undefined);
  return trusted?'administrator':'task-only';
}

export {workspaceAccessPolicy} from '../../plugins/suna-dsh/workspace-access-policy.mjs';
