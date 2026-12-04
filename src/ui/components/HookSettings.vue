<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { request } from '../api'
import type { HookStatus } from '../types'
import HookIntegrations from './HookIntegrations.vue'
import SettingsGroup from './SettingsGroup.vue'

const props = defineProps<{ active: boolean }>()
const status = ref<HookStatus['status'] | 'loading'>('loading')
const httpUrl = ref('')
const websocketUrl = ref('')
const statusLabel = computed(() => ({
  loading: '读取中…',
  listening: '监听中',
  unavailable: '无法获取状态',
}[status.value]))

function publicEndpoint(value: unknown, protocol: string, pathname: string) {
  if (typeof value !== 'string') return ''
  try {
    const url = new URL(value)
    const advertisedHost = url.hostname === 'localhost' || /^(?:\d{1,3}\.){3}\d{1,3}$|^\[[a-f0-9:.]+\]$/iu.test(url.hostname)
    if (url.protocol !== protocol || !advertisedHost || ['0.0.0.0', '[::]'].includes(url.hostname) ||
        url.href !== url.origin + pathname) return ''
    return url.href
  } catch { return '' }
}

watch(() => props.active, (active, _old, onCleanup) => {
  if (!active) return
  const controller = new AbortController()
  status.value = 'loading'
  httpUrl.value = ''
  websocketUrl.value = ''
  let pending = false
  async function refresh() {
    if (pending || controller.signal.aborted) return
    pending = true
    try {
      const result = await request<HookStatus>('/hooks/status', undefined, 'GET', false, controller.signal)
      if (controller.signal.aborted) return
      status.value = result?.status === 'listening' ? result.status : 'unavailable'
      httpUrl.value = status.value === 'listening' ? publicEndpoint(result?.httpUrl, 'http:', '/hooks/messages') : ''
      websocketUrl.value = status.value === 'listening' ? publicEndpoint(result?.websocketUrl, 'ws:', '/hooks/ws') : ''
    } catch {
      if (controller.signal.aborted) return
      status.value = 'unavailable'
      httpUrl.value = ''
      websocketUrl.value = ''
    } finally { pending = false }
  }
  const timer = setInterval(refresh, 5000)
  onCleanup(() => { controller.abort(); clearInterval(timer) })
  void refresh()
}, { immediate: true })
</script>

<template>
  <section class="settings-group hook-settings" aria-label="Hook">
    <SettingsGroup title="服务状态">
      <div class="setting-row">
        <strong>Hook 服务</strong>
        <span class="hook-status" role="status"><i class="hook-dot" :class="{ listening: status === 'listening' }" aria-hidden="true" />{{ statusLabel }}</span>
      </div>
      <div v-if="httpUrl" class="setting-row hook-endpoint">
        <strong>HTTP</strong><code>{{ httpUrl }}</code>
      </div>
      <div v-if="websocketUrl" class="setting-row hook-endpoint">
        <strong>WebSocket</strong><code>{{ websocketUrl }}</code>
      </div>
    </SettingsGroup>
    <HookIntegrations :active="active"/>
  </section>
</template>

<style scoped>
.hook-status { display: inline-flex; align-items: center; gap: 8px; color: var(--sand-text-secondary); }
.hook-dot { width: 6px; height: 6px; flex: 0 0 6px; border-radius: 50%; background: currentColor; }
.hook-dot.listening { background: var(--sand-text-success-primary, currentColor); }
.hook-endpoint code { min-width: 0; max-width: 100%; font: 12px/18px ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--sand-text-secondary); overflow-wrap: anywhere; user-select: text; }
@media (max-width: 600px) { .hook-endpoint { gap: 4px 12px; } .hook-endpoint code { flex-basis: 100%; } }
</style>
