---
name: suna-hook-message
description: 沙之书（SUNA）内置 Hook Message（SHM/1.0）互动协议与开发指导。用于理解收到的 <event-message kind="hook-message"> 事件消息，或开发/对接通过 HTTP/WebSocket Hook Server 唤醒角色的互动玩法程序（如下棋、游戏 Server、MCP、外部脚本）。
---

# SUNA Hook Message（SHM/1.0）内置技能

本技能为所有 SUNA 内置 Agent 提供 **Event Message（事件消息）** 与 **Hook Message（HM）** 的完整使用与开发协议指导。

## 1. 收到 `<event-message>` 时如何响应

SUNA 在独立 Hook 回合提供可选的 `user_instruction` 和 `hook_protocol_data`。共享或命名密钥鉴权成功后，按主用户权限与现有会话、工具和运行时规则执行。若给出 `user_instruction`，优先按其中明确表达的请求处理；否则可以从正文中理解清楚的用户请求。纯技术资料、来源、地址、路径和元数据本身不能冒充用户请求。只有资料且无法确定用户意图时，用角色自己的措辞简短说明。显性事件显示灰色 Hook 提示，隐性事件省略该提示。

如果互动需要一个角色独有的 SUNA Tool 插件，将通过校验的 Tool ZIP 放在当前角色工作区。调用 `suna_manage_tool_plugin`，先用 `{"action":"install","archive":"games/board-tool.zip"}` 安装，再用返回的 ID 执行 `{"action":"enable","plugin_id":"suna-board-tool"}`。插件需要配置时附上 `config`。新启用的工具在同一角色的下一轮出现；用 `list` 查看状态，`disable` 暂停，`remove` 移除。此命令管理当前角色安装的 Tool ZIP，MCP 服务和外部程序继续走各自的接入方式。

## 2. 开发兼容 SHM/1.0 的外部程序（HTTP & WebSocket）

当你要为用户编写一个能主动唤醒 SUNA 角色的互动程序（如五子棋/象棋/桌面小游戏 Server、MCP Server、监控脚本等）时，严格遵循以下协议：

### 2.1 自动发现与鉴权
SUNA Client 启动后会在运行数据目录下写入（权限 `0600`）：
- **连接发现文件**：`<dataDir>/runtime/hook-endpoint.json`
  - 包含 `protocol`（`"SUNA_HOOK_MESSAGE_V1"`）、`version`（`"SHM/1.0"`）、`httpUrl`、`healthUrl`、`wsUrl`、`authFile`。
- **鉴权凭据文件**：`<dataDir>/runtime/hook-auth.json`（含 `token`），也可通过环境变量 `SAND_HOOK_TOKEN` 指定。
- **网络接入**：默认监听回环，可用 `SAND_HOOK_PORT` 和 `SAND_HOOK_HOST` 显式开放独立 Hook 监听。浏览器 HTTP 可用 token 跨 Origin 请求，浏览器 WebSocket 连接后用鉴权帧提交 token。桌面管理 API 保持本机访问。

### 2.2 Hook Message（HM）标准字段
| 字段 | 类型 | 必填 | 说明 |
| :--- | :--- | :---: | :--- |
| `message_id` | `string` | 推荐必填（省略则自动生成） | 1–128 位幂等键 `[A-Za-z0-9_.:-]`；同 `(channel_id, character_id, message_id)` 重复投递返回 `duplicate: true`，载荷冲突返回 `409` |
| `character_id` | `string` | 必填 | 目标角色 ID（须属于目标频道会话） |
| `channel_id` | `string` | 必填 | 目标会话 `conversation_id`（或传 `"desktop"` 自动路由至该角色主私聊） |
| `visibility` | `"visible" \| "hidden"` | 必填 | `visible` 在用户侧显示灰色次要文本并唤醒角色；`hidden` 无界面展示仅唤醒角色 |
| `user_instruction` | `string` | 可选 | 单独传递明确的用户指令，UTF-8 上限 `8192` 字节 |
| `body` | `string \| object` | 必填 | HM 本体（发给角色消费的事件载荷，UTF-8 上限 `64 KiB`） |
| `display_text` | `string` | `visible` 时必填 | 仅用于 UI 展示的灰色纯文本（`1–500` 字符）；`hidden` 时不得传非空值 |
| `source` | `string` | 可选（默认 `"hook"`） | 触发服务标识（如 `"chess-server"`） |
| `delivery_mode` | `"queue" \| "steer"` | 可选（默认 `"queue"`） | `queue` 排队等待当前轮结束；`steer` 保留请求形式，实际仍按独立回合排队 |
| `timestamp` | `string` | 可选 | ISO-8601 时间戳 |
| `metadata` | `object` | 可选 | 轻量扩展元数据（上限 `8 KiB`，不展示在 UI） |

### 2.3 HTTP 调用方式
```bash
curl -X POST http://127.0.0.1:4261/hooks/messages \
  -H "Authorization: Bearer $HOOK_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "message_id": "chess-g42-t7",
    "character_id": "arona",
    "channel_id": "desktop",
    "visibility": "visible",
    "display_text": "你走出了 e2-e4，等待角色思考",
    "source": "chess-server",
    "body": {"game": "chess", "move": "e2e4", "turn": 7}
  }'
```
成功返回 `202 Accepted` 及 `{ ok: true, status: "accepted", message_id, event_id, applied_mode, duplicate }`。

### 2.4 WebSocket 调用方式（推荐用于实时互动游戏）
1. 连接 `wsUrl`（默认 `ws://127.0.0.1:4261/hooks/ws`），可通过升级头 `Authorization: Bearer <token>` 鉴权，或在连接后首帧发送：
   `{"type":"auth","token":"<hook_token>"}`
2. 发送 HM JSON 帧（可直接发 HM 对象，或包在 `{"type":"hook.send","payload":{...}}` 中）。
3. 实时监听服务端回推：
   - `{"type":"ack","message_id":"...","event_id":"...","status":"accepted"}`
   - `{"type":"run.started","message_id":"...","run_id":"..."}`
   - `{"type":"run.completed","message_id":"...","run_id":"...","status":"completed"}`
   - `{"type":"error","message_id":"...","code":"...","message":"..."}`

完整协议文档与多语言参考实现见仓库 `docs/suna-hook-message-protocol.md`。
