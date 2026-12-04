<template>
  <span class="work-indicator">
    <span class="dot-matrix" aria-hidden="true"><i v-for="n in 9" :key="n" :style="{'--delay':-((n-1)%3+Math.floor((n-1)/3))*160+'ms'}"/></span>
    工作中
  </span>
</template>

<style scoped>
.work-indicator{display:inline-flex;align-items:center;gap:4px;flex:none;color:var(--sand-text-secondary);font-size:12px;line-height:16px;font-weight:420}
.dot-matrix{display:grid;grid-template-columns:repeat(3,2px);gap:2px}
.dot-matrix i{width:2px;height:2px;border-radius:50%;background:currentColor;animation:work-wave 1.4s ease-in-out var(--delay) infinite}
@keyframes work-wave{0%,80%,100%{opacity:.28}40%{opacity:1}}
@media(prefers-reduced-motion:reduce){.dot-matrix i{animation:none}}
</style>
