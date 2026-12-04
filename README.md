# SUNA (Demo Branch)

SUNA is a desktop application for managing multiple conversational roles, conversations, channels, plugins, tools, memory, and scheduled work.

This `demo` branch includes pre-configured, privacy-sanitized character presets, 3D/frame appearance assets, and skills for:

- **阿罗娜 (Arona)** — persona & configuration, avatar, 3D GLB model (`阿罗娜.glb`), enabled skills (`codex-run`, `frontend-design`)
- **普拉娜 (Plana)** — persona & configuration, avatar, 3D GLB model (`普拉娜.glb`), frame animation outfit (`plana-baseline-frames-v1.png`), enabled skills (`codex-run`, `plana-classroom-gomoku`, `plana-night-street`)
- **言叶 (Kotoha)** — persona & configuration, avatar (`kotoha.png`), emotion recovery settings
- **3D Scene Plugin** — `plugins/ocean-classroom` (`scene.glb`)
- **Bundled Demo Skills** — `demo/skills/` (`codex-run`, `frontend-design`, `plana-classroom-gomoku`, `plana-night-street`, `cos-photography-collection`) plus built-in skills in `plugins/suna-dsh/builtin-skills/`

## Privacy & Sanitization

All personal and private data has been strictly removed from this branch:
- No memories, work summaries, diaries, dreams, or person profiles
- No chat histories, logs, temporary files, or cached attachments
- No QQ/channel bindings, user UIDs, local home paths, API keys, or credentials

On first launch with a fresh data directory, SUNA automatically seeds the three sanitized characters, their appearance assets, and skills with clean empty conversations.

## Requirements & Quick Start

- Node.js 24+

```bash
npm install
npm run build
npm run dev
```

Configure your own model provider API key in Settings before starting live conversations.
