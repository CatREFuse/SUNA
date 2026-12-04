# TTUF Runtime 合约

桥接源码版本：0.3.0；旧 0.2.0 交付压缩包保持原样。

## 运行时入口

```js
await runtime.deliverTTM({
  contextId, mode: 'steer', content, deliveryId,
  source: {pluginId, taskId}, signal,
});
// {accepted:true,runId,deliveryId,appliedMode:'steer',queued:false,
//  authorityRestricted:true}
```

`contextId` 必须来自 Core 当前角色+会话绑定。内容限制为 1–65536 UTF-8 字节。运行时未连接或没有该活动 Run 时返回 `{accepted:false,reason:'idle',appliedMode:null,queued:false}`；Agent 正在收尾时返回 `reason:'settling'`。Core 据此按 FIFO 创建新 TTM Run。普通 `queue` 主路径直接由 Core FIFO 创建新 Run，以重新判定权限。

桥接的受鉴权 `POST /inputs` 同时支持 `steer` 与 `queue`，分别调用真实 `agent.steer(message)` 和 `agent.followup(message)`。steer 插到下一 step，queue 作为后续 turn 的普通输入。没有取消重开、伪造可见聊天或改变 system prompt。每个活动 Run 最多 200 条输入，以 pluginId + deliveryId 散列作为消息 ID；同 ID 并发重试只接纳一次，冲突内容返回 409。

新 TTM Run 通过 `runtime.run({inputSource:{kind:'suna-ttuf',pluginId,deliveryId?,taskId?},...})` 标明来源。DSH 模型消息 role 仍为 user，持久 source 为 `suna-ttuf`，含插件/投递标识，没有主人身份。旧桥接缺少 `ttm` capability 时明确返回 `TTM_RUNTIME_UNAVAILABLE`，不静默丢弃来源。

## 权限与回执

接纳插件输入前，bridge 将该 Run 标记为受限，并经私有 relay 控制通道清空截图像素、取消待完成的 capture；不会取消正在运行的 Agent。后续每个工具在执行前调用 `/runs/:id/tools/claim` 取得当前权限状态；Client 同时提供实时 `execution.authorityRestricted` getter，防止此前排出的工具事件沿用旧权限。Core 据此撤销本 Run 的主人能力。`execution.captureImage()` 自身也拒绝受限执行。后续真正的主人 Run 重新计算权限。

`accepted` 只代表已经送入 inbox，不代表模型已消费或任务已完成。`ttm-admitted` 表示 DSH 已持久接纳对应 `user/message`；`ttm-unconsumed` 表示 Run 结束时该输入仍未接纳。取消或错误可能产生后者，不能自动重放不确定投递。`signal` 在接纳请求前检查；提交后的取消不撤回已经入 inbox 的消息，也不以插件停止为由取消原主人 Run。

官方 `concludeTurn()` 不跳过已经提交的 steering。终止工具回执后，同 turn 的 steer 仍进入下一 step；queue 则在下一 turn 处理。Run 对外完成状态等待 Agent dispose 与临时图像清理完成，避免收尾期间复用 Context。

## 验证

`runtime/dsh/bin/node scripts/dsh-ttm-smoke.mjs` 使用独立临时 profile 和本机模型协议夹具，执行真实官方 DSH rc2。报告：[dsh-ttm-smoke.json](../artifacts/dsh-ttm-smoke.json)。8 项覆盖 idle 不启动、并发去重、每次工具降权、旧事件重新核权、取消未消费、初始来源、下一主人 Run 和持久 turn 边界。Session 审计解压所有 Zstandard frames，不只读取文件头。

正式 Core 组合验证见 [临时图片报告](../artifacts/dsh-ephemeral-product-smoke.json)：带图 Owner Run 收到 `book.sendPluginTTM` steer 后，同 Agent 后续请求无图，随后 screenshot 被拒绝，最终仍通过真实 send_message/outbox 完成。

上述均为源码协议证据，未访问真实模型账户、未捕获桌面，也不是新发布包验收。官方依据为随包 `dsh-agent/lib/types/runtime-types.d.ts` 的 followup/steer/whenIdle/concludesTurn 契约及 `dsh-agent-loop` 实际 inbox 实现。
