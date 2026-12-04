// Bind an isolated integration's actual execution to a complete source set.
import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import path from 'node:path';
import assert from 'node:assert/strict';
const [script,kernel,report]=process.argv.slice(2),root=process.cwd();
const baseline=JSON.parse(await readFile('SOURCE-BASELINE.json','utf8'));
const owned=JSON.parse(await readFile('OWNED-PATHS.json','utf8'));
const names=[...new Set([...Object.keys(baseline.sourceHashes),...owned])].sort();
const hashes=async()=>Object.fromEntries(await Promise.all(names.map(async name=>[name,createHash('sha256').update(await readFile(path.join(root,name))).digest('hex')])));
const before=await hashes();
const code=await new Promise((resolve,reject)=>{const child=spawn(process.execPath,[script,kernel,report],{stdio:'inherit'});child.once('error',reject);child.once('exit',resolve);});
const after=await hashes();assert.deepEqual(after,before,'source changed during isolated integration');
const result=JSON.parse(await readFile(report,'utf8'));
result.executionSource={sourceGate:baseline.gate,sourceGateSha256:baseline.gateSha256,sourceCount:names.length,sourceHashes:before,unchangedDuringExecution:true,script};
await writeFile(report,JSON.stringify(result,null,2));
if(code!==0||result.passed!==true)process.exitCode=1;
