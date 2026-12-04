// The caller owns the private staged file. Validate its container and read
// dimensions without copying the original into a JavaScript buffer.
import {open} from 'node:fs/promises';
import {crc32} from 'node:zlib';
import {JpegStructure,decodeJpegStrict} from './jpeg-validation.mjs';
const invalid=()=>Object.assign(new Error('图片格式无效或不完整'),{code:'MEDIA_INVALID_IMAGE'});
export async function inspectStreamedImage(file){
  const h=await open(file,'r');
  try{
    const {size}=await h.stat();
    async function at(start,n){
      const b=Buffer.alloc(n);let used=0;
      while(used<n){const {bytesRead}=await h.read(b,used,n-used,start+used);if(!bytesRead)throw invalid();used+=bytesRead;}
      return b;
    }
    const head=await at(0,12);
    if(head.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))){
      let offset=8,hasData=false;
      while(offset<size){
        const header=await at(offset,8),n=header.readUInt32BE(),tag=header.toString('ascii',4);
        if(n+offset+12>size||offset===8&&(tag!=='IHDR'||n!==13))throw invalid();
        let sum=crc32(header.subarray(4));
        for(let i=0;i<n;i+=262144)sum=crc32(await at(offset+8+i,Math.min(n-i,262144)),sum);
        if(sum!==(await at(offset+8+n,4)).readUInt32BE())throw invalid();
        offset+=12+n;
        if(tag==='IDAT')hasData=true;
        if(tag==='IEND'){if(n!==0||offset!==size||!hasData)throw invalid();break;}
        if(offset===size)throw invalid();
      }
    }else if(head[0]===255&&head[1]===216){
      const parser=new JpegStructure();
      for(let offset=0;offset<size&&!parser.done;offset+=262144)parser.write(await at(offset,Math.min(262144,size-offset)));
      const info=parser.finish();
      await decodeJpegStrict(file);
      return {...info,extension:'jpg',mime:'image/jpeg'};
    }else if(/^GIF8[79]a$/.test(head.toString('ascii',0,6))){
      if((await at(size-1,1))[0]!==0x3b)throw invalid();
    }else if(head.toString('ascii',0,4)==='RIFF'&&head.toString('ascii',8,12)==='WEBP'){
      if(head.readUInt32LE(4)+8!==size)throw invalid();
      for(let off=12;off<size;){const n=(await at(off,8)).readUInt32LE(4);off+=8+n+n%2;if(off>size)throw invalid();}
    }else throw invalid();
    const {default:sharp}=await import('sharp');
    const meta=await sharp(file,{limitInputPixels:false,sequentialRead:true}).metadata();
    const extension={jpeg:'jpg',png:'png',gif:'gif',webp:'webp'}[meta.format];
    if(!extension||!meta.width||!meta.height)throw invalid();
    return {width:meta.width,height:meta.pageHeight??meta.height,extension,mime:'image/'+meta.format};
  }finally{await h.close();}
}
