// Private child of the server, using the bundled Node executable. No network/model/native APIs.
// A process cwd pins a directory inode even if its name is replaced concurrently.
import {lstatSync,mkdirSync,linkSync,unlinkSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {copyVerifiedAttachment} from './verified-attachment-copy.mjs';
const fail=()=>{throw new Error('附件工作区或文件在复制期间发生变化');};
const same=(a,b)=>['dev','ino'].every(k=>String(a[k])===String(b[k]));
function enter(name){try{mkdirSync(name,{mode:0o700});}catch(e){if(e.code!=='EEXIST')throw e;}const before=lstatSync(name,{bigint:true});if(!before.isDirectory()||before.isSymbolicLink())fail();process.chdir(name);if(!same(before,lstatSync('.',{bigint:true})))fail();}
let raw='';for await(const chunk of process.stdin){raw+=chunk;}
try{const input=JSON.parse(raw);if(!same(input.workspaceIdentity,lstatSync('.',{bigint:true})))fail();const workspace=process.cwd();enter('.suna-attachments');const attachmentRoot=process.cwd(),rootIdentity=lstatSync('.',{bigint:true});
 for(const file of input.files){if(!/^att_[a-f0-9]{32}$/.test(file.id)||!/^attachment\.(?:[A-Za-z0-9]{1,12}|bin)$/.test(file.targetName))fail();process.chdir(attachmentRoot);if(!same(rootIdentity,lstatSync('.',{bigint:true})))fail();enter(file.id);const current=process.cwd(),identity=lstatSync('.',{bigint:true});let temporary;
  try{try{const old=await copyVerifiedAttachment(file.targetName,{expected:file.sha256});if(old.size!==file.size)fail();const source=await copyVerifiedAttachment(file.source,{expected:file.sha256});if(source.size!==file.size)fail();}catch(e){if(e.code!=='ENOENT')throw e;temporary='.'+randomUUID()+'.tmp';const result=await copyVerifiedAttachment(file.source,{destination:temporary,expected:file.sha256});if(result.size!==file.size)fail();
    linkSync(temporary,file.targetName);unlinkSync(temporary);temporary=undefined;
   }
   if(!same(identity,lstatSync(current,{bigint:true}))||!same(rootIdentity,lstatSync(attachmentRoot,{bigint:true}))||!same(input.workspaceIdentity,lstatSync(workspace,{bigint:true})))fail();
  }finally{if(temporary)try{unlinkSync(temporary);}catch{}}
 }
 process.stdout.write('{"ok":true}');
}catch{process.stdout.write('{"ok":false}');process.exitCode=1;}
