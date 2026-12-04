import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const limit = 64;
const maxBytes = 64 * 1024;
const skillId = /^skill:[a-f0-9]{64}$/;
const intrinsicNames = new Set(['role-social']);
const builtinSkillsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'builtin-skills');
const unavailable = () => ({ status: 'unavailable', items: [] });
const missing = () => Object.assign(new Error('Skill path unavailable'), { code: 'ENOENT' });
const denied = () => new Error('Skill unavailable in this run');

function parseSkillFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/u.exec(text);
  if (!match) return null;
  const meta = {};
  for (const line of match[1].split(/\r?\n/u)) {
    const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/u.exec(line.trim());
    if (kv) meta[kv[1]] = kv[2].trim().replace(/^['"]|['"]$/gu, '');
  }
  if (!meta.name || !meta.description) return null;
  return { name: meta.name, description: meta.description, content: match[2].trim() };
}

export async function loadBuiltinSkills(dir = builtinSkillsDir) {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const loaded = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const skillFile = path.join(dir, entry.name, 'SKILL.md');
      try {
        const raw = await readFile(skillFile, 'utf8');
        if (Buffer.byteLength(raw, 'utf8') > maxBytes) continue;
        const parsed = parseSkillFrontmatter(raw);
        if (!parsed) continue;
        const id = 'skill:' + createHash('sha256').update(JSON.stringify(['builtin', parsed.name])).digest('hex');
        loaded.push({
          builtin: true,
          content: parsed.content,
          row: { id, name: parsed.name, kind: 'skill', builtin: true, description: displayDescription(parsed.description) },
        });
      } catch {}
    }
    return loaded;
  } catch {
    return [];
  }
}

function displayDescription(value) {
  let text = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim();
  for (const [key, secret] of Object.entries(process.env)) {
    if (/KEY|TOKEN|SECRET|PASSWORD/i.test(key) && secret.length >= 8) {
      text = text.split(secret).join('[redacted]');
    }
  }
  return text.slice(0, 640);
}

export async function createRoleSkills(home, loadSdk) {
  const root = path.join(await realpath(home), 'skills');
  const [{ FileSystemSkillProvider }, { isModelInvocable, renderSkillContent }] = await Promise.all([
    loadSdk('@deepseek-ai/dsh-skill-filesystem'),
    loadSdk('@deepseek-ai/dsh-skill'),
  ]);
  const lifetime = new AbortController();

  async function resolve(filename) {
    const relative = path.relative(root, filename);
    if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) throw missing();
    if (relative.split(path.sep).length > 2 || await realpath(filename) !== filename) throw missing();
    return { displayPath: filename };
  }

  // The official provider parses and discovers the skills. Its filesystem
  // view is confined to the managed installation, with no project or user roots.
  const fs = {
    resolve,
    processPath: target => target.displayPath,
    async listDir(target) {
      if (target.displayPath !== root) throw missing();
      const entries = await readdir(root, { withFileTypes: true });
      if (entries.length > 128) throw new Error('Skill directory limit exceeded');
      return entries.filter(entry => !entry.name.startsWith('.') && (entry.isDirectory() || entry.isFile()))
        .map(entry => ({
          name: entry.name,
          type: entry.isDirectory() ? 'directory' : 'file',
          target: { displayPath: path.join(root, entry.name) },
        }));
    },
    async stat(target) {
      await resolve(target.displayPath);
      const info = await lstat(target.displayPath);
      if (info.isFile() && info.nlink === 1 && info.size <= maxBytes) return { type: 'file' };
    },
    async readText(target, signal) {
      signal?.throwIfAborted();
      await resolve(target.displayPath);
      const handle = await open(target.displayPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes) throw missing();
        const buffer = Buffer.alloc(maxBytes + 1);
        let length = 0;
        while (length < buffer.length) {
          signal?.throwIfAborted();
          const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
          if (bytesRead === 0) break;
          length += bytesRead;
        }
        if (length > maxBytes) throw missing();
        return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length));
      } finally {
        await handle.close();
      }
    },
  };

  const provider = new FileSystemSkillProvider({
    get: name => name === 'fs' ? fs : undefined,
    logger: { warn() {} },
  }, { signal: lifetime.signal, invalidate() {} }, {
    includeDefaultRoots: false,
    customSkillDirs: [root],
    watch: false,
  });

  async function inventory(signal, builtinNames) {
    signal.throwIfAborted();
    const candidates = await provider.list({ signal });
    signal.throwIfAborted();
    if (!Array.isArray(candidates) || candidates.length > limit) throw denied();
    const names = new Map();
    for (const candidate of candidates) names.set(candidate.name, (names.get(candidate.name) ?? 0) + 1);
    return candidates.flatMap(candidate => {
      const { name, description } = candidate;
      if (names.get(name) !== 1 || intrinsicNames.has(name) || builtinNames.has(name) || !isModelInvocable(candidate)) return [];
      const id = 'skill:' + createHash('sha256').update(JSON.stringify([name, path.relative(root, candidate.path)])).digest('hex');
      return [{ candidate, row: { id, name, kind: 'skill', description: displayDescription(description) } }];
    });
  }

  const deadline = () => AbortSignal.any([lifetime.signal, AbortSignal.timeout(2500)]);
  return {
    async list() {
      const builtins = await loadBuiltinSkills();
      const builtinNames = new Set(builtins.map(item => item.row.name));
      try {
        const entries = await inventory(deadline(), builtinNames);
        return { status: 'ready', items: [...entries, ...builtins].map(({ row }) => row) };
      } catch {
        return builtins.length ? { status: 'ready', items: builtins.map(({ row }) => row) } : unavailable();
      }
    },
    async select(ids, signal, { includeBuiltin = true } = {}) {
      if (!Array.isArray(ids) || ids.length > limit || ids.some(id => typeof id !== 'string' || !skillId.test(id))) throw denied();
      const bundled = await loadBuiltinSkills();
      const builtins = includeBuiltin ? bundled : [];
      if (!ids.length) return builtins;
      try {
        const builtinNames = new Set(bundled.map(item => item.row.name));
        const entries = await inventory(AbortSignal.any([signal, deadline()]), builtinNames);
        const enabled = new Set(ids);
        return [...entries.filter(({ row }) => enabled.has(row.id)), ...builtins];
      } catch {
        return builtins;
      }
    },
    register(agentCtx, agent, entries, current, signal) {
      const byName = new Map(entries.map(entry => [entry.row.name, entry]));
      return agentCtx.tools.register({
        name: 'skill',
        description: 'Load the instructions for one enabled skill. Available skills:\n' +
          entries.map(({ row }) => `- ${row.name}: ${row.description}`).join('\n'),
        parameters: {
          type: 'object',
          properties: { name: { type: 'string', enum: [...byName.keys()] } },
          required: ['name'],
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: { content: { type: 'string' } },
            required: ['content'],
            additionalProperties: false,
          },
          render: (_args, result) => [{ type: 'text', text: result.content }],
        },
        async execute(args, exec) {
          const entry = byName.get(args.name);
          if (!entry || exec.agent !== agent || !current()) throw denied();
          if (entry.builtin) {
            return { content: renderSkillContent({ name: entry.row.name, provider: 'suna-builtin', content: entry.content }) };
          }
          const combined = AbortSignal.any([signal, exec.signal, deadline()]);
          try {
            const skill = await provider.get(entry.candidate, { signal: combined });
            combined.throwIfAborted();
            if (!current() || skill?.name !== entry.row.name || !isModelInvocable(skill)) throw denied();
            return { content: renderSkillContent({ name: skill.name, provider: skill.provider, content: skill.content }) };
          } catch {
            throw denied();
          }
        },
      });
    },
    async close() {
      lifetime.abort();
      await provider.dispose();
    },
  };
}
