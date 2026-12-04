import * as T from 'three';
import {Reflector} from 'three/addons/objects/Reflector.js';

// Height and its horizontal derivatives, in metres. The exported mesh carries
// the same rest pose, and the reflection and refraction use the moving normal.
const swell = `
  uniform float levelSea;uniform float coast[16];uniform vec2 coastGrid;uniform float hasCoast;
  float edgeDistance(vec2 p){
    float index=clamp((p.x-coastGrid.x)/coastGrid.y,0.,15.);
    int i=min(int(index),14);
    float front=p.y-mix(coast[i],coast[i+1],index-float(i));
    return hasCoast>.5?max(front,max(abs(p.x)-6.,-5.3-p.y)):-10.;
  }
  vec3 wave(vec2 p,vec2 k,float amplitude,float phase){
    float a=dot(p,k)+phase;
    return vec3(amplitude*sin(a),amplitude*cos(a)*k);
  }
  vec3 swell(vec2 p,float t){
    float d=edgeDistance(p),outside=smoothstep(-.09,.65,d);
    vec3 ripples=wave(p,vec2(3.6,1.8),.007,-1.65*t)+wave(p,vec2(-3.1,6.5),.004,1.81*t)
                +wave(p,vec2(8.4,5.3),.002,-2.12*t);
    vec3 breakers=wave(p,vec2(.54,1.42),.044,1.18*t)+wave(p,vec2(-.89,2.17),.019,1.43*t)
                 +wave(p,vec2(2.47,1.02),.009,-1.71*t);
    float resolved=1.-smoothstep(28.,130.,length(p));
    vec3 moving=(ripples+mix(outside,1.,levelSea)*breakers)*resolved;
    moving.x-=outside*.15*(1.-levelSea);
    return moving;
  }`;

const floodedTileOptics = `
        vec3 absorb=exp(-mix(vec3(1.04,.29,.16),vec3(1.72,.74,.52),ocean)*thickness);
        vec3 through=floorColor*absorb+mix(vec3(.043,.46,.54),vec3(.006,.155,.37),ocean)*(1.-absorb);
        vec2 refl=clamp(mirrorUv.xy/mirrorUv.w+tilt*.028,.001,.999);
        vec3 reflected=texture2D(tDiffuse,refl).rgb;
        float openSea=smoothstep(4.8,9.,max(abs(p.x),abs(p.y)));
        float spec=pow(max(dot(n,normalize(v+sunDirection)),0.),220.)*.34;
        float reflectivity=fresnel*(1.-openSea*.6);
        vec3 skyRay=reflect(-v,n);
        vec3 skyColor=textureLod(seaSky,panoUv(skyRay),3.).rgb;
        float openWater=smoothstep(.12,1.1,shoreDistance);
        reflected=mix(reflected,skyColor,openWater*.87);
        float incident=max(0.,dot(n,sunDirection)),crest=swell(p,time).x+.15;
        through*=mix(1.,.45+.95*incident,ocean);
        through+=ocean*vec3(.004,.039,.054)*smoothstep(-.044,.065,crest)*(.4+.6*incident);
        vec3 result=mix(through,reflected,reflectivity)+spec*vec3(1.,.93,.76);
        vec3 horizontalRay=normalize(vec3(-v.x,0.,-v.z));
        float sunPath=pow(max(0.,dot(horizontalRay,normalize(vec3(sunDirection.x,0.,sunDirection.z)))),14.);
        vec3 offshore=mix(deepBlue,paintedSea,.43+.47*smoothstep(16.,1600.,distanceXZ));
        float breeze=sin(dot(p,vec2(.39,.76))-.79*time+.43*sin(dot(p,vec2(.18,-.25))));
        offshore*=1.+marineDetail*(.067*breeze+.10*dot(n,sunDirection));
        offshore+=marineDetail*sunPath*pow(max(breeze,0.),10.)*vec3(.30,.26,.18);
        result=mix(result,offshore,smoothstep(5.,18.,distanceXZ));
`;

// One optical surface from the doorway to the horizon. Water depth determines
// bottom visibility. Wave slopes bend both painted clouds and local reflections.
const levelSeaOptics = `
        float wind=1.+.28*sin(dot(p,vec2(.41,-.28))-.58*time);
        float capillary=1.-smoothstep(.018,.16,footprint);
        float chop=1.-smoothstep(.12,1.1,footprint);
        vec2 fineSlope=wind*(capillary*(wave(p,vec2(11.,4.),.0039,-3.1*time).yz
                                      +wave(p,vec2(-4.,18.),.0022,3.7*time).yz)
                          +chop*wave(p,vec2(-3.4,6.7),.008,-2.2*time).yz);
        vec3 waterNormal=normalize(vec3(-slope.x-fineSlope.x,1.,-slope.y-fineSlope.y));
        vec3 reflectedRay=reflect(-v,waterNormal);
        // Grazing facets see the sky at the horizon instead of the ocean painted below it.
        reflectedRay.y=max(.004,reflectedRay.y);
        vec2 skyUv=panoUv(normalize(reflectedRay));
        vec2 skyDx=dFdx(skyUv),skyDy=dFdy(skyUv);
        skyDx.x-=round(skyDx.x);skyDy.x-=round(skyDy.x);
        vec3 clouds=textureGrad(seaSky,skyUv,skyDx,skyDy).rgb;
        vec2 flatUv=mirrorUv.xy/mirrorUv.w;
        vec2 localTilt=(mat3(viewMatrix)*vec3(waterNormal.x,0.,waterNormal.z)).xy;
        vec2 localUv=clamp(flatUv+localTilt*.061,.001,.999);
        vec3 local=texture2D(tDiffuse,localUv).rgb;
        // The planar pass contains the architecture close to the slab. Farther
        // away sample sky radiance directly using the same moving normal.
        float localWeight=.58*exp(-max(shoreDistance,0.)*.52);
        vec3 radiance=mix(clouds,local,localWeight);
        float facing=max(0.,dot(waterNormal,v));
        float skyWeight=(.14+.49*pow(1.-facing,3.))*mix(1.,.40,smoothstep(28.,260.,distanceXZ));
        float opticalPath=clamp((distanceAt(bent)-waterDistance)*length(cameraPosition-worldPoint)/max(.01,waterDistance),0.,30.);
        vec3 bottomTransmission=exp(-vec3(1.9,.98,.69)*opticalPath);
        vec3 seawater=mix(vec3(.009,.125,.31),deepBlue,smoothstep(8.,100.,distanceXZ));
        vec3 body=mix(seawater,floorColor,bottomTransmission);
        // Distant painted swell supplies low-frequency colour; moving reflection
        // remains a separate term through the entire visible stretch of ocean.
        float distant=smoothstep(8.,280.,distanceXZ);
        body=mix(body,paintedSea,.50*distant);
        float sparkle=pow(max(0.,dot(waterNormal,normalize(v+sunDirection))),280.);
        vec3 result=mix(body,radiance,skyWeight)+sparkle*vec3(.58,.50,.36);
`;

export function makeCoastalWater(node,sun,time,panorama,angle){
  const transmitted=new T.WebGLRenderTarget(1,1,{type:T.HalfFloatType,depthTexture:new T.DepthTexture(1,1)});
  const shore=node.userData.shoreline;
  const hasCoast=Array.isArray(shore?.z)&&shore.z.length===16&&shore.z.every(Number.isFinite)&&
    Number.isFinite(shore.x0)&&Number.isFinite(shore.spacing)&&shore.spacing>0;
  const levelSea=node.userData.waves==='coastal-swell-v2';
  const shader={
    name:'Flooded classroom water',
    uniforms:{...Reflector.ReflectorShader.uniforms,time,levelSea:{value:levelSea?1:0},
      seaSky:{value:null},skyTurn:{value:new T.Vector2(Math.cos(angle),Math.sin(angle))},coast:{value:hasCoast?shore.z:Array(16).fill(0)},coastGrid:{value:new T.Vector2(hasCoast?shore.x0:0,hasCoast?shore.spacing:1)},hasCoast:{value:hasCoast?1:0},transmission:{value:null},floorDepth:{value:null},
      clip:{value:new T.Vector2()},sunDirection:{value:sun.position.clone().normalize()},animated:{value:levelSea||node.userData.waves==='coastal-ripple-v1'?1:0}},
    vertexShader:`uniform mat4 textureMatrix;uniform float time,animated;
      varying vec4 mirrorUv,clipPosition;varying vec3 worldPoint;
      ${swell}
      void main(){
        vec3 point=position;
        vec2 p=(modelMatrix*vec4(point.xy,0.,1.)).xz;
        point.z=mix(point.z,swell(p,time).x,animated);
        worldPoint=(modelMatrix*vec4(point,1.)).xyz;
        mirrorUv=textureMatrix*vec4(point,1.);
        clipPosition=projectionMatrix*modelViewMatrix*vec4(point,1.);
        gl_Position=clipPosition;
      }`,
    fragmentShader:`uniform sampler2D tDiffuse,transmission,floorDepth;uniform float time;uniform vec2 clip;
      uniform vec3 sunDirection;uniform sampler2D seaSky;uniform vec2 skyTurn;varying vec4 mirrorUv,clipPosition;varying vec3 worldPoint;
      ${swell}
      float distanceAt(vec2 uv){
        float z=texture2D(floorDepth,uv).r;
        return clip.x*clip.y/(clip.y-z*(clip.y-clip.x));
      }
      vec2 panoUv(vec3 ray){
        vec2 xz=vec2(skyTurn.x*ray.x-skyTurn.y*ray.z,skyTurn.y*ray.x+skyTurn.x*ray.z);
        return vec2(atan(xz.y,xz.x)*.159154943+.5,.5-asin(clamp(ray.y,-1.,1.))*.318309886);
      }
      void main(){
        vec2 p=worldPoint.xz;
        float distanceXZ=length(p),footprint=max(length(dFdx(p)),length(dFdy(p)));
        vec2 slope=swell(p,time).yz;
        float rippleDetail=1.-smoothstep(.018,.18,footprint);
        slope+=rippleDetail*(wave(p,vec2(17.,6.),.0012,-2.65*time).yz+wave(p,vec2(-11.,22.),.0008,3.15*time).yz);
        // Longer wind bands remain resolved offshore after individual ripples disappear.
        float marineDetail=smoothstep(3.,16.,distanceXZ)*(1.-smoothstep(1.,13.,footprint));
        slope+=marineDetail*(wave(p,vec2(.82,.39),.025,-.87*time).yz+wave(p,vec2(-.35,1.13),.014,1.05*time).yz);
        vec3 n=normalize(vec3(-slope.x,1.,-slope.y)),v=normalize(cameraPosition-worldPoint);
        float nv=max(.015,dot(n,v)),fresnel=.0204+.9796*pow(1.-nv,5.);
        vec2 uv=clipPosition.xy/clipPosition.w*.5+.5;
        float waterDistance=clipPosition.w;
        float thickness=clamp(distanceAt(uv)-waterDistance,0.,5.);
        float shoreDistance=edgeDistance(p);
        float ocean=smoothstep(-.05,.42,shoreDistance);
        vec2 tilt=(mat3(viewMatrix)*vec3(-slope.x,0.,-slope.y)).xy;
        vec2 bent=clamp(uv+tilt*(.22*thickness/max(.5,waterDistance)),.001,.999);
        if(distanceAt(bent)<waterDistance)bent=uv;
        vec3 floorColor=texture2D(transmission,bent).rgb;
        vec2 marineUv=panoUv(-v);
        // Reverse projection samples the session-painted distant ocean in the actual
        // view direction. Sub-pixel capillary detail blends smoothly into this radiance.
        marineUv.y=max(.504,marineUv.y);
        marineUv+=slope*.006*marineDetail;
        vec3 paintedSea=textureLod(seaSky,marineUv,1.).rgb;
        vec3 deepBlue=mix(vec3(.005,.102,.32),vec3(.048,.25,.51),smoothstep(30.,4500.,distanceXZ));
        ${levelSea?levelSeaOptics:floodedTileOptics}
        // White water hugs the broken slab and follows the phase of the arriving swell.
        float approach=sin(dot(p,vec2(.54,1.42))+1.18*time);
        float washWidth=.032+.074*(.5+.5*approach);
        float strip=(1.-smoothstep(.018,washWidth,abs(shoreDistance-.035)))*hasCoast;
        float lace=sin(27.*p.x+8.*sin(6.2*p.y+time))+sin(33.*p.y+3.*sin(7.*p.x-time));
        float flecks=smoothstep(-.76,.28,lace+.36*approach);
        result=mix(result,vec3(.66,.90,.93),.38*strip*flecks);
        float coverage=hasCoast>.5?1.:1.-smoothstep(6.,16.,distanceXZ);
        gl_FragColor=vec4(result,coverage);
        #include <colorspace_fragment>
      }`
  };
  const water=new Reflector(node.geometry,{shader,textureWidth:896,textureHeight:896,multisample:0,clipBias:.0006});
  water.position.copy(node.position);water.quaternion.copy(node.quaternion);water.scale.copy(node.scale);
  water.material.transparent=true;water.material.depthWrite=false;water.renderOrder=2;
  const u=water.material.uniforms;
  u.seaSky.value=panorama;u.transmission.value=transmitted.texture;u.floorDepth.value=transmitted.depthTexture;u.time=time;
  const reflect=water.onBeforeRender;
  const size=new T.Vector2();
  water.onBeforeRender=function(renderer,scene,camera,...args){
    reflect.call(this,renderer,scene,camera,...args);
    const previous=renderer.getRenderTarget(),face=renderer.getActiveCubeFace(),level=renderer.getActiveMipmapLevel();
    const xr=renderer.xr.enabled,shadows=renderer.shadowMap.autoUpdate;
    renderer.getDrawingBufferSize(size);
    const scale=Math.min(1,1280/Math.max(size.x,size.y));
    const w=Math.max(1,Math.round(size.x*scale)),h=Math.max(1,Math.round(size.y*scale));
    if(transmitted.width!==w||transmitted.height!==h)transmitted.setSize(w,h);
    u.clip.value.set(camera.near,camera.far);
    try{
      this.visible=false;renderer.xr.enabled=false;renderer.shadowMap.autoUpdate=false;
      renderer.setRenderTarget(transmitted);renderer.clear();renderer.render(scene,camera);
    }finally{
      renderer.setRenderTarget(previous,face,level);renderer.xr.enabled=xr;renderer.shadowMap.autoUpdate=shadows;this.visible=true;
    }
  };
  node.parent.add(water);node.visible=false;
  return ()=>{water.removeFromParent();water.dispose();transmitted.dispose()};
}

export function lightSubmergedTile(material,time){
  material.onBeforeCompile=shader=>{
    shader.uniforms.tideTime=time;
    shader.vertexShader='varying vec3 tileWorld;\n'+shader.vertexShader.replace('#include <worldpos_vertex>',
      '#include <worldpos_vertex>\n tileWorld=(modelMatrix*vec4(transformed,1.)).xyz;');
    shader.fragmentShader='varying vec3 tileWorld;uniform float tideTime;\n'+shader.fragmentShader.replace('#include <lights_fragment_end>',`
      #include <lights_fragment_end>
      vec2 p=tileWorld.xz;
      vec2 warped=p+vec2(.09*sin(4.*p.y+tideTime*.8),.11*cos(3.*p.x-tideTime*.7));
      float a=sin(dot(warped,vec2(8.,4.))+tideTime*1.1)+.60*cos(dot(warped,vec2(-6.,10.))-tideTime*.78);
      float b=sin(dot(warped,vec2(-5.,9.))-tideTime*.92)+.54*cos(dot(warped,vec2(9.,2.))+tideTime*.7);
      float dist=min(abs(a),abs(b));
      float line=1.-smoothstep(.018,.15+fwidth(dist),dist);
      float focus=.60+.40*sin(dot(p,vec2(1.8,1.2))+sin(p.x*3.+tideTime*.4));
      reflectedLight.directDiffuse*=vec3(.97,.99,1.)+line*focus*vec3(.20,.34,.31);
    `);
  };
  material.needsUpdate=true;
}
