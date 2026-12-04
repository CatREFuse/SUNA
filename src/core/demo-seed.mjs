import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEMO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../demo');
const CHARACTERS_FILE = path.join(DEMO_DIR, 'characters.json');
const ASSETS_DIR = path.join(DEMO_DIR, 'assets');
const SKILLS_DIR = path.join(DEMO_DIR, 'skills');

export function demoSkillId(name) {
  return 'skill:' + createHash('sha256').update(JSON.stringify([name, `${name}/SKILL.md`])).digest('hex');
}

export function loadDemoCharacters() {
  if (!existsSync(CHARACTERS_FILE)) return [];
  const doc = JSON.parse(readFileSync(CHARACTERS_FILE, 'utf8'));
  return Array.isArray(doc?.characters) ? doc.characters : [];
}

function copyMissingDirs(sourceRoot, targetRoot) {
  if (!existsSync(sourceRoot)) return;
  mkdirSync(targetRoot, { recursive: true, mode: 0o700 });
  for (const entry of readdirSync(sourceRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const dest = path.join(targetRoot, entry.name);
    if (existsSync(dest)) continue;
    cpSync(path.join(sourceRoot, entry.name), dest, { recursive: true });
  }
}

export function seedDemoResources({ dataDir } = {}) {
  if (!dataDir) return;
  copyMissingDirs(ASSETS_DIR, path.join(dataDir, 'assets'));
  copyMissingDirs(SKILLS_DIR, path.join(dataDir, 'runtime', 'dsh-home', 'skills'));
}

export function seedDemoBook({ put, clock }) {
  const presets = loadDemoCharacters();
  if (!presets.length) return false;
  for (const preset of presets) {
    const { enabledSkillNames = [], ...fields } = preset;
    put('character', fields.id, {
      ...structuredClone(fields),
      personaSource: 'suna-demo-preset',
      state: { emotion: '平静', environment: '', pad: { pleasure: 0, arousal: 0, dominance: 0 } },
      memoryVersion: 0,
      createdAt: clock(),
    });
    if (enabledSkillNames.length) {
      put('role-skills', fields.id, {
        enabledIds: enabledSkillNames.map(demoSkillId),
        id: fields.id,
        updatedAt: clock(),
      });
    }
  }
  const first = presets[0];
  put('conversation', 'welcome', {
    id: 'welcome',
    title: `与${first.name}的对话`,
    kind: 'direct',
    participantIds: [first.id],
    channel: 'desktop',
    scheduler: { enabled: true },
    createdAt: clock(),
  });
  for (const preset of presets.slice(1)) {
    put('conversation', `welcome-${preset.id}`, {
      id: `welcome-${preset.id}`,
      title: `与${preset.name}的对话`,
      kind: 'direct',
      participantIds: [preset.id],
      channel: 'desktop',
      scheduler: { enabled: true },
      createdAt: clock(),
    });
  }
  return true;
}
