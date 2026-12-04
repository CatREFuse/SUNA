import test from 'node:test';
import assert from 'node:assert/strict';
import {isCodingCliCommand} from '../plugins/suna-dsh/coding-cli-command.mjs';

test('matches coding CLI invocations including login shells and absolute paths', () => {
  for (const command of [
    'codex exec "make a test"', 'claude -p task', 'gemini -p task',
    'agy acp --stdio', 'dsh --profile headless "test"', 'opencode run "test"',
    "'/Applications/ChatGPT.app/Contents/Resources/codex' exec -",
    'cd "/a b" && /usr/bin/env MODEL=test exec codex exec "test"',
    '/bin/zsh -lic \'command -v codex && codex --version\'',
    '/bin/bash -l -c \'exec "/Applications/An App.app/codex" exec task\'',
    "bash --noprofile --norc -c 'codex exec test'", "zsh --no-rcs -c 'claude -p test'",
    "cd repo 2>/dev/null && codex exec task", "2>/dev/null codex exec task",
    "mkdir -p .cli-home; command -v codex && env -i PATH=/bin HOME=/tmp codex exec task",
    "env -u MODEL --chdir=/tmp command -p gemini -p task",
    'cd repo\ncodex exec task | tee output', 'codex exec - <<EOF\nhello\nEOF',
  ]) assert.equal(isCodingCliCommand(command), true, command);
});

test('ordinary commands and text that mentions a CLI keep the default deadline', () => {
  for (const command of [
    'sleep 20', 'command -v codex', 'which claude', 'echo "; codex exec"',
    'printf "%s" "gemini"', 'codex-other exec', '/tmp/claude.log',
    "# codex exec\nprintf hello", 'cat <<EOF\ncodex exec\nEOF',
    '/bin/bash -lc \'echo "codex exec"\'', 'printf "ok" > codex',
  ]) assert.equal(isCodingCliCommand(command), false, command);
});
