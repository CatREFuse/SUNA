<script setup lang="ts">
import {computed,ref,watch} from 'vue'
import type {LocalAsrLanguage,Snapshot} from '../types'
import {request} from '../api'
import Icon from './Icon.vue'
import SettingsGroup from './SettingsGroup.vue'
import CustomSelect from './CustomSelect.vue'

const props=defineProps<{settings:Snapshot['settings']}>()
const emit=defineEmits<{refresh:[];notice:[string]}>()
const draft=ref(''),baseline=ref(''),version=ref(-1),busy=ref(false),error=ref('')
const languageOptions=[{value:'zh',label:'中文'},{value:'en',label:'English'},{value:'ja',label:'日本語'}] as const
const retentionDraft=ref(''),retentionBaseline=ref('')
function supportedRetention(value:unknown):value is number{return Number.isSafeInteger(value)&&Number(value)>=0}
const retentionSupported=computed(()=>supportedRetention(props.settings.taskWorkspaceRetentionHours))
const languageDraft=ref<LocalAsrLanguage>(),languageBaseline=ref<LocalAsrLanguage>()
function supportedLanguage(language:unknown):language is LocalAsrLanguage{return languageOptions.some(option=>option.value===language)}
const supported=computed(()=>Number.isInteger(props.settings.memoryUpdateInterval))
const asrSupported=computed(()=>supportedLanguage(props.settings.localAsrLanguage))
const dirty=computed(()=>draft.value!==baseline.value||languageDraft.value!==languageBaseline.value||retentionDraft.value!==retentionBaseline.value)
function load(settings:Snapshot['settings']){
  baseline.value=String(settings.memoryUpdateInterval??'')
  draft.value=baseline.value
  retentionBaseline.value=supportedRetention(settings.taskWorkspaceRetentionHours)?String(settings.taskWorkspaceRetentionHours):''
  retentionDraft.value=retentionBaseline.value
  languageBaseline.value=supportedLanguage(settings.localAsrLanguage)?settings.localAsrLanguage:undefined
  languageDraft.value=languageBaseline.value
  version.value=settings.version??-1
}
watch(()=>props.settings,settings=>{
  if(!busy.value&&!dirty.value&&(settings.version??-1)>=version.value)load(settings)
},{immediate:true})
watch([draft,languageDraft,retentionDraft],()=>{error.value=''})
async function save(){
  if(busy.value||!dirty.value)return false
  const intervalChanged=draft.value!==baseline.value,languageChanged=languageDraft.value!==languageBaseline.value,retentionChanged=retentionDraft.value!==retentionBaseline.value
  if(intervalChanged&&(!supported.value||!/^(?:[1-9][0-9]{0,2}|1000)$/u.test(draft.value))){error.value='更新间隔须为 1–1000 之间的整数';return false}
  if(languageChanged&&(!asrSupported.value||!supportedLanguage(languageDraft.value))){error.value='请重新读取设置';return false}
  if(retentionChanged&&!retentionSupported.value){error.value='请重新读取设置';return false}
  if(retentionChanged&&(!/^\d+$/u.test(retentionDraft.value)||!supportedRetention(Number(retentionDraft.value)))){error.value='保留时长须为非负整数小时';return false}
  const expectedVersion=version.value
  if(!Number.isSafeInteger(expectedVersion)||expectedVersion<0){error.value='请重新读取设置';return false}
  const patch={...(intervalChanged?{memoryUpdateInterval:Number(draft.value)}:{}),...(languageChanged?{localAsrLanguage:languageDraft.value}:{}),...(retentionChanged?{taskWorkspaceRetentionHours:Number(retentionDraft.value)}:{})}
  const matches=(settings:Snapshot['settings'])=>(!intervalChanged||settings.memoryUpdateInterval===patch.memoryUpdateInterval)&&(!languageChanged||settings.localAsrLanguage===patch.localAsrLanguage)&&(!retentionChanged||settings.taskWorkspaceRetentionHours===patch.taskWorkspaceRetentionHours)
  error.value='';busy.value=true
  try{
    const result=await request<Snapshot['settings']>('/settings',{...patch,expectedVersion},'PATCH')
    const latest=props.settings
    if(!result||!matches(result)||(retentionSupported.value&&!supportedRetention(result.taskWorkspaceRetentionHours))||!Number.isSafeInteger(result.version)||result.version!<=expectedVersion||
      (latest.version??-1)>result.version!||(latest.version===result.version&&!matches(latest)))throw new Error('行为设置保存结果未确认')
    load(result);emit('refresh');emit('notice','行为设置已保存');return true
  }catch(cause){error.value=cause instanceof Error?cause.message:String(cause);return false}
  finally{busy.value=false}
}
async function reload(){
  if(busy.value)return
  busy.value=true
  try{
    const result=await request<Snapshot['settings']>('/settings')
    if(!result||(supported.value&&!Number.isInteger(result.memoryUpdateInterval))||(asrSupported.value&&!supportedLanguage(result.localAsrLanguage))||(retentionSupported.value&&!supportedRetention(result.taskWorkspaceRetentionHours))||!Number.isSafeInteger(result.version)||result.version!<Math.max(version.value,props.settings.version??-1))throw new Error('未取得最新设置')
    load(result);error.value='';emit('refresh')
  }catch(cause){error.value=cause instanceof Error?cause.message:String(cause)}
  finally{busy.value=false}
}
</script>
<template>
  <section class="settings-group" aria-label="行为设置"><form class="group-content" @submit.prevent="save">
    <SettingsGroup title="工作记忆与状态">
      <div v-if="supported" class="settings-card-row"><label for="memory-update-interval">强制更新间隔（轮）</label><input id="memory-update-interval" v-model="draft" type="text" inputmode="numeric" autocomplete="off" :disabled="busy" :aria-describedby="error?'behavior-settings-error':undefined"/></div>
      <p v-else class="settings-card-row" role="status">当前服务不支持更新间隔</p>
    </SettingsGroup>
    <SettingsGroup v-if="asrSupported" title="语音转写">
      <div class="settings-card-row"><label for="local-asr-language">本地转写语言</label><CustomSelect id="local-asr-language" v-model="languageDraft" :options="languageOptions" aria-label="本地转写语言" :aria-describedby="error?'behavior-settings-error':undefined" :disabled="busy"/></div>
    </SettingsGroup>
    <SettingsGroup v-if="retentionSupported" title="后台任务">
      <div class="settings-card-row"><label for="task-workspace-retention">后台任务工作区保留时长</label><div class="settings-card-control retention-control field"><input id="task-workspace-retention" v-model="retentionDraft" type="text" inputmode="numeric" autocomplete="off" :disabled="busy" :aria-describedby="error?'task-workspace-retention-help behavior-settings-error':'task-workspace-retention-help'"/><span>小时</span></div></div>
      <template #footer><p id="task-workspace-retention-help">0 小时表示结束后清理。修改后仅对新任务生效。</p></template>
    </SettingsGroup>
    <div v-if="supported||asrSupported||retentionSupported" class="behavior-settings-actions">
      <p v-if="error" id="behavior-settings-error" class="inline-error" role="alert">{{error}}</p>
      <button v-if="error" type="button" class="text-button" :disabled="busy" @click="reload">放弃编辑并重新读取</button>
      <button class="button primary" :disabled="busy||!dirty"><Icon name="save" :size="16"/>{{busy?'保存中…':'保存'}}</button>
    </div>
  </form></section>
</template>
<style scoped>
.group-content :deep(.settings-card-group:has(+.behavior-settings-actions)){margin-bottom:0}
.retention-control{display:flex;flex-direction:row;align-items:center;gap:8px}.retention-control input{flex:1;min-width:0}.retention-control span{flex:none;color:var(--sand-text-secondary);font-size:13px;line-height:18px}
.behavior-settings-actions{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:8px;padding:12px 16px 0;color:var(--sand-text-secondary);font-size:12px;line-height:16px}
.behavior-settings-actions p{flex:1;min-width:0;overflow-wrap:anywhere;line-height:18px}
</style>
