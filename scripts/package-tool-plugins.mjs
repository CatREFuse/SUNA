import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {createZip,sha256} from '../src/channels/archive.mjs';
import {readToolPackage,validateToolPackage} from '../src/plugins/tool-package.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const failure=code=>Object.assign(new Error(code),{code});
async function sourceFiles(directory){
 const filename=path.join(directory,'manifest.json'),stat=await fs.lstat(filename);
 if(!stat.isFile()||stat.isSymbolicLink()||stat.size>65536||await fs.realpath(filename)!==filename)throw failure('TOOL_PACKAGE_SOURCE_INVALID');
 const bytes=await fs.readFile(filename);let manifest;try{manifest=JSON.parse(bytes.toString('utf8'))}catch{throw failure('PLUGIN_MANIFEST_INVALID');}
 const files=new Map([['manifest.json',bytes]]);let total=bytes.length;
 for(const name of Object.keys(manifest.files??{})){
  if(!/^[a-zA-Z0-9._/-]+\.(mjs|json|md|txt)$/.test(name)||name.startsWith('/')||name.split('/').some(part=>!part||part==='.'||part==='..'))throw failure('PLUGIN_FILE_INTEGRITY');
  const file=path.join(directory,name),fileStat=await fs.lstat(file);total+=fileStat.size;
  if(!fileStat.isFile()||fileStat.isSymbolicLink()||await fs.realpath(file)!==file||total>8*1024*1024)throw failure('PLUGIN_FILE_INTEGRITY');
  files.set(name,await fs.readFile(file));
 }
 validateToolPackage(manifest,files);return {manifest,files};
}
async function existing(destination,bytes){
 try{const stat=await fs.lstat(destination);if(!stat.isFile()||stat.isSymbolicLink())throw failure('TOOL_PACKAGE_PATH_INVALID');if(!(await fs.readFile(destination)).equals(bytes))throw failure('PACKAGE_VERSION_CONFLICT');return true;}catch(error){if(error.code==='ENOENT')return false;throw error;}
}
/** Package source manifests without executing plugin code or changing their hashes. */
export async function packageToolPlugins(outputDir=path.join(root,'dist','plugins')){
 if(typeof outputDir!=='string'||!outputDir.trim())throw new TypeError('outputDir required');
 const packages=[];
 for(const id of ['codex-image']){const source=path.join(root,'plugins',id),{manifest,files}=await sourceFiles(source),zip=createZip(files);readToolPackage(zip);packages.push({manifest,zip});}
 await fs.mkdir(outputDir,{recursive:true});const directory=await fs.realpath(path.resolve(outputDir)),results=[],writes=[];
 for(const {manifest,zip}of packages){const filename=`${manifest.id}-${manifest.version}.zip`,digest=sha256(zip),destination=path.join(directory,filename);results.push({id:manifest.id,name:manifest.name,version:manifest.version,kind:'tool',path:destination,bytes:zip.length,sha256:digest});writes.push({destination,bytes:zip},{destination:destination+'.sha256',bytes:Buffer.from(`${digest}  ${filename}\n`)});}
 // Check every immutable archive and checksum before writing any in the batch.
 for(const entry of writes)await existing(entry.destination,entry.bytes);
 for(const entry of writes){try{await fs.writeFile(entry.destination,entry.bytes,{flag:'wx',mode:0o600});}catch(error){if(error.code!=='EEXIST')throw error;await existing(entry.destination,entry.bytes);}}
 const indexFile=path.join(directory,'tools-manifest.json'),temporary=indexFile+'.'+randomUUID()+'.tmp';
 try{try{const stat=await fs.lstat(indexFile);if(!stat.isFile()||stat.isSymbolicLink())throw failure('TOOL_PACKAGE_PATH_INVALID');}catch(error){if(error.code!=='ENOENT')throw error;}
  const portable=results.map(result=>({...result,path:path.basename(result.path)}));await fs.writeFile(temporary,JSON.stringify(portable,null,2)+'\n',{flag:'wx',mode:0o600});await fs.rename(temporary,indexFile);
 }finally{await fs.rm(temporary,{force:true}).catch(()=>{});}
 return results;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href)console.log(JSON.stringify(await packageToolPlugins(process.argv[2]?path.resolve(process.argv[2]):undefined),null,2));
