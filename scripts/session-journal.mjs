import {zstdDecompressSync} from 'node:zlib';

// DSH appends independent Zstandard frames. A one-shot decode only reads the
// first frame (usually the header), so advance by its reported consumed bytes.
export function decodeSessionJournal(bytes){
  const chunks=[];let offset=0;
  while(offset<bytes.length){
    const decoded=zstdDecompressSync(bytes.subarray(offset),{info:true});
    const consumed=decoded.engine.bytesWritten;
    if(!Number.isSafeInteger(consumed)||consumed<=0||consumed>bytes.length-offset)throw new Error('Invalid Session Zstandard frame length');
    chunks.push(decoded.buffer);offset+=consumed;
  }
  return Buffer.concat(chunks);
}
