<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import Modal from './Modal.vue'
import SettingsGroup from './SettingsGroup.vue'

type Integration = { id: string; revision: number; name: string; authority: 'owner' }
type Catalog = { integrations: Integration[] }
type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE'

const props = defineProps<{ active: boolean }>()
const collection = '/hooks/integrations'
const maxNameLength = 100
const maxIntegrations = 64
const native = typeof window.sandbook?.hookIntegrations === 'function'
const catalog = ref<Catalog>()
const error = ref('')
const conflicted = ref(false)
const busy = ref(false)
const draft = ref<{ id?: string; revision?: number; name: string }>()
const confirmation = ref<{ action: 'rotate' | 'revoke'; integration: Integration }>()
const receipt = ref<{ token: string; name: string }>()
const copyStatus = ref('')
let generation = 0

const canSave = computed(() => {
  const name = draft.value?.name.trim() ?? ''
  return !!name && name.length <= maxNameLength && !busy.value && !conflicted.value
})

async function request<T>(method: Method, path: string, body?: Record<string, unknown>) {
  const result = await window.sandbook!.hookIntegrations!({ method, path, ...(body === undefined ? {} : { body }) })
  if (!result.ok) throw result.status
  return result.value as T
}
function failure(cause: unknown, fallback: string) {
  if (cause === 409) return '密钥信息已变更。请刷新后重试，当前草稿已保留。'
  if (cause === 401 || cause === 403) return '当前窗口没有管理接入密钥的权限。'
  return fallback
}
async function load() {
  const session = generation
  error.value = ''
  try {
    const next = await request<Catalog>('GET', collection)
    if (session === generation) catalog.value = next
  } catch (cause) {
    if (session === generation) error.value = failure(cause, '接入密钥读取失败。')
  }
}
watch(() => props.active, active => {
  generation++
  busy.value = false
  if (active && native) return void load()
  catalog.value = undefined
  draft.value = undefined
  confirmation.value = undefined
  receipt.value = undefined
  copyStatus.value = ''
  error.value = ''
}, { immediate: true })

function edit(item?: Integration) {
  conflicted.value = false
  error.value = ''
  draft.value = item ? { id: item.id, revision: item.revision, name: item.name } : { name: '' }
}
function closeDraft() { if (!busy.value) { draft.value = undefined; conflicted.value = false; error.value = '' } }
function closeConfirmation() { if (!busy.value) { confirmation.value = undefined; error.value = '' } }
function updateList(integration: Integration) {
  if (!catalog.value) return
  const items = catalog.value.integrations
  catalog.value.integrations = items.some(item => item.id === integration.id)
    ? items.map(item => item.id === integration.id ? integration : item)
    : [...items, integration]
}
function showReceipt(name: string, token: string) {
  copyStatus.value = ''
  receipt.value = { name, token }
}
function closeReceipt() {
  receipt.value = undefined
  copyStatus.value = ''
}
async function copyToken() {
  const current = receipt.value
  if (!current) return
  try {
    if (window.sandbook?.writeClipboardText) await window.sandbook.writeClipboardText(current.token)
    else await navigator.clipboard.writeText(current.token)
    if (receipt.value === current) copyStatus.value = '密钥已复制'
  } catch {
    if (receipt.value === current) copyStatus.value = '复制失败，请选中密钥手动复制。'
  }
}

async function save() {
  const item = draft.value
  if (!item || !canSave.value) return
  const session = generation
  const body = { name: item.name.trim(), ...(item.id ? { expectedRevision: item.revision } : {}) }
  busy.value = true
  error.value = ''
  try {
    const result = await request<{ integration: Integration; token?: string }>(
      item.id ? 'PATCH' : 'POST', item.id ? collection + '/' + encodeURIComponent(item.id) : collection, body)
    if (session !== generation) return
    updateList(result.integration)
    draft.value = undefined
    if (result.token) showReceipt(result.integration.name, result.token)
  } catch (cause) {
    if (session === generation) {
      conflicted.value = cause === 409
      error.value = failure(cause, '接入密钥保存失败。')
    }
  } finally { if (session === generation) busy.value = false }
}

async function useLatestRevision() {
  const item = draft.value
  if (!item?.id || busy.value) return
  const session = generation
  busy.value = true
  try {
    const next = await request<Catalog>('GET', collection)
    if (session !== generation || draft.value !== item) return
    catalog.value = next
    const current = next.integrations.find(integration => integration.id === item.id)
    if (!current) { error.value = '接入密钥已撤销。'; return }
    item.revision = current.revision
    conflicted.value = false
    error.value = ''
  } catch (cause) {
    if (session === generation) error.value = failure(cause, '读取最新密钥信息失败。')
  } finally { if (session === generation) busy.value = false }
}

async function confirmChange() {
  const change = confirmation.value
  if (!change || busy.value) return
  const session = generation
  const { integration, action } = change
  const itemRoute = collection + '/' + encodeURIComponent(integration.id)
  const body = { expectedRevision: integration.revision }
  busy.value = true
  error.value = ''
  try {
    if (action === 'rotate') {
      const rotated = await request<{ integration: Integration; token: string }>('POST', itemRoute + '/rotate', body)
      if (session !== generation) return
      updateList(rotated.integration)
      showReceipt(rotated.integration.name, rotated.token)
    } else {
      await request('DELETE', itemRoute, body)
      if (session !== generation) return
      if (catalog.value) catalog.value.integrations = catalog.value.integrations.filter(item => item.id !== integration.id)
    }
    confirmation.value = undefined
  } catch (cause) {
    if (session === generation) error.value = failure(cause, action === 'rotate' ? '密钥轮换失败。' : '接入密钥撤销失败。')
  } finally { if (session === generation) busy.value = false }
}
</script>

<template>
  <SettingsGroup v-if="native" title="接入密钥">
    <div v-for="item in catalog?.integrations" :key="item.id" class="setting-row integration-row">
      <strong class="integration-details">{{ item.name }}</strong>
      <div class="integration-actions">
        <button type="button" class="button" :aria-label="'编辑 ' + item.name" :disabled="busy" @click="edit(item)">编辑</button>
        <button type="button" class="button" :aria-label="'轮换密钥 ' + item.name" :disabled="busy" @click="error=''; confirmation={action:'rotate',integration:item}">轮换密钥</button>
        <button type="button" class="button" :aria-label="'撤销 ' + item.name" :disabled="busy" @click="error=''; confirmation={action:'revoke',integration:item}">撤销</button>
      </div>
    </div>
    <div v-if="!catalog?.integrations.length" class="setting-row">
      <span v-if="error && !draft && !confirmation" role="alert">{{ error }}</span>
      <span v-else role="status">{{ catalog ? '暂无接入密钥' : '读取中…' }}</span>
    </div>
    <template #footer>
      <div class="integration-actions">
        <button type="button" class="button primary" :disabled="!catalog || catalog.integrations.length >= maxIntegrations || busy" @click="edit()">新建接入密钥</button>
        <button v-if="error && !draft && !confirmation" type="button" class="button" @click="load">重新读取</button>
      </div>
    </template>

    <Modal :open="!!draft" :title="draft?.id ? '编辑接入密钥' : '新建接入密钥'" @close="closeDraft">
      <form v-if="draft" class="integration-form" @submit.prevent="save">
        <label class="field"><span>接入名称</span><input v-model="draft.name" :maxlength="maxNameLength" :disabled="busy" required></label>
        <p v-if="!draft.id" class="muted">持有此密钥的接入方拥有主用户权限。</p>
        <p v-if="error" role="alert">{{ error }}</p>
        <div class="integration-actions">
          <button type="button" class="button" :disabled="busy" @click="closeDraft">取消</button>
          <button v-if="conflicted" type="button" class="button" :disabled="busy" @click="useLatestRevision">保留修改并使用最新版本</button>
          <button type="submit" class="button primary" :disabled="!canSave">{{ busy ? '保存中…' : '保存' }}</button>
        </div>
      </form>
    </Modal>

    <Modal :open="!!confirmation" :title="confirmation?.action === 'rotate' ? '轮换密钥' : '撤销接入密钥'" @close="closeConfirmation">
      <div v-if="confirmation" class="integration-form">
        <p>{{ confirmation.integration.name }}的现有密钥将立即失效。</p>
        <p v-if="error" role="alert">{{ error }}</p>
        <div class="integration-actions">
          <button type="button" class="button" :disabled="busy" @click="closeConfirmation">取消</button>
          <button type="button" class="button primary" :disabled="busy" @click="confirmChange">{{ confirmation.action === 'rotate' ? '确认轮换' : '确认撤销' }}</button>
        </div>
      </div>
    </Modal>

    <Modal :open="!!receipt" title="复制接入密钥" @close="closeReceipt">
      <div v-if="receipt" class="integration-form">
        <p>{{ receipt.name }}的密钥拥有主用户权限，仅在此处显示。</p>
        <code class="integration-token">{{ receipt.token }}</code>
        <p v-if="copyStatus" role="status">{{ copyStatus }}</p>
        <div class="integration-actions">
          <button type="button" class="button" @click="closeReceipt">完成</button>
          <button type="button" class="button primary" @click="copyToken">复制密钥</button>
        </div>
      </div>
    </Modal>
  </SettingsGroup>
</template>

<style scoped>
.integration-row { gap: 12px 16px; align-items: flex-start; }
.integration-details { flex: 1 1 220px; min-width: 0; overflow-wrap: anywhere; }
.integration-form { display: grid; gap: 12px; min-width: 0; }
.integration-form p { margin: 0; overflow-wrap: anywhere; }
.integration-form [role=alert], .setting-row [role=alert] { color: var(--sand-text-danger-primary, var(--sand-text-primary)); }
.integration-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.integration-token { background: var(--sand-bg-secondary); border-radius: 8px; padding: 8px 12px; overflow-wrap: anywhere; user-select: text; }
</style>
