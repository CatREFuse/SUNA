<script setup lang="ts">
import {computed,onBeforeUnmount,onMounted,ref} from 'vue'
import type {PetScene,SceneActorInput,PetAsset} from '../types'
import PetRenderer from '../components/PetRenderer.vue'
const id=new URLSearchParams(location.search).get('plugin')
const state=ref<{room:PetScene|null;actors:SceneActorInput[]}>(),error=ref(''),renderer=ref<InstanceType<typeof PetRenderer>>()
const scene=computed(()=>state.value?.room)
const outfit=computed<PetAsset|undefined>(()=>{const url=state.value?.actors[0]?.url;return url?{type:'glb',url}:undefined})
const ready=ref(false)
let events:EventSource
function connect(){
  events=new EventSource('/api/plugins/'+encodeURIComponent(id??'')+'/scene-events')
  events.onmessage=event=>{
    state.value=JSON.parse(event.data);document.title=scene.value?.name??'插件场景';error.value=''
  }
  events.onerror=()=>{error.value='场景连接中断，正在重新连接'}
}
function saveFrame(){
  try{
    const frame=renderer.value?.capture()
    if(!frame||!('sceneId' in frame.source)||frame.source.sceneId!==id)throw Error('场景正在加载')
    const link=document.createElement('a');link.href='data:image/png;base64,'+frame.data
    link.download=(scene.value?.name??'场景')+'.png';link.click()
  }catch(e){error.value=e instanceof Error?e.message:'无法保存画面'}
}
onMounted(connect)
onBeforeUnmount(()=>events?.close())
</script>
<template>
  <main class="plugin-scene">
    <PetRenderer v-if="scene&&outfit" ref="renderer" :pet="outfit" :scene-inputs="state?.actors" :room="scene" @ready="ready=true" @error="ready=false"/>
    <p v-else role="status">{{!state?'正在读取场景':scene?'请为角色添加 3D 装扮':'场景插件已停用'}}</p>
    <button v-if="scene&&ready" type="button" class="button frame-save" @click="saveFrame">保存画面</button>
    <p v-if="error" role="alert">{{error}}</p>
  </main>
</template>
<style scoped>
.plugin-scene{position:fixed;inset:0;display:grid;place-items:center;background:var(--sand-bg-primary);overflow:hidden}
.plugin-scene :deep(.pet-renderer){position:absolute;inset:0;height:100%;width:100%}
.frame-save{position:absolute;bottom:16px;right:16px}.plugin-scene>[role=alert]{position:absolute;bottom:16px}
</style>
