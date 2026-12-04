import {faceBeat} from './plana-face.js';

// VRM0 stores both facial blendshapes and interchangeable painted face/halo meshes.
export function createAronaFace(asset){
  const palette=new Map(), morphs=new Map();
  asset.scene.traverse(n=>{
    if(!n.isMesh)return;
    const material=n.material;
    if(material?.name)palette.set(material.name,material);
    const id=asset.parser.associations.get(n)?.meshes;
    if(id!==undefined&&n.morphTargetInfluences){
      if(!morphs.has(id))morphs.set(id,[]);
      morphs.get(id).push(n);
    }
  });
  const binds=new Map(asset.parser.json.asset.extras.avatarExpressions.map(g=>[g.name,g.binds]));
  const mouth={happy:'tex_m_grin',yawn:'tex_m_O',stretch:'tex_m_O',surprised:'tex_m_A',startled:'tex_m_A',speaking:'tex_m_A',sad:'tex_m_unhappy',angry:'tex_m_angry',confused:'tex_m_worry'};
  const halo={happy:'tex_halo_happy',shy:'tex_halo_heart',sad:'tex_halo_sad',angry:'tex_halo_angry',surprised:'tex_halo_shock'};
  const maps={happy:'Joy',rest:'Blink',blink:'Blink',sleepy:'Blink',dozy:'Blink',squinted:'Blink',calm:'Blink',yawn:'Blink',stretch:'Blink',sad:'Sorrow',angry:'Angry',surprised:'Afraid',confused:'Afraid'};
  let previous=[];
  function update(mode='auto',clip='',time=0,duration=1){
    const [key,weight]=mode==='auto'?faceBeat(clip,time/duration):[mode,1];
    for(const [arr,i] of previous)arr[i]=0;
    previous=[];
    for(const b of binds.get(maps[key])??[])for(const n of morphs.get(b.mesh)??[]){
      n.morphTargetInfluences[b.index]=b.weight/100*weight*(key==='calm'?.18:key==='sleepy'?.65:1);
      previous.push([n.morphTargetInfluences,b.index]);
    }
    const selected=[mouth[key]??'tex_m_smile',halo[key]??'tex_halo_normal'];
    for(const [name,mat] of palette){
      if(name.startsWith('tex_m_')||name.startsWith('tex_halo_'))mat.opacity=selected.includes(name)?1:0;
      if(name==='tex_ex_blush1')mat.opacity=key==='shy'?weight:0;
      if(name.startsWith('tex_m_')||name.startsWith('tex_halo_')||name==='tex_ex_blush1')mat.visible=mat.opacity>0;
    }
  }
  update();return {update,dispose(){}};
}
