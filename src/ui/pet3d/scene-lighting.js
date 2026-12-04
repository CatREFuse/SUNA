import * as T from 'three';
import {makeCoastalWater,lightSubmergedTile} from './coastal-water.js';

// Optional authored surfaces in a plugin scene. The same panorama provides visible
// sky and the prefiltered radiance sampled by the glTF metallic/roughness materials.
export function lightEnvironment(renderer,scene,model,sun,ambient){
  const entities=[];model.traverse(n=>{if(n.isMesh)entities.push(n)});
  const skyNode=entities.find(n=>n.userData.environment==='equirectangular');
  const bitmap=skyNode?.material.map;
  if(!bitmap)return;
  // Sample the painted latitude-longitude texture directly at display resolution.
  // Baking an 8K background to six more GPU faces wastes memory and loses detail
  // at the horizon. A small separate map is sufficient for diffuse/rough lighting.
  const low=document.createElement('canvas');low.width=1024;low.height=512;
  low.getContext('2d').drawImage(bitmap.image,0,0,low.width,low.height);
  const diffuse=new T.CanvasTexture(low);diffuse.colorSpace=T.SRGBColorSpace;diffuse.mapping=T.EquirectangularReflectionMapping;
  const studio=new T.PMREMGenerator(renderer),radiance=studio.fromEquirectangular(diffuse);
  studio.dispose();diffuse.dispose();
  const {rotation,sunUV}=skyNode.userData.lighting??{};
  const angle=Number.isFinite(rotation)?rotation:0;
  bitmap.wrapS=T.RepeatWrapping;bitmap.wrapT=T.ClampToEdgeWrapping;bitmap.needsUpdate=true;
  const background=new T.Mesh(new T.BoxGeometry(2,2,2),new T.ShaderMaterial({
    side:T.BackSide,depthTest:false,depthWrite:false,toneMapped:false,
    uniforms:{panorama:{value:bitmap},turn:{value:new T.Vector2(Math.cos(angle),Math.sin(angle))}},
    vertexShader:`varying vec3 direction;
      void main(){direction=position;vec4 p=projectionMatrix*vec4(mat3(viewMatrix)*position,1.);gl_Position=p.xyww;}`,
    fragmentShader:`uniform sampler2D panorama;uniform vec2 turn;varying vec3 direction;
      void main(){
        vec3 d=normalize(direction);
        vec2 xz=vec2(turn.x*d.x-turn.y*d.z,turn.y*d.x+turn.x*d.z);
        vec2 uv=vec2(atan(xz.y,xz.x)*.159154943+.5,.5-asin(clamp(d.y,-1.,1.))*.318309886);
        vec2 dx=dFdx(uv),dy=dFdy(uv);
        dx.x-=round(dx.x);dy.x-=round(dy.x);
        gl_FragColor=textureGrad(panorama,uv,dx,dy);
        #include <colorspace_fragment>
      }`
  }));
  background.frustumCulled=false;background.renderOrder=-1000;scene.add(background);
  scene.environment=radiance.texture;scene.environmentIntensity=.66;scene.environmentRotation.y=angle;
  scene.fog=null;
  const uv=Array.isArray(sunUV)&&sunUV.length===2&&sunUV.every(v=>Number.isFinite(v)&&v>=0&&v<=1)?sunUV:[.33,.75];
  // Brightest point of the painted panorama in equirectangular coordinates.
  const elevation=(uv[1]-.5)*Math.PI,azimuth=(uv[0]-.5)*2*Math.PI-angle;
  sun.position.set(12*Math.cos(elevation)*Math.cos(azimuth),12*Math.sin(elevation),12*Math.cos(elevation)*Math.sin(azimuth));
  sun.color.set(0xfff0cf);sun.intensity=2.50;ambient.intensity=.61;ambient.color.set(0xc1ddfa);ambient.groundColor.set(0x9edbd5);
  renderer.shadowMap.enabled=true;renderer.shadowMap.type=T.PCFShadowMap;
  sun.castShadow=true;sun.shadow.mapSize.set(2048,2048);
  Object.assign(sun.shadow.camera,{left:-7.5,right:7.5,top:6.5,bottom:-6.5,near:.1,far:27});
  sun.shadow.camera.updateProjectionMatrix();sun.shadow.normalBias=.009;sun.shadow.bias=-.00012;
  const time={value:0},disposers=[];
  for(const n of entities){
    if(n.userData.environment){n.visible=false;continue}
    if(n.userData.surface==='water'){
      disposers.push(makeCoastalWater(n,sun,time,bitmap,angle));continue
    }
    if(n.material?.userData?.submerged)lightSubmergedTile(n.material,time);
    n.castShadow=!Array.isArray(n.material)&&!n.material.transparent||Array.isArray(n.material);n.receiveShadow=true
  }
  const radius=entities.find(n=>n.userData.surface==='water')?.userData.oceanRadius;
  return {viewDistance:Number.isFinite(radius)?Math.min(36000,Math.max(160,radius*2.1)):160,sunVector:sun.position.clone().normalize(),update(dt){time.value+=dt},
    dispose(){for(const dispose of disposers)dispose();background.removeFromParent();background.geometry.dispose();background.material.dispose();
      scene.environment=null;scene.background=null;radiance.dispose();sun.shadow.dispose()}}
}
