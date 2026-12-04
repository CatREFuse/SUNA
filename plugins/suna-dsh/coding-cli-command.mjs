// Identify literal command invocations only. Shell expansion and alias resolution
// belong to the shell; a program name appearing in prose is not an invocation.
const codingPrograms = new Set(['codex', 'claude', 'gemini', 'agy', 'dsh', 'opencode']);
const wrappers = new Set(['command', 'exec', 'env']);
const shellFlags = new Set(['--noprofile', '--norc', '--login', '--no-rcs', '--no-globalrcs']);
const assignment = /^[a-zA-Z_][a-zA-Z_0-9]*=/;
const token = /[ \t\r]+|\\\n|#[^\n]*|[0-9]*<<|[0-9]*(?:>>|>&|<&|>|<)|&>>?|&&|\|\||\||;|\n|[&()`]|(?:[^\s'"\\\n;&|<>()`]+|'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S])+/gy;

function literal(word) {
  return word.replace(/'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"|\\([\s\S])/g,
    (_, single, double, escaped) => single ?? (double === undefined ? escaped : double.replace(/\\(["\\$`\n])/g, '$1')));
}

function invokesCodingProgram(words, depth) {
  let index = 0;
  while (index < words.length) {
    const word = words[index++];
    if (assignment.test(word)) continue;
    const program = word.split('/').at(-1);
    if (codingPrograms.has(program)) return true;
    if (wrappers.has(program)) {
      if (program === 'env') {
        while (index < words.length) {
          const flag = words[index];
          if (['-i', '--ignore-environment'].includes(flag)) index++;
          else if (['-u', '--unset', '-C', '--chdir'].includes(flag)) index += 2;
          else if (/^--(?:unset|chdir)=/.test(flag)) index++;
          else break;
        }
      } else if (program === 'command' && words[index] === '-p') {
        index++;
      }
      if (words[index] === '--') index++;
      continue;
    }
    if (program === 'bash' || program === 'zsh' || program === 'sh') {
      while (index < words.length) {
        if (shellFlags.has(words[index])) { index++; continue; }
        if (!/^-[a-zA-Z]+$/.test(words[index])) break;
        if (words[index++].includes('c')) {
          return depth < 4 && isCodingCliCommand(words[index] ?? '', depth + 1);
        }
      }
    }
    break;
  }
  return false;
}

export function isCodingCliCommand(command, depth = 0) {
  // A fresh cursor is required for recursive bash/zsh -c strings.
  const scanner = new RegExp(token);
  let words = [];
  let redirectTarget = false;
  while (scanner.lastIndex < command.length) {
    const match = scanner.exec(command);
    if (!match) return false;
    const item = match[0];
    if (/^[ \t\r#]/.test(item) || item === '\\\n') continue;
    if (/^[0-9]*<</.test(item) || /^[()`]/.test(item)) {
      // Never interpret a here-doc body or command substitution as commands.
      return invokesCodingProgram(words, depth);
    } else if (/^[0-9]*[<>]|^&>/.test(item)) {
      redirectTarget = true;
    } else if (/^[;&|\n]/.test(item)) {
      if (invokesCodingProgram(words, depth)) return true;
      words = [];
      redirectTarget = false;
    } else if (redirectTarget) {
      redirectTarget = false;
    } else {
      words.push(literal(item));
    }
  }
  return invokesCodingProgram(words, depth);
}
