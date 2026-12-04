<script setup lang="ts">
import {computed, nextTick, onBeforeUnmount, onMounted, ref, watch} from 'vue'
import {Download, Maximize, RotateCw, X, ZoomIn, ZoomOut} from '@lucide/vue'

const props=defineProps<{src:string;alt:string;filename?:string;sourceLabel?:string;details?:string;standalone?:boolean}>()
const emit=defineEmits<{close:[];source:[];error:[]}>()
const dialog=ref<HTMLDialogElement>(), stage=ref<HTMLElement>()
const width=ref(0),height=ref(0),viewport=ref({width:0,height:0}),available=ref({width:0,height:0})
const turns=ref(0),manual=ref<number>(),failed=ref(false)
const rotated=computed(()=>turns.value%2!==0)
const oriented=computed(()=>({width:rotated.value?height.value:width.value,height:rotated.value?width.value:height.value}))
const chromeHeight=computed(()=>props.details?110:80)
const size=computed(()=>{
  const maxWidth=Math.max(1,viewport.value.width-16),maxHeight=Math.max(1,viewport.value.height-16-chromeHeight.value)
  const factor=width.value?Math.min(1,maxWidth/oriented.value.width,maxHeight/oriented.value.height):1
  return {width:Math.min(maxWidth,Math.max(344,Math.round(oriented.value.width*factor))),height:Math.min(maxHeight,Math.max(120,Math.round(oriented.value.height*factor)))}
})
const fit=computed(()=>width.value?Math.min(available.value.width/oriented.value.width,available.value.height/oriented.value.height,1):1)
const scale=computed(()=>manual.value??fit.value)
const scaled=computed(()=>({width:oriented.value.width*scale.value,height:oriented.value.height*scale.value}))
const minimum=computed(()=>Math.min(.1,fit.value))
function zoom(direction:number){manual.value=Math.min(8,Math.max(minimum.value,scale.value*1.25**direction))}
function rotate(){turns.value=(turns.value+1)%4}
function nativeKey(event:KeyboardEvent){if(event.key==='Escape'||((event.metaKey||event.ctrlKey)&&event.key.toLowerCase()==='w')){event.preventDefault();emit('close')}else key(event)}
function key(event:KeyboardEvent){
  if(event.metaKey||event.ctrlKey||event.altKey||!width.value)return
  if(['+','=','-','0','1','r','R'].includes(event.key)){
    event.preventDefault()
    if(event.key==='1')manual.value=1
    else if(event.key==='0')manual.value=undefined
    else if(event.key.toLowerCase()==='r')rotate()
    else zoom(event.key==='-'?-1:1)
  }
}
let observer:ResizeObserver|undefined, trigger:HTMLElement|null=null
function updateViewport(){viewport.value={width:innerWidth,height:innerHeight}}
function load(event:Event){const img=event.currentTarget as HTMLImageElement;width.value=img.naturalWidth;height.value=img.naturalHeight;if(props.standalone)void window.imagePreviewWindow?.size(width.value,height.value)}
function error(){failed.value=true;emit('error')}
watch(()=>props.src,()=>{manual.value=undefined;turns.value=0;width.value=height.value=0;failed.value=false})
onMounted(()=>{
  trigger=document.activeElement as HTMLElement
  updateViewport();window.addEventListener('resize',updateViewport)
  if(props.standalone)window.addEventListener('keydown',nativeKey);else dialog.value?.showModal()
  observer=new ResizeObserver(()=>{if(stage.value)available.value={width:stage.value.clientWidth,height:stage.value.clientHeight}})
  if(stage.value)observer.observe(stage.value)
})
onBeforeUnmount(()=>{observer?.disconnect();window.removeEventListener('resize',updateViewport);window.removeEventListener('keydown',nativeKey);if(!props.standalone)dialog.value?.close();void nextTick(()=>{if(trigger?.isConnected&&document.activeElement===document.body)trigger.focus({preventScroll:true})})})
let drag:{id:number;x:number;y:number;left:number;top:number}|undefined
function panStart(e:PointerEvent){
  const el=stage.value
  if(!el||e.button!==0||e.pointerType==='touch'||(el.scrollWidth<=el.clientWidth&&el.scrollHeight<=el.clientHeight))return
  drag={id:e.pointerId,x:e.clientX,y:e.clientY,left:el.scrollLeft,top:el.scrollTop};el.setPointerCapture(e.pointerId)
}
function panMove(e:PointerEvent){if(drag?.id===e.pointerId&&stage.value)stage.value.scrollTo(drag.left+drag.x-e.clientX,drag.top+drag.y-e.clientY)}
</script>
<template>
 <component :is="standalone ? 'section' : 'dialog'" ref="dialog" class="image-viewer" :class="{standalone}" aria-label="图片预览" :style="standalone ? undefined : {width:size.width+'px'}" @cancel.prevent="emit('close')" @keydown="!standalone && key($event)">
   <header v-if="!standalone"><button type="button" aria-label="关闭图片预览" data-tip="关闭" autofocus @click="emit('close')"><X/></button><button v-if="sourceLabel" type="button" @click="emit('source')">{{sourceLabel}}</button></header>
   <div ref="stage" class="viewer-stage" :class="{pannable:scale>fit}" :style="standalone ? undefined : {height:size.height+'px'}" @pointerdown="panStart" @pointermove="panMove" @lostpointercapture="drag=undefined">
     <p v-if="failed" role="alert">图片无法加载</p>
     <div v-else class="viewer-plane" :style="{width:scaled.width+'px',height:scaled.height+'px'}">
       <img :src="src" :alt="alt" draggable="false" :style="{width:width*scale+'px',height:height*scale+'px',transform:'translate(-50%,-50%) rotate('+turns*90+'deg)'}" @load="load" @error="error">
     </div>
   </div>
   <p v-if="details" class="viewer-details">{{details}}</p>
   <footer aria-label="图片工具">
     <button type="button" aria-label="缩小" data-tip="缩小（−）" :disabled="!width||scale<=minimum" @click="zoom(-1)"><ZoomOut/></button>
     <output aria-label="缩放比例">{{width?Math.round(scale*100)+'%':'—'}}</output>
     <button type="button" aria-label="放大" data-tip="放大（+）" :disabled="!width||scale>=8" @click="zoom(1)"><ZoomIn/></button>
     <button type="button" aria-label="原始大小" data-tip="原始大小（1）" :disabled="!width" @click="manual=1">1:1</button>
     <button type="button" aria-label="适应窗口" data-tip="适应窗口（0）" :disabled="!width" @click="manual=undefined"><Maximize/></button>
     <button type="button" aria-label="顺时针旋转" data-tip="顺时针旋转（R）" :disabled="!width" @click="rotate"><RotateCw/></button>
     <button v-if="standalone && sourceLabel" type="button" @click="emit('source')">{{sourceLabel}}</button>
     <a v-if="width" :href="src" :download="filename||''" aria-label="下载原图" data-tip="下载原图"><Download/></a>
   </footer>
 </component>
</template>
<style scoped>
.image-viewer.standalone{display:flex;flex-direction:column;position:fixed;inset:0;background:#101010;color:#f2f2f2;color-scheme:dark}.standalone .viewer-stage{flex:1;min-height:0}.standalone footer,.standalone .viewer-details{flex:none}
dialog.image-viewer{position:fixed;inset:0;margin:auto;padding:0;box-sizing:border-box;max-width:calc(100vw - 16px);max-height:calc(100dvh - 16px);overflow:hidden;color:#f2f2f2;background:#151515;border:0;border-radius:10px;box-shadow:0 12px 60px #0008;color-scheme:dark;text-align:start}
.image-viewer::backdrop{background:rgb(0 0 0 / .9)}
.image-viewer header,.image-viewer footer{display:flex;align-items:center;gap:4px;padding:0 8px;margin:0;box-sizing:border-box;background:#191919}
.image-viewer header{height:34px;justify-content:space-between}.image-viewer footer{height:46px;justify-content:center;background:#111}
.image-viewer :is(button,a){display:inline-flex;align-items:center;justify-content:center;min-width:26px;height:30px;padding:0 4px;box-sizing:border-box;border:0;border-radius:5px;background:transparent;color:#ddd;text-decoration:none;font:500 12px/1 system-ui;cursor:pointer}
.image-viewer :is(button,a):hover{background:#353535;color:#fff}.image-viewer :is(button,a):focus-visible{outline:2px solid #b8d9ff;outline-offset:-2px}.image-viewer button:disabled{opacity:.32;cursor:default}
.image-viewer [data-tip]{position:relative}.image-viewer [data-tip]:is(:hover,:focus-visible)::after{content:attr(data-tip);position:absolute;bottom:calc(100% + 4px);left:50%;transform:translateX(-50%);z-index:1;pointer-events:none;padding:4px 8px;border-radius:5px;background:#000;color:white;white-space:nowrap;font:400 12px/16px system-ui}.image-viewer header [data-tip]::after{bottom:auto;top:100%;left:0;transform:none}
.image-viewer svg{width:16px;height:16px}.image-viewer output{font:500 12px/1 system-ui;color:#ddd;font-variant-numeric:tabular-nums;text-align:center;min-width:35px}
.viewer-stage{display:flex;align-items:safe center;justify-content:safe center;overflow:auto;overscroll-behavior:contain;background:#101010;scrollbar-width:thin}.viewer-stage.pannable{cursor:grab}.viewer-stage.pannable:active{cursor:grabbing}
.viewer-plane{position:relative;flex:none;overflow:clip}.viewer-plane img{position:absolute;top:50%;left:50%;max-width:none;max-height:none;border-radius:0;user-select:none;pointer-events:none}
.viewer-details{margin:0;height:30px;padding:4px 8px;box-sizing:border-box;overflow:auto;font-size:12px;color:#bbb}
</style>
