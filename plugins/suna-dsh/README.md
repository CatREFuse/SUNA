# 沙之书 DSH Core 插件

此包是可独立安装的 DeepSeek Harness Cordis bundle。它复用官方 Agent 循环、工具校验、系统提示词、会话持久化与取消机制，不包含模型模拟器。

## 安装到已有 DSH

在 DSH 官方插件管理界面选择本包的 `.tgz`，或解压本 ZIP 后执行：

```sh
dsh plugin --profile web add /absolute/path/to/suna-dsh-bridge
```

需要 DSH `>=0.2.1-rc.2 <0.3.0`。桌面版请使用该桌面安装自带的 `dsh` 命令和 `--profile desktop`。安装后重新启动对应 DSH profile；在沙之书“运行环境 → 连接已有 DSH”选择 `$DSH_HOME/suna-bridge/connection.json`。

当前源码桥接版本为 `0.4.4`，包含模型请求恢复和历史读图处理。保留逐次调用用量遥测、TTUF inbox、模型能力查询、普通输入持久接纳回执、原生工具授权与历史会话读取修复。新版沙之书要求桥接至少为 `0.2.0`，以支持 r601 工具 Schema 和同批 terminate 回执；旧 `0.1.0` 需重新安装本包并重启外部 DSH。客户端会保留连接路径和模型路由，升级后可以重新连接；连接本身不更改外部 DSH 配置，断开也不接管或关闭其进程。

已归档会话图片使用稳定的 `suna-media://<sha256>.<ext>` 引用，后续轮次可继续读取同一份归档；`query_channel` 的图片条目也会返回该引用。会话图片像素只在最终模型请求中临时注入。附件图片与屏幕截图分别管理；接收会话附件不授予截图权限。像素不进入 DSH Session、事件或工具回执，辅助与压缩请求不携带图片；撤权、插队、取消与结束清理临时图像。旧版随机图片链接无可查归档标识时，可从历史消息获取新引用。未归档、校验失败或模型不支持读图时返回明确错误。当前上限为 16 张、单张 8 MiB、合计 24 MiB、最长边 4096 像素，附件与截图共用整体预算。

遥测只提供公开事件中实际观测到的数值与调用身份，不记录模型请求正文或凭据。未返回的用量保持未知，无法观测的 SDK 内部重试不伪造明细。Runtime 首 Token 延迟从 DSH 模型流边界计时，不能与 Client HTTP dispatch 延迟混用。Client 保存独立用量账本及请求时价格快照，已有历史不反推补造；费用为 API 参考估算，不代表授权订阅实际扣款。

原生工具默认全部关闭，在运行时管理中逐项配置。当前支持 `todo_write`、`get_goal`、`create_goal`、`update_goal`，以及 macOS 隔离工作目录内的 `read`、`write`、`edit`、`read_image`、`bash`。目录中的其他工具会标明不可执行原因；目录列出工具不代表已经开放执行。每次执行由 Client 按真实角色、会话和触发者授权，执行期间续租，完成后再次校验；撤权后丢弃结果。文件与前台 Bash 使用系统沙箱，禁止网络及其他角色目录访问；不开放任意解释器、后台任务或 PTY。

插件只监听 `127.0.0.1` 的随机端口；连接文件权限为 `0600`，包含本机配对凭据，请勿分享。无需修改 DSH core 源码。沙之书断开外部连接时不会关闭由用户启动的 DSH。

## 执行边界

每个 `characterId + conversationId` 使用独立持久化 Session。角色提示词完整注入到该 Agent scope，继承的电脑操作工具被限制，仅注册本轮沙之书提供的工具。`send_message` 回调负责真实投递；普通 assistant 文本是内部输出，不自动向聊天发言。`no_reply` 明确结束本轮。Worker 由 Client 在服务端直接请求模型，不经过 DSH Agent；本插件仅承载角色对话。

r601 的 `terminate` 绑定实际工具回执：同一响应的所有工具均完成且都要求终止，才通过 DSH 的成功结果标记结束本轮。任一回执要求继续或失败时仍进入下一模型步骤；不会取消同批其他工具、清队列或关闭 Session。自定义参数 schema 可覆盖内置定义，旧 `text/score` 与新版 `content/impression_score` 均兼容；评分按原值透传。

插件与沙之书客户端使用版本化本地 HTTP 协议：`GET /health`、`GET /gui`、`POST /runs`、`GET /runs/:id`、`POST /runs/:id/tools`、`POST /runs/:id/tools/claim`、`POST /inputs`、`GET /model-info`、`POST /runs/:id/cancel`。所有端点必须附 `Authorization: Bearer <connection token>`；不得把 token、连接文件或 GUI 授权 URL 写入日志。

## 验证范围

已在 macOS arm64 的官方 DSH `0.2.1-rc.2` 上通过独立 profile 的官方插件管理器安装、GUI 鉴权、core 执行、工具回调、重启恢复与取消测试。测试模型端点为测试专用协议 fixture，不能据此宣称任何真实模型账号已连通。Windows 需要对应平台的官方 DSH 发行及独立验证。

TTUF 使用官方 Agent.steer（next-step）与 Agent.followup（next-turn），持久 source 固定为 suna-ttuf。插队将活动 Run 降为非主人权限，每次工具 RPC 执行前重新 claim 权限；接纳不等于消费，分别提供 ttm-accepted / ttm-admitted / ttm-unconsumed 事件。内置 OpenAI-completions 可通过专用 Client relay 发送仅 Run 有效的图片；外部安装默认无该 transport，图片捕获前明确 unsupported。此 0.3.0 源码功能已用官方 DSH 与本机协议 fixture 验证，不代表旧 0.2.0 发布包已更新。

## 0.3.4 输入接纳

普通输入以独立消息 ID 调用 followup，仅在匹配的持久 `user/message` 事件发生后发出 `input-admitted`，包含 contextId、sessionId、messageId 和 inputDigest。Client 据此推进状态与工作记忆基线；回复失败或取消不撤销已接纳输入。旧桥接无此回执时不推进基线，请更新桥接后使用新的提示词装配。

## 0.3.5 OpenAI 授权临时图片

内置 Client OpenAI 授权保持原生 Responses 协议。图片由 Client 的本机鉴权 relay 在最终请求阶段注入，只供当前 Run 的 conversation 调用使用；不写入 DSH 会话。任务结束、权限撤回及 TTUF 插队会清除临时图片。外部 DSH 未配置此通道时仍明确返回不支持，不会尝试采集。

## 0.3.6 角色工作区

内置 DSH 将各角色现有工作目录注册为“角色名-workbench”，为新执行挂载独立 Session；打开 GUI 前回填本插件管理的历史 Session。角色改名更新显示名称，既有工作文件及会话头部 cwd 保留。外部 DSH 连接不执行该自动登记。

`send_message` 支持可选布尔参数 `terminate`：进度消息传 `false` 并继续执行，最终回复传 `true` 结束本轮；省略时保留工具配置默认值。消息幂等标识仅控制重复投递，每次调用的终止选择不会写入业务投递回执。

受限 Bash 可运行无参 `suna_system_metrics` 获取机型及 CPU、内存、工作区所在卷的只读状态；不支持的提权模式会立即明确拒绝，不进入不可完成的审批等待。

### 模型请求恢复（model-recovery-v1）

SUNA 通过公开 `agent/request-error` 的 Agent 作用域 prepend 监听器恢复当前模型 step，最多重试 2 次，分别等待 1 秒、3 秒。同一步最多 3 次模型请求，不重新提交用户输入，不重复执行已提交工具；失败流中尚未提交的工具调用不执行。该监听器接管普通模型失败，不再叠加 DSH 默认重试。上下文压缩和图片卸载继续委托官方插件，调用独立如实计费。Client Worker 不经过本机制。

鉴权、余额不足和明确的模型配置错误直接失败。部分 PiAi 版本丢失 HTTP status，余额分类仅兼容官方 QUOTA/ACCOUNT_QUOTA 机器码和已验证的开头 HTTP 402 格式，不向 Client 传递原始失败正文。取消后的用户 signal 不恢复；官方 PiAi 每次 stream 创建独立 consumer controller 并继承原 signal，SUNA 不改写冻结请求或任何 DSH 源码。

正常结束且完全没有发送回执、没有合法 no_reply 时，只追加一次模型 step（该 step 可按上述规则重试）。补生成阶段移除其他 Client 工具，并撤销所有原生执行授权，执行端再次拒绝其他工具。已有进度发送不补生成；未知投递状态不补生成或重复发送。工具异常使用固定失败回执交给模型，不透异常正文。最终错误通过结构化 errorCode/recovery/modelCalls 传给 Client，是否发送固定错误通知由 Client 原 send_message/outbox 链路判定。

此能力由 health.capabilities 中 `model-recovery-v1` 声明。旧外部桥不声明时允许真实降级，但不声称已执行重试或伪造次数。rc2/rc5 的隔离 HTTP 模型测试证明 SDK/插件行为，不代表真实模型或 QQ 在线验收。

### 模型请求与历史图片

Client 按会话配置选择可选历史，完整保留本轮必需输入。模型服务商决定实际可用窗口。SUNA 转发上游错误码和请求状态，敏感输入不进入错误正文。

桥接能力 `current-step-images-v1` 将原生 `read_image` 返回的图片提供给紧接的一步模型调用。同一步的重试继续携带该图，后续步骤保留工具调用、回执与原文件路径。角色需要再次看图时可重新读取。会话图片的临时像素在成功转发给主模型后清理，再次读取会重新检查权限。原始 Session 记录保留。

### 主私聊运行中补充（0.5.0）

受保护的 Host `/user-inputs` 入口与 TTUF `/inputs` 分开。Host 必须提供 contextId、精确 expectedRunId、稳定 deliveryId 和文本；Bridge 只在该运行已接纳初始用户输入、仍接受输入时调用官方 `Agent.steer`（next-step）。消息固定为 `source.kind=user`，不读取请求方自报的 owner/source；保留已有权限限制，既不降权也不重新授予被撤销的权限。重复 deliveryId 和内容只入队一次，冲突拒绝。

`user-input-accepted` 是队列接纳，`user-input-admitted` 仅由真实 Session user/message 产生；结束未消费时发出 `user-input-unconsumed`。客户端区分上述状态及未知回执，未知不自动重发。Host 将真实主用户身份、同会话引用和 `[主用户]` 上下文绑定后才调用；群聊和 Channel 不通过该入口。

当前 Client 只对文字与引用执行活动 run 的 steer。空闲时附件仍按普通 run 准备，活动 run 插入附件在保存前拒绝；已在空闲保存的附件若遭遇启动竞态，保留完整消息等待下一普通 run，不只插入文字。官方 rc.2/rc.5 的本机固定模型协议验证与真实账号/付费模型验收是独立边界。

## Runtime 与 Client 权限边界（V2）

支持官方权限预设和 Auto 审核的 Bridge 提供 `runtime-native-permissions-v2`。
新 Client 从实际 DSH 权限目录读取选项、默认值与 revision，保存角色选择并通过
`runtimePermission` 透传；sandbox、approval 和 Auto 的决定均由 DSH 执行。
原生调用不再查询 Client 工具授权表，不申请 Client 逐次授权，也不将旧 bash/web
授权映射为原生批准。工具目录及显式装载选择仍决定能力是否可用，不会自动开启全部工具。

`SUNA_RUNTIME_NATIVE_V2` 的 `allow` 仅列实际可用且已选中的原生工具；Client 工具重名项
从原生装载列表剔除。运行取消、连接代次、角色范围、TTUF/A2A 限制和执行后复核仍然有效。
原生执行保留每秒一次的运行存活心跳，Bridge 在 10 秒未收到心跳后撤销执行信号；
该心跳没有工具名称、参数或批准决定，不能恢复已经失效的运行。

Client 自己执行的工具仍由 Client 的角色、账号、会话策略和可信身份校验控制；
Runtime 的完全访问不会放行被 Client 拒绝的能力。静态预览使用自己的
`preview_workspace` 策略，不再借用原生 Bash 许可。人物画像保留当前发言人绑定和
输入来源校验，发送/结束等协议控制及本地角色 MCP/A2A 能力保留各自已有的 Client 边界。

旧 `native:*` / `bash` / `websearch` / `webfetch` / `cron` 权限记录原样保留，不自动转成完全访问；有此类历史记录的角色
须在既有“运行权限”行明确确认后才装载 V2 原生能力。读取不写入；保存验证实际目录
revision 和角色版本（CAS）。断线或冲突不会确认迁移。旧显式预设和 DSH 会话隐式默认
保持原义。新建 Client 记录标记 `permissionBoundaryVersion:2`，避免之后的 Client 修改再次触发历史 Runtime 迁移；旧记录不补写标记。Client 编辑旧策略时，在同一 SQLite 事务持久锁存独立的角色迁移义务；删除最后旧覆盖或恢复继承不能解除，重启后仍须明确保存 Runtime 权限。该标记本身不会创建预设或授予原生权限。官方工作区权限可能包含系统临时目录，以实际 DSH 沙箱为准。

新 Client 不向缺少 V2 的 Bridge 回退为旧 Client 审批。V1 处理器仅服务旧 Client；
新旧 Bridge/Client 必须按能力协商配套集成。此候选源码版本不表示已部署或真实账号验收。

普通角色回合的 `send_message` 可以用 `conversationId` 指定单个会话，或用 `channel` 数组指定一个或多个会话。会话 ID 取自 `query_listg`，两个字段互斥，均省略时发送到当前会话。指定当前会话的 `conversationId` 通常沿用普通发送回执。同轮已有完全匹配的单目标显式记录时复用原回执。若有显式投递待确认，须用原 `channel` 数组和原参数核对。显式数组必须非空且 ID 唯一，只向列出的会话投递。全部目标通过角色可见性、账号绑定、连接及媒体检查后分别进入 outbox。跨会话项目不携带来源引用或提及，图片沿用角色工作区归档流程，不能传入来源会话临时副本或会话范围的附件。后台任务、主动搭话、定时回合和角色间 A2A 等来源绑定流程沿用各自的回复目标。

显式发送的 `deliveries` 包含每个会话的 `channel`、`task_id`、`status`、`published_message_ids` 和适用的 `error_code`。同一轮相同目标集合和消息内容返回原发送记录。若某个目标失败或状态不明，检查各会话回执。状态不明时，只能按相同目标、内容和参数查询原批次。所有待确认项目核实后，才可发送新消息。显式目标的进度回执也等待各目标投递结果，传 `terminate:false` 可在收到回执后继续处理。已确认发送不代表对方已读。

## 显式维护遗留 Auto 恢复

仅在官方错误精确为 `permission: cannot restore preset "auto" without its active integration` 时，由本机管理员明确指定一个已绑定的 QQ 群会话。普通聊天、健康检查和 probe 不执行迁移，也不全局启用 Auto。

入口随本插件打包：`tools/legacy-auto.mjs`，使用受支持运行时的 Node 24+ 执行。先运行 `--action inspect`，提供 `--book`（Book 目录）、`--home`（该 DSH_HOME）、`--runtime`（所选官方运行时目录）、`--context` 和 `--session`。输出仅含绑定、权限与 revision，不含历史正文、凭据或模型输出。

确认目标和当前证据后，使用相同参数运行 `--action migrate --revision <inspect 返回的 revision> --to workspace-write/ask`。只支持原始 `auto + danger-full-access/ask` 收紧为官方 `workspace-write/ask`，或保持已有 `workspace-write/ask` 仅纠正失效的 Auto 身份。不会将旧只读状态放宽成可写状态。

迁移前和官方 writer 锁内均核对当前绑定及官方 `/health`、`/permission-presets`：同一 DSH_HOME、PID 与运行时版本、已加载此恢复能力、Auto 确实未注册、目标预设确为 `workspace-write/ask`。缺少当前宿主证明、共享 session、旧失败与新 context 归属不明、管理员恢复 journal 尚在、非完整原生 v4 Zstandard 日志或 revision 改变时均拒绝写入。有效 Auto 与私聊、普通会话不进入此维护范围。

维护使用官方 persistence 的 `open/read/append/flush/close` 和内核单 writer 锁。只追加维护标识和必要的权限事实，不删除、覆盖或重排历史；标识先于权限变更，失败中间态不会启用更宽权限。中断后先重新 inspect，同 revision 的重试不会重复提交；后续出现不相关新事件时保留它们并报告冲突。

显式维护标识只绑定该 context/session。后续旧请求即使仍携带 `executionPreset=full`，也保留 `workspace-write/ask` 上界，不执行自动管理员 lease。管理员进一步通过官方方式收紧成 `read-only/ask` 可继续工作；其他冲突组合准确报错，由受支持的明确管理流程处理，不自动恢复 Auto 或原来的 full 权限。

回退维护入口不反向改写 session。已经执行维护的部署必须保留本插件的恢复范围读取及 lease 保护；不要覆盖原日志、反向追加 Auto，或加载会忽略该范围的旧桥接代码后继续自动执行。
