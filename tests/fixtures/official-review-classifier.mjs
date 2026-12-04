// Read-only evaluation of the installed official classifier's pure functions.
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import vm from 'node:vm';
export async function loadOfficialReviewClassifier(runtimeDir){
 let file;try{const base=createRequire(path.join(runtimeDir,'node_modules/@deepseek-ai/dsh/lib/bin.js')).resolve('@deepseek-ai/dsh-base/package.json');file=createRequire(base).resolve('@deepseek-ai/dsh-experimental-auto-review');}catch(error){if(error.code==='MODULE_NOT_FOUND')return {available:false};throw error;}
 const source=await readFile(file,'utf8'),legacy=source.includes('function isHumanInstruction('),start=source.indexOf(legacy?'function isHumanInstruction(':'function isBrowserPrompt('),end=source.indexOf('/** Copy the turn',start);if(start<0||end<start)throw Error('Installed official reviewer shape changed');
 const classify=vm.runInNewContext(source.slice(start,end)+'\nfilteredUserEntries');
 const prompts={own:undefined,all:new Set()},session={header:{origin:'root'},isOwnSeq:()=>true};
 return {available:true,sha256:createHash('sha256').update(source).digest('hex'),instructionRole:legacy?'human-instruction':'user-instruction',classify:(source,text)=>JSON.parse(JSON.stringify(classify(1,source,[{type:'text',text}],legacy?undefined:prompts,legacy?undefined:session)))[0].role};
}
