# SUNA Hook Message（SHM/1.0）开发者协议与集成指南

- **协议标识**：`SUNA_HOOK_MESSAGE_V1`（版本 `SHM/1.0`）
- **适用对象**：开发与沙之书（SUNA）互动玩法对接的外部程序开发者、MCP/Skill 作者与 Coding Agent
- **内置 Agent Skill**：`suna-hook-message`（位于 `skills/suna-hook-message/SKILL.md` 及 `plugins/suna-dsh/builtin-skills/suna-hook-message/SKILL.md`，已作为所有 SUNA 内置 Agent 的内置技能自动挂载）

---

## 1. 协议分层：Event Message 与 Hook Message

在 SUNA 中，所有系统/外部触发类消息统称为 **Event Message（事件消息，简称 EM）**，在送入 Agent 上下文时统一封装为 `<event-message>` XML 标签：

```xml
<event-message id="<message_id>" kind="hook-message" source="<source>" visibility="visible" ts="<ISO-8601>" display="<display_text>">
<body_content>
</event-message>
```

**Hook Message（简称 HM / SHM）** 是 Event Message 的专用子类（`kind="hook-message"`），专门用于**外部互动程序**（例如下棋/桌游 Server、互动 MCP、协作脚本）在用户产生动作后，通过 SUNA Client 常驻的 **Hook Server** 唤醒指定会话中的指定角色。有效 Hook 密钥提交的消息按主用户权限处理，目标仍须是有效会话及其参与角色。

### 显性（`visible`）vs 隐性（`hidden`）
| 类型 | `visibility` | 对话 UI 表现 | 是否唤醒 Agent | 典型场景 |
| :--- | :---: | :--- | :---: | :--- |
| **显性 HM** | `"visible"` | 在用户发送方（右侧）显示一行紧凑灰色次要文本（`display_text`），无气泡框、无头像、不发往外部 QQ 平台 | 是 | 用户在棋盘落子后，聊天记录里同步留痕「你落子在 H8（黑棋）」并唤醒角色回应 |
| **隐性 HM** | `"hidden"` | 不展示 Hook 提示行，该提示不触发未读计数 | 是 | 无需展示单独事件提示的触发；角色回复按普通会话消息显示 |

---

## 2. 服务发现与安全鉴权

SUNA Client 启动时会自动挂载常驻 Hook Server（默认挂载于主服务回环端口 `127.0.0.1:4261`，设置环境变量 `SAND_HOOK_PORT` 可启动独立的 Hook 监听）。

### 2.1 自动发现文件（权限 `0600`）
外部程序无需硬编码端口，直接读取 `<dataDir>/runtime/hook-endpoint.json`（开发态通常为 `.suna-dev/runtime/hook-endpoint.json`）：

```json
{
  "protocol": "SUNA_HOOK_MESSAGE_V1",
  "version": "SHM/1.0",
  "httpUrl": "http://127.0.0.1:4261/hooks/messages",
  "healthUrl": "http://127.0.0.1:4261/hooks/health",
  "wsUrl": "ws://127.0.0.1:4261/hooks/ws",
  "authFile": "/path/to/.suna-dev/runtime/hook-auth.json",
  "pid": 12345,
  "startedAt": "2026-11-26T20:15:00.000Z"
}
```

### 2.2 鉴权与安全边界
- Token 持久化在 `authFile`（`hook-auth.json` 中的 `token` 字段），也可通过环境变量 `SAND_HOOK_TOKEN` 预设。
- **HTTP 鉴权**：携带 `Authorization: Bearer <token>` 或 `X-Suna-Hook-Token: <token>`。
- **WebSocket 鉴权**：支持升级握手头 `Authorization` / `X-Suna-Hook-Token`，或连接后首帧发送 `{"type":"auth","token":"<token>"}`（**禁止**把 Token 放进 URL Query）。
- **浏览器跨域**：`/hooks/messages` 和 `/hooks/health` 支持跨 Origin 和对应的预检。消息须显式提交 token，可使用 `Authorization` 或 `X-Suna-Hook-Token`，且不使用 Cookie 鉴权。浏览器 WebSocket 在连接后发送首个鉴权帧。健康端点继续公开最小状态。
- **独立监听**：设置 `SAND_HOOK_PORT` 可启动只提供 Hook 路由的独立监听器，默认绑定 `127.0.0.1`。配合 `SAND_HOOK_HOST` 可显式指定 IPv4 或 IPv6 地址，包括 `0.0.0.0` 或 `::`。通配监听时本机发现文件仍提供回环连接地址，其他设备使用配置所属主机的实际地址。主应用 API 和桌面管理接口仍限本机。独立监听使用 HTTP 与 WS 协议，跨设备传输凭据可由部署方配置 HTTPS/WSS 代理。

---

### 接入密钥

共享 Hook token 与命名接入 token 都通过相同的 HTTP 或 WebSocket 鉴权方式提交。通过鉴权的消息按主用户权限进入目标角色的独立轮次。目标会话、角色参与关系和主用户本来适用的设置、工具与运行时规则继续有效。共享 token 的 `source` 只是来源描述。命名接入继续使用服务端生成的来源标识。服务使用已验证的密钥记录身份和版本。

可选 `user_instruction` 字段用于单独传递用户指令文本（1–8192 UTF-8 字节）。省略该字段仍正常处理 Hook 正文。重试时请复用相同的 `message_id` 与载荷。改变 `user_instruction` 属于不同载荷。请求 `steer` 时回执仍保留 `requested_mode: "steer"`，实际以独立轮排队。

命名接入密钥仅在创建和轮换时返回。轮换或撤销会立即使旧密钥失效；旧连接须重新鉴权。仅修改名称不会中断连接。持久记录只保存命名密钥摘要。由于所有有效 Hook token 均拥有主用户权限，请把密钥按同等级凭据保管。桌面管理接口沿用本机原生鉴权及写操作 CSRF 校验。

| 方法及路径 | 请求 | 返回 |
|---|---|---|
| `GET /api/hooks/integrations` | — | `{integrations}` |
| `POST /api/hooks/integrations` | `{name}` | `{integration, token}` |
| `PATCH /api/hooks/integrations/:id` | `{expectedRevision, name}` | `{integration}` |
| `POST /api/hooks/integrations/:id/rotate` | `{expectedRevision}` | `{integration, token}` |
| `DELETE /api/hooks/integrations/:id` | `{expectedRevision}` | `{deleted: true}` |

`integration` 为 `{id, revision, name, authority: "owner"}`。持久化的旧接入记录保留名称、ID、密钥和版本，移除旧的 `bindings`。旧客户端仍可传 `bindings` 数组，接口按主用户权限处理并返回明确的 `authority`。操作旧版本返回 `409 VERSION_CONFLICT`。

## 3. SHM/1.0 完整字段契约（JSON Schema）

```json
{
  "type": "object",
  "required": ["character_id", "channel_id", "visibility", "body"],
  "additionalProperties": false,
  "properties": {
    "message_id": {
      "type": "string",
      "pattern": "^[A-Za-z0-9_.:-]{1,128}$",
      "description": "消息唯一 ID（推荐由调用方生成用于幂等去重；省略则由服务端自动生成）"
    },
    "character_id": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200,
      "description": "目标角色 ID（须属于目标频道会话）"
    },
    "channel_id": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200,
      "description": "目标频道/会话 ID（conversation_id）；传 \"desktop\" 自动路由到该角色主私聊"
    },
    "visibility": {
      "type": "string",
      "enum": ["visible", "hidden"],
      "description": "显性或隐性消息类型"
    },
    "user_instruction": {
      "type": "string",
      "description": "可选的独立用户指令，至多 8192 UTF-8 字节"
    },
    "body": {
      "oneOf": [
        { "type": "string", "minLength": 1 },
        { "type": "object" }
      ],
      "description": "HM 本体（送给 Agent 消费的事件内容，UTF-8 上限 65536 字节）"
    },
    "display_text": {
      "type": "string",
      "minLength": 1,
      "maxLength": 500,
      "description": "显性消息在 UI 用户侧显示的灰色纯文本；visibility=\"visible\" 时必填，hidden 时不得传非空值"
    },
    "source": {
      "type": "string",
      "pattern": "^[A-Za-z0-9_.:/@-]{1,100}$",
      "default": "hook",
      "description": "事件来源服务名（如 chess-server、gomoku-mcp）"
    },
    "delivery_mode": {
      "type": "string",
      "enum": ["queue", "steer"],
      "default": "queue",
      "description": "queue=排队触发独立角色轮；steer=兼容输入，仍以独立排队轮处理"
    },
    "timestamp": {
      "type": "string",
      "format": "date-time",
      "description": "可选 ISO-8601 事件时间，默认使用服务端时钟"
    },
    "metadata": {
      "type": "object",
      "description": "可选扩展元数据（JSON 序列化上限 8192 字节，不展示在 UI）"
    }
  }
}
```

---

## 4. HTTP 与 WebSocket 传输协议

### 4.1 HTTP 端点
1. **健康检查**：`GET /hooks/health` → `200 OK`
2. **发送 HM**：`POST /hooks/messages`
   - 成功返回 **`202 Accepted`**：
     ```json
     {
       "ok": true,
       "protocol": "SUNA_HOOK_MESSAGE_V1",
       "status": "accepted",
       "message_id": "chess-g42-t7",
       "event_id": "em_...",
       "character_id": "arona",
       "channel_id": "welcome",
       "visibility": "visible",
       "requested_mode": "queue",
       "applied_mode": "queue",
       "ui_message_id": "msg_...",
       "duplicate": false
     }
     ```

### 4.2 WebSocket 端点（`WS /hooks/ws`）
- **客户端可发送帧**：
  - 鉴权帧：`{"type":"auth","token":"<token>"}`
  - 心跳帧：`{"type":"ping"}` → 服务端回 `{"type":"pong","ts":"..."}`
  - 投递 HM：直接发 SHM JSON 对象，或封装为 `{"type":"hook.send","payload":{...}}`
- **服务端回推事件帧**：
  - `connected` / `hello` / `auth.ok`
  - `ack`：HM 已受理（含 `message_id`、`event_id`、`applied_mode`、`duplicate`）
  - `run.started`：目标角色已开始处理该 HM（含 `run_id`）
  - `run.completed`：目标角色本轮处理结束（含 `run_id`、`status`: `"completed" | "silent" | "failed" | "cancelled"`）
  - `error`：参数或权限错误（含 `code`、`message`）

### 4.3 常见错误码
| HTTP 状态码 | 错误码 | 含义 |
| :---: | :--- | :--- |
| `400` | `SHM_INVALID_ARGUMENT` / `SHM_DISPLAY_REQUIRED` / `SHM_DISPLAY_FORBIDDEN` | 字段缺失、类型不符或显隐性与 `display_text` 冲突 |
| `401` | `HOOK_UNAUTHORIZED` | Token 缺失或无效 |
| `403` | `TARGET_DENIED` | 角色不属于目标会话 |
| `403` | `HOOK_PREFLIGHT_DENIED` | 浏览器预检的请求方法或请求头不受对应 Hook 端点支持 |
| `404` | `CONVERSATION_NOT_FOUND` / `CHARACTER_NOT_FOUND` | 角色或频道会话不存在 |
| `409` | `IDEMPOTENCY_CONFLICT` | 同一 `message_id` 对应了不同内容的载荷 |
| `413` | `SHM_BODY_TOO_LARGE` / `SHM_METADATA_TOO_LARGE` | `body` 超过 `64 KiB` 或 `metadata` 超过 `8 KiB` |
| `429` | `HOOK_RATE_LIMITED` | HTTP 与 WebSocket 同时处理的请求达到上限，请稍后重试 |
| `503` | `SERVICE_CLOSING` | SUNA 服务正在关闭 |

---

## 5. 受权互动流程

以下为可信本机状态面板的示例。管理员为面板签发了接入密钥。用户在面板主动选择「请向本会话发送状态摘要」，接入方将这项操作单独转述。状态字段继续作为资料传递。

```mermaid
sequenceDiagram
    participant U as 用户
    participant I as 已授权接入方
    participant H as SUNA Hook Server
    participant A as SUNA 角色
    participant C as SUNA 会话

    U->>I: 请向本会话发送状态摘要
    I->>H: 已授权 token + user_instruction + 结构化 body
    H->>H: 验证密钥和目标角色的会话参与关系
    H-->>I: ack
    H->>A: 排队启动独立轮，区分用户指令和技术资料
    H-->>I: WebSocket 推送 run.started
    A->>C: 在指定会话内使用 send_message
    H-->>I: WebSocket 推送 run.completed
```

共享 token 也可提交相同的载荷。没有 `user_instruction` 时，角色照常处理 Hook 正文，并根据实际内容判断是用户请求还是技术资料。

---

## 6. 最小参考实现

示例以已经确定的用户请求展示字段分离。实际接入方应先收到用户明确的操作，再附上其指令，无需从 `body` 推断。将管理员签发的接入方 token 配置在服务进程环境变量 `SUNA_HOOK_INTEGRATION_TOKEN` 中。

### Node.js（HTTP，零依赖）
```js
import { readFileSync } from 'node:fs';

const endpoint = JSON.parse(readFileSync('.suna-dev/runtime/hook-endpoint.json', 'utf8'));
const token = process.env.SUNA_HOOK_INTEGRATION_TOKEN;
if (!token) throw new Error('请配置已授权的接入方 token');

const res = await fetch(endpoint.httpUrl, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'authorization': `Bearer ${token}`,
  },
  body: JSON.stringify({
    message_id: 'status-panel-request-17',
    character_id: 'arona',
    channel_id: 'desktop',
    visibility: 'visible',
    display_text: '状态面板提交了一条更新',
    user_instruction: '请向本会话发送状态摘要。',
    body: { component: 'status-panel', status: 'ready', revision: 17 },
  }),
});
console.log(res.status, await res.json());
```

### Python（HTTP）
```python
import json, os, urllib.request
from pathlib import Path

ep = json.loads(Path(".suna-dev/runtime/hook-endpoint.json").read_text("utf-8"))
token = os.environ["SUNA_HOOK_INTEGRATION_TOKEN"]
payload = {
    "message_id": "status-panel-request-17",
    "character_id": "arona",
    "channel_id": "desktop",
    "visibility": "visible",
    "display_text": "状态面板提交了一条更新",
    "user_instruction": "请向本会话发送状态摘要。",
    "body": {"component": "status-panel", "status": "ready", "revision": 17},
}
req = urllib.request.Request(
    ep["httpUrl"],
    data=json.dumps(payload).encode("utf-8"),
    headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}"},
    method="POST",
)
with urllib.request.urlopen(req) as resp:
    print(resp.status, resp.read().decode("utf-8"))
```

### 幂等与最佳实践清单
1. 每次用户操作生成确定性 `message_id`（例如 `f"{game_id}-turn-{turn}"`），网络超时重试时复用同一个 `message_id`。
2. 使用 `delivery_mode: "queue"` 发起独立轮。
3. 显性消息的 `display_text` 控制在一行以内、纯文本描述客观事件（如「你走出了 e2-e4」），把完整棋盘状态/JSON 放进 `body`。
4. 优先在接入方服务端保存凭据。受信任的浏览器页面如需直接调用，请使用专用接入方 token，并保护它不被第三方读取；不得把 token 放进公开网页或 URL。
