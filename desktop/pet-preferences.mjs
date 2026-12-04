import {readFile,mkdir,writeFile,rename,rm} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {defaultPetPresentation,normalizePetPresentation} from '../src/shared/pet-presentation.mjs';

export function createPetPreferences(file){
  let changes=Promise.resolve();const cached=new Map();
  async function read(){
    try{
      const raw=JSON.parse(await readFile(file,'utf8'));
      if(!raw||typeof raw!=='object'||Array.isArray(raw))throw Error('桌宠设置文件无效');
      return raw;
    }catch(error){if(error.code==='ENOENT')return {};throw error;}
  }
  return {
    peek(characterId){return normalizePetPresentation(cached.get(characterId)??defaultPetPresentation());},
    async get(characterId){await changes;const values=await read();const value=normalizePetPresentation(values[characterId]??defaultPetPresentation());cached.set(characterId,value);return value;},
    update(characterId,change){
      const task=changes.then(async()=>{
        const values=await read(),current=normalizePetPresentation(values[characterId]??{});
        const next=normalizePetPresentation(typeof change==='function'?change(current):{...current,...change});
        Object.defineProperty(values,characterId,{value:next,writable:true,enumerable:true,configurable:true});
        await mkdir(path.dirname(file),{recursive:true});
        const temporary=file+'.'+randomUUID()+'.tmp';
        try{await writeFile(temporary,JSON.stringify(values),{flag:'wx',mode:0o600});await rename(temporary,file);cached.set(characterId,next);}
        finally{await rm(temporary,{force:true});}
        return next;
      });
      changes=task.catch(()=>{});return task;
    },
  };
}
