# 对话列表与异步发送数据合同

适用当前源码。主会话的业务字段保持 `id/title/kind/participantIds/channel/channelTarget/scheduler/version`。应用单聊、应用群聊、Channel 单聊与 Channel 群聊各自保留独立 id / Context / 历史；同一角色的人格、状态和记忆跨会话共享。

## 安全展示投影

`GET /api/snapshot` 的每个 conversation 增加：

```ts
display: {
  participantNames: string[]
  preview: string                 // 最近一条实际消息，最多160字符
  lastMessageAt: string | null    // 最近实际消息时间；无消息为null
  channel?: {                    // 应用会话不提供此字段
    platform?: string
    accountId?: string
    accountLabel?: string
    selfId?: string
    peerId?: string               // 只在平台私聊提供
    peerName?: string
    groupId?: string              // 只在平台群聊提供
    groupName?: string
  }
}
```

participantNames 从当前角色资料读取，改名后反映真实新名字。peerName / groupName 只来自实际入站元信息，缺失时不编造；后续有真实名称可更新展示资料，不覆盖用户自定会话标题。accountId / selfId 来自原渠道账户与平台身份，accountLabel 依真实登录昵称、selfId、账号 ID 回退，不表示已连接。

Core 只存储允许的 peerName / groupName。HTTP 层由 Channel router 读取原账号的公开身份补齐账户展示；不复制 config、密钥、登录会话或授权 URL。已知配置密钥字面量及常见凭据格式会从这些元信息中遮盖。账号已删除时保留历史路由 ID，不冒充存在可发送账户。

Channel 私聊发送严格绑定创建它的账号和角色。账号改绑角色后为新角色创建独立私聊，原单聊与历史保留；不回退到同角色的另一平台账号。平台群可由多个角色账号接收，按真实平台群归一到一个群会话；这种归一不跨应用会话。

应用单聊调用 `POST /api/conversations/:id/participants` 添加其他角色时，返回全新的 group 对象及其 `id`，原单聊不变且历史不搬移。已有群添加角色返回原群 id。Channel 私聊不能通过此操作伪造成平台群。

## 请求完成与切换会话

`POST /api/conversations/:id/messages` 返回 `{conversationId,requestId?,message,runs}`，conversationId / requestId 来自被冻结的原始请求。相同 requestId 的重试返回 duplicate=true 与原始消息、已有 run 状态，不新增模型回合。发送、工具、后台任务与 outbox 都沿原会话执行，不读取当前 UI 选择。

消息任务查询和 snapshot.messageTasks 以 `conversation_id / character_id / task_id / run_id` 标明归属。`accepted` 只表示持久受理；`completed` 表示 outbox 已发布内部消息并取得适配器回执，不表示平台已读。外部适配器只返回 accepted 时，消息继续保持 accepted。

主 run 收尾等待在途发送，再读取持久 outbox 终态；即使 outbox 很快失败、已移出内存映射，主运行也会失败。conversation 的 `lastError / lastRunStatus / lastRunAt` 记录该会话最终状态，成功运行会清除此前错误；其他会话完成不会改写它。同一群聊按角色保存最近终态，B 角色成功不会清除 A 角色尚未解决的失败；A 自己后续成功才清除对应错误。

UI 应按 conversationId 保存 sending / error / failedText / drafts。A 请求返回时当前选中 B，不能把 A 错误放入 B、改写 B 草稿或抢 B 输入焦点；失败恢复不能覆盖发送后新增的文本。列表可按 display.lastMessageAt、旧 lastMessageAt、createdAt 回退排序。

## 证据

[Core 定向回归](../artifacts/core-r601-audit-test.log)覆盖四类会话独立历史与共享记忆、并行请求归属、持久发送失败、真实图片字节和迁移保护。[HTTP 定向回归](../artifacts/core-http-final.log)覆盖实际入站名称 / 账户投影、已知密钥遮盖与角色改名。它们使用隔离数据和受控 runtime / Channel，不代表真实账号在线。
