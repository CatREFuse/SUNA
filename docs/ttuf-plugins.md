# TTUF 插件

配置 schema、自定义 HTML 界面与通用 ZIP 打包见 [插件 UI 开发](plugin-ui.md)。

TTUF 是客户端运行的 Node.js 模块。插件导出 `activate(context)`，由代码决定发送时机。客户端没有预设手动、定时或事件触发器；插件可自行使用定时器、事件订阅和条件判断。停止时 `context.signal` 取消，返回的函数或 `dispose()` 负责清理，超时仍未退出的进程会被结束。

每个插件单独运行，导入 ZIP 只校验、保存，不执行代码。插件页配置后启动，启动意图保存在本机，重开应用会恢复；停止会取消恢复。修改配置或替换插件前先停止。进程隔离用于管理退出和故障，**不构成文件或网络安全沙箱**，只安装可信的 Node 插件。

```js
export function activate({config,signal,sendTTM,sendChannel}) {
  const timer=setInterval(async()=>{
    if(signal.aborted)return;
    const deliveryId=crypto.randomUUID(); // 同一逻辑消息重试时应复用原 ID
    await sendTTM({characterId:config.characterId,
      conversationId:config.conversationId,
      content:'由插件生成的内容',mode:'queue',deliveryId});
  },60000);
  return ()=>clearInterval(timer);
}
```

- `sendTTM({characterId,conversationId,content,mode,deliveryId})`：`steer` 使用 DSH 官方 Agent steer，在当前工具步骤边界接纳，不取消重启 Agent；目标没有活动执行轮时转为 `queue`。`queue` 进入同角色、同会话的 FIFO 独立执行轮。回执返回 `requestedMode` 与 `appliedMode`。旧 DSH 桥接不支持时明确报错。
- `sendChannel({characterId,conversationId,content,deliveryId})`：目标必须是角色参与且账号仍精确绑定的渠道会话，复用已连接渠道；不调用模型、语气 Worker 或群聊调度。回执区分任务完成、失败与消息“平台已受理”，并保留真实平台消息标识。
- `deliveryId` 在同插件内唯一，重复调用返回原回执；同 ID 改目标、内容或发送路径会报冲突。无法确定是否接纳的消息返回 `unknown`，不会自动重复投递。
- 插件消息具有系统任务来源，不伪装成人类主人。活动主人执行轮接纳 steer 后，余下工具降权并清理截图；TTUF 不能继承截图授权。
- 停止阻止新调用并取消在途直接发送；已经接受的 Runtime 队列和已经发给平台的消息不会被撤回。插件不应把进程停止视为撤回已发送消息。

ZIP 清单参考 `plugins/ttuf-example/manifest.json`，`files` 必须含文件 SHA-256；打包脚本 `scripts/package-ttuf.mjs` 会计算。能力仅有 `runtime.ttm` 和 `channel.send`，发送时由宿主验证。`configSchema` 支持文本、密钥、数值、开关、选项、角色与会话；密钥不在状态接口回填，留空修改时由界面省略并保留原值。

随包示例选择在 `activate` 时发送一条消息，这是示例自身的逻辑。修改消息标识后重新启动可发送另一条消息；沿用标识不会重复发送。插件程序输出不原样写入诊断日志，以免输出配置中的密钥。
