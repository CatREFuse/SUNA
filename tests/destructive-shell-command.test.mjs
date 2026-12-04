import test from 'node:test';
import assert from 'node:assert/strict';
import {parse} from 'sh-syntax';
import {inspectShellCommand} from '../plugins/suna-dsh/destructive-shell-command.mjs';
const check=async command=>(await inspectShellCommand(parse,command)).operation;

test('dangerous literal commands are detected across standard shell argument forms',async()=>{
 for(const command of [
  'rm -rf ./folder',
  'set -e; /bin/rm -R -f -- ./folder',
  'true && rm --recursive --force ./folder',
  'if true; then env FOO=bar command rm -rf ./folder; fi',
  'bash -lc "exec /bin/rm -Rf ./folder"',
  'printf input | xargs -0 -n 1 rm -rf',
  'find . -type f -exec /bin/rm -rf {} \\;',
  'find . -type f -delete',
  'git -C path push --force-with-lease origin HEAD',
  'git push -uf origin HEAD',
  'git push origin +HEAD:main',
  'git push origin :main',
  'git reset --hard',
  'git clean -fd',
  'sudo diskutil eraseDisk Example',
  'dd if=image of=/dev/disk2',
 ]) assert.ok(await check(command),command);
 for(const command of [
  'git push -u origin HEAD:refs/heads/main',
  'git commit -m "mention git push --force"',
  'git add . && git commit -m asset',
  'dd if=input of=output',
  'rm -f temporary.txt',
  'echo "rm -rf sandbox"',
  'command -v rm',
  "cat <<'EOF'\nrm -rf x\nEOF\nprintf ok",
 ]) assert.equal(await check(command),undefined,command);
});

test('check the complete syntax tree and deny malformed or ambiguously nested commands',async()=>{
 assert.match(await check('printf ok; echo "unterminated'),/无法完整解析/);
 assert.match(await check('echo "$(rm -rf target)"'),/递归强制删除/);
 assert.match(await check('printf ok; git push origin HEAD'),/无法完整解析/);
 assert.match(await check('bash -lc "git push origin HEAD"'),/无法完整解析/);
 assert.equal(await check('git push'),undefined);
 assert.deepEqual((await inspectShellCommand(parse,'git -C repo push origin HEAD:main')).push,{repo:'repo',remote:'origin',refspec:'HEAD:main'});
});

test('quoted equals-form git paths have split-form syntax semantics without authorizing the path',async()=>{
 for(const command of ['git --git-dir="$GIT_DIR" status --short','git --work-tree="${ROOT}" status --porcelain=v1'])assert.equal(await check(command),undefined,command);
 for(const command of ['git --git-dir=$GIT_DIR status --short','git --git-dir="$(git rev-parse --git-dir)" status --short','git --git-dir="$GIT_DIR" add .','git --git-dir="$GIT_DIR" custom-alias','git --git-dir="$GIT_DIR" -c core.fsmonitor=helper status --short','git --git-dir="$GIT_DIR" status --ignored','git --git-dir="$GIT_DIR/.git" status --short','git --git-dir="$@" status --short','git --git-dir="${paths[@]}" status --short','git --git-dir="$GIT_DIR" "$subcommand"','git --git-dir="$(git push origin HEAD)" status','git --work-tree="$(rm -rf x)" status'])assert.ok(await check(command),command);
 assert.equal(await check('printf "%s" \'git push --force\''),undefined);
 assert.equal(await check('git status -- \'--git-dir="literal"\''),undefined);
 assert.equal(await check('git -C --git-dir="$DIR" status'),undefined);
 assert.ok(await check('git --git-dir="$GIT_DIR" push origin HEAD'));
 assert.ok(await check('git --work-tree="$ROOT" reset --hard'));
});
