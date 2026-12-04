<script setup lang="ts">
import type {Object3D,SkinnedMesh} from 'three'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { Snapshot, PetScene, SceneActorInput, Character } from '../types'
import {characterCurrentWork} from '../character-work'
import {sceneOutfit} from '../../core/character-outfits.mjs'
import {emotionKey} from '../../avatar/cue.js'
import {bindDesktopPetGesture} from '../pet3d/desktop-pet-gesture.js'
import {animationStateName,isSideState,isPersistentPetState,createPetMotionSelector} from '../../shared/pet-presentation.mjs'
import { MAX_CAPTURE_SIDE, petIdentity } from '../../runtime/pet-capture-contract.mjs'

const props = withDefaults(defineProps<{ pet: NonNullable<Character['pet']>; speaking?: boolean; emotion?: string|{desc?:string;pad?:Record<string,number>}; modelState?:Snapshot; characterId?:string; room?:PetScene; sceneInputs?:SceneActorInput[]; moveDesktopPet?: (x: number, y: number) => void; readDesktopPetPointer?: () => Promise<{x:number;y:number}|null>; presentation?:{state:string|null;expression:string|null;scale:number;idle:Array<{animation:string;seconds:number}>};sideState?:string|null;edgeX?:number|null }>(), { speaking: false, emotion: '' })
const emit = defineEmits<{ ready: []; error: [error: unknown];touch:[value:{part:'head'|'hand'|'body'}];'double-tap':[];capabilities:[value:{states:Array<{id:string;label:string}>;expressions:Array<{id:string;label:string}>;animations:Array<{id:string;label:string}>}] }>()
const surface = ref<HTMLDivElement>(), state = ref('loading'), errorText = ref('')
let generation = 0, mounted = false, cleanups: Array<() => void | Promise<unknown>> = [], renderQueue = Promise.resolve()
let dragManaged=false,hitTouch:((event:PointerEvent)=>string|undefined)|undefined
let capturePixels: (() => { canvas: HTMLCanvasElement; frame?: number }) | undefined, renderedIdentity = ''
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
function dispose() { dragManaged=false;hitTouch=undefined; capturePixels = undefined; renderedIdentity = ''; const previous = cleanups; cleanups = []; const pending: Promise<unknown>[] = []; for (const cleanup of previous.reverse()) { try { pending.push(Promise.resolve(cleanup())) } catch { /* release the remaining resources too */ } } surface.value?.replaceChildren(); return Promise.allSettled(pending).then(() => undefined) }
function own(cleanup: () => void | Promise<unknown>) { cleanups.push(cleanup) }
function canvas() { const element = document.createElement('canvas'); element.setAttribute('aria-hidden', 'true'); element.style.cssText = 'display:block;width:100%;height:100%'; surface.value!.append(element); return element }
function observeSize(callback: (width: number, height: number) => void) {
  const resize = () => { const rect = surface.value?.getBoundingClientRect(); if (rect?.width && rect.height) callback(rect.width, rect.height) }
  const observer = new ResizeObserver(resize); observer.observe(surface.value!); own(() => observer.disconnect()); resize()
}
function frameLoop(run: number, callback: (elapsed: number, delta: number) => void) {
  let id = 0, start = 0, previous = 0
  const frame = (time: number) => {
    if (run !== generation) return
    if (!start) start = time
    const delta = previous ? Math.min((time - previous) / 1000, 0.05) : 0; previous = time
    if (!document.hidden) callback((time - start) / 1000, delta)
    id = requestAnimationFrame(frame)
  }
  id = requestAnimationFrame(frame); own(() => cancelAnimationFrame(id))
}
function defaultTouch(event:PointerEvent){
  const rect=surface.value!.getBoundingClientRect(),x=(event.clientX-rect.left)/rect.width,y=(event.clientY-rect.top)/rect.height
  if(x<0||x>1||y<0||y>1)return
  return y<.35?'head':y<.7&&(x<.24||x>.76)?'hand':'body'
}
function ready(run: number) { if (run === generation) {
  if(props.moveDesktopPet&&!props.room&&!dragManaged){
    const abort=new AbortController();own(()=>abort.abort())
    bindDesktopPetGesture(surface.value!,{signal:abort.signal,hit:(event:PointerEvent)=>hitTouch?hitTouch(event)??'window':defaultTouch(event),
      tap:(part:string)=>{if(part!=='window')emit('touch',{part:part as 'head'|'hand'|'body'})},doubleTap:()=>emit('double-tap'),
      lift:()=>{surface.value!.dataset.petDragging=''},drop:()=>{if(surface.value)delete surface.value.dataset.petDragging},moveWindow:props.moveDesktopPet})
    surface.value!.style.touchAction='none'
  } renderedIdentity = captureKey(); state.value = 'ready'; emit('ready') } }
function captureKey(){return props.room?JSON.stringify([props.room.id,props.room.url,roomActors()]):petIdentity(props.pet)}
function capture() {
  if (state.value !== 'ready' || !capturePixels || renderedIdentity !== captureKey()) throw Error('角色形象尚未准备好，或资源已发生变化')
  // Render synchronously before copying WebGL pixels. This does not require
  // preserveDrawingBuffer and never reads browser chrome, another window or the desktop.
  const current = capturePixels(), source = current.canvas, ratio = Math.min(1, MAX_CAPTURE_SIDE / Math.max(source.width, source.height))
  if (!source.width || !source.height) throw Error('角色画布尺寸无效')
  const output = document.createElement('canvas'); output.width = Math.max(1, Math.round(source.width * ratio)); output.height = Math.max(1, Math.round(source.height * ratio))
  const context = output.getContext('2d'); if (!context) throw Error('无法读取角色画布')
  context.drawImage(source, 0, 0, output.width, output.height)
  const data = output.toDataURL('image/png').slice('data:image/png;base64,'.length)
  return { data, mime: 'image/png', width: output.width, height: output.height, capturedAt: new Date().toISOString(), source: props.room ? {scope:"scene",sceneId:props.room.id,actors:roomActors().map(a=>({id:a.id,assetUrl:a.url}))} : { scope:"character",assetUrl: props.pet.url, assetType: props.pet.type, assetIdentity: renderedIdentity, ...(current.frame === undefined ? {} : { frame: current.frame }) } }
}
async function imageRenderer(run: number) {
  const image = new Image(); image.decoding = 'async'; image.src = props.pet.url
  own(() => { image.onload = null; image.onerror = null; image.src = ''; image.remove() })
  await image.decode(); if (run !== generation) return
  emit('capabilities',{states:[],expressions:[],animations:[]})
  const columns = props.pet.columns ?? 1, rows = props.pet.rows ?? 1, fps = props.pet.fps ?? 8
  if (![columns, rows, fps].every(Number.isInteger) || columns < 1 || rows < 1 || columns > 64 || rows > 64 || fps < 1 || fps > 60 || image.naturalWidth % columns || image.naturalHeight % rows) throw Error('帧动画行列需要均分图片，帧率应为 1–60。')
  if (columns === 1 && rows === 1 && !reducedMotion.matches) {
    capturePixels = () => { const target = document.createElement('canvas'), scale = Math.min(1, MAX_CAPTURE_SIDE / Math.max(image.naturalWidth, image.naturalHeight)); target.width = Math.max(1, Math.round(image.naturalWidth * scale)); target.height = Math.max(1, Math.round(image.naturalHeight * scale)); target.getContext('2d')!.drawImage(image, 0, 0, target.width, target.height); return { canvas: target, frame: 0 } }
    image.alt = ''; image.draggable = false; image.style.cssText = 'width:100%;height:100%;object-fit:contain;display:block;pointer-events:none'; surface.value!.append(image); ready(run); return
  }
  const element = canvas(), context = element.getContext('2d', { alpha: true }); if (!context) throw Error('无法初始化图片显示，请重新打开桌宠。')
  let width = 1, height = 1, current = -1, latest = 0
  const frameWidth = image.naturalWidth / columns, frameHeight = image.naturalHeight / rows
  const draw = (frame: number) => {
    context.clearRect(0, 0, element.width, element.height)
    const scale = Math.min(width / frameWidth, height / frameHeight), w = frameWidth * scale, h = frameHeight * scale
    context.drawImage(image, (frame % columns) * frameWidth, Math.floor(frame / columns) * frameHeight, frameWidth, frameHeight, (width - w) / 2, (height - h) / 2, w, h)
    element.dataset.frame = String(frame)
  }
  observeSize((w, h) => { width = w; height = h; const ratio = Math.min(devicePixelRatio || 1, 2); element.width = Math.round(w * ratio); element.height = Math.round(h * ratio); context.setTransform(ratio, 0, 0, ratio, 0, 0); draw(latest) })
  frameLoop(run, elapsed => { const next = reducedMotion.matches ? 0 : Math.floor(elapsed * fps) % (columns * rows); if (next !== current) { latest = current = next; draw(next) } })
  capturePixels = () => { draw(latest); return { canvas: element, frame: latest } }
  ready(run)
}
async function vrmRenderer(run: number) {
  const [THREE, { GLTFLoader }, { VRMLoaderPlugin, VRMUtils }] = await Promise.all([import('three'), import('three/addons/loaders/GLTFLoader.js'), import('@pixiv/three-vrm')])
  if (run !== generation) return
  const element = canvas(), renderer = new THREE.WebGLRenderer({ canvas: element, alpha: true, antialias: true, powerPreference: 'low-power' })
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2)); renderer.setClearColor(0x000000, 0); renderer.outputColorSpace = THREE.SRGBColorSpace
  own(() => { renderer.dispose(); renderer.forceContextLoss() })
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(30, 1, 0.01, 100)
  scene.add(new THREE.AmbientLight(0xffffff, 1.5)); const light = new THREE.DirectionalLight(0xffffff, 2); light.position.set(1, 2, 3); scene.add(light)
  const abort = new AbortController(); own(() => abort.abort())
  const response = await fetch(props.pet.url, { signal: abort.signal }); if (!response.ok) throw Error('VRM 文件无法读取，请重新导入形象。')
  const buffer = await response.arrayBuffer(); if (run !== generation) return
  const loader = new GLTFLoader(); loader.register(parser => new VRMLoaderPlugin(parser))
  const gltf = await loader.parseAsync(buffer, '')
  const vrm = gltf.userData.vrm as import('@pixiv/three-vrm').VRM | undefined
  if (run !== generation) { VRMUtils.deepDispose(gltf.scene); return }
  if (!vrm) { VRMUtils.deepDispose(gltf.scene); throw Error('这个文件没有可显示的 VRM 角色。') }
  own(() => VRMUtils.deepDispose(vrm.scene)); scene.add(vrm.scene); VRMUtils.rotateVRM0(vrm)
  vrm.humanoid?.setNormalizedPose({ leftUpperArm: { rotation: new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, -1.1)).toArray() }, rightUpperArm: { rotation: new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, 1.1)).toArray() } })
  vrm.update(0)
  const bounds = new THREE.Box3().setFromObject(vrm.scene), size = bounds.getSize(new THREE.Vector3()), center = bounds.getCenter(new THREE.Vector3())
  if (!Number.isFinite(size.y) || size.y <= 0) throw Error('VRM 模型没有可显示的网格。')
  observeSize((width, height) => {
    renderer.setSize(width, height, false); camera.aspect = width / height
    const distance = Math.max(size.y, size.x / camera.aspect) / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2)) * 1.12
    camera.position.set(center.x, center.y, center.z + distance); camera.lookAt(center); camera.far = Math.max(100, distance * 5); camera.updateProjectionMatrix(); renderer.render(scene, camera)
  })
  const clips=gltf.animations??[],mixer=new THREE.AnimationMixer(vrm.scene)
  own(()=>{mixer.stopAllAction();mixer.uncacheRoot(vrm.scene)})
  const expressionNames=Object.keys(vrm.expressionManager?.expressionMap??{})
  const animations=clips.map(clip=>({id:clip.name,label:animationStateName(clip.name)}))
  emit('capabilities',{states:animations.filter(item=>isPersistentPetState(item.id)),expressions:expressionNames.map(id=>({id,label:id})),animations})
  const ray=new THREE.Raycaster(),point=new THREE.Vector2()
  hitTouch=event=>{
    const rect=element.getBoundingClientRect();point.set((event.clientX-rect.left)/rect.width*2-1,1-(event.clientY-rect.top)/rect.height*2)
    ray.setFromCamera(point,camera)
    const hit=ray.intersectObject(vrm.scene,true)[0];if(!hit)return
    let node=hit.object
    if((node as SkinnedMesh).isSkinnedMesh&&hit.face){
      const mesh=node as SkinnedMesh,index=mesh.geometry.attributes.skinIndex.getX(hit.face.a);node=mesh.skeleton.bones[index]??node
    }
    for(let current:Object3D|null=node;current;current=current.parent){
      if(current===vrm.humanoid?.getRawBoneNode('head'))return 'head'
      if(current===vrm.humanoid?.getRawBoneNode('leftHand')||current===vrm.humanoid?.getRawBoneNode('rightHand'))return 'hand'
    }
    return 'body'
  }
  let currentClip='',currentExpression='';const selectMotion=createPetMotionSelector()
  const lookTarget = new THREE.Object3D(); lookTarget.position.set(0, center.y, 2); scene.add(lookTarget); if (vrm.lookAt) vrm.lookAt.target = lookTarget
  const pointer = (event: PointerEvent) => { const rect = element.getBoundingClientRect(); lookTarget.position.set((event.clientX - rect.left - rect.width / 2) / rect.width, center.y + (0.5 - (event.clientY - rect.top) / rect.height), 2) }
  element.addEventListener('pointermove', pointer); own(() => element.removeEventListener('pointermove', pointer))
  frameLoop(run, (elapsed, delta) => {
    const animated = !reducedMotion.matches
    const presentation=props.presentation
    const selected=selectMotion(presentation,props.sideState,(id:string)=>clips.some(clip=>clip.name===id),elapsed)??''
    if(selected!==currentClip){mixer.stopAllAction();currentClip=selected;const clip=clips.find(item=>item.name===selected);if(clip)mixer.clipAction(clip).play()}
    if(currentExpression!==presentation?.expression){if(currentExpression)vrm.expressionManager?.setValue(currentExpression,0);currentExpression=presentation?.expression??''}
    const blink = animated && elapsed % 4.3 > 4.1 ? Math.sin((elapsed % 4.3 - 4.1) / 0.2 * Math.PI) : 0
    vrm.expressionManager?.setValue('blink', blink); vrm.expressionManager?.setValue('aa', props.speaking && animated ? 0.2 + Math.abs(Math.sin(elapsed * 11)) * 0.35 : 0)
    const chest = vrm.humanoid?.getNormalizedBoneNode('chest'); if (chest) chest.rotation.x = animated ? Math.sin(elapsed * 1.6) * 0.015 : 0
    if(currentExpression&&expressionNames.includes(currentExpression))vrm.expressionManager?.setValue(currentExpression,1)
    mixer.update(animated?delta:0);vrm.update(animated ? delta : 0); renderer.render(scene, camera)
  })
  capturePixels = () => { renderer.render(scene, camera); return { canvas: element } }
  ready(run)
}
let corePromise: Promise<void> | undefined
function cubismCore() {
  if ((window as unknown as { Live2DCubismCore?: unknown }).Live2DCubismCore) return Promise.resolve()
  if (!corePromise) corePromise = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script'); script.src = '/vendor/live2d/live2dcubismcore.min.js'; script.async = true
    script.onload = () => resolve(); script.onerror = () => { corePromise = undefined; script.remove(); reject(Error('Live2D 运行库无法加载，请检查应用安装是否完整。')) }; document.head.append(script)
  })
  return corePromise
}
async function live2dRenderer(run: number) {
  await cubismCore(); await import('pixi.js/unsafe-eval'); const [{ Application, Assets }, { Live2DModel }] = await Promise.all([import('pixi.js'), import('@jannchie/pixi-live2d-display/cubism4')])
  if (run !== generation) return
  // Load same-origin textures as HTML images; Cubism consumes GL textures directly.
  // This also avoids Pixi's worker data-URL feature probe under the desktop CSP.
  Assets.setPreferences({ preferWorkers: false, preferCreateImageBitmap: false })
  const app = new Application(), element = canvas()
  // The Cubism Pixi bridge uses logical renderer.width for its GL viewport; keep both coordinate systems equal.
  await app.init({ canvas: element, width: Math.max(1, surface.value!.clientWidth), height: Math.max(1, surface.value!.clientHeight), preference: 'webgl', backgroundAlpha: 0, antialias: true, resolution: 1, autoDensity: true, autoStart: false, sharedTicker: false })
  if (run !== generation) { app.destroy(true, { children: true }); return }
  own(() => { app.stop(); app.destroy(true, { children: true }) })
  const model = await Live2DModel.from(props.pet.url, { autoUpdate: false, autoInteract: false })
  const releaseModel = async () => {
    const urls = [...model.textureUrls]
    app.stage?.removeChild(model)
    // The bridge's texture:true destroy starts an unawaited Assets.unload. Own that
    // promise so a replacement model cannot reuse a texture being destroyed.
    model.destroy({ children: true })
    if (urls.length) await Assets.unload(urls)
  }
  if (run !== generation) { await releaseModel(); return }
  own(releaseModel)
  app.stage.addChild(model); model.setRenderer(app.renderer); model.anchor.set(0.5, 0.5)
  if (new URLSearchParams(location.search).get('petdebug') === '1') {
    const debugWindow = window as unknown as { __sandbookPetDiagnostics?: unknown }
    Object.defineProperty(debugWindow, '__sandbookPetDiagnostics', { configurable: true, get() {
      const bridge = model as any, renderer = app.renderer as any, gl = renderer.gl as WebGL2RenderingContext
      return { type: 'live2d', rendererUid: renderer.uid, contextId: bridge.glContextID, cachedTextures: bridge.cachedGlTextures?.map((texture: unknown) => ({ type: (texture as any)?.constructor?.name, instance: texture instanceof WebGLTexture, valid: texture instanceof WebGLTexture && gl.isTexture(texture) })), textures: bridge.textures?.map((texture: any) => {
        const source = texture.source, gpu = source?._gpuData?.[renderer.uid]
        return { width: source?.width, height: source?.height, alphaMode: source?.alphaMode, mipLevelCount: source?.mipLevelCount, resource: source?.resource?.constructor?.name, resourceWidth: source?.resource?.naturalWidth ?? source?.resource?.width, complete: source?.resource?.complete, gpuPresent: !!gpu, gpuTextureType: gpu?.texture?.constructor?.name, gpuInstance: gpu?.texture instanceof WebGLTexture, gpuValid: gpu?.texture instanceof WebGLTexture && gl.isTexture(gpu.texture) }
      }), coreTextures: Object.entries(bridge.internalModel?.renderer?.getBindedTextures?.() ?? {}).map(([key, texture]: [string, any]) => ({ key, type: texture?.constructor?.name, instance: texture instanceof WebGLTexture, valid: texture instanceof WebGLTexture && gl.isTexture(texture) })) }
    } })
    own(() => { delete debugWindow.__sandbookPetDiagnostics })
  }
  const modelWidth = model.internalModel?.width || model.width, modelHeight = model.internalModel?.height || model.height
  if (!modelWidth || !modelHeight) throw Error('Live2D 模型尺寸无效。')
  observeSize((width, height) => { app.renderer.resize(width, height); model.scale.set(Math.min(width / modelWidth, height / modelHeight) * 0.94); model.position.set(width / 2, height / 2); app.render() })
  const manager=model.internalModel!.motionManager as any
  const expressionManager=manager.expressionManager
  const animations=Object.entries(manager.definitions??{}).flatMap(([group,items])=>(items as any[]).map((_,index)=>({id:'motion:'+encodeURIComponent(group)+':'+index,label:group+' '+(index+1),group})))
  const expressions=(expressionManager?.definitions??[]).map((item:any,index:number)=>({id:String(index),label:item.Name??item.name??'表情 '+(index+1)}))
  emit('capabilities',{states:animations.filter(item=>isPersistentPetState(item.group)),expressions,animations:animations.filter(item=>!isSideState(item.group))})
  hitTouch=event=>{const rect=element.getBoundingClientRect(),areas=model.hitTest(event.clientX-rect.left,event.clientY-rect.top);if(!areas.length)return;return areas.some(name=>/head/i.test(name))?'head':areas.some(name=>/hand|arm/i.test(name))?'hand':'body'}
  let manualMotion='',manualExpression='',motionPending=false;const selectMotion=createPetMotionSelector()
  const runMotion=(id:string)=>{
    const match=/^motion:(.*):(\d+)$/u.exec(id);if(!match||motionPending)return
    motionPending=true
    void model.motion(decodeURIComponent(match[1]),Number(match[2]),3).catch(error=>emit('error',error)).finally(()=>{motionPending=false})
  }
  const focus = (event: PointerEvent) => { if (reducedMotion.matches) return; const rect = element.getBoundingClientRect(); model.focus(event.clientX - rect.left, event.clientY - rect.top) }
  const tap = () => { const groups = Object.keys(model.internalModel?.motionManager.definitions ?? {}); const group = groups.find(name => /tap|touch/i.test(name)); if (group && !reducedMotion.matches) void model.motion(group) }
  element.addEventListener('pointermove', focus); if(!props.moveDesktopPet)element.addEventListener('click', tap); own(() => { element.removeEventListener('pointermove', focus); element.removeEventListener('click', tap) })
  frameLoop(run, (elapsed, delta) => {
    const presentation=props.presentation
    const side=animations.find(item=>animationStateName(item.group).toLowerCase()===props.sideState)?.id
    const state=selectMotion(presentation,side,(id:string)=>animations.some(item=>item.id===id),elapsed)??''
    if(manualMotion!==state){manager.stopAllMotions();manualMotion=state;if(state)runMotion(state)}
    else if(state&&manager.isFinished())runMotion(state)
    if(manualExpression!==(presentation?.expression??'')){manualExpression=presentation?.expression??'';if(manualExpression)void model.expression(Number(manualExpression)).catch(error=>emit('error',error));else expressionManager?.resetExpression()}
    if (!reducedMotion.matches) model.update(delta * 1000); model.setParameterValue('ParamMouthOpenY', props.speaking ? 0.2 + Math.abs(Math.sin(elapsed * 11)) * 0.35 : 0); app.render() })
  capturePixels = () => { app.render(); return { canvas: element } }
  ready(run)
}
function roomActors() {
  return (props.room?.actors??[]).map(slot=>{
    if(props.sceneInputs)return {...slot,url:props.sceneInputs.find(input=>input.id===slot.id)?.url??''}
    const person=props.modelState?.characters.find(p=>p.id===slot.id)
    return {...slot,url:sceneOutfit(person)?.url??''}
  })
}
const actorInputs=computed(()=>{
  if(props.sceneInputs)return new Map(props.sceneInputs.map(input=>[input.id,input]))
  const state=props.modelState
  const ids=props.room?.actors.map(a=>a.id)??[props.characterId??'']
  return new Map(ids.map(id=>{
    const person=state?.characters.find(c=>c.id===id)
    const speaking=state?.activity.some(r=>r.characterId===id)??props.speaking
    const working=speaking||Boolean(state&&characterCurrentWork(state,id).length)
    const emotion=state?.pending?.some(r=>r.characterId===id)?'waiting':emotionKey(person?.state?.expression??person?.state?.emotion??props.emotion)
    return [id,{working,speaking,emotion,presentation:props.presentation,side:props.sideState,edgeX:props.edgeX}]
  }))
})
async function modelRenderer(run:number) {
  const {createPetStage}=await import('../pet3d/stage.js')
  if(run!==generation)return
  const abort=new AbortController();own(()=>abort.abort())
  const element=canvas();element.style.touchAction='none'
  const actors=props.room?roomActors():[{id:props.characterId??'',url:props.pet.url}]
  if(actors.some(a=>!a.url))throw Error('请先为场景中的两个角色选择 3D 模型')
  dragManaged=Boolean(props.moveDesktopPet&&!props.room)
  const stage=await createPetStage(element,{actors,room:props.room,signal:abort.signal,reduced:reducedMotion.matches,moveDesktopPet:props.moveDesktopPet,readDesktopPetPointer:props.readDesktopPetPointer,input:(id:string)=>actorInputs.value.get(id),onTouch:(part:'head'|'hand'|'body')=>emit('touch',{part}),onDoubleTap:()=>emit('double-tap'),onCapabilities:(value:any)=>emit('capabilities',value)})
  if(run!==generation){stage.dispose();return}
  if(new URLSearchParams(location.search).get('petdebug')==='1'){
    const diagnostic=window as unknown as {__sandbookPetDiagnostics?:unknown}
    Object.defineProperty(diagnostic,'__sandbookPetDiagnostics',{configurable:true,get:stage.inspect})
    own(()=>{delete diagnostic.__sandbookPetDiagnostics})
  }
  observeSize(stage.resize);frameLoop(run,(_,dt)=>stage.frame(dt))
  capturePixels=()=>{stage.render();return {canvas:element}};ready(run)
}
function render() {
  if (!mounted) return Promise.resolve()
  const run = ++generation, released = dispose(); state.value = 'loading'; errorText.value = ''
  renderQueue = renderQueue.then(async () => {
    await released
    if (run !== generation || !mounted) return
    try {
      if (!props.pet.url.startsWith('/assets-local/')) throw Error('请先在角色设置中导入本地形象。')
      if (props.pet.type === 'frames') await imageRenderer(run)
      else if (props.pet.type === 'glb') await modelRenderer(run)
      else if (props.pet.type === 'vrm') await vrmRenderer(run)
      else if (props.pet.type === 'live2d') await live2dRenderer(run)
      else throw Error('不支持的桌宠形象。')
    } catch (error) {
      if (run !== generation) return
      await dispose()
      if (run !== generation) return
      state.value = 'error'; errorText.value = error instanceof Error ? error.message : '形象无法加载，请重新导入。'; emit('error', error)
    }
  })
  return renderQueue
}
// Snapshot polling replaces the pet object. Compare its primitive fields so an
// unchanged snapshot never tears down a live GPU model or its shared textures.
watch([() => props.pet.type, () => props.pet.url, () => props.pet.columns, () => props.pet.rows, () => props.pet.fps, () => props.room?JSON.stringify([props.room,roomActors()]):''], render)
const motionChanged = () => { void render() }
onMounted(() => { mounted = true; reducedMotion.addEventListener('change', motionChanged); void render() })
onBeforeUnmount(() => { mounted = false; generation++; reducedMotion.removeEventListener('change', motionChanged); dispose() })
defineExpose({ reload: render, capture })
</script>

<template>
  <div class="pet-renderer" :data-render-state="state" :data-render-type="pet.type">
    <div ref="surface" class="pet-render-surface" role="img" :aria-label="pet.name || '桌面角色'"/>
    <div v-if="state !== 'ready'" class="pet-render-message" :role="state === 'error' ? 'alert' : 'status'">
      <p>{{ state === 'loading' ? '正在加载形象…' : errorText }}</p>
      <button v-if="state === 'error'" type="button" @click="render">重新加载</button>
    </div>
  </div>
</template>

<style scoped>
.pet-renderer,.pet-render-surface{width:100%;height:100%;min-width:0;min-height:0;position:relative}.pet-render-message{position:absolute;inset:auto 20px 32px;padding:12px 16px;background:var(--sand-bg-elevated,var(--surface,#fff));color:var(--sand-text-primary,var(--text,#242421));border-radius:14px;font-size:13px;line-height:18px;text-align:center}.pet-render-message p{margin:0;overflow-wrap:anywhere}.pet-render-message button{appearance:none;border:0;background:transparent;color:inherit;font:inherit;font-weight:400;min-height:30px;padding:4px 12px;margin-top:4px;cursor:pointer;border-radius:15px}.pet-render-message button:focus-visible{outline:2px solid var(--sand-focus-ring-primary,var(--focus));outline-offset:2px;background:var(--hover);text-underline-offset:4px}.pet-render-message button:hover{background:var(--hover)}
</style>
