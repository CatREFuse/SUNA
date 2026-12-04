# 沙之书桌面外壳

Electron 主进程负责窗口、状态栏和文件选择，Vue 在本机 HTTP 页面中运行。渲染器使用 `contextIsolation` 与 `sandbox`，不开放 Node；preload 仅导出明确的窗口、桌宠、素材、导出与会话浏览器操作。应用中的普通外部 HTTP(S) 链接交给系统浏览器，右栏浏览器通过独立原生网页视图导航。

主进程通过随包 Node 启动 `src/server.mjs`，不把 Electron 的 Node ABI 用于 SQLite。后台就绪后通过 IPC 返回随机回环端口与仅主进程持有的原生授权头。关闭主窗会驻留状态栏；退出应用会关闭所有窗口、停止渠道与会话、关闭自有 DSH 后再退出后台。

桌宠使用独立透明、置顶窗口；可以显示所选角色、切换鼠标穿透，并从状态栏恢复交互。官方 DSH GUI 在没有 preload 的独立窗口中打开，使用同一运行环境的一次性授权 URL 与独立 Cookie 分区。

## 会话浏览器

`ConversationBrowser.vue` 接收 `conversationId`、`active` 和 `overlayBlocked`，提供地址栏、前进 / 后退、刷新 / 停止与关闭操作。桌面端使用 Electron 45 的 `WebContentsView`，由主进程绑定到主窗口；网页版明确显示桌面应用可用，不用 iframe 代替真实导航。这是用户操作的网页容器，当前没有 Agent 控制或共享模型浏览器会话的工具。

每个实际打开网页的会话使用独立、随机 hash 命名的内存 Session。切换会话保留对应页面和登录状态，最多同时打开 12 个网页；空会话不分配网页资源。关闭网页会销毁 WebContents 并清除该会话网页的 cookie、缓存和存储；退出应用会等待全部清理完成。浏览器数据不共享应用、DSH GUI 或系统浏览器的账号状态，也不持久化到下次应用启动。

网页没有 preload / Node / 应用桥接，启用 sandbox、contextIsolation 和 webSecurity。主进程仅接受主窗口主 frame 的窄 IPC，并核验 Core 中实际存在的会话 ID；设置窗口、桌宠和网页本身不能调用浏览器控制。用户输入、页面导航、子 frame 导航与重定向只接受不含账号密码的 HTTP(S) 地址。请求层阻止本应用 API / renderer 地址及本机别名；权限、弹窗、下载和外部协议默认拒绝。

切换标签、打开应用对话框、隐藏主窗或调整窗口尺寸时，原生视图从主窗口移除；界面重新测量可见区域后才重新挂载。单独设置窗口不承载网页。实现按官方 [WebContentsView API](https://www.electronjs.org/docs/latest/api/web-contents-view)、[导航事件](https://www.electronjs.org/docs/latest/api/web-contents) 与 [安全约定](https://www.electronjs.org/docs/latest/tutorial/security) 核对本机 Electron 类型定义。

[原生浏览器报告](../artifacts/browser-native-smoke.json) 是 `packaged:false` 的当前源码证据：真实 localhost 页面正文与导航、历史 / 刷新、会话存储隔离、地址 / 重定向拦截、弹窗 / 下载 / 权限拒绝、视图隐藏和关闭清理共 7 项通过。`tests/browser-policy.test.mjs` 的 4 项边界测试另外通过。该报告不证明远程账号登录、Agent 浏览器控制或旧 Downloads 包已包含新浏览器；四栏界面的 CUA 操作记录由主界面验收另行记录。

## 开发与打包

```sh
. scripts/env.sh
npm run dev
npm run build
node scripts/create-icon.mjs
npm run package
```

应用图标原图为 `desktop/assets/icon-source.png`，保留用户提供的图案。在 macOS 安装 Xcode Command Line Tools 后，`scripts/create-icon.mjs` 调用 AppKit/Core Animation 公开接口，以原生连续圆角遮罩将原图等比放入 1024px 画布中央的 824px 区域，四边留透明空间；再用系统 `sips` 缩放和 `iconutil` 打包，输出 `icon.png` 与十种尺寸的 `icon.icns`。不重绘白色标记或覆盖原图。开发 Dock、应用窗口与安装包使用生成后的图标。

开发服务器使用 Vite `4260`、后台 `4261`。正式包使用随机端口，Vue 静态产物和后台源码位于 `Resources/backend`，完整 DSH/Node/包管理器位于 `Resources/dsh`。这些资源必须放在 asar 外，独立 Node 才能直接读取。所有 pnpm 软链接逐个校验为包内相对链接，保证应用移动后仍能启动。

`scripts/package-app.mjs` 收录三种渠道 ZIP、TTUF 示例 ZIP 与 DSH 桥接 ZIP / TGZ。渠道与 TTUF 同版本不同字节的包会拒绝覆盖，更新代码需升版本。打包白名单只包含桌面代码、后台代码、UI 产物、配置参考、插件和运行环境，不带 `.qa`、`artifacts`、用户数据或测试模型。默认首启只有助手与空对话。

当前产物为 macOS arm64 `.app` 与 ZIP。签名仅为本机 ad-hoc，未使用 Apple Developer ID 或公证；不声称已经完成公开分发签名。其他平台必须先生成匹配平台和架构的 DSH/Node bundle。

## 原生验收

设置 `SAND_DATA_DIR` 为独立测试目录、`SAND_SMOKE_REPORT` 为报告绝对路径，直接运行 Electron 或打包后 `Contents/MacOS/Sandbook`，可执行真实窗口测试。它验证首启消息数、管理员、preload、窗口/托盘、关闭主窗驻托盘、桌宠置顶和透明像素、点击穿透，以及官方 DSH GUI 结束加载并呈现实际导航。错误与网络失败会写入报告，截图保存在同目录。

可额外设置 `SAND_SMOKE_PET` 为测试 Live2D ZIP 或 VRM 绝对路径：仅在该 QA 数据目录导入模型并赋给助手，等待桌宠 renderer ready 和真实 Canvas 尺寸，保存 Electron 渲染截图。此测试素材不会进入发布包。
