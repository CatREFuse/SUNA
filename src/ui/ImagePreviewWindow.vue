<script setup lang="ts">
import {onMounted,ref} from 'vue'
import ImageViewer from './components/ImageViewer.vue'
import type {PreviewImage} from './types'
const image=ref<PreviewImage>()
const error=ref(false)
const viewer=window.imagePreviewWindow!
onMounted(async()=>{try{image.value=await viewer.info()}catch{error.value=true}})
</script>
<template>
  <ImageViewer v-if="image" v-bind="image" standalone @close="viewer.finish('close')" @source="viewer.finish('source')"/>
  <p v-else-if="error" role="alert">图片预览无法加载</p>
</template>
