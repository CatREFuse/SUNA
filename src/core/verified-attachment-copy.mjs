// Inspect or copy a regular file through one pinned descriptor. Nothing copied
// to the private staging directory is published until size, identity and hash match.
import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {createHash} from 'node:crypto';

export async function copyVerifiedAttachment(source,{destination,expected,signal,returnStream}={}){
  const input=await open(source,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  let output,stream;
  const changed=()=>Object.assign(new Error('附件在读取期间发生变化'),{code:'ATTACHMENT_CHANGED'});
  const buffer=Buffer.alloc(256*1024);
  try{
    const before=await input.stat({bigint:true});
    if(!before.isFile()||before.nlink!==1n)throw changed();
    if(destination)output=await open(destination,'wx',0o600);
    const hash=createHash('sha256');
    let size=0,header=Buffer.alloc(0);
    while(true){
      signal?.throwIfAborted();
      const {bytesRead}=await input.read(buffer);
      if(!bytesRead)break;
      if(size===0)header=Buffer.from(buffer.subarray(0,Math.min(16,bytesRead)));
      size+=bytesRead;
      if(BigInt(size)>before.size)throw changed();
      const chunk=buffer.subarray(0,bytesRead);
      hash.update(chunk);if(output)await output.writeFile(chunk);
    }
    const after=await input.stat({bigint:true}),sha256=hash.digest('hex');
    if(BigInt(size)!==before.size||['dev','ino','size','mtimeNs','ctimeNs','nlink'].some(k=>before[k]!==after[k])||expected&&expected!==sha256)throw changed();
    if(returnStream)stream=input.createReadStream({start:0,autoClose:true,signal});
    return {size,sha256,header,...(stream?{stream}:{})};
  }finally{buffer.fill(0);if(!stream)await input.close();await output?.close();}
}

// A staging file lives in the caller's private directory. The caller deletes
// it after publishing its digest or on any error.
export async function writeHashedStream(readable,file,signal){
  const h=await open(file,'wx',0o600);
  const hash=createHash('sha256');let size=0;
  try{
    for await(const chunk of readable){signal?.throwIfAborted();hash.update(chunk);size+=chunk.length;await h.writeFile(chunk);}
    signal?.throwIfAborted();return {sha256:hash.digest('hex'),size};
  }finally{await h.close();}
}
