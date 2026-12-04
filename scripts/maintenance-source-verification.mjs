import path from 'node:path';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';

/** Fail closed before maintenance side effects; an absent manifest is not a pass. */
export async function verifyMaintenanceSources(manifest,{root=process.cwd(),expectedCount,read=readFile}={}){
  const hashes=manifest?.sourceHashes;
  if(!hashes||typeof hashes!=='object'||Array.isArray(hashes))throw new Error('Maintenance sourceHashes manifest is missing');
  const entries=Object.entries(hashes);
  if(!entries.length||expectedCount!==undefined&&entries.length!==expectedCount)throw new Error('Maintenance source hash count is invalid');
  const project=path.resolve(root);
  for(const [file,expected] of entries){
    if(!file||path.isAbsolute(file)||file.split(/[\\/]/).some(part=>part==='..')||typeof expected!=='string'||!/^([a-f0-9]{64})$/.test(expected))throw new Error('Maintenance source hash entry is invalid');
    const target=path.resolve(project,file);
    if(!target.startsWith(project+path.sep))throw new Error('Maintenance source file is outside project');
    const actual=createHash('sha256').update(await read(target)).digest('hex');
    if(actual!==expected)throw new Error('Maintenance source hash mismatch: '+file);
  }
  return {sourceHashCount:entries.length,sourceHashesVerified:true};
}
