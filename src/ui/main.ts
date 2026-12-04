import { createApp } from 'vue'
import './styles.css'
import {installInputMode} from './grok-input-mode.mjs'
import {designPreview,previewRequested} from './design-preview-mode'
import {readPreviewResource} from './preview'
import {installPreviewReader} from './api'
const stopInputMode=installInputMode(document)
if(import.meta.hot)import.meta.hot.dispose(stopInputMode)
if(new URLSearchParams(location.search).get('window')==='image-preview' && window.imagePreviewWindow){
  void import('./ImagePreviewWindow.vue').then(({default:Preview})=>createApp(Preview).mount('#app'))
}else if(new URLSearchParams(location.search).get('window')==='plugin-scene'){
  void import('./views/PluginSceneWindow.vue').then(({default:Scene})=>createApp(Scene).mount('#app'))
}else if(previewRequested && !designPreview){
  document.getElementById('app')!.textContent='当前版本不提供设计预览'
}else{
  if(designPreview)installPreviewReader(readPreviewResource)
  const management=['management','settings'].includes(new URLSearchParams(location.search).get('window')??'')
  void (management?import('./ManagementApp.vue'):import('./App.vue')).then(({default:Root})=>createApp(Root).provide('suna-design-preview',designPreview).mount('#app'))
}
