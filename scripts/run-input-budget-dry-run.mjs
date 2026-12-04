// Read-only local projection evidence. Never instantiates Book, a runtime or a provider.
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {prepareRunInput} from '../src/core/run-input-budget.mjs';
import {createWorkbenchMedia} from '../src/core/workbench-media.mjs';
import {MESSAGE_IMAGE_LIMITS} from '../src/core/message-image-access.mjs';
const [database,runId]=process.argv.slice(2);
if(!database||!runId)throw new Error('Usage: node scripts/run-input-budget-dry-run.mjs <book.sqlite> <runId>');
const db=new DatabaseSync(path.resolve(database),{readOnly:true});
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
let prepared;
try{
 const row=db.prepare('SELECT payload FROM runs WHERE id=?').get(runId);if(!row)throw new Error('Run not found');const run=JSON.parse(row.payload);
 const upper=run.inputUpperSequence??JSON.parse(db.prepare('SELECT payload FROM messages WHERE id=?').get(run.triggerIds.at(-1)).payload).sequence;
 const readRows=()=>db.prepare('SELECT payload FROM messages WHERE conversation_id=? AND sequence<=? ORDER BY sequence DESC LIMIT 100').all(run.conversationId,upper);
 const source=readRows(),messages=source.map(row=>JSON.parse(row.payload)).reverse(),before=digest(source);
 for(const id of run.triggerIds??[]){if(!messages.some(message=>message.id===id)){const item=db.prepare('SELECT payload FROM messages WHERE id=? AND conversation_id=? AND sequence<=?').get(id,run.conversationId,upper);if(item)messages.push(JSON.parse(item.payload));}}
 messages.sort((a,b)=>a.sequence-b.sequence);
 const media=createWorkbenchMedia({workspace:path.join(path.dirname(path.resolve(database)),'workspaces',run.characterId),mediaDir:path.join(path.dirname(path.resolve(database)),'attachments')});
 const limits={text:{maxInputTokens:32768,historyMaxMessages:32,historyMaxTokens:4096},images:{supported:true,...MESSAGE_IMAGE_LIMITS,historyCount:2}};
 prepared=await prepareRunInput({messages,protectedMessageIds:run.triggerIds,limits,measure:({inputPrompt})=>Buffer.byteLength(inputPrompt),render:items=>({prompt:'',inputPrompt:JSON.stringify(items.map(item=>({text:item.text,blocks:item.blocks})))}),images:{characterId:run.characterId,conversationId:run.conversationId,maxSequence:upper,readStored:media.readStored}});
 const pixels=await prepared.messageImageAccess?.load();
 const count=items=>items.reduce((n,item)=>n+(item.blocks??[]).filter(block=>block.type==='image').length,0);
 const stats=items=>({messages:items.length,images:count(items),textBytes:items.reduce((n,item)=>n+Buffer.byteLength(item.text??''),0),sequenceFrom:items[0]?.sequence,sequenceTo:items.at(-1)?.sequence});
 const result={kind:'offline-readonly-input-projection',providerCalled:false,admissionAttempted:false,modelBudget:'conservative fixture; actual model budget is resolved at runtime',source:stats(messages),retained:stats(prepared.messages),protectedSequences:messages.filter(m=>run.triggerIds.includes(m.id)).map(m=>m.sequence),verifiedImages:pixels?.images.length??0,verifiedImageBytes:pixels?.images.reduce((n,image)=>n+image.bytes.length,0)??0,sourceRowsUnchanged:before===digest(readRows()),limits};
 pixels?.images.forEach(image=>image.bytes.fill(0));console.log(JSON.stringify(result,null,2));
}finally{prepared?.dispose();db.close();}
