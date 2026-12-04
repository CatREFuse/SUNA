# 沙之书渠道插件

开发自己的插件界面、配置 schema 或独立 ZIP，请参阅 [插件 UI 开发](plugin-ui.md)。

核心只识别 OneBot 11 消息事件、动作和账户范围。平台身份、登录二维码、签名、HTTP / WebSocket、重试和平台回执由独立插件处理。人格、角色记忆、群聊调度不放进渠道插件。

## 首期包

| 插件 | 可用入口 | 收发范围 | 真实账号前置条件 |
| --- | --- | --- | --- |
| `suna-napcat` | OneBot HTTP + 正向 WebSocket，或签名 HTTP 上报；可选现有 WebUI 动作接口 | OneBot 11 消息和基础动作；WebUI 登录状态及二维码；WebUI 动作模式只发送，不接管原接收连接 | 已独立安装的 NapCat；默认模式需 HTTP / WebSocket 地址、Token；WebUI 动作模式需 WebUI 地址与 Token |
| `suna-qq-official` | QQ 官方平台签名 Webhook + OpenAPI | QQ 私聊 C2C、群聊 @消息和文本回复 | QQ 平台 App ID / Secret、可访问的 HTTPS 回调地址、平台权限及适用的白名单配置 |
| `suna-weixin-official` | 微信个人端官方 ClawBot / iLink | 扫码绑定、消息长轮询、文本私聊与语音转写文本、携带上下文回复 | 微信端提供 ClawBot 入口并完成扫码确认 |

微信插件使用腾讯 `Tencent/openclaw-weixin` 的公开协议，不用企业微信代替微信个人端。首期没有宣称 iLink 群聊或媒体传输可用；平台类型定义包含字段，并不能证明平台已开放对应能力。首期 QQ 文本以已有消息上下文回复，不自动推送给陌生目标。NapCat 包仅包含沙之书编写的适配器，不内置、重打包或修改 NapCat / QQ 本体。

## 安装与接入

生成包：

```sh
node scripts/package-channels.mjs
# 可选择输出目录，例如：
node scripts/package-channels.mjs "$HOME/Downloads/沙之书-渠道插件-v0.1.0"
node --test tests/channels.test.mjs
```

输出三个 ZIP 和 `channels-manifest.json`（大小、版本、SHA-256）。同源重复构建字节相同；已有同名版本 ZIP 的字节不同时会报 `PACKAGE_VERSION_CONFLICT`，必须先升级插件版本，不覆盖旧包。当前 NapCat 为 0.2.0，QQ 官方与微信插件仍为 0.1.0，已发布 NapCat 0.1.0 保留。应用通过文件选择器选入 ZIP，再展示清单并配置账户；源码插件不自动成为已安装渠道。导入只解析数据和落盘，创建账户时才动态加载插件代码。

```js
import { ChannelHost } from '../src/channels/core.mjs';
const host = new ChannelHost({
  pluginRoot: '/absolute/app-data/channel-plugins',
  log: (event, data) => developerLogger(event, data),
  onConfigUpdate: async (accountId, patch) => savePrivateAccountConfig(accountId, patch),
});
await host.init();
await host.importPlugin('/absolute/suna-weixin-official-0.1.0.zip');
await host.createConnection({ pluginId: 'suna-weixin-official', accountId: 'weixin-a', config: {} });
host.on('event', ({ accountId, pluginId, event }) => ingestOneBot(accountId, event));
host.on('status', state => updateConnectionState(state));
const qr = await host.getLoginQr('weixin-a'); // qrContent 由 UI 渲染为二维码，不自动打开其中的链接
const login = await host.pollLogin('weixin-a');
if (login.status === 'confirmed') await host.connect('weixin-a');
```

微信 `pollLogin` 支持 `verifyCode`，返回 `wait / scaned / expired / need_verifycode / verify_code_blocked / binded_redirect / confirmed`。扫码回传的 Bot Token 与后续长轮询 cursor 只通过 `onConfigUpdate` 写入主进程私有账户存储，不出现在连接列表、日志或二维码返回值。重新扫码可用 `getLoginQr(accountId, {refresh:true})`。二维码内容是敏感登录信息，不纳入日志与测试报告。

`execute(accountId, action, params)` 返回 OneBot envelope。发送用 `send_msg`、`send_private_msg` 或 `send_group_msg`，目标 ID 保留原始字符串，`message` 为消息段数组或插件允许的纯文本。QQ 回复可传 `reply_to`；微信在插件私有内存里按来源会话保留 `context_token`，禁止缺失上下文的发送。微信成功响应返回 `accepted:true, delivered:null`，表示 API 接受请求，不能据此宣称手机已显示。

### 复用现有 NapCat 登录会话

NapCat 配置 `transport:"webui-action"` 后，插件使用已运行实例的 `webuiUrl` 与私密 `webuiToken`，通过 WebUI 认证和 `/api/Debug/call` 调用 OneBot 动作。`httpUrl`、`eventUrl` 在此模式下不使用；不修改 NapCat 配置、原反向 WebSocket 或 QQ 登录状态。NapCat 会惰性创建一个内存调试适配器，不会另启 QQ 进程或监听端口；应用停止该账户只停本地适配器，不关闭 NapCat 的共享调试适配器。

连接时只读登录与身份；建议设置 `expectedSelfId`，每次发送前再次核对在线状态和该 QQ 账号。允许身份、联系人/群信息、消息回读和三类基础发送动作；拒绝重启、退出、任意管理动作和删除消息。WebUI 外层成功仍须 OneBot 内层 `status:ok, retcode:0`，发送必须返回 `message_id`。错误或回执缺失均不自动重试，以免不确定投递产生重复消息。

此复用模式只提供 action 调用与身份检查，没有实现向 SUNA 订阅或转发入站消息。实测账号原有 reverse WebSocket 仍把事件送到 Sunabot。SUNA 的 `connected` 仅表示此动作接口可用，不能解释为 SUNA 已接收入站。需要 SUNA 完整收发时，仍须单独配置默认 HTTP + 事件传输方式。

HTTP 回调路由把原始请求字节交给 `host.handleWebhook(accountId, {method, headers, rawBody})`，按返回的 `{status,body}` 写回 HTTP。QQ 验签必须使用原始字节，不能解析再序列化。应用层应把公开平台回调和受本机身份保护的管理 API 分开；回调认证由插件执行。NapCat 上报支持固定 Bearer Token 或 OneBot `X-Signature: sha1=...`，QQ 支持官方 Ed25519 签名并拒绝过期/错误账户请求。账号停止后回调不再投递。

## 插件契约

包根包含 `manifest.json`、`index.mjs` 和清单声明的文件。清单固定 `kind:channel`、`apiVersion:1`、`protocol:onebot-11`、语义版本和 `entry:index.mjs`，提供 `capabilities`、`configSchema` 以及每个文件的 SHA-256。

`createAdapter({config,accountId,emit,fetch,WebSocket,reportStatus,log,saveConfig})` 返回 `start / stop / execute`，可选 `getLoginQr / pollLogin / handleWebhook`。所有平台事件在插件内转换为 OneBot 11 消息段。Host 去重键包含本地账户、平台 self_id、会话和 message_id，避免多账户之间误合并；缓存上限 10,000 条，重启后的持久去重由业务入站存储负责。停用时必须取消重试、关闭连接并忽略迟到结果。

新平台（飞书、Telegram 等）沿同一 ZIP 契约安装，核心不新增平台分支。当前核心允许的动作属于基础消息和身份能力；新增平台特有功能可经插件能力接口扩展，不能把平台专属代码塞回核心。

## 安装完整性与边界

ZIP 在写入前检查大小、文件数、路径穿越、绝对路径、大小写重复、符号链接、重叠区块、CRC、解压后上限、清单哈希及未声明文件，临时目录完成后再移动到不可变版本目录；重启恢复时重新检查文件哈希。连接中的插件不能覆盖安装。默认请求禁止重定向，只允许 HTTPS 或本机回环 HTTP，避免把凭据通过普通远程 HTTP 传输。

ZIP 校验提供文件完整性和安全解包，不是作者签名或 JavaScript 沙箱。插件作为受用户信任的本机代码运行，具有 Node.js 进程权限。首期发行只提供本项目生成的三份插件；不得把“哈希通过”显示成“第三方代码安全认证”。后续第三方市场需要签名、权限与独立进程隔离另行实现。

## 验证记录（2026-10-29）

`node --test tests/channels.test.mjs` 共 15 项通过：三个确定性 ZIP 的真实安装与恢复、路径/压缩/篡改检测、OneBot ID 精度、NapCat QR 认证与 HTTP 发送、真实本机 WebSocket 收取事件、停止期间迟到连接取消、QQ 签名握手/拒绝伪造/序列回复、微信扫码保存/长轮询 cursor/上下文回复/过期会话/重定向拒绝。测试为自动启动的 localhost HTTP / WebSocket 服务，使用 fixture 凭据，不连接真实聊天账户、不向外部发送消息。

这组 2026-10-29 本地测试未验证真实平台账户。后续 NapCat 实号证据见下节；QQ 官方平台公网回调和正式权限、微信真机扫码及真实收发仍未验证。UI 展示、业务群聊调度和系统凭据存储由主程序集成测试覆盖。

## WebUI 动作接口与 TTUF 实号验证（2026-10-30）

`tests/channels-webui.test.mjs` 与既有渠道测试覆盖认证、身份切换阻断、关闭期间阻断迟到发送、动作白名单、真实错误与无回执拒绝，并验证相同版本打包冲突不会覆盖旧字节。`tests/ttuf-napcat-smoke.test.mjs` 使用本机 HTTP 模拟服务，实际启动 TTUF 子进程，经 HTTP API、Core outbox 和 NapCat 适配器完成唯一发送；再次运行相同报告会被持久发送标记拒绝。

用户明确授权后，以同行者A现有 NapCat 登录会话向指定 QQ 私聊发送了 **1 条**带测试前缀的文本。路径为导入 TTUF ZIP → 配置 → HTTP start → 子进程 `sendChannel` → Core → 渠道适配器 → NapCat。平台返回 `status:ok, retcode:0`，并通过 `get_msg` 回读同一消息 ID、同一正文及发送身份；模型调用为 0。测试后原 OneBot 配置 SHA-256 未变，账号仍在线，临时插件进程和隔离数据已清理。记录在 `artifacts/ttuf-napcat-live-test.json`，不含 Token 或 WebUI Credential。它证明平台回执与回读，不证明收件端界面显示、已读或全量入站行为。

通用脚本 `scripts/ttuf-napcat-live-smoke.mjs` 要求显式提供本机 WebUI、私密配置文件路径、账号、目标、测试正文、唯一 delivery ID 和报告路径；源码没有账号或凭据默认值。脚本在唯一外发请求前持久写入尝试标记，既有报告包含尝试时拒绝再次执行。不要把实号脚本加入自动回归或自动重跑。

## 官方协议来源

- [OneBot 11 消息事件](https://github.com/botuniverse/onebot-11/blob/master/event/message.md)：统一事件形状。
- [NapCat 登录接口源码](https://github.com/NapNeko/NapCatQQ/blob/main/packages/napcat-webui-backend/src/api/QQLogin.ts)：WebUI 登录状态、二维码字段及刷新接口；认证结构同时与本机 Sunabot `adapters/onebot/napcatLoginControl.ts` 交叉核对，未读取账号配置。
- [腾讯 BotGo 官方 SDK](https://github.com/tencent-connect/botgo)：QQ Webhook 接入与 OpenAPI；[官方签名实现](https://github.com/tencent-connect/botgo/blob/master/interaction/signature/interaction.go)用于独立实现签名派生与验证，未复制 SDK 代码。
- [腾讯微信官方协议](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md)：iLink 扫码、认证请求头、长轮询、上下文文本回复；按当前公开字段实现，服务端实际账号权限仍需在线验证。

## 关闭与错误边界

ChannelHost.close 同步关闭入口，取消传入插件 fetch 的生命周期信号，停止已知连接，并等待已接纳的工厂、操作和配置回调完成。迟到工厂会被停止而不会登记账号；关闭后的事件、状态与登录配置不会再发出。close 可重复调用。19 条 channels 测试含挂起工厂、connect、pollLogin 的关闭竞态；配置 schema 标记的 secret 值及常见 token/secret 等字段，会从插件直接抛出的错误、状态详情与日志中逐字遮蔽。插件仍为受信任 JavaScript，任意插件忽略取消或无限循环不能由此主机隔离。
