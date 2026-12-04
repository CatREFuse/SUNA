import { Box3, Float32BufferAttribute, SRGBColorSpace, Vector3 } from 'three';

export const planaFaces = [
  ['auto', '随动作'], ['neutral', '平静'], ['shy', '害羞'], ['happy', '开心'], ['yawn', '打哈欠'],
  ['surprised', '惊讶'], ['sad', '难过'], ['sleepy', '困倦'], ['squinted', '眯眼'],
  ['calm', '沉静'], ['inspecting', '观察'], ['confused', '疑惑'], ['angry', '生气'],
  ['blink', '闭眼'], ['speaking', '说话'],
];

// Faces share the anticipation, contact and release beats of the corresponding body clips.
const beats = {
  Acknowledge: ['calm', .13,.32,.46,.74], Inspect: ['inspecting', .045,.24,.62,.93],
  Shy: ['shy', .055,.31,.65,.95], Happy: ['happy', .055,.25,.65,.90],
  Yawn: ['yawn', .07,.37,.61,.88], Stretch: ['stretch', .065,.32,.58,.91],
  Listen: ['inspecting', .055,.28,.69,.92], Sleeve: ['inspecting', .07,.28,.75,.95],
  Shake: ['squinted', .07,.28,.68,.94], Breathe: ['rest', .075,.33,.66,.93],
  UmbrellaCheck: ['inspecting', .07,.30,.68,.91], UmbrellaTap: ['calm', .07,.29,.69,.92],
};
const ramp = (a,b,x) => { const t=Math.max(0,Math.min(1,(x-a)/(b-a)));return t*t*(3-2*t); };
export function faceBeat(clip, phase) {
  const name = clip.replace('Plana_Personal_', '');
  const beat=beats[name];
  if(beat){
    const [mood,start,peak,release,end]=beat;
    const weight=ramp(start,peak,phase)*(1-ramp(release,end,phase));
    if(weight>.005) return [mood,weight];
  }
  const blink = (phase>.41 && phase<.449) || (phase>.81 && phase<.84);
  if(name==='BedSleep') return ['rest',1];
  if(name==='HeadRub') return Math.abs(Math.sin(phase*Math.PI*2))>.32 ? ['rest',1] : ['calm',1];
  if(name==='Headpat') return ['rest',1];
  if(name==='HoldHands'||name==='HoldRight') return ['shy',.68+.15*Math.sin(phase*2*Math.PI)];
  if(blink) return ['blink',1];
  if(name==='MacBook'||name==='Tablet'||name==='GroundWatch') return ['inspecting',1];
  if(name==='UmbrellaRest') return ['calm',1];
  return ['neutral',0];
}

// Use the undeformed character-space position so the pigment follows the skinned
// cheeks, including the face polygons painted on the eye and mouth cards.
function shadeCheeks(mesh, amount) {
  const material=mesh.material;
  const previous=material.onBeforeCompile;
  const cacheKey=material.customProgramCacheKey();
  material.customProgramCacheKey=()=>cacheKey+'-plana-cheeks';
  material.onBeforeCompile=function(shader,renderer){
    previous.call(this,shader,renderer);
    shader.uniforms.planaBlush=amount;
    shader.vertexShader='varying vec3 cheekPoint;\n'+shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\n cheekPoint=position;');
    shader.fragmentShader='varying vec3 cheekPoint; uniform float planaBlush;\n'+shader.fragmentShader.replace('#include <color_fragment>', `#include <color_fragment>
      vec2 cheek=vec2((abs(cheekPoint.x-.035)-.125)/.083, (cheekPoint.y-1.151)/.045);
      float blush=(1.-smoothstep(.18,1.0,length(cheek))) * smoothstep(.17,.27,cheekPoint.z);
      float hatch=1.-smoothstep(.06,.25,abs(fract(cheek.x*2.4-cheek.y*.68)-.5));
      diffuseColor.rgb=mix(diffuseColor.rgb,vec3(.96,.24,.34),planaBlush*blush*(.46+.21*hatch));`);
  };
  material.needsUpdate=true;
}

function mouthExpansion(mesh) {
  const positions = mesh.geometry.attributes.position;
  const center = new Box3().setFromBufferAttribute(positions).getCenter(new Vector3());
  const deltas = new Float32Array(positions.count * 3);
  for (let i = 0; i < positions.count; i++) {
    deltas[i * 3] = (positions.getX(i) - center.x) * .23;
    deltas[i * 3 + 1] = (positions.getY(i) - center.y) * 2.9;
  }
  mesh.geometry.morphAttributes.position = [new Float32BufferAttribute(deltas, 3)];
  mesh.geometry.morphTargetsRelative = true;
  mesh.updateMorphTargets();
}

export async function createPlanaFace(asset) {
  const entries = asset.parser.json.asset.extras?.avatarFace;
  if (!entries) return null;
  const blush = {value:0};
  let eyes, mouth;
  asset.scene.traverse((mesh) => {
    if (['mat_plana_CH0306_Face_f3d','mat_plana_openeyes_m_002','mat_plana_mouth_002'].includes(mesh.material?.name)) shadeCheeks(mesh,blush);
    if (mesh.material?.name === 'mat_plana_openeyes_m_002') eyes = mesh;
    if (mesh.material?.name === 'mat_plana_mouth_002') mouth = mesh;
  });
  if (!eyes || !mouth) return null;

  const original = [eyes.material.map, mouth.material.map];
  const faces = await Promise.all(Object.entries(entries).map(async ([name, index]) => {
    const texture = await asset.parser.getDependency('texture', index);
    texture.colorSpace = SRGBColorSpace;
    return [name, texture];
  }));
  const textures = Object.fromEntries(faces);
  mouthExpansion(mouth);
  let active;
  function update(mode, clip = '', time = 0, duration = 0) {
    const phase = duration > 0 ? time / duration : 0;
    const [next, strength] = mode === 'auto' ? faceBeat(clip, phase) : [mode,1];
    blush.value = next==='shy' ? strength : 0;
    if (next !== active) {
      active = next;
      const settings = {
        shy: ['eyesSoft', 'mouthSmile'],
        happy: ['eyesBright', 'mouthSmile'],
        yawn: ['eyesClosed', 'mouthOpen'],
        stretch: ['eyesSoft', 'mouthOpen'],
        rest: ['eyesClosed'],
        dozy: ['eyesSoft'],
        startled: [undefined, 'mouthOpen'],
        surprised: [undefined, 'mouthOpen'],
        sad: ['eyesSoft', 'mouthSmile'],
        sleepy: ['eyesSoft'],
        squinted: ['eyesSoft'],
        calm: ['eyesSoft'],
        inspecting: ['eyesSoft'],
        confused: ['eyesConfused', 'mouthOpen'],
        angry: ['eyesAngry'],
        speaking: [undefined, 'mouthOpen'],
        blink: ['eyesClosed'],
      };
      const [eye, lip] = settings[next] ?? [];
      eyes.material.map = textures[eye] ?? original[0];
      mouth.material.map = textures[lip] ?? original[1];
    }
    mouth.morphTargetInfluences[0] = next === 'yawn' || next === 'stretch' ? strength * (next==='stretch' ? .87 : 1)
      : next === 'surprised' || next==='startled' ? .27 * strength
      : next === 'speaking' ? .13 + .32 * Math.abs(Math.sin(time * 13))
      : next === 'sad' ? -.58 : 0;
  }

  return {
    update,
    dispose() {
      update('neutral');
      for (const [, texture] of faces) {
        texture.dispose();
        texture.source.data?.close?.();
      }
    },
  };
}
