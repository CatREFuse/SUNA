# SUNA

SUNA is a desktop application for managing multiple conversational roles, conversations, channels, plugins, tools, memory, and scheduled work.

This branch (`main` / `dev`) contains the clean application source code with generic starter prompts and a blank default role. It intentionally excludes personal role profiles, account bindings, chat histories, memories, logs, credentials, bundled runtimes, and private assets.

## Requirements

- Node.js 24+
- Optional bundled/external DSH runtime for live model conversations
- Optional Live2D Cubism Core (see `public/vendor/live2d/NOTICE.md`)

## Development

```bash
npm install
npm run build
npm run dev
```

## Scripts

- `npm run dev` — start the Electron desktop app with Vite dev server
- `npm run dev:web` — start the web renderer dev server
- `npm run dev:api` — start the local API server
- `npm run build` — run TypeScript checks (`vue-tsc --noEmit`) and build the renderer
- `npm test` — run unit tests

## Branches

- `main` — clean sanitized application source without pre-configured characters
- `dev` — active development branch synced with `main`
- `demo` — demo branch with pre-configured sanitized characters (Arona, Plana, Kotoha), 3D/appearance assets, and skills (without any personal data, memories, logs, or credentials)
