# 插件 UI 开发

渠道插件和 TTUF 插件共用插件页。优先在 `manifest.json` 声明 `configSchema`，应用自动提供配置表单、密钥输入和保存流程；需要账号状态、扫码或插件专属展示时，再添加可选的 `ui.html`。两种方式可以同时使用，自定义页面通过 `suna.configure()` 打开应用的配置界面。

## 最小插件：只写清单与模块

建立一个独立目录，放入以下两个文件。这是不会发消息的 TTUF 配置示例，启动时仅返回清理函数。

`manifest.json`：

```json
{
  "id": "suna-ui-example",
  "name": "配置示例",
  "version": "1.0.0",
  "kind": "ttuf",
  "runtime": "node",
  "apiVersion": 1,
  "entry": "index.mjs",
  "capabilities": [],
  "configSchema": {
    "title": {"type": "text", "label": "标题", "default": "示例"},
    "enabled": {"type": "boolean", "label": "启用", "default": true},
    "mode": {
      "type": "select", "label": "模式", "default": "brief",
      "options": [{"value": "brief", "label": "简短"}, {"value": "full", "label": "完整"}]
    },
    "apiToken": {"type": "secret", "label": "API Token"}
  }
}
```

`index.mjs`：

```js
export function activate({config, signal}) {
  // 在这里实现插件逻辑；不要把 config 或密钥写入日志。
  return () => {};
}
```

在 SUNA 源码根目录使用 Node 24+ 打包：

```sh
source scripts/env.sh
node scripts/package-plugin.mjs /absolute/my-plugin /absolute/plugin-output
```

把输出的 `suna-ui-example-1.0.0.zip` 导入插件页，即可使用应用生成的配置界面。此流程只打包、安装，不会替你启动插件。

## 配置字段

字段名为字母开头的字母数字串，最长 64 个字符，不能为 `constructor`、`prototype` 或 `__proto__`；最多 32 个字段。`label` 最长 100 个字符。使用 `required: true` 声明必填项。选项最多 100 个。

| 类型 | 渠道 | TTUF | 应用控件 |
| --- | --- | --- | --- |
| `string` | 支持 | 支持 | 文本输入 |
| `text`、`textarea` | — | 支持 | 单行、多行输入 |
| `secret` | 支持 | 支持 | 密钥输入，不回填原值 |
| `select` | 支持 | 支持 | 自定义选项列表 |
| `number`、`boolean` | — | 支持 | 数值输入、自定义开关 |
| `character` | — | 支持 | 当前角色列表 |
| `conversation` | — | 支持 | 当前会话列表 |
| `channel-conversation` | — | 支持 | 非桌面对话的渠道会话列表 |

渠道 `select.options` 使用 `{value: "字符串", label: "显示名称"}`；渠道默认值必须是字符串。TTUF 选项支持字符串、数字或布尔值，也可用 `{value, label}` 指定名称。为确保可读性，建议统一提供 `label`。TTUF 的 `default` 应与字段类型一致。

密钥只声明 `type: "secret"`，不要在清单中设置真实密钥默认值。应用状态只提供已设置的密钥字段名列表（TTUF 为 `hasSecrets`，渠道账号为 `configuredSecrets`）；编辑时保留空白会由配置界面省略该项，保留已保存的值。角色和会话选项用于选择目标，真正的运行和发送仍经过宿主权限校验。

## 可选的单文件页面

向清单添加 `"ui": {"entry": "ui.html"}`，并在目录根部创建 `ui.html`。目前只支持这个固定文件名，最大 512 KiB。CSS、JavaScript 都内联；图片使用 `data:` URL。不能通过相对路径再加载 JS、CSS、字体或图片，也不能加载 CDN。自定义 UI 会替换插件详情展示，配置仍交给应用表单。

以下页面可直接用于上面的 TTUF 插件，不需要构建工具或引入 SDK 文件；宿主在页面脚本前注入 `window.suna`。

```html
<!doctype html>
<html lang="zh-CN">
<head>
  <title>配置示例</title>
  <style>
    main { padding: 24px; display: grid; gap: 16px; }
    .actions { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
    #status { font-size: 14px; color: var(--muted); }
    #error { font-size: 14px; overflow-wrap: anywhere; }
  </style>
</head>
<body>
  <main>
    <h2 id="name">配置示例</h2>
    <div class="actions" id="actions"></div>
    <p id="status" role="status"></p>
    <p id="error" role="alert"></p>
  </main>
  <script>
    const {request, ui} = window.suna;
    const status = document.querySelector('#status');
    const error = document.querySelector('#error');
    async function run(action) {
      error.textContent = '';
      try { await action(); }
      catch (cause) { error.textContent = cause.message; }
    }
    async function refresh() {
      const context = await request('context');
      document.querySelector('#name').textContent = context.plugin.name;
      status.textContent = context.configuration?.status ?? '状态不可用';
    }
    document.querySelector('#actions').append(
      ui.button('配置', () => run(() => suna.configure())),
      ui.button('刷新', () => run(refresh))
    );
    run(refresh);
  </script>
</body>
</html>
```

如果原来已经发布 `1.0.0`，增加页面后将版本改为 `1.0.1` 再打包。不要覆盖已发布版本。

## SDK 与界面规范

`suna.version` 当前为 `1`。`suna.request(method, params = {})` 返回 Promise，错误以 `Error` 拒绝。`suna.configure(accountId?)` 等同于请求 `config.edit`；返回 `{opened: true}` 只表示已请求打开配置，不表示用户已经保存。渠道传入自己的 `accountId` 可编辑该账号，不传则打开新增账号配置；TTUF 不传账号。

`suna.ui` 提供以下轻量 DOM 工具，生成的节点仍需自行 `append`：

| 方法 | 用途 |
| --- | --- |
| `element(tag, text?, className?)` | 创建元素，文字通过 `textContent` 写入 |
| `label(text)`、`tag(text)` | 小标签、状态标签 |
| `button(text, action)` | 自定义外观按钮 |
| `input({value, label, secret, onChange})` | 文本或密码输入 |
| `select({value, options, label, onChange})` | 自定义下拉列表，`options` 为 `{value,label}[]` |

常规控件、说明与状态文字使用 14px，正文 16px，极小标签最低 12px。不要使用浏览器默认 `<select>` 外观或默认焦点/选中描边；使用 SDK 的 `ui.select`，输入框和按钮也采用统一样式。焦点使用底色变化并保留键盘可操作性。字段与动作尽量横向排列，窄窗口可换行。页面文案直接写功能。

宿主会在加载完成和主题变化时同步 CSS 变量 `--text`、`--muted`、`--surface`、`--soft`、`--faint`、`--hover`。使用这些变量，避免写死黑白背景。SDK 提供默认样式，但不会替任意自写 CSS 强制检查字号和交互。发布前检查亮色、暗色、窄窗口、Tab、Enter、方向键和 Escape。

## 可调用方法与能力边界

| 方法 | 参数 | 结果与限制 |
| --- | --- | --- |
| `context` | `{}` | `plugin`（含脱敏 schema）、`characters`（仅 ID/名称）、本插件 `accounts`；TTUF 另有脱敏 `configuration` |
| `config.edit` | `{accountId?}` | 打开应用配置，由宿主处理保存 |
| `channels.connect` | `{accountId}` | 显式连接本插件账号 |
| `channels.disconnect` | `{accountId}` | 断开本插件账号 |
| `channels.remove` | `{accountId}` | 删除本插件账号；应只由明确的用户操作触发 |
| `channels.qr` | `{accountId}` | 刷新登录二维码；有 `qrContent` 时宿主附加 `qrImage` data URL |
| `channels.poll` | `{accountId}` | 读取扫码状态；不自动连接应用或更改自动连接偏好 |
| `channels.avatar` | `{accountId}` | QQ 渠道头像 `{dataUrl}`；其他平台返回不可用 |
| `channels.administrator.save` | `{accountId, characterId, administratorUid}` | 保存当前角色账号的单个管理员 UID；空字符串撤回；仅声明下述协议的渠道插件可用 |

`channels.*` 只适用于渠道插件，账号必须属于当前插件。登录二维码是否可用还取决于渠道适配器实现。`context` 中已有 `accounts`，无需自行枚举其他插件的账号。二维码与登录状态中不返回内部 `session`；二维码本身仍是敏感登录信息，不要记录或外传。

iframe 桥没有开放 `config.save`、`channels.create`、`channels.update`、消息发送、任意 HTTP、文件、Shell、模型调用或其他插件管理。即使服务端存在内部方法，也不属于公开 iframe API。连接配置变更走 `suna.configure()`；管理员 UID 仅使用独立的 `channels.administrator.save`，不能放进连接配置。TTUF 运行模块能力仍只有清单声明的 `runtime.ttm` 与 `channel.send`，相关权限和幂等发送见 [TTUF 插件](ttuf-plugins.md)。自定义页面不能直接调用这两个能力。

## postMessage 协议与隔离

通常只使用 SDK，无需手写消息。协议形状为：

```js
// SDK → 当前 iframe 的 parent
{protocol: 'suna-ui-v1', token, id, method, params: {}}
// 宿主 → 当前 iframe
{protocol: 'suna-ui-v1', token, id, result}
{protocol: 'suna-ui-v1', token, id, error: '错误信息'}
// SDK 加载通知；宿主返回主题
{protocol: 'suna-ui-v1', token, ready: true}
{protocol: 'suna-ui-v1', token, theme: {text, muted, surface, soft, faint, hover}}
```

宿主为每个 frame 生成随机 token，并放在 URL fragment；它只用于绑定该 frame 的通信，不是账号凭据。宿主检查消息来源窗口、opaque origin（`null`）、协议和 token，并将请求固定绑定到当前已安装插件 ID。SDK 只接受来自 parent 且 token 匹配的回复。因 sandbox 使用不透明源，传输使用 `postMessage(..., '*')`，安全边界依赖上述检查，不能自行删除这些检查。

请求 ID 必须为安全整数，`params` 必须为对象；桥限制消息 65,536 字符、最多 8 个在途宿主请求。SDK 最多保留 16 个未完成请求，30 秒超时。超时只表示没有及时收到结果，不表示宿主操作取消；有副作用的操作不要自动重试。宿主等待 SDK ready 最多 15 秒。轮询自行控制频率并处理 Promise 错误，不要持续并发请求。

页面运行在 `sandbox="allow-scripts"` 的 iframe 内，不能访问父页面 DOM、宿主 Cookie 或同源存储。CSP 只允许内联脚本/样式和 data 图片，禁止 fetch/XHR/WebSocket、外部脚本和图片等子资源、嵌套 frame、对象和表单提交；相机、麦克风、定位和剪贴板也被禁用。页面由应用读取已安装文件并重新核对 SHA-256 后提供。

这层沙箱只覆盖自定义 HTML。渠道适配器是受信任 Node 代码，TTUF 子进程也不是文件或网络安全沙箱。ZIP 哈希用于完整性校验，不是作者签名或安全认证。只安装可信插件；不要将 UI 沙箱描述为整个插件的权限隔离。

## 通用打包器的文件规则

`scripts/package-plugin.mjs <source-directory> <output-directory>` 同时支持 `kind: "channel"` 和 `kind: "ttuf"`，输出 JSON 包信息（ID、版本、类别、路径、字节数、SHA-256）。它不执行源码、不安装依赖、不启动插件。

- 必须有根级 `manifest.json`，运行入口目前固定为 `index.mjs`；渠道还要求 `protocol: "onebot-11"`，TTUF 要求 `runtime: "node"`。
- 自动包含 `entry` 与可选的 `ui.entry`。额外文件用源清单的 `files` 对象声明，例如 `"files": {"lib/helper.mjs": "", "README.md": ""}`。源清单中的哈希可留空，打包时全部重算，源文件不被修改。
- 只读取声明的文件，不扫描复制整个目录；`.env`、依赖、缓存不会因位于目录中而自动进入 ZIP。作者仍需检查自己主动声明的 JSON、文本和 HTML 不含凭据。
- 支持声明 `.mjs`、`.json`、`.md`、`.txt`、`.html` 文件；禁止路径穿越、绝对路径、大小写重复、目录/文件符号链接。`manifest.json` 不得再次出现在 `files`。
- 通过应用的渠道/TTUF 安装校验器检查生成包，再检查 ZIP 往返解析。上限为 64 个文件（含清单）、8 MiB 包和解压内容；单文件 UI 另受 512 KiB 限制。
- 源码必须自包含，内部模块使用包内相对引用。通用脚本不改写 import、不合并依赖。仓库渠道示例的共享模块需要专用的 `scripts/package-channels.mjs` 预处理。
- 同源重复打包字节一致；同版本已有相同字节则复用文件，不修改时间戳。不同字节报 `PACKAGE_VERSION_CONFLICT`，必须升级版本。完整临时文件通过独占硬链接发布，确保并发构建不会覆盖或暴露半写入版本；输出文件系统需支持硬链接。

运行本地测试：

```sh
source scripts/env.sh
node --test tests/package-plugin.test.mjs
```

这些测试证明打包与校验行为，不代表渠道真实账号在线或平台消息投递。渠道模块实现见 [渠道插件](channels.md)，TTUF 模块生命周期和发送回执见 [TTUF 插件](ttuf-plugins.md)。


## 渠道管理员协议 v1

需要启用截图、Bash 等渠道工具权限的插件，必须在 `manifest.json` 明确声明：

```json
{
  "administratorProtocol": {
    "version": 1,
    "field": "administratorUid",
    "scope": "character-account",
    "managedBy": "host"
  }
}
```

这四个字段必须完全匹配；未知版本、额外字段或其他管理方式会使包验证失败。旧插件不声明时仍可连接和收发，但其渠道工具权限不可启用。`administratorUid`、`administratorUids` 是保留字段，不允许出现在 `configSchema`。

每个渠道账号绑定一个角色，由插件管理页面明确指定该绑定的**一个**管理员 UID。它是账号记录的独立非密钥字段，不属于适配器 `config`，不会传给连接器。修改角色绑定会清空 UID，需要为新绑定重新设置。适配器上报配置、远端消息里的 `role: "admin"`、群主/群管理员标记、显示名称、角色人设中的管理员描述均不能授予此权限。

读取使用 `suna.request('context')`，返回本插件账号的 `administratorUid` 和 `administratorStatus`：

```js
{
  accountId: 'host-account-id',
  characterId: 'host-character-id',
  administratorUid: '123456789',
  administratorStatus: {
    supported: true,
    ready: true,
    reason: 'ready',
    accountId: 'host-account-id',
    characterId: 'host-character-id',
    administratorUid: '123456789'
  }
}
```

保存只由本机插件管理页面的明确保存操作发起：

```js
const saved = await suna.request('channels.administrator.save', {
  accountId: account.accountId,
  characterId: account.characterId,
  administratorUid: input.value
});
```

宿主限制本插件账号、当前角色绑定、同源管理请求、CSRF 和原生桌面管理凭证；此操作经宿主 `sandbook.setChannelAdministrator` 转发，iframe 不获得原生凭证，普通浏览器只读并提示在桌面应用中设置；`characterId` 不匹配时拒绝旧表单保存。QQ UID 必须为 5～20 位数字；其他平台为 1～128 个 ASCII 字母、数字或 `_.:@+-` 字符。宿主去掉两端空白，不修改大小写，不接受数组、多个 UID 或带内部空白的输入。空字符串表示撤回。操作完成前，宿主通知 Client 撤回该角色在途工具许可，并且后续执行重新检查实时状态。

`ready=false` 时账号和会话层的工具权限不能启用，选择“所有人”也不能绕过。常见 `reason` 为 `protocol-unsupported`、`administrator-missing`、`account-unavailable`、`account-disabled`、`account-binding-mismatch`、`account-ambiguous` 和 `character-unavailable`。本地角色权限仍可编辑。

运行时按**角色 → 渠道账号 → 具体会话**解析策略。群聊共享多个角色时，管理员名单也不共享：优先精确匹配会话账号和角色；若会话账号属于其他角色，仅该目标角色在同一平台只有一个账号时才能明确绑定；多个候选账号时返回 `account-ambiguous`，不任选第一个。私聊必须精确匹配原账号。实际发送者必须为受信任渠道事件中的 human UID；自动任务、未知发送者、其他角色及本地消息不能假装渠道管理员。
