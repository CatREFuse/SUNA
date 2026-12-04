import * as THREE from 'three';

const HALO_LAYER = 1;
const haloPattern = /(?:^|[_\s])Halo(?:$|[_\s.\d])/i;
const facePattern = /(?:^|_)(?:Face|Eyebrow|EyeMouth|Mouth|Eye)(?:_|$)/i;

export function isHaloMesh(node) {
  if (!node.isMesh) return false;
  return haloPattern.test(node.userData.name ?? node.name) ||
    [node.material].flat().some((material) => haloPattern.test(material?.name ?? ''));
}

function textureProperties(source) {
  return {
    name: source.name,
    color: source.color,
    map: source.map,
    alphaMap: source.alphaMap,
    alphaTest: source.alphaTest,
    opacity: source.opacity,
    transparent: source.transparent,
    side: source.side,
    vertexColors: source.vertexColors,
    depthTest: source.depthTest,
    depthWrite: source.depthWrite,
    blending: source.blending,
    toneMapped: false,
  };
}

function makeToonMaterial(source, face, sun) {
  const material = new THREE.MeshToonMaterial({
    ...textureProperties(source),
    normalMap: source.normalMap,
    normalScale: source.normalScale,
    emissive: source.emissive,
    emissiveMap: source.emissiveMap,
    emissiveIntensity: source.emissiveIntensity,
  });
  material.customProgramCacheKey = () => face ? 'ba-face-v1' : 'ba-toon-v1';
  material.onBeforeCompile = (shader) => {
    if(sun)shader.fragmentShader=shader.fragmentShader.replace('#include <shadowmap_pars_fragment>','#include <shadowmap_pars_fragment>\n#include <shadowmask_pars_fragment>');
    const edge = face ? '-0.18' : '0.17';
    const shade = face ? 'vec3(0.83, 0.76, 0.80)' : 'vec3(0.72, 0.66, 0.77)';
    shader.fragmentShader = shader.fragmentShader.replace(
      'vec3 outgoingLight = reflectedLight.directDiffuse + reflectedLight.indirectDiffuse + totalEmissiveRadiance;',
      `vec3 key = normalize(mat3(viewMatrix) * vec3(${sun?sun.toArray().map(v=>v.toFixed(5)).join(','):'-0.48, 0.74, 0.68'}));
       float lightBand = step(${edge}, dot(normal, key));
       vec3 outgoingLight = diffuseColor.rgb * mix(${shade}, vec3(1.0), lightBand)
         * ${sun?'mix(.76,1.,getShadowMask())':'1.'} + totalEmissiveRadiance;`
    );
  };
  return material;
}

export function createBARenderer(renderer, environment = false) {
  const frame = new THREE.WebGLRenderTarget(1, 1, {
    type:environment?THREE.HalfFloatType:THREE.UnsignedByteType,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    depthTexture: new THREE.DepthTexture(1, 1),
  });
  const mask = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false });
  const blur = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false });
  const maskPass = { value: false };
  const maskSize = { value: new THREE.Vector2(1, 1) };
  const depthMap = { value: null };
  const horizontal = new THREE.Vector2();
  const vertical = new THREE.Vector2();

  const vertexShader = `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = vec4(position.xy, 0.0, 1.0);
    }`;
  const gaussian = `
    vec3 glow(sampler2D image, vec2 uv, vec2 delta) {
      vec3 color = texture2D(image, uv).rgb * 0.227027;
      color += texture2D(image, uv + delta * 1.384615).rgb * 0.316216;
      color += texture2D(image, uv - delta * 1.384615).rgb * 0.316216;
      color += texture2D(image, uv + delta * 3.230769).rgb * 0.070270;
      color += texture2D(image, uv - delta * 3.230769).rgb * 0.070270;
      return color;
    }`;
  const blurMaterial = new THREE.ShaderMaterial({
    uniforms: { inputMap: { value: mask.texture }, offset: { value: horizontal } },
    vertexShader,
    fragmentShader: `
      uniform sampler2D inputMap;
      uniform vec2 offset;
      varying vec2 vUv;
      ${gaussian}
      void main() { gl_FragColor = vec4(glow(inputMap, vUv, offset), 1.0); }`,
    depthTest: false,
    depthWrite: false,
  });
  const composeMaterial = new THREE.ShaderMaterial({
    uniforms: { viewInverse: {value: new THREE.Matrix4()}, viewScale:{value:new THREE.Vector2()}, sceneDepth: {value:frame.depthTexture}, frameMap: { value: frame.texture }, bloomMap: { value: blur.texture }, offset: { value: vertical } },
    vertexShader,
    fragmentShader: `
      uniform mat4 viewInverse;
      uniform vec2 viewScale;
      uniform sampler2D sceneDepth;
      uniform sampler2D frameMap;
      uniform sampler2D bloomMap;
      uniform vec2 offset;
      varying vec2 vUv;
      ${gaussian}
      vec3 viewPoint(vec2 p,float d){
        vec4 v=viewInverse*vec4(p*2.-1.,d*2.-1.,1.);return v.xyz/v.w;
      }
      float ambientVisibility(){
        float depth=texture2D(sceneDepth,vUv).r;
        if(depth>=.99999)return 1.;
        vec3 center=viewPoint(vUv,depth);
        vec3 n=normalize(cross(dFdx(center),dFdy(center)));
        if(dot(n,-center)<0.)n=-n;
        float occlusion=0.;
        for(int i=0;i<12;i++){
          float stepIndex=float(i)+.5;
          vec2 axis=vec2(cos(stepIndex*2.39996),sin(stepIndex*2.39996));
          vec2 p=clamp(vUv+axis*sqrt(stepIndex/12.)*(.22/max(.10,-center.z))*viewScale,.0,1.);
          vec3 diff=viewPoint(p,texture2D(sceneDepth,p).r)-center;
          float r=length(diff);
          occlusion+=max(0.,dot(n,diff)/max(r,.001)-.075)*(1.-smoothstep(.06,.32,r));
        }
        return 1.-clamp(occlusion*.13,0.,.40);
      }
      void main() {
        vec4 scene = texture2D(frameMap, vUv);
        ${environment?'scene.rgb*=ambientVisibility();':''}
        vec3 bloom = glow(bloomMap, vUv, offset);
        gl_FragColor = vec4(scene.rgb + bloom * 0.85, max(scene.a, max(max(bloom.r,bloom.g),bloom.b)));
        #include <colorspace_fragment>
      }`,
    depthTest: false,
    depthWrite: false,
  });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), blurMaterial);
  quad.frustumCulled = false;
  const post = new THREE.Scene();
  post.add(quad);
  const postCamera = new THREE.Camera();
  const bufferSize = new THREE.Vector2();

  function makeHaloMaterial(source) {
    const material = new THREE.MeshBasicMaterial(textureProperties(source));
    material.customProgramCacheKey = () => 'ba-halo-v1';
    material.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, { haloMask: maskPass, haloMaskSize: maskSize, haloDepth: depthMap });
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>
          uniform bool haloMask;
          uniform vec2 haloMaskSize;
          uniform sampler2D haloDepth;`)
        .replace('vec3 outgoingLight = reflectedLight.indirectDiffuse;', `
          vec3 outgoingLight = reflectedLight.indirectDiffuse * 1.54;
          if (haloMask) {
            float sceneDepth = texture2D(haloDepth, gl_FragCoord.xy / haloMaskSize).r;
            if (gl_FragCoord.z > sceneDepth + 0.00008) discard;
            float brightness = max(max(outgoingLight.r, outgoingLight.g), outgoingLight.b);
            outgoingLight *= smoothstep(0.08, 0.35, brightness);
          }`);
    };
    return material;
  }

  return {
    applyMaterials(root, sun) {
      const replacements = new Map();
      const originals = new Set();
      let hasHalo = false;
      root.traverse((node) => {
        if (!node.isMesh) return;
        const halo = isHaloMesh(node);
        if (halo) {
          hasHalo = true;
          node.layers.enable(HALO_LAYER);
        }
        const convert = (source) => {
          if (!source || (!halo && !source.isMeshStandardMaterial)) return source;
          originals.add(source);
          const face = facePattern.test(source.name);
          const kind = halo ? 'halo' : face ? 'face' : 'toon';
          const key = source.uuid + kind;
          if (!replacements.has(key)) {
            replacements.set(key, halo ? makeHaloMaterial(source) : makeToonMaterial(source, face, sun));
          }
          return replacements.get(key);
        };
        node.material = Array.isArray(node.material) ? node.material.map(convert) : convert(node.material);
      });
      return { hasHalo, originals };
    },
    dispose() { frame.dispose(); mask.dispose(); blur.dispose(); blurMaterial.dispose(); composeMaterial.dispose(); quad.geometry.dispose(); },
    resize(pixelRatio) {
      renderer.getDrawingBufferSize(bufferSize);
      frame.setSize(bufferSize.x, bufferSize.y);
      maskSize.value.set(Math.max(1, Math.ceil(bufferSize.x / 2)), Math.max(1, Math.ceil(bufferSize.y / 2)));
      mask.setSize(maskSize.value.x, maskSize.value.y);
      blur.setSize(maskSize.value.x, maskSize.value.y);
      horizontal.set(1.2 * pixelRatio / mask.width, 0);
      vertical.set(0, 1.2 * pixelRatio / mask.height);
    },
    render(scene, camera, hasHalo) {
      if (!hasHalo && !environment) {
        renderer.render(scene, camera);
        return;
      }
      renderer.setRenderTarget(frame);
      renderer.render(scene, camera);
      renderer.setRenderTarget(mask);
      const background = scene.background;
      const layers = camera.layers.mask;

      // Only visible halo fragments feed the glow. The opaque frame supplies occlusion.
      scene.background = null;
      camera.layers.set(HALO_LAYER);
      maskPass.value = true;
      depthMap.value = frame.depthTexture;
      renderer.render(scene, camera);
      depthMap.value = null;
      maskPass.value = false;
      camera.layers.mask = layers;
      scene.background = background;

      quad.material = blurMaterial;
      renderer.setRenderTarget(blur);
      renderer.render(post, postCamera);
      if(environment){
        composeMaterial.uniforms.viewInverse.value.copy(camera.projectionMatrixInverse);
        composeMaterial.uniforms.viewScale.value.set(camera.projectionMatrix.elements[0]*.5,camera.projectionMatrix.elements[5]*.5);
      }
      quad.material = composeMaterial;
      renderer.setRenderTarget(null);
      renderer.render(post, postCamera);
    },
  };
}
