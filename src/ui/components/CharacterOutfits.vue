<script setup lang="ts">
import {computed, onBeforeUnmount, ref, watch} from 'vue'
import type {Character, PetAsset} from '../types'
import {request, upload} from '../api'
import {characterOutfits, normalizeImportedOutfit} from '../../core/character-outfits.mjs'
import PetRenderer from './PetRenderer.vue'
import Icon from './Icon.vue'

const props = defineProps<{person:Character; active:boolean; readOnly?:boolean}>()
const emit = defineEmits<{refresh:[]}>()
const types = {glb:'3D 模型',frames:'帧动画', live2d:'Live2D', vrm:'VRM'}
const input = ref<HTMLInputElement>()
const saved = ref<Character>()
const busy = ref(false)
const error = ref('')
const failed = ref(new Set<string>())
const page = ref(0)
const person = computed(() => saved.value?.id === props.person.id && saved.value.version > props.person.version ? saved.value : props.person)
const outfits = computed<PetAsset[]>(() => characterOutfits(person.value))
const visible = computed(() => outfits.value.slice(page.value * 4, page.value * 4 + 4))
const canEdit = computed(() => props.active && !props.readOnly && !busy.value)
let generation = 0
onBeforeUnmount(() => { generation++ })
watch([() => props.person.id, () => props.active], ([id], [oldId]) => {
  generation++
  if (id !== oldId) { page.value = 0; failed.value = new Set(); error.value = '' }
})

async function change(outfit: {url:string} | {imported:PetAsset}, target:Character) {
  const updated = await request<Character>(`/characters/${encodeURIComponent(target.id)}`, {outfit, expectedVersion:target.version}, 'PATCH')
  const url = 'url' in outfit ? outfit.url : outfit.imported.url
  if (updated.id !== target.id || updated.version <= target.version || updated.pet?.url !== url || !updated.outfits?.some(item => item.url === url)) {
    throw Error('装扮保存未确认，请刷新后重试')
  }
  if (props.person.id === target.id) {
    saved.value = updated
    page.value = Math.floor(characterOutfits(updated).findIndex((item:PetAsset) => item.url === url) / 4)
  }
  emit('refresh')
}

async function choose(asset:PetAsset) {
  if (!canEdit.value || person.value.pet?.url === asset.url) return
  const target = person.value
  busy.value = true
  error.value = ''
  try { await change({url:asset.url}, target) }
  catch { if (props.person.id === target.id) error.value = '更换装扮失败，请重试'; emit('refresh') }
  finally { busy.value = false }
}

function chooseImport(){if(window.sandbook?.importAsset)void add();else input.value?.click()}
async function add(event?:Event) {
  const picker = event?.target as HTMLInputElement|undefined
  const file = picker?.files?.[0]
  if(picker)picker.value = ''
  if ((!file && !window.sandbook?.importAsset) || !canEdit.value || outfits.value.length >= 32) return
  const target = person.value
  const revision = generation
  busy.value = true
  error.value = ''
  try {
    const result = file ? await upload('/assets/import',file) : await window.sandbook!.importAsset()
    if(!result)return
    const asset = normalizeImportedOutfit(result)
    if (!asset) throw Error('素材无效')
    if (generation === revision && props.active && !props.readOnly && props.person.id === target.id) {
      await change({imported:asset}, target)
    }
  } catch {
    if (generation === revision) error.value = '添加装扮失败，请检查文件格式或重试'
    emit('refresh')
  } finally { busy.value = false }
}
</script>

<template>
  <div class="outfit-grid" v-if="outfits.length">
    <article v-for="asset in visible" :key="asset.url" class="outfit-card" :class="{current:person.pet?.url === asset.url}">
      <div class="outfit-preview" inert>
        <PetRenderer v-if="active && !failed.has(asset.url)" :pet="asset" @error="failed.add(asset.url)"/>
        <span v-else-if="failed.has(asset.url)" class="outfit-preview-error">预览不可用</span>
        <span class="outfit-kind">{{types[asset.type]}}</span>
      </div>
      <span class="outfit-caption">
        <strong>{{asset.name || types[asset.type]}}</strong>
        <span v-if="person.pet?.url === asset.url" class="outfit-current">已使用</span>
      </span>
      <button type="button" class="outfit-select" :aria-label="asset.name || types[asset.type]"
        :aria-pressed="person.pet?.url === asset.url" :disabled="!canEdit" @click="choose(asset)"/>
    </article>
  </div>
  <p v-else class="muted">暂无装扮</p>
  <div v-if="outfits.length > 4" class="outfit-pagination">
    <button type="button" class="button" :disabled="page === 0" @click="page--">上一页</button>
    <button type="button" class="button" :disabled="(page+1)*4 >= outfits.length" @click="page++">下一页</button>
  </div>
  <button v-if="!readOnly" type="button" class="button outfit-add" :disabled="!canEdit || outfits.length >= 32" @click="chooseImport">
    <Icon name="plus" :size="16"/>{{busy ? '正在保存…' : '添加装扮'}}
  </button>
  <input ref="input" type="file" accept=".glb,.vrm,.png,.webp,.gif,.zip" hidden @change="add"/>
  <p v-if="error" role="alert">{{error}}</p>
</template>

<style scoped>
.outfit-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
.outfit-card{position:relative;display:flex;flex-direction:column;text-align:left;min-width:0;border-radius:12px;overflow:hidden;background:var(--sand-bg-secondary,var(--hover))}
.outfit-card.current{background:var(--selected)}
.outfit-card:has(.outfit-select:not(:disabled):hover){background:var(--sand-bg-secondary-hover,var(--hover))}
.outfit-select{position:absolute;inset:0;border-radius:inherit}.outfit-select:focus-visible{outline-offset:-3px}
.outfit-preview{position:relative;display:grid;place-items:center;width:100%;aspect-ratio:1;overflow:hidden}
.outfit-preview :deep(.pet-renderer){position:absolute;inset:0;width:100%;height:100%;pointer-events:none}
.outfit-kind{position:absolute;left:8px;top:8px;background:var(--sand-bg-elevated);border-radius:4px;padding:0 4px;font-size:12px;line-height:20px}
.outfit-caption{display:flex;flex-wrap:wrap;gap:4px 8px;align-items:center;padding:8px;min-width:0;font-size:13px;line-height:20px}
.outfit-caption strong{overflow-wrap:anywhere;font-weight:500}
.outfit-current,.outfit-preview-error{color:var(--sand-text-secondary,var(--muted));font-size:12px}
.outfit-add{margin-top:12px;width:100%}
.outfit-pagination{display:flex;justify-content:space-between;gap:8px;margin-top:12px}
</style>
