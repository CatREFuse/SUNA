<template><span class="processing-capsule" aria-hidden="true"><i/><i/><i/></span></template>
<style scoped>
.processing-capsule{display:flex;align-items:center;justify-content:center;gap:4px;width:56px;height:var(--message-avatar-size,40px);border-radius:999px;flex:none;background:var(--sand-fill-bubble-agent,var(--sand-bg-elevated,var(--surface)));box-shadow:inset 0 0 0 .5px var(--sand-border-quaternary-translucent,var(--faint));pointer-events:none}
i{width:5px;height:5px;border-radius:50%;background:var(--sand-text-secondary,var(--muted));opacity:.45;animation:dot-pulse 1.5s ease-in-out infinite}
i:nth-child(2){animation-delay:.18s}i:nth-child(3){animation-delay:.36s}
@keyframes dot-pulse{0%,75%,100%{opacity:.35}35%{opacity:.9}}
:global(.motion-paused) i,:global(.processing-held) i{animation-play-state:paused}
@media(prefers-reduced-motion:reduce){i{animation:none;opacity:.65}}
</style>
