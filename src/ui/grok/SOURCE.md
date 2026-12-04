# Grok mark engine provenance

`mark-core.mjs` is a local ESM adaptation of the exact extracted engine in
`artifacts/suna-interaction-prototype-20261104/grok-mark-core.js`.
Only the IIFE and global export were replaced by a module export. Geometry,
state definitions, gaze, action clips, and scheduling formulas are retained.

Source: installed Grok Bot 0.78.1, `index.eager-common-DbK3Oi_r.js`, original
SHA-256 `fc17d4622e059ba7de70cc54d18c7fdc64a09b8d823c1904482181f21968e933`.
The extraction and symbol manifest are documented in the reference
`AVATAR-MOTION.md`. The source belongs to its original rights holder; local
user-authorized implementation does not assert authorship or redistribution
permission. No account, telemetry, React bootstrap, or network code is included.

`GrokMark.vue` ports the prototype's hover gaze gain=.5, native state mapping,
spin/bounce/nod click cycle, unique masks, and visibility/reduced-motion cleanup
to Vue's per-instance lifecycle instead of using a document-wide observer.
`grok-motion.mjs` adapts prototype motion.js formulas, adding explicit destruction
and named event handlers so navigation does not leave observers or window listeners.
