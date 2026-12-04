// The plugin contributes scenery and choreography. Model URLs and role state always come from SUNA.
import {createHash} from 'node:crypto';
import {readFile,lstat,realpath} from 'node:fs/promises';
import path from 'node:path';
import {inspectModel} from '../assets/asset-store.mjs';
const triple=v=>Array.isArray(v)&&v.length===3&&v.every(x=>Number.isFinite(x)&&Math.abs(x)<=120);
export function validatePetScene(manifest,files){
  const scene=manifest.petScene;
  if(scene===undefined)return;
  if(scene.version!==1||scene.model!=='scene.glb'||!files.has(scene.model)||!manifest.files[scene.model]||
    !triple(scene.camera)||!triple(scene.target)||!/^#[a-f0-9]{6}$/i.test(scene.sky)||
    !Array.isArray(scene.actors)||scene.actors.length!==2||
    scene.actors.some(a=>manifest.configSchema[a.binding]?.type!=='character'||!triple(a.position)||!Number.isFinite(a.yaw))||
    new Set(scene.actors.map(a=>a.binding)).size!==scene.actors.length||
    !Array.isArray(scene.exchange)||!scene.exchange.length||scene.exchange.length>16||
    scene.exchange.some(pair=>!Array.isArray(pair)||pair.length!==2||pair.some(key=>typeof key!=='string'||!/^[A-Za-z0-9_]{1,64}$/.test(key))))throw Error('PLUGIN_PET_SCENE_INVALID');
  inspectModel(files.get(scene.model),false);
}
export function activePetScene(host,id){
  const r=host.plugins.get(id);
  if(r?.status!=='running'||!r.manifest.petScene)return null;
  const {name,petScene:s,files}=r.manifest;
  const actors=s.actors.map(a=>({id:r.config[a.binding],position:a.position,yaw:a.yaw}));
  if(actors.some(a=>!a.id)||new Set(actors.map(a=>a.id)).size!==actors.length)return null;
  return {id,name,url:'/api/plugins/'+id+'/pet-scene?v='+files[s.model],camera:s.camera,target:s.target,sky:s.sky,exchange:s.exchange,actors};
}
export function activePetScenes(host){return [...host.plugins.keys()].map(id=>activePetScene(host,id)).filter(Boolean)}
export async function readActivePetScene(host,id){
  const r=host.plugins.get(id);
  if(!r?.manifest.petScene||r.status!=='running')return null;
  const file=path.join(r.directory,'scene.glb');
  if(await realpath(file)!==file||!(await lstat(file)).isFile())throw Error('PLUGIN_FILE_INTEGRITY');
  const data=await readFile(file);
  if(createHash('sha256').update(data).digest('hex')!==r.manifest.files['scene.glb'])throw Error('PLUGIN_FILE_INTEGRITY');
  return data;
}
