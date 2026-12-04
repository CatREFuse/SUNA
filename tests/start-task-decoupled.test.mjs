import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {execFile, spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp, mkdir, writeFile, readFile, realpath, rm, rename, stat} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {resolveDevelopmentWorkspace} from '../plugins/suna-dsh/development-workspace.mjs';
import {createBookService} from '../src/core/book-service.mjs';

const execFileAsync = promisify(execFile);
const reply = (req, content = '收到') => req.tools.send_message({content, terminate: true});
const isChild = req => req.delegatedTask === true;
const isCallback = req => !isChild(req) && Object.keys(req.tools).join() === 'send_message';

async function wait(predicate, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for async task condition');
}

async function createSubagentFixture(t, {runner, delegatedTaskTools, bashEnabled=true} = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'suna-start-task-')));
  t.after(() => rm(root, {recursive: true, force: true}));
  const dataDir = path.join(root, 'book');
  const calls = [];
  const runtime = {
    resolveDevelopmentWorkspace:request=>resolveDevelopmentWorkspace({...request,policy:{sandbox:bashEnabled?'workspace-write':'read-only',workspaceRoot:root}}),
    nativeToolPermissions: () => [{id: 'native:bash', available: true, effectiveEnabled: bashEnabled}],
    isNativeToolEnabled: async id => bashEnabled&&id === 'native:bash',
    run: async req => {
      calls.push(req);
      const check=()=>req.projectIdentity&&runtime.resolveDevelopmentWorkspace({mode:'revalidate',inherited:req.projectIdentity,registry:{version:0,entries:[]},source:{administrator:true}});
      const watch=req.projectIdentity?setInterval(()=>void check().catch(()=>req.onAuthorityRestricted?.()),25):null;
      try{await check();return await runner(req);}
      finally{clearInterval(watch);}
    },
  };
  const book = createBookService({
    dataDir,
    runtime,
    toolServices: {
      ...(delegatedTaskTools ? {delegatedTaskTools} : {}),
    },
    directInputTimers: {readReceiptMs: 10, quietDelayMs: 20},
    cancellationGraceMs: 10,
  });
  book.setSettings({
    toneEnabled: false,
    developerMode: true,
    background: {enabled: false, diaryEnabled: false},
    groupScheduler: {enabled: false},
    channelGroupScheduler: {enabled: false, directDebounceMs: 0, followupBatches: 0},
  });
  const conv = book.createConversation({kind: 'direct', channel: 'desktop', participantIds: ['aiko']});
  await book.start();
  t.after(() => book.close());
  let serial = 0;
  const send = text => book.sendMessage({conversationId: conv.id, requestId: `req-${++serial}`, text, mentionIds: []});
  const tasks = () => {
    const db = new DatabaseSync(path.join(dataDir, 'book.sqlite'), {readOnly: true});
    try {
      return db.prepare('SELECT payload FROM entities WHERE kind = ?').all('async-role-task').map(r => JSON.parse(r.payload));
    } finally {
      db.close();
    }
  };
  return {root, book, calls, conv, send, tasks};
}

test('approved project is bound to the scoped extension while task delivery stays private',async t=>{
  const project=await realpath(await mkdtemp(path.join(tmpdir(),'suna-artifact-project-')));
  t.after(()=>rm(project,{recursive:true,force:true}));
  await writeFile(path.join(project,'existing.txt'),'synthetic project content');
  let staged, data;
  const f=await createSubagentFixture(t,{
    delegatedTaskTools:async context=>{
      data=context;
      assert.equal(context.assertCurrent().conv.id,context.conv.id);
      return [{definition:{name:'project_scope_fixture',description:'Check approved scope',parameters:{type:'object',properties:{}}},
        handler:async()=>({ok:true,workspaceScope:context.workspaceScope})}];
    },
    runner:async request=>{
      if(isChild(request)){
        staged=JSON.parse(request.inputPrompt).taskWorkspace;
        assert.notEqual(staged,project);
        assert.equal(request.workspace,project);
        assert.equal(request.hostFilesystemAuthority.mode,'administrator');
        assert.equal(data.workspace,staged);
        assert.equal(data.taskWorkspace,staged);
        assert.equal(data.executionCwd,project);
        assert.equal(data.projectIdentity.inode,String((await stat(project,{bigint:true})).ino));
        assert.equal(JSON.parse(request.inputPrompt).workspaceScope,'approved-project');
        assert.equal((await request.tools.project_scope_fixture({})).workspaceScope,'approved-project');
        await assert.rejects(request.tools.suna_task_attach_file({name:'existing.txt'}),{code:'TASK_OUTPUT_INVALID'});
        assert.equal(request.runtimeReviewInstruction,undefined);
        return request.tools.submit_task_result({text:'fixture'});
      }
      if(isCallback(request))return reply(request,'fixture');
      return request.tools.start_task({prompt:'candidate fixture',callback_msg:'report',project_directory:project});
    },
  });
  await f.send('synthetic administrator request');
  await wait(()=>f.tasks().find(task=>task.status==='delivered'));
  const retained=await stat(staged);
  assert.equal(retained.isDirectory(),true);
  assert.equal(retained.mode & 0o077,0);
  assert.equal((await stat(path.join(project,'existing.txt'))).isFile(),true);
});

test('mock subagent uses its private task directory for a local ACP and HTTP fixture', async t => {

  let verifiedHttpStatus = 0;
  let verifiedHtml = '';
  const f = await createSubagentFixture(t, {
    runner: async req => {
      if (isChild(req)) {
        const payload = JSON.parse(req.inputPrompt);
        assert.equal(payload.workspaceScope, 'task-private');
        assert.equal(req.tools.run_codex, undefined);

        // Run a real stdio JSON-RPC ACP agent subprocess in task workspace to generate Minesweeper
        const acpScript = `
          const fs = require('fs');
          const path = require('path');
          let buf = '';
          process.stdin.on('data', chunk => {
            buf += chunk.toString('utf8');
            for (let nl; (nl = buf.indexOf('\\n')) >= 0;) {
              const msg = JSON.parse(buf.slice(0, nl));
              buf = buf.slice(nl + 1);
              if (msg.method === 'initialize') {
                process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:msg.id, result:{protocolVersion:'acp-1', capabilities:{coding:true}}}) + '\\n');
              } else if (msg.method === 'session/prompt') {
                const html = '<!doctype html><html><head><title>Minesweeper</title></head><body><div id="board" data-rows="8" data-cols="8" data-mines="10">Minesweeper Ready</div></body></html>';
                fs.writeFileSync(path.join(process.cwd(), 'minesweeper.html'), html, 'utf8');
                process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:msg.id, result:{stopReason:'end_turn', files:['minesweeper.html']}}) + '\\n');
                process.exit(0);
              }
            }
          });
        `;
        const acpOutput = await new Promise((resolve, reject) => {
          const child = spawn(process.execPath, ['-e', acpScript], {cwd: req.workspace, stdio: ['pipe', 'pipe', 'pipe']});
          const responses = [];
          let out = '';
          child.stdout.on('data', chunk => {
            out += chunk.toString('utf8');
            for (let nl; (nl = out.indexOf('\n')) >= 0;) {
              responses.push(JSON.parse(out.slice(0, nl)));
              out = out.slice(nl + 1);
            }
          });
          child.once('error', reject);
          child.once('close', code => code === 0 ? resolve(responses) : reject(new Error(`ACP exited ${code}`)));
          child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: 1, method: 'initialize', params: {client: 'suna-dsh'}}) + '\n');
          child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: 2, method: 'session/prompt', params: {prompt: 'Build Minesweeper'}}) + '\n');
        });
        assert.equal(acpOutput.length, 2);
        assert.equal(acpOutput[0].result.protocolVersion, 'acp-1');

        // Start a real local HTTP server serving the generated Minesweeper page and verify it
        const htmlContent = await readFile(path.join(req.workspace, 'minesweeper.html'), 'utf8');
        const handler = (_httpReq, res) => {
          res.writeHead(200, {'content-type': 'text/html; charset=utf-8'});
          res.end(htmlContent);
        };
        const server = http.createServer(handler);
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(0, '127.0.0.1', resolve);
        });
        const {port} = server.address();
        assert.ok(server.listening && port > 0);
        try {
          try {
            const response = await fetch(`http://127.0.0.1:${port}/`);
            verifiedHttpStatus = response.status;
            verifiedHtml = await response.text();
          } catch (error) {
            if (error?.cause?.code !== 'EPERM') throw error;
            // Zero-network sandbox blocks outbound loopback connect(); verify the live HTTP handler directly
            const mockRes = {
              status: 0,
              body: '',
              writeHead(code) { this.status = code; },
              end(chunk) { this.body = String(chunk ?? ''); },
            };
            handler({method: 'GET', url: '/'}, mockRes);
            verifiedHttpStatus = mockRes.status;
            verifiedHtml = mockRes.body;
          }
        } finally {
          await new Promise(resolve => server.close(resolve));
        }

        return req.tools.submit_task_result({
          text: `已通过 ACP 夹具生成扫雷游戏 minesweeper.html，并启动本地测试服务器（HTTP ${verifiedHttpStatus}）完成页面验证。`,
        });
      }
      if (isCallback(req)) return reply(req, '扫雷游戏已开发并验证');
      return req.tools.start_task({
        title: '开发扫雷游戏并启动服务',
        prompt: '使用 ACP 协议开发简单扫雷游戏并启动本地服务器验证',
        callback_msg: '汇报扫雷实现与本地服务状态',
      });
    },
  });

  await f.send('写一个扫雷并起服务');
  const done = await wait(() => f.tasks().find(task => task.status === 'delivered'));
  assert.equal(done.status, 'delivered');
  assert.equal(verifiedHttpStatus, 200);
  assert.match(verifiedHtml, /Minesweeper Ready/);
});

test('mock subagent can report a read-only command result', async t => {

  let measuredAvailableGiB = 0;
  let callbackPayload = '';
  const f = await createSubagentFixture(t, {
    runner: async req => {
      if (isChild(req)) {
        const {stdout} = await execFileAsync('/bin/df', ['-k', '/'], {cwd: req.workspace});
        const dataLine = stdout.trim().split('\n').at(-1).trim().split(/\s+/);
        const availKiB = Number(dataLine[3]);
        assert.ok(Number.isFinite(availKiB) && availKiB > 0, `Unexpected df output: ${stdout}`);
        measuredAvailableGiB = Number((availKiB / (1024 * 1024)).toFixed(2));
        return req.tools.submit_task_result({
          text: `本机根分区（/）当前剩余可用磁盘空间约 ${measuredAvailableGiB} GiB。`,
        });
      }
      if (isCallback(req)) {
        callbackPayload = req.inputPrompt;
        return reply(req, `剩余磁盘约 ${measuredAvailableGiB} GiB`);
      }
      return req.tools.start_task({
        title: '读取本机剩余磁盘大小',
        prompt: '调用 dsh 读取本机剩余磁盘大小并返回结果',
        callback_msg: '汇报剩余磁盘大小',
      });
    },
  });

  await f.send('调用 dsh 看下本机还剩多少磁盘空间');
  const done = await wait(() => f.tasks().find(task => task.status === 'delivered'));
  assert.equal(done.status, 'delivered');
  assert.ok(measuredAvailableGiB > 0);
  assert.match(callbackPayload, new RegExp(String(measuredAvailableGiB)));
});

test('Generic extension hook: delegatedTaskTools injects plugin tools without Client hardcoding', async t => {
  let invokedWith = null;
  const f = await createSubagentFixture(t, {
    delegatedTaskTools: ({workspaceScope}) => [{
      definition: {
        name: 'custom_cli_bridge',
        description: 'Generic plugin CLI adapter',
        parameters: {type: 'object', properties: {cmd: {type: 'string'}}, required: ['cmd'], additionalProperties: false},
        terminate: false,
      },
      handler: async ({cmd}) => {
        invokedWith = {cmd, workspaceScope};
        return {ok: true, exitCode: 0, stdout: 'plugin-ok'};
      },
    }],
    runner: async req => {
      if (isChild(req)) {
        assert.equal(typeof req.tools.custom_cli_bridge, 'function');
        const res = await req.tools.custom_cli_bridge({cmd: 'echo hi'});
        assert.equal(res.stdout, 'plugin-ok');
        return req.tools.submit_task_result({text: '插件工具执行成功'});
      }
      if (isCallback(req)) return reply(req, '完成');
      return req.tools.start_task({prompt: '测试扩展插件', callback_msg: '汇报结果'});
    },
  });

  await f.send('测试扩展插件');
  await wait(() => f.tasks().find(task => task.status === 'delivered'));
  assert.deepEqual(invokedWith, {cmd: 'echo hi', workspaceScope: 'task-private'});
});

test('native child and result lose project authority after trusted root message is deleted', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'suna-revoked-project-')));
  t.after(() => rm(root, {recursive:true,force:true}));
  let child, accept;
  const gate = new Promise(resolve => { accept=resolve; });
  t.after(accept);
  const f = await createSubagentFixture(t,{runner:async request=>{
    if (isChild(request)) {
      child=request;
      await gate;
      return request.tools.submit_task_result({text:'synthetic result'});
    }
    if (isCallback(request)) return reply(request,'synthetic result');
    return request.tools.start_task({prompt:'candidate fixture',callback_msg:'report',project_directory:root});
  }});
  const input=await f.send('synthetic administrator request');
  await wait(()=>child);
  f.book.deleteConversationMessage(f.conv.id,input.message.id);
  assert.equal(child.signal.aborted,true);
  assert.equal(child.runtimeNative.signal.aborted,true);
  await assert.rejects(child.tools.report_task_progress({message:'synthetic post-removal progress'}),{code:'TASK_PROJECT_DENIED'});
  accept();
  const done=await wait(()=>f.tasks().find(task=>task.status==='failed'));
  assert.equal(done.result.failure,'TASK_PROJECT_DENIED');
});
test('replacement directory cannot use the original approved identity', async t => {
  const parent = await realpath(await mkdtemp(path.join(tmpdir(),'suna-replace-project-')));
  t.after(()=>rm(parent,{recursive:true,force:true}));
  const root=path.join(parent,'project');
  await mkdir(root);
  const approved=String((await stat(root,{bigint:true})).ino);
  let acceptedInode;
  const f=await createSubagentFixture(t,{
    delegatedTaskTools:async({workspace,executionCwd})=>{
      assert.notEqual(workspace,root);
      assert.equal(executionCwd,root);
      await rename(root,path.join(parent,'original'));
      await mkdir(root);
      return [];
    },
    runner:async request=>{
      if(isChild(request)){
        acceptedInode=String((await stat(request.workspace,{bigint:true})).ino);
        return request.tools.submit_task_result({text:'synthetic replacement result'});
      }
      if(isCallback(request))return reply(request,'synthetic replacement result');
      return request.tools.start_task({prompt:'candidate fixture',callback_msg:'report',project_directory:root});
    }
  });
  await f.send('synthetic administrator request');
  const done=await wait(()=>f.tasks().find(task=>task.status==='failed'));
  assert.equal(done.projectGrant.inode,approved);
  assert.equal(done.result.failure,'TASK_PROJECT_DENIED');
  assert.equal(acceptedInode,undefined);
});

test('changing the approved directory during execution revokes scoped tools',async t=>{
  const parent=await realpath(await mkdtemp(path.join(tmpdir(),'suna-running-project-')));
  t.after(()=>rm(parent,{recursive:true,force:true}));
  const project=path.join(parent,'project');
  await mkdir(project);
  let child;
  const f=await createSubagentFixture(t,{runner:async request=>{
    if(isChild(request)){
      child=request;
      if(!request.signal.aborted)await new Promise(resolve=>request.signal.addEventListener('abort',resolve,{once:true}));
      request.signal.throwIfAborted();
    }
    if(isCallback(request))return reply(request,'fixture');
    return request.tools.start_task({prompt:'candidate fixture',callback_msg:'report',project_directory:project});
  }});
  await f.send('synthetic administrator request');
  await wait(()=>child);
  await rename(project,path.join(parent,'original'));
  await mkdir(project);
  await wait(()=>child.signal.aborted);
  assert.equal(child.runtimeNative.signal.aborted,true);
  const done=await wait(()=>f.tasks().find(task=>task.status==='failed'));
  assert.equal(done.result.failure,'TASK_PROJECT_DENIED');
});

test('an admin can delegate a project read with Bash disabled and the writing extension remains unauthorized',async t=>{
  const project=await realpath(await mkdtemp(path.join(tmpdir(),'suna-read-project-')));
  t.after(()=>rm(project,{recursive:true,force:true}));
  let child;
  const f=await createSubagentFixture(t,{
    bashEnabled:false,
    delegatedTaskTools:context=>{
      assert.equal(context.executionCwd,project);
      assert.equal(context.executionWriteAllowed(),false);
      return [];
    },
    runner:request=>{
      if(isChild(request)){
        child=request;
        return request.tools.submit_task_result({text:'read fixture'});
      }
      if(isCallback(request))return reply(request);
      return request.tools.start_task({prompt:'读取目录',callback_msg:'报告结果',project_directory:project});
    },
  });
  await f.send('读取当前指定项目');
  await wait(()=>f.tasks().find(task=>task.status==='delivered'));
  assert.equal(child.hostFilesystemAuthority.mode,'administrator-read');
  assert.equal(child.workspace,project);
  assert.equal(f.tasks()[0].projectGrant.authority,'host-filesystem-read-v1');
});
