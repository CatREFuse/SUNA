import {createRequire} from 'node:module';
import {realpath} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

const webModule = '@deepseek-ai/dsh-tool-web';

// Read just the web tool row from the active default preset without importing
// any other tool, evaluating YAML expressions, or accessing provider secrets.
export function findWebToolConfig(rows) {
  const matches = [];
  function visit(entries) {
    for (const row of entries) {
      if (!row || row.disabled) continue;
      if (row.name === webModule) matches.push(row.config ?? {});
      if ((row.group || row.name === 'cordis:group') && Array.isArray(row.config)) visit(row.config);
    }
  }
  if (Array.isArray(rows)) visit(rows);
  return matches.length === 1 ? matches[0] : undefined;
}

export async function readHarnessFetch(ctx) {
  const web = ctx?.get?.('web');
  const presets = ctx?.get?.('agentPresets');
  if (typeof web?.fetch !== 'function' || !presets?.defaultId) return;
  const document = await presets.readDocument(presets.defaultId);
  const cli = createRequire(await realpath(process.argv[1]));
  const base = createRequire(cli.resolve('@deepseek-ai/dsh-base/package.json'));
  const officialTool = await import(pathToFileURL(base.resolve(webModule)).href);
  const yaml = createRequire(base.resolve('@deepseek-ai/dsh-credentials-local'))('yaml');
  const parsed = yaml.parseDocument(document.content);
  if (parsed.errors.length) return;
  const row = findWebToolConfig(parsed.toJS({maxAliasCount:100}));
  if (!row) return;
  // Search belongs to the Client. Pass only fetch settings into the official
  // tool schema so unrelated native search settings cannot block retrieval.
  const toolConfig = officialTool.Config({
    search:false,fetch:row.fetch,fetchTimeoutMs:row.fetchTimeoutMs,fetchMaxOutputChars:row.fetchMaxOutputChars,
  });
  if (toolConfig.fetch) return {officialTool, toolConfig};
}
