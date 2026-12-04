import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

// Keep the user-provided source unchanged; regenerate the macOS silhouette.
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const output=path.join(root,'desktop/assets');
const source=path.join(output,'icon-source.png');
const rendered=path.join(output,'icon.png');
const exec=(command,args)=>new Promise((resolve,reject)=>{
  const child=spawn(command,args,{stdio:['ignore','pipe','pipe']});let details='';
  child.stdout.on('data',data=>details+=data);child.stderr.on('data',data=>details+=data);
  child.once('error',reject);child.once('exit',code=>code===0?resolve():reject(new Error(`${command} failed: ${details}`)));
});
if(process.platform==='darwin'){
  const temporary=await mkdtemp(path.join(tmpdir(),'sandbook-icon-'));
  const iconset=path.join(temporary,'icon.iconset');
  try{
    await exec('/usr/bin/xcrun',['swift','-module-cache-path',path.join(temporary,'swift-cache'),path.join(root,'scripts/render-app-icon.swift'),source,rendered]);
    await mkdir(iconset);
    for(const size of [16,32,128,256,512])for(const scale of [1,2]){
      const destination=path.join(iconset,`icon_${size}x${size}${scale===2?'@2x':''}.png`);
      await exec('/usr/bin/sips',['-z',String(size*scale),String(size*scale),rendered,'--out',destination]);
    }
    await exec('/usr/bin/iconutil',['-c','icns',iconset,'-o',path.join(output,'icon.icns')]);
  }finally{await rm(temporary,{recursive:true,force:true});}
  console.log('Created rounded icon.png and icon.icns from unchanged icon-source.png');
}else throw new Error('Generate app icons on macOS with Xcode Command Line Tools');
