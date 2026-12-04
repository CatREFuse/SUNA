# 表单组件约定

> 历史范围记录：当前界面与交互以 [DESIGN.md](../DESIGN.md) 中最新用户确认规范为准；不按本记录恢复已移除功能或旧配置布局。

`CustomSelect.vue` 使用自绘按钮与列表项，Popover API 只负责将弹层显示在顶层。弹层保留在当前 DOM 层级，因此在模态框中不会被裁剪，也不会移到 modal 的 inert 区域。所有目前的下拉字段均已替换，选项值保留 string、number、boolean 原始类型。

键盘支持方向键、Home/End、Enter/Space、Esc、Tab 与前缀输入定位；禁用选项不参与导航。Esc 或选择后回焦，Tab 和点外部不抢回焦点。窗口缩放与滚动时重新定位，低处的控件向上展开。

`CheckboxControl.vue` 使用按钮的键盘行为和 `role=checkbox`。焦点使用底色或文字下划线，选中使用底色、字重和勾选图标。`form-controls.css` 通过 Vue scoped style 在各编辑页共享；全局相同焦点规则也已统一，未改页面布局规则。

`ToggleSwitch.vue` 使用自绘开关、按钮键盘行为和 `role=switch`，点击与焦点目标至少 44×44；选中使用底色和滑块位置，焦点使用底色。仅由导入按钮触发的文件输入直接隐藏，并从键盘顺序与无障碍树移除，保留原有文件导入处理。

图标统一通过 `Icon.vue` 映射已安装的 `@lucide/vue` 官方导出；通用图标不冒充平台品牌标志。产品名保留，界面操作名称和提示使用直接功能描述。

设置内容由 `SettingsView.vue` 提供，桌面容器使用独立窗口 `?window=settings`。桌面宽度下按功能分组，表单使用横向两列或字段与动作同行。`/runtime/model` 的 `models` 为同一接口下的额外模型 ID；默认模型单独保存在 `model`。外部 DSH 模式仅保存 Provider/model；密钥由外部 DSH 管理。

后台任务分组通过 `/settings` 保存 `background.enabled`、`background.diaryEnabled`、`background.dreamCron` 与顶层 `timeZone`。保存携带版本，失败显示明确错误并保留输入；重新读取是显式放弃编辑操作。没有新增角色级覆盖或 Cron 列表。

网页搜索分组固定使用 Tavily，通过 `GET /search/status` 读取不含密钥的状态，以 `PATCH /search/settings` 提交启用值、可选新密钥及版本。未保存密钥且输入为空时开关禁用；密码框只接收用户输入，成功提交后清空，停用时保留原密钥，清除密钥同时停用。失败显示内联错误并保留编辑值；显式重新读取才放弃编辑。字段与动作同行，复用自绘开关，不改变独立设置窗口入口。`已启用` 表示适配器配置可用，不等同账户在线验收。

网页搜索本轮新增两项组件状态回归和两项真实 HTTP 往返，连同原有同文件回归共 14 项通过，类型检查通过。覆盖密钥不回显、停用/清除、动态工具可用状态、版本冲突保留输入和延迟响应；[记录](../artifacts/ui-websearch-http.json)不包含实际浏览器布局或真实 Tavily 账户验收。

验证：组件逻辑测试覆盖下拉键盘/禁用/布尔值/定位、设置模型列表及外部 DSH 请求边界；新增真正 UI 客户端、临时 HTTP 服务、Core 与 SQLite 往返，合并提示词和存储回归共 36 项通过；Vue 类型检查通过。详细范围见 [ui-copy-audit.md](ui-copy-audit.md)。这些是逻辑、HTTP 与类型证据；新增后台分组的实际浏览器布局和原生设置窗口验收由主任务统一执行，旧 UI 截图不代表本轮结果。
