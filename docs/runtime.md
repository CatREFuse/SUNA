# DSH 运行环境与桥接

沙之书随包提供完整官方 `@deepseek-ai/dsh`，当前捆绑版本 `0.2.1-rc.2`，包括官方 Web GUI、Agent core、Provider、工具、会话持久化与插件管理功能。官方包及其生产依赖保留在 `runtime/dsh/node_modules`，独立 Node 24.18.0 在 `runtime/dsh/bin`，npm 与 pnpm 同时内置。Electron 打包时把整个 `runtime/dsh` 作为 `extraResources` 保留在 asar 外；运行时无需系统 Node 或包管理器。

此前核验的本机 DSH 桌面版为 `0.2.1-rc.2`，其 Electron Framework 为 `44.7.0`。仅做只读核验，没有读取既有模型凭据、继承用户 profile、或修改既有 DSH。

## 运行与数据归属

`createDshRuntime({projectRoot,dataDir,runtimeDir?,pluginDir?,nodePath?,logger?})` 管理一个官方 DSH 子进程。自有 `DSH_HOME` 位于 `dataDir/dsh-home`，`DSH_AGENTS_HOME` 也隔离在该目录中；profile 由官方 `dsh-base`、`dsh-web-app` 和 `@suna/dsh-bridge` 组成。

模型通过 `setModelConfig({provider,model,models,imageModels,baseURL,api,apiKey,reasoningEffort})` 单独配置。`models` 是同一接口与密钥下可供角色 / Worker 选用的额外模型 ID 数组；重复项去重，省略时保留旧值，主模型会自动注册。`getModelConfig()` 返回该列表及 `hasApiKey`，不返回密钥。不同 Provider 的模型与凭据必须在 DSH 中独立配置，未知路由会明确报错，不会静默换成主模型。外部模式仅保存选中的 Provider / 模型，不修改其注册列表。

OpenAI 兼容端点使用官方 `@deepseek-ai/dsh-llm-pi-ai`，并未实现替代模型循环。API key 仅存于本应用独立的 `0600` 配置文件，进入 DSH 时通过专用环境引用传递，健康状态和普通日志不返回 key。环境隔离不会自动继承其他 DSH 的登录态。

`start()` / `stop()` 管理自有进程；应用退出须调用 `close()`，它禁止后续启动、取消安装/升级子进程并等待启动与配置变更收尾。`health()` 返回运行状态、版本和升级状态；`openGui()` 返回同一 DSH 实例的官方 GUI 一次性授权 URL，调用方应直接在浏览器/专用窗口打开，不写日志。`probe()` 验证真实 core 的 Agent 创建、提示词装配、工具注册与持久化，不需要模型凭据。

## 业务执行契约

```js
await runtime.run({
  contextId, character, conversation, messages,
  prompt, inputPrompt,
  toolDefinitions: [{name, description, parameters, terminate}],
  provider, model, signal, onEvent,
  testMode, workspace,
  tools: {send_message, no_reply, add_work_memory, recall_memory,
    update_emotion, interact_env, cron, get_selfie}
})
// => {text, sessionId, status, usage}
```

`contextId` 按角色与对话隔离，并持久映射到 DSH Session。每轮在新的 Agent scope 中恢复同一 Session，应用最新提示词和工具描述；同一个 context 禁止并行持有，跨 context 可并行。结束时等待 Agent dispose 与持久化收尾。测试模式要求显式隔离 `workspace`。

DSH 进程和正式 Agent 默认工作目录是独立用户数据目录中的 `workspace/`。官方 GUI 另通过 `workspace-controller.documentsDirectory` 指定该目录，因此首次默认 GUI 工作区位于 `workspace/deepseek-harness/default-workspace/`；不会把 `.app` 资源目录或用户全局 Documents 作为默认工作区。显式测试 `workspace` 仍按隔离测试目录执行。

系统提示词通过 `complete: true`、`interpolate: false` 的 scoped section 注入。运行时按本轮授权挂载原生工具，网页抓取使用 Harness 的配置。模型调用 Client 工具时，插件通过本机认证桥接等待 SUNA 业务层的执行回执；`send_message` 是唯一可见消息入口，普通 assistant 文本仅作为内部输出返回。`no_reply` 成功后终止当前轮。默认每轮最多 24 个模型步骤，防止失控工具循环。

桥接 API 的 `parameters` 可提供动态 JSON Schema；显式 `toolSchemas[name]` 优先，其次是 `toolDefinitions.parameters`，最后使用内置 r601 schema。正式 Core 参数使用审核过的内置契约，提示词编辑器不开放 schema 编辑。内置定义包含 `interact_env(des)`、`cron(mode,id?,content?,cron?,enable?)`、无参数 `get_selfie`，以及已配置和授权的 Client 搜索工具 `suna_webserach`。提供 schema 不等于启用工具，实际本轮必须同时有客户端 handler。

默认兼容 `content/text`、`impression_score/score`、PAD 的 `p/a/d` 与旧名称。工作记忆评分原样透传，不在桥接校验范围、补分或重评。`send_message` 的受理回执与持久任务完成分开；并列 XML 由 Core 解析，图片只从角色自己的目录读取并复制到按 SHA-256 命名的附件中。桌面应用支持当前角色的 Live2D、VRM、帧动画真实画布截图；没有原生服务的 Web 环境仍仅能复制已有静态单帧资源，其余返回 `SELFIE_RENDER_REQUIRED`。

`terminate` 为 `boolean | 'dynamic'`。实际回执顶层的布尔 `terminate` 优先于定义值；异常、失败回执不会终止。桥接先收齐同一模型响应的全部工具结果，只有全部成功且都要求终止时才调用官方 `exec.concludeTurn()`；任何非终止结果仍有下一模型步骤。这样 `send_message + add_work_memory` 可分别完成，混合查询 / 环境回执不会被吞掉。不会调用 cancel、清队列或结束持久化 Session。下次相同 Context 继续恢复该 Session；其他会话使用不同 Context。未传终止定义的旧客户端保留原行为，仅 `no_reply` / 显式 `terminalTools` 默认终止。

`runWorker({name,messages,responseFormat,contextId,...})` 创建同样的真实 DSH 执行。它把 `responseFormat.json_schema.schema` 注册为 `submit_worker_result` 的参数 schema，DSH 校验成功后由终结工具提交结果；返回 `result` 和序列化的 `text`。文本 Worker 使用 `{text: string}` 工具参数校验后解包为纯文本，非对象 JSON Schema 会包装校验后还原。Worker 没有渠道或电脑操作工具。

官方 DSH 还可能发送独立的 Session 标题生成请求，它不是 Agent 的工具续跑。集成报告分别统计标题请求与有工具的 Agent 步骤。

### 瞬时图像能力边界

官方 AgentLoop 的 message/attachment 入口仍会持久化，不能用于瞬时屏幕像素。0.3 通过公开 PiAiAdapter/provider 扩展实现 Client relay：只在当前 Run 发给提供方的请求副本追加图像，DSH 本身不接收像素。内置 OpenAI-completions 路由已通过实际协议回归；外部 DSH 默认 transport unsupported。Core 的正式 screenshot、原生捕获 IPC 与角色+会话持续授权已接线，授权由用户手动撤回，且每轮仍要求可信主人触发。实际 macOS 录屏许可与主屏采集尚未验收。详见 [临时图像接口与证据](ephemeral-images.md)，不可把合成协议验收称为已采集真实屏幕。

### 原生角色自拍

Electron 只为自己启动的后端设置 `SAND_NATIVE_CAPTURE=1`，通过私有父子进程 IPC 注入 `toolServices.captureSelfie`。`PetRenderer.capture()` 同步渲染后复制自己的 canvas，最大边长 1024px；单帧图片直接绘制当前图片。当前角色桌宠已显示时捕获其当前帧，否则创建隐藏的专用角色渲染窗口，完成后销毁。没有使用 `desktopCapturer` 或 `capturePage`，不读取桌面、其他应用或窗口边框。

主进程在捕获前后核对角色 ID 与当前素材标识，再验证 PNG 解码、尺寸和可见像素。Core 的媒体 helper 再核对素材来源、PNG 内容、大小与 SHA-256，将实际字节写入角色自己的 `selfie/<hash>.png`。`get_selfie` 回执只含相对路径、摘要和来源，并明确 `model_image_input:false`；需要展示时仍调用 `send_message`，由持久附件服务提供图片。Base64 只通过本应用的私有 IPC 返回给保存逻辑，不进入工具回执或模型请求。取消、超时和退出会释放挂起请求及临时渲染窗口。

## 外部运行时解耦

外部连接最低要求沙之书桥接 `0.2.0`，按严格 SemVer 优先级比较（build 标签不影响版本，`0.2.0-rc.1` 低于 `0.2.0`），并要求本地协议 apiVersion=1。旧连接持久记录保留路径和模型路由，但启动与每次执行前会拒绝旧版 / 无效版并明确提示“升级沙之书 DSH 桥接插件”。升级插件、重启外部 DSH 后可直接重新连接。[0.3.0 外置验证](../artifacts/dsh-external-0.3.0.json)已从实际 Downloads TGZ 经官方管理器安装 / 激活，验证连接、core probe、GUI 鉴权及 HTML、断开保留外部进程、模式往返保留配置，6 项通过。只写入独立 QA profile，未修改用户既有 DSH，也没有调用真实模型或操作原生 GUI；测试进程和目录均已清理。[0.2.0 历史报告](../artifacts/dsh-external-0.2.0.json)独立保留。最低版本边界见 [本机 health 回归](../artifacts/bridge-version-test.log)。

`plugins/suna-dsh` 是独立 Cordis bundle，当前发布桥接为 [suna-dsh-bridge-0.3.0.zip](../release/plugins/suna-dsh-bridge-0.3.0.zip) 与 [.tgz](../release/plugins/suna-dsh-bridge-0.3.0.tgz)，包含临时图像 adapter 和 TTUF 输入 helper。普通连接最低兼容门槛仍为 0.2.0；TTUF 等新能力还会检查相应协议能力，旧桥接不足时需升级。`installExternalPlugin({dshHome,profileName,executable,cliPath,packagePath?})` 使用所选 DSH 的官方插件管理命令安装；默认使用随包 `.tgz`，避免依赖应用资源目录软链接。`packagePath` 也可为交付 `.tgz` 或解压后的目录。ZIP 本身应先解压。官方 npm CLI 支持 `web` profile；`desktop` profile 必须由所选 DSH 桌面应用中的 `dsh-desktop-host/lib/cli.js` 管理，原生安装入口会完成对应选择。

安装后启动相应 DSH，沙之书以 `connectExternal({discoveryFile})` 读取该 DSH_HOME 下 `suna-bridge/connection.json`。该文件是 `0600` 的本机配对信息；插件监听随机回环端口，所有 HTTP 操作要求 Bearer token，拒绝非本机 Origin。SUNA 断开外部连接时不关闭该 DSH，`useBundled()` 切回自有实例。

外部模式使用外部 DSH 已注册的 Provider 与模型，密钥仍由外部 DSH 管理。沙之书仅在独立 `runtime-external.json` 中保存 Provider、模型名、连接文件路径与模式，不把内置 API key 写入外部配置。应用重启或外部 DSH 重启后会重读并校验回环连接文件；切回内置环境完整保留原接口、Provider、模型和密钥。

## 升级

`checkUpdate()` 读取官方 npm registry 元数据。`update({version?})` 在独立 staging 目录安装官方指定版本及生产依赖，复制自带 Node/包管理器，启动临时隔离 profile 验证 core 与 GUI 鉴权，验证通过才切换。切换后的启动/probe失败会恢复前一运行时；下载或安装失败不会停掉现有运行时。同一时间只执行一个升级任务。更新仅作用于 SUNA 自有运行时，外部 DSH 使用它自己的升级入口。

## 已验证证据与限制

- `runtime/dsh/bin/node scripts/dsh-smoke.mjs`：完整官方发行启动、core Agent/prompt/tools/persistence、官方 GUI 鉴权 HTML、未认证请求拒绝、官方模型循环及业务工具回调、内部文本隔离、进程重启恢复、Worker schema/终结工具/隔离目录、取消和关闭。结果在 `artifacts/dsh-smoke.json`。
- `runtime/dsh/bin/node scripts/dsh-r601-smoke.mjs`：13 项真实 DSH 回归，覆盖同批回执终止 / 混批续跑 / 失败继续、会话隔离、自定义 schema 与纠错、r601 nullable Worker、额外模型路由 / 未知模型、Worker engine 的环境与心境实际执行及状态提交。结果在 `artifacts/dsh-r601-smoke.json`。
- `runtime/dsh/bin/node scripts/full-stack-smoke.mjs`：10 项 HTTP → Core → 官方 DSH → SQLite 回归，包括异步消息任务、开发副本真实 tone、正式环境与心境 Worker 写回及重启保留。结果在 `artifacts/full-stack-smoke.json`；模型仍是固定本机协议夹具。
- `runtime/dsh/bin/node scripts/pet-capture-smoke.mjs`：源码原生应用中 Live2D、VRM、帧动画 3 类、可见与隐藏渲染共 6 次真实 `get_selfie → send_message → 本地附件` 闭环，验证 PNG 像素与持久哈希；模型请求断言不含截图字节。帧动画实际采样索引 `[1,0,1,1,0,1]`，对应 PNG 哈希不同。证据 `artifacts/native-selfie-smoke.json`，当前不是打包版证据。
- `runtime/dsh/bin/node scripts/dsh-external-smoke.mjs`：实际交付 `.tgz` 由官方插件管理器安装并激活到独立外部 profile，core probe/GUI成功，断开后外部进程仍存活。结果在 `artifacts/dsh-external-smoke.json`。
- 不存在版本 `99.99.99` 的升级请求已实际失败验证，旧运行时健康且版本不变。
- 已实际从官方 registry 完整安装 `0.2.1-rc.3`，完成 staging core/GUI验证、切换、再次启动probe和版本选择持久化。证据 `artifacts/dsh-upgrade-smoke.json`；测试升级只在隔离 QA 数据目录中，随包默认仍是 `0.2.1-rc.2`。
- 模型循环验证使用测试专用本机 OpenAI 协议 fixture，经由真实官方 DSH 适配器和 core 执行。它不能证明真实模型账户、计费、网络环境已连通。
- 当前二进制只验证 macOS arm64；Windows 需要对应平台官方 DSH/Node 发行包与独立安装、UI、取消、升级测试，不能把本机结果视为双平台验收。
- `scripts/dsh-close-smoke.mjs` 已验证启动中关闭、模型重配中关闭和官方包管理升级中关闭均不遗留 DSH、不会迟到重启；结果 `artifacts/dsh-close-smoke.json`。提供方错误直接带 API key 原值时的错误与事件脱敏也包含在 `dsh-smoke`。

复核上游接口的依据是本机官方发行中的 `@deepseek-ai/dsh`、`dsh-agent`、`dsh-agent-loop`、`dsh-tools`、`dsh-system-prompt`、`dsh-llm-pi-ai` 与 `dsh-client-connection` 文档和类型声明。版本变更必须重新执行上述集成验证。

### TTUF 输入

TTUF 插件由自己的代码决定触发时机，独立子进程宿主只管理配置、启动、停止及投递能力，不提供固定的触发器清单。`deliverTTM` 使用官方 Agent inbox：steer 为同 Run 的 next-step，queue 为 next-turn。应用的常规 queue 由 Core FIFO 创建独立 Run，权限重新判定。插件来源强制为 `suna-ttuf`，插队前清除本 Run 像素，后续工具回调以 `execution.authorityRestricted` 降权；不会取消并重启 Agent。精确接口、接纳/消费区别及压缩 Session turn 证据见 [TTUF runtime 合约](ttuf-runtime.md) 与 [插件宿主](ttuf-plugins.md)。渠道直发另已获授权完成一次真实 NapCat 平台回执与消息回读；使用的 WebUI 动作模式不提供 SUNA 入站订阅，不能据此声称完整双向账号联调通过。
