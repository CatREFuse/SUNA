<script setup lang="ts">
import {ref,watch} from 'vue'
import type {PreviewImage} from '../types'
import ImageViewer from './ImageViewer.vue'

const props=defineProps<PreviewImage>()
const emit=defineEmits<{close:[];source:[];error:[]}>()
const open=window.sandbook?.openImagePreview
const failure=ref('')
watch(()=>props.src,async(src,_,onCleanup)=>{
  if(!open)return
  const id=crypto.randomUUID(),controller=new AbortController()
  let ownedUrl='',launched=false
  onCleanup(()=>{controller.abort();if(launched&&(props.sourceLabel||props.details))void window.sandbook?.dismissImagePreview?.(id).catch(()=>{})})
  try{
    let url=new URL(src,location.origin)
    if(!['http:','https:','data:','blob:'].includes(url.protocol)||url.protocol!=='data:'&&url.origin!==location.origin)throw Error()
    if(!/^\/media-local\/[a-f0-9]{64}\.(png|jpg|webp|gif)$/.test(url.pathname)||url.protocol==='blob:'){
      const response=await fetch(url,{signal:controller.signal,redirect:'error'})
      if(!response.ok)throw Error()
      const blob=await response.blob()
      if(!/^image\/(?:png|jpeg|gif|webp|avif|bmp)$/i.test(blob.type))throw Error()
      ownedUrl=URL.createObjectURL(blob);url=new URL(ownedUrl)
    }
    if(controller.signal.aborted)return
    launched=true;failure.value=''
    const outcome=await open({id,src:url.href,alt:props.alt,details:props.details,sourceLabel:props.sourceLabel,filename:props.filename})
    if(!controller.signal.aborted){if(outcome==='source')emit('source');else emit('close')}
  }catch{if(!controller.signal.aborted)failure.value='图片预览无法打开'}
  finally{if(ownedUrl)URL.revokeObjectURL(ownedUrl)}
},{immediate:true})
</script>
<template>
  <ImageViewer v-if="!open" v-bind="props" @close="emit('close')" @source="emit('source')" @error="emit('error')"/>
  <div v-else-if="failure" role="alert">{{failure}} <button type="button" @click="emit('close')">关闭</button></div>
</template>
