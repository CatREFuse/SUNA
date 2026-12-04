# 所有 LLM Worker 使用 Client 请求

所有 LLM worker 在服务端使用通用 `workerClient.request`，独立 Client API 配置或 Client OpenAI 授权、来源选择及共享授权锁沿用 Tone 的实现。每个 LLM 阶段一次推理请求，无工具循环、会话延续或自动重试，不调用 DSH runtime。普通 Agent 继续使用 DSH 和 send_message。DSH runWorker 入口对所有 Worker 明确拒绝，防止意外回退。

| Worker | Client 输出与业务校验 |
| --- | --- |
| emotion_update | JSON description / PAD p、a、d，范围 -1 到 1 |
| env_update | JSON description、terminate；状态提交不包含 terminate |
| work_memory_convolution | 文本；冻结批次与并发新增记忆保留规则不变 |
| memory_dream | JSON 记忆与关联；证据必须引用原批次消息和真实引文 |
| persona_dream | JSON 人格或 null；沿用可变人格合并和隔离写入规则 |
| dream | 文本；原多阶段梦境编排和关联记忆检索保留 |
| diary | JSON emotion / reasoning / diary；持久化提交规则不变 |
| associate_memory | 文本检索词；之后执行原有真实记忆检索 |
| tone | 文本 XML；气泡拓扑验证，失败原文回退，取消不回退 |
| speech | Client 生成文本；实际 TTS 继续使用原有独立端口，不伪造音频 |

多阶段工作流可有多个不同的 LLM 阶段，每个阶段只发一次请求。ready 阶段持久化和幂等提交不变，重启恢复不重复请求已保存的 ready 结果。非 Tone 失败如实报告，不写入未验证结果。工作流的写入权限、版本冲突、取消、冻结上下文和来源归属保留。

## 格式与验证

支持 text、json_object、json_schema 及裸 JSON Schema。原生协议注入相应结构输出配置，补充纯 JSON 输出契约，不使用 submit_worker_result 提示词或工具。非根对象的 schema 通过纯 JSON result 信封传输后还原业务 null、数组等结果，不改变业务格式。

Client 解析并校验 JSON；核心在提交前对注入传输结果再次校验 schema，随后执行 PAD、证据、状态等业务检查。支持已发布 worker 使用的 schema 关键词与常见对象、数组、字符串、数值约束；不支持的关键词明确报错，不忽略校验。开发者所有 Worker 测试也使用 Client，保留隔离写入且遵守全局及角色级 published enabled 开关。非 Tone 后台公开 API 保持原异步入队与已发布模型配置。

## 验证

- 全量 578/578 测试通过，无 skip；`npm run build` 通过（原有大 chunk 提示）。日志 `/tmp/all-workers-client-tests.log`、`/tmp/all-workers-client-build.log`。
- 所有 10 类 Worker 单阶段路由、多阶段梦境、JSON/schema/PAD/证据、取消、缺 Client 禁止 runtime 回退、developer 隔离与禁用门控均覆盖；runtime 停止/缺失时依然可执行注入 Client，runtime.runWorker 不能启动 DSH。
- 原生 SDK Chat Completions / OAuth Responses 本地 fetch fixture 验证一次推理、结构输出协议、nullable / array 还原、无工具及会话延续、无自动重试。Client 源选择、凭据隔离和跨进程 OAuth 锁测试保留。
- 打包并解包后 pluginDir 可加载共享授权模块，通用 JSON Worker 和 Tone 均可使用；不存在源码路径回退。
- `scripts/dsh-smoke.mjs` 8 项通过，验证真实本地 DSH Agent 与 Worker 禁入；`scripts/dsh-r601-smoke.mjs` 13 项通过，保留 Agent receipts / durable session / schema loop，Worker 用真实 Client SDK + localhost 协议 fixture 验证 nullable JSON、注册模型及 env / emotion 状态提交。

以上为隔离 fixture 和本地协议测试，不代表真实账号在线验收；未操作用户授权、真实会话或自行重载。主开发线程负责最终审查及真实 Client 验证。已清理的旧 Worker 会话不恢复，新的 LLM Worker 请求不再创建 DSH Worker 会话。

## 主线程集成验收

2026-10-30：完成独立复审，并补上 ready 持久化期间取消后的提交前检查。最终全量 579/579 通过，构建通过。真实 Client OpenAI 授权的文本、严格 JSON Schema 对象和 nullable 输出均验证成功，DSH contexts 内容不变且 Worker 映射仍为 0，证据 `artifacts/worker-client-live.json`。实际同行者B私聊由 DSH Agent 调用 send_message，Client Tone 完成后 NapCat 投递成功，证据 `artifacts/channel-session-ownership-live.json`。已统一重载测试版。

## 多 Provider 扩展

现已改为独立 Provider 注册表与全局/分项模型分配，详见 [模型服务设置](model-provider-settings.md)。用户明确允许 Client 只读复用 DSH API Key 配置并直接请求；该路径仍不进入 runtime core。旧提示词模型元数据不覆盖新分配。
