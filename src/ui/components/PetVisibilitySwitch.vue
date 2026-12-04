<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import ToggleSwitch from './ToggleSwitch.vue'

withDefaults(defineProps<{ characterId: string; disabled?: boolean; canShow?: boolean }>(), { canShow: true })
const emit = defineEmits<{ error: [unknown] }>()
const api = window.sandbook
const available = Boolean(api?.getVisiblePet && api?.onVisiblePetChange && api?.setPetVisible)
const current = ref<string | null>()
const busy = ref(false)
const ready = computed(() => available && current.value !== undefined)
let stop: (() => void) | undefined
let mounted = false
onMounted(async () => {
  mounted = true
  if (!available) return
  let changed = false
  stop = api!.onVisiblePetChange!(id => { changed = true; current.value = id })
  try {
    const id = await api!.getVisiblePet!()
    if (mounted && !changed) current.value = id
  } catch (cause) {
    if (mounted) emit('error', cause)
  }
})
onBeforeUnmount(() => { mounted = false; stop?.() })
async function setVisible(id: string, visible: boolean) {
  if (!ready.value || busy.value) return
  busy.value = true
  try { await api!.setPetVisible!(id, visible) }
  catch (cause) { if (mounted) emit('error', cause) }
  finally { busy.value = false }
}
</script>

<template>
  <label class="pet-visibility">
    <span>显示桌宠</span>
    <ToggleSwitch aria-label="显示桌宠" :model-value="current === characterId"
      :disabled="disabled || !ready || busy || (canShow === false && current !== characterId)"
      @update:model-value="setVisible(characterId, $event)"/>
  </label>
</template>

<style scoped>
.pet-visibility{display:flex;align-items:center;gap:8px;color:var(--text);font-size:13px;line-height:18px}
.pet-visibility:has(>button:not(:disabled)){cursor:pointer}
</style>
