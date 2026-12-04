# 原生屏幕读取私有 IPC

`src/runtime/native-screen-client.mjs` 是后端子进程与 Electron 主进程之间的客户端；`desktop/screen-capture.mjs` 是主进程捕获边界。两者不提供 renderer、普通 HTTP 或任意插件的截图入口。权限由设置中的统一工具策略管理，按角色默认、渠道账号、具体会话逐级继承；工具执行器与系统录屏许可仍须实际可用。

客户端接口：

```js
const client = createNativeScreenClient({transport: process, timeoutMs: 45000});
await client.captureScreen({
  permissionGranted: true, runId, characterId, conversationId, triggerId,
  provider, model, grantRevision, signal,
});
client.releaseRun(runId);
client.revoke({characterId, conversationId});
client.close();
```

`permissionGranted` 由 Core 根据冻结的可信触发者和当前角色工具策略推导，不能从工具参数或插件输入接受。主进程回查完整 binding，服务端只认可当前已登记 Run 的同一描述，并重新判断权限及渠道管理员绑定。主体和授权版本在同一 Run 内固定；主体变化、取消、超时、释放或撤回后，原 Run ID 不能复用。撤回只取消相关角色与会话的任务，不修改其他授权；重新授予后需要新 Run。注册表有上限，满时拒绝新 Run，不淘汰取消记录来恢复旧权限。

| 方向 | 消息 |
| --- | --- |
| 子进程 → 主进程 | `{type:'screen-capture', id, binding}` |
| 子进程 → 主进程 | `{type:'screen-capture-cancel', id}` |
| 子进程 → 主进程 | `{type:'screen-capture-release-run', runId}` |
| 子进程 → 主进程 | `{type:'screen-capture-revoke', characterId, conversationId}` |
| 主进程 → 子进程 | `{type:'screen-capture-result', id, binding, ok:true, result}` |
| 主进程 → 子进程 | `{type:'screen-capture-result', id, binding, ok:false, error:{code,reason}}` |

`binding` 包含 `permissionGranted/runId/characterId/conversationId/triggerId/provider/model/grantRevision`。主进程原样回传这组描述；客户端核对全部字段。`result` 是 `{images, capturedAt, grantRevision}`；`images` 按主屏优先、其余屏幕稳定标识排序，包含所有显示器完整画面的内存 PNG，各自包含 `mime/data/width/height/capturedAt/displayId/grantRevision/source`。每图最多 4096 边、8 MiB，集合最多 16 屏、24 MiB，保留画面比例；`source` 说明原显示器、缩略图尺寸和缩小状态。客户端验证 PNG 容器、尺寸、来源元信息与授权版本，只复制白名单字段。

主进程每次采集前后都通过当前已登记任务和权限策略校验 `allowed/revision`，且 revision 必须与本次请求一致。授权后才调用 `desktopCapturer.getSources`，枚举 `getAllDisplays()` 并逐屏精确匹配 `display_id`，不依赖源顺序、名称或鼠标所在屏幕。系统屏幕录制权限缺失、显示器变化、比例不符或无法识别来源时拒绝返回。

错误使用 `tool.disabled / permission.denied / capture.unavailable / run.cancelled`，reason 仅允许已知代码；原生错误的任意文字不回传。此模块不落盘、不记录图像、不调用模型。像素仅由后续受控临时模型通道使用，不能写入 Session、附件或普通工具回执。

验证命令：`runtime/dsh/bin/node --test tests/native-screen-client.test.mjs tests/screen-capture.test.mjs`。当前 43 项通过，其中客户端 17 项、捕获主机 26 项，全部使用注入的 IPC 和 NativeImage 数据。它证明模块边界及两模块协议一致，不代表取得 macOS 权限、执行真实桌面截图或使用真实模型账号。

Electron 官方参考：[desktopCapturer](https://www.electronjs.org/docs/latest/api/desktop-capturer)、[DesktopCapturerSource](https://www.electronjs.org/docs/latest/api/structures/desktop-capturer-source)、[NativeImage](https://www.electronjs.org/docs/latest/api/native-image)、[systemPreferences](https://www.electronjs.org/docs/latest/api/system-preferences#getmediaaccessstatusmediatype-windows-macos)。

多屏集合在采集前后核对显示器配置和授权版本。缺屏、重复来源、任一图无效或超过总量限制时整次失败，不回退为主屏或部分屏幕。IPC 兼容旧单图输入，但规范化为多图集合。
