import {crc32} from 'node:zlib';
import {archivedImageFile} from '../core/archive-image-reference.mjs';

export const MESSAGE_IMAGE_LIMITS=Object.freeze({count:16,perImageBytes:8*1024*1024,totalBytes:24*1024*1024,side:4096});
const bad=()=>{throw Object.assign(new Error('Invalid conversation attachment'),{code:'MESSAGE_IMAGE_INVALID'});};
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&[Object.prototype,null].includes(Object.getPrototypeOf(value));
const record=(value,keys)=>plain(value)&&Reflect.ownKeys(value).every(key=>typeof key==='string'&&keys.includes(key)&&Object.hasOwn(Object.getOwnPropertyDescriptor(value,key),'value'));
const label=(value,max,empty=false)=>typeof value==='string'&&(empty||value.length>0)&&value.length<=max&&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);

// The Core resolver checks the archived file and hash. This second bounded
// container check never trusts a supplied MIME or dimensions, or decodes/fetches
// external content. GIF bytes stay a GIF; no video/frame semantics are inferred.
function dimensions(bytes,mime){
 let width,height;
 if(mime==='image/png'){
  if(bytes.length<45||bytes.subarray(0,8).toString('hex')!=='89504e470d0a1a0a')bad();
  let offset=8,header=false,pixels=false,end=false;
  while(offset+12<=bytes.length){const length=bytes.readUInt32BE(offset),next=offset+12+length;if(next>bytes.length)bad();const kind=bytes.toString('ascii',offset+4,offset+8);if(crc32(bytes.subarray(offset+4,next-4))!==bytes.readUInt32BE(next-4))bad();if(offset===8&&(kind!=='IHDR'||length!==13))bad();if(kind==='IHDR'){if(header||length!==13)bad();header=true;width=bytes.readUInt32BE(offset+8);height=bytes.readUInt32BE(offset+12);}if(kind==='IDAT')pixels=true;if(kind==='IEND'){end=length===0&&next===bytes.length;break;}offset=next;}
  if(!header||!pixels||!end)bad();
 }else if(mime==='image/gif'){
  if(bytes.length<14||!/^GIF8[79]a$/.test(bytes.toString('ascii',0,6))||bytes.at(-1)!==0x3b)bad();width=bytes.readUInt16LE(6);height=bytes.readUInt16LE(8);
 }else if(mime==='image/jpeg'){
  if(bytes.length<12||bytes[0]!==255||bytes[1]!==216||bytes.at(-2)!==255||bytes.at(-1)!==217)bad();let offset=2;
  while(offset+4<=bytes.length){if(bytes[offset++]!==255)bad();while(bytes[offset]===255)offset++;const marker=bytes[offset++];if(marker===0xda||marker===0xd9)break;if(marker===1||marker>=0xd0&&marker<=0xd7)continue;if(offset+2>bytes.length)bad();const length=bytes.readUInt16BE(offset);if(length<2||offset+length>bytes.length)bad();if([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)&&length>=8){height=bytes.readUInt16BE(offset+3);width=bytes.readUInt16BE(offset+5);}offset+=length;}
 }else if(mime==='image/webp'){
  if(bytes.length<30||bytes.toString('ascii',0,4)!=='RIFF'||bytes.toString('ascii',8,12)!=='WEBP'||bytes.readUInt32LE(4)+8!==bytes.length)bad();let offset=12,pixels=false;
  while(offset+8<=bytes.length){const kind=bytes.toString('ascii',offset,offset+4),length=bytes.readUInt32LE(offset+4),start=offset+8,end=start+length;if(end>bytes.length)bad();if(kind==='VP8X'&&length>=10){width=bytes.readUIntLE(start+4,3)+1;height=bytes.readUIntLE(start+7,3)+1;}if(kind==='VP8 '&&length>=10&&bytes.subarray(start+3,start+6).toString('hex')==='9d012a'){width??=bytes.readUInt16LE(start+6)&0x3fff;height??=bytes.readUInt16LE(start+8)&0x3fff;pixels=true;}if(kind==='VP8L'&&length>=5&&bytes[start]===0x2f){const bits=bytes.readUInt32LE(start+1);width??=(bits&0x3fff)+1;height??=((bits>>>14)&0x3fff)+1;pixels=true;}if(kind==='ANMF'&&length>=16)pixels=true;offset=end+length%2;}
  if(!pixels||offset!==bytes.length)bad();
 }else bad();
 if(!Number.isSafeInteger(width)||!Number.isSafeInteger(height)||width<1||height<1||Math.max(width,height)>MESSAGE_IMAGE_LIMITS.side)bad();return {width,height};
}

export function validateMessageImageBatch(value,{existingCount=0,existingBytes=0}={}){
 if(!record(value,['images'])||!Array.isArray(value.images)||value.images.length<1||value.images.length+existingCount>MESSAGE_IMAGE_LIMITS.count)bad();
 const staged=[],seen=new Set();let total=existingBytes;
 try{for(const image of value.images){
  if(!record(image,['archiveRef','messageId','sequence','sender','blockIndex','mime','bytes','width','height'])||
    !Buffer.isBuffer(image.bytes)||image.bytes.length<1||image.bytes.length>MESSAGE_IMAGE_LIMITS.perImageBytes)bad();
  let source;
  if(image.archiveRef!==undefined){
    if(typeof image.archiveRef!=='string'||!image.archiveRef.startsWith('suna-media://')||!archivedImageFile(image.archiveRef)||
      ['messageId','sequence','sender','blockIndex'].some(key=>Object.hasOwn(image,key)))bad();
    source={archiveRef:image.archiveRef};
  }else{
    if(!label(image.messageId,300)||!Number.isSafeInteger(image.sequence)||image.sequence<0||!Number.isSafeInteger(image.blockIndex)||image.blockIndex<0||
      !record(image.sender,['type','id','name'])||!['human','character','system'].includes(image.sender.type)||!label(image.sender.id,300)||!label(image.sender.name,500,true))bad();
    source={messageId:image.messageId,sequence:image.sequence,sender:{type:image.sender.type,id:image.sender.id,name:image.sender.name},blockIndex:image.blockIndex};
  }
  const identity=JSON.stringify(source.archiveRef??[source.messageId,source.blockIndex]);
  if(seen.has(identity))bad();seen.add(identity);total+=image.bytes.length;if(total>MESSAGE_IMAGE_LIMITS.totalBytes)bad();
  const size=dimensions(image.bytes,image.mime);if(size.width!==image.width||size.height!==image.height)bad();
  staged.push({pixels:Buffer.from(image.bytes),meta:{...source,mime:image.mime,...size}});
 }return staged;}catch(error){for(const image of staged)image.pixels.fill(0);throw error;}
}
