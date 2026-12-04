# 桌宠素材与渲染

桌宠窗口复用角色的 `pet` 配置。`?pet&character=<id>` 选角色，无配置时显示导入提示。透明画面上只有悬停/键盘聚焦后可见的工具栏：主窗口、点击穿透、隐藏。原生 IPC 由 desktop 层提供；点击穿透必须可从状态栏恢复。

## 素材接口

`createAssetStore({dataDir})` 返回：

- `await importAsset({name,data,columns?,rows?,fps?})`：data 为纯 Base64，返回 `{type,url,name,columns?,rows?,fps?}`。原始文件上限 160 MiB，HTTP JSON 层需容纳相应 Base64 开销。
- `await resolveUrlPath(relative)`：接受 `/assets-local/<uuid>/<file>` 或去掉前缀的路径，仅返回当前 dataDir/assets 内的已验证普通文件。

HTTP 导入为 `POST /api/assets/import`。每次导入复制到独立 UUID 目录，原始源文件可随后移动。服务不暴露外部路径或 `.asset.json`；不能把上传目录直接当通用静态根。模板 URL 可含中文路径的编码形式。

支持 PNG、WebP、GIF、VRM、Live2D ZIP。图片有格式/尺寸检查，最多 16384 边长且总像素不超过 64 Mi；帧图 rows/columns 1–64 且必须均分图片，fps 1–60。单帧 GIF/WebP 用浏览器原生动画。VRM 要求 GLB 2.0 和 VRM0/1 扩展，纹理与缓冲必须内嵌，不请求远端资源。

Live2D ZIP 需要且只能有一个 `.model3.json`，包含 Moc3 和所有声明的纹理/动作/表情/物理/姿势等文件。不执行包内脚本，仅保留模型声明的资源。ZIP 验证路径、CRC、解压尺寸、重叠区块、符号链接、大小写重复路径；解压总量最多 160 MiB / 2048 项。运行库另由应用提供，不从模型 ZIP 加载 JavaScript。

## 真正的渲染路径

- 帧动画：canvas 2D 对原始帧图按行列裁切；单图片保持透明与宽高比。
- VRM：three.js + `@pixiv/three-vrm` 的 GLTFLoader/VRMLoaderPlugin，真实网格、骨骼、材质、光照与透视相机。初始化自适应包围盒，姿势放松上臂，支持看向鼠标、眨眼与呼吸。角色 activity 为发言时驱动嘴部，不代表音频口型同步。
- Live2D：官方 Cubism Core + Pixi WebGL（预载 CSP 无 eval polyfill，以同源 HTML 图片加载纹理）+ `@jannchie/pixi-live2d-display/cubism4`，载入 Moc3、纹理、动作、表情、物理数据。鼠标注视与点击动作通过模型运行库执行。当前 bridge 使用逻辑 renderer.width 建立 GL viewport，因此此路径采用 resolution=1，避免 DPR=2 下半尺寸/偏位；VRM/帧路径上限 DPR=2。

`prefers-reduced-motion` 停止程序动作；隐藏页面暂停渲染帧。换模型、重新加载、组件卸载会停止 RAF、ResizeObserver、事件监听、fetch，并销毁 WebGL、模型、材质和纹理。异步加载有 generation 校验，迟到资源立即释放。失败状态保留明确提示和重试按钮，不以占位图宣布渲染成功。

## 验证证据与边界

2026-10-29 使用应用自带 Node v24.18.0：`node --test tests/assets.test.mjs` 8/8 通过；此前 assets+channels 合计 23/23；随后 channels 生命周期补充为 19/19，总计 27 项。`vue-tsc --noEmit` 通过，Impeccable detector 对两个新 Vue 文件无发现。

实际浏览器验收使用 `artifacts/pet-render-harness.mjs` 挂载相同 PetView/PetRenderer 与同一个 asset-store，官方 Haru Live2D 和 pixiv VRM1 Twist 模型经真实导入后显示，截图为 `artifacts/pet-live2d-real.png` / `pet-vrm-real.png`。几何 sprite 两帧在连续截图间实际变化。重复 Live2D/VRM 切换、错误清理及卸载的结果见 `artifacts/pet-render-smoke.json`。这是真实 renderer 与浏览器验证；harness 的原生工具栏 API 为调用记录桩，不能替代 Electron 窗口穿透/状态栏/置顶的原生验收。

自动化结构测试里的简化 GLB/Moc 数据只验证导入校验，不作为渲染成功证据。尚未验证任意用户模型的全部扩展、长期 GPU 泄漏或真实多屏/显示器缩放场景。

## 授权

Cubism Core 保留官方原文件与版权头，见 `public/vendor/live2d/NOTICE.md`。Core 是 Live2D 专有 Redistributable Code，并非本项目开源许可覆盖的文件；商业发布条件需遵循其当前协议。

真实 QA 模型及截图的来源和授权在 `artifacts/pet-fixtures/NOTICE.md`。Haru 的声音资源未包含，模型不作为产品默认形象；打包脚本应排除 `artifacts/`。VRM 文件自身标记允许再分发，保留其嵌入许可。角色素材需由用户在相应许可下导入。

## 快照刷新与 Live2D 纹理缓存回归

原生验收曾出现“ready 但模型只有黑色几何轮廓”。GPU 诊断显示第二个 renderer 的 texture.source 已消失。原因有两层：watch getter 每次返回新的数组，SSE / 轮询替换同内容的 pet 对象也会触发整个模型重建；Live2D bridge 的 `destroy({texture:true})` 又会启动未等待的 `Assets.unload`，后继模型可能命中即将被销毁的缓存纹理。

修复后以五个 primitive watcher 分别比较 type/url/columns/rows/fps；渲染任务串行，显式等待资源清理。Live2D 模型销毁与纹理卸载由组件分开管理，待 `Assets.unload(textureUrls)` 完成后才允许下一个模型开始加载。相同快照不会重建 canvas。

2026-10-29 的真实浏览器回归：连续 8 次替换完整 characters 快照，canvas 身份保持相同，renderer UID 0→0；随后以 10 ms 间隔 VRM→Haru→sprite→Haru，最终只有一个 canvas，两张 2048×2048 纹理的 Pixi GPU 缓存与 Cubism 绑定都有效，画面保持彩色且无 error。证据：[回归 JSON](../artifacts/pet-snapshot-regression.json)、[快速切换后的真实画面](../artifacts/pet-after-rapid-switch.png)。正式构建也在相同 Metal GPU 的浏览器中验证过彩色画面：[生产构建截图](../artifacts/pet-live2d-production.png)。原生修复后的验证由 Electron smoke 报告单独记录，不能用 browser 图替代。

`?petdebug=1` 显式开启只读 `window.__sandbookPetDiagnostics` getter，用于比较资源尺寸、纹理对象类型与 GPU 有效性；不包含账户信息、模型内容或可变 GPU 对象，卸载时删除。正常桌宠 URL 没有该属性，界面不展示实现信息。

修复后的 Electron 45.1.0 原生验收也已通过：透明窗口实际呈现彩色 Haru，角落 alpha 为 0，WebGL error 为 0；无关 SSE 快照前后 renderer UID 保持 0，两张纹理的 GPU 缓存和 Cubism 绑定均有效。A→B→A 素材切换分别建立 UID 1、2，恢复后仍为彩色，点击穿透和置顶状态也已读取验证。证据：[原生生命周期报告](../artifacts/electron-haru-lifecycle.json)、[首次渲染](../artifacts/electron-haru-lifecycle-pet.png)、[切换素材](../artifacts/electron-haru-lifecycle-second.png)、[恢复素材](../artifacts/electron-haru-lifecycle-restored.png)。该报告的 packaged 为 false；正式 .app 交付包的启动验收另行记录。

## 3D 形象与插件场景

GLB 和其他本地装扮共用素材导入、角色版本保存、透明桌宠和 PNG 捕获。带已适配动作的模型支持表情 KEY、工作与鼠标交互，普通 GLB 可以预览其内嵌动作。工作状态取自当前角色回复和仍开放的后台工作回执。角色拖动与窗口顶部拖动分别处理。

海上教室是可导入/停用的 TTUF 插件。其 petScene v1 描述内嵌环境 scene.glb、相机、角色配置字段与双人动作配对。独立窗口订阅插件自己的 scene-events，接收场景和两位绑定角色的模型地址、情绪动作键、发言与工作标志。断线重连后收到当前投影。插件管理可打开独立场景窗口，桌宠始终显示单人的透明装扮。教室分别取两名角色的 3D 装扮与状态，帧动画等装扮可同时用于桌宠。窗口共享工作和鼠标交互输入，场景截图携带场景与两个角色的标识。
