// Read-only explicit CLI. There is intentionally no --apply option or automatic hook.
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseProductVersion} from '../src/shared/product-version.mjs';
import {planProductVersion} from './product-version-plan.mjs';
export async function runVersionPlan(argv,{projectRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),read=readFile}={}){
 const args={};for(let i=0;i<argv.length;i+=2){const key=argv[i];if(!['--batch','--scope','--expected-version','--manual-version'].includes(key)||args[key]!==undefined||typeof argv[i+1]!=='string'||argv[i+1].startsWith('--'))throw Error('PRODUCT_PLAN_ARGUMENT_INVALID');args[key]=argv[i+1];}
 if(!args['--batch']||!args['--scope']||!args['--expected-version'])throw Error('PRODUCT_PLAN_ARGUMENT_REQUIRED');
 const optional=async file=>{try{return await read(file,'utf8');}catch(e){if(e.code==='ENOENT')return undefined;throw e;}};
 const packageText=await read(path.join(projectRoot,'package.json'),'utf8'),version=parseProductVersion(JSON.parse(packageText).version).machineVersion;
 return planProductVersion({packageText,lockText:await read(path.join(projectRoot,'package-lock.json'),'utf8'),historyText:await optional(path.join(projectRoot,`release/product-version-history/${version}.json`)),ledgerText:await optional(path.join(projectRoot,'release/product-version-ledger.json')),notesText:await optional(path.join(projectRoot,'src/server/startup-release-notes.json')),scopeText:await read(path.resolve(args['--scope']),'utf8'),batch:JSON.parse(await read(path.resolve(args['--batch']),'utf8')),expectedVersion:args['--expected-version'],manualVersion:args['--manual-version']});
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===path.resolve(process.argv[1]))try{console.log(JSON.stringify(await runVersionPlan(process.argv.slice(2)),null,2));}catch(error){console.error(error.message);process.exitCode=1;}
