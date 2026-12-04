# 分层测试执行说明

本说明对应 `scripts/test-chains.mjs` 的 r2 实现。它是增量开发的可选入口，不替代原 `npm test`、类型检查、构建、真实 SDK/插件集成与经授权的真实账号验收。快速门禁通过只说明已运行的门禁通过，不等于全部功能稳定。

## 查看计划

在 SUNA 根目录使用随项目携带的 Node 24+：

```sh
runtime/dsh/bin/node scripts/test-chains.mjs --plan
runtime/dsh/bin/node scripts/test-chains.mjs --changed src/core/group-decision-window.mjs --plan
runtime/dsh/bin/node scripts/test-chains.mjs --full --plan
```

`--changed` 每次接收一个项目相对路径；多文件重复该参数。它不读取 Git diff，不从当前工作区自动推断变更。不要省略共享模块、配置或删除路径来人为缩小计划。

初版只有 `group-decision-window.mjs`、`group-decision-projection.mjs`、`group-wake-words.mjs` 三个受审叶模块可以进入缩小候选规则。执行器递归查找相对字面 import/URL/读取引用，保留 boundary，并扩展消费者涉及的链。实际 window 模块经 book-service 会扩大到多个领域。未知路径、新文件、共享模块、配置、插件、运行时、不传 changed 或使用 full，均采用全部链。动态路径扫描不是任意模块缩小覆盖的证明。

## 串行门禁

```sh
suna_test_output="$(mktemp -d /private/tmp/suna-gates.XXXXXX)"
runtime/dsh/bin/node scripts/test-chains.mjs --output "$suna_test_output"
```

顺序为 boundary → group → client → channel → remaining。每链的文件也串行；名字用于安排诊断，不构成功能依赖已经完全分离的证明。执行器对 gate 文件优先归属，避免 full 模式重复执行同一文件。

| 链 | 快速门禁文件（tests/ 下，均为 .test.mjs） |
|---|---|
| boundary | permission-boundary、runtime-native-permissions、client-credentials |
| group | group-decision-window、group-decision-projection、group-decision-all-errors |
| client | worker-client-request |
| channel | channel-group-input、channels-webui |
| remaining | product-version |

其中没有完整 UI、所有模型、所有渠道和所有历史回归；按实际变更补做必要的现存测试。UI、权限、插件、运行时、群聊变更仍遵守 AGENTS.md 的相应测试要求。UI 测试先读 DESIGN.md。fixture 通过不算真实账号在线验收。

门禁失败会停止后续链，追加该链剩余诊断；group 的受审叶模块模式还纳入跨链消费者。诊断通过不能覆盖先前失败。定位后可使用日志中的精确文件单独复现，例如：

```sh
runtime/dsh/bin/node --test --test-concurrency=1 tests/group-decision-window.test.mjs
```

修复后先复测失败点，再复测受影响链。不要删断言、增加 skip 或修改历史日志来制造通过。

## 更完整的串行回归

```sh
suna_test_output="$(mktemp -d /private/tmp/suna-regression.XXXXXX)"
runtime/dsh/bin/node scripts/test-chains.mjs --full --regression-timeout-ms 1800000 --output "$suna_test_output"
```

full 在每链门禁通过后运行该链其余默认 `tests/*.test.mjs` 文件，首个失败仍会停止后续链。只有所有计划步骤真实通过才可称该 full 计划通过。需要枚举全套失败时继续使用原 `npm test` 并保存实际退出码；本说明不保证现有全套全绿。

`*.integration.mjs`、独立 runtime/真实 SDK/账号脚本不在默认 glob 内，保留其独立验收用途。运行真实账号、付费模型或影响实例生命周期的脚本前，必须具备对应授权，并遵守 AGENTS.md 的既有主私聊、管理员下线通知及投递确认要求。分层执行器不会自动完成这些验收。

## 时限和结果

gate 默认 60,000ms，full/diagnostic 默认 600,000ms。时限针对一次链/phase 子命令的全部串行文件，不是单个用例。可分别设置：

```sh
runtime/dsh/bin/node scripts/test-chains.mjs --gate-timeout-ms 120000 --regression-timeout-ms 1800000 --output /private/tmp/suna-explicit-limits
```

为每次运行选择新 output 目录，避免覆盖证据。参数必须是 1..2147482647 的整数；长回归应明确增大预算。超时表示阶段未完成，不等于产品断言失败，也不等于通过。

`report.json` 保存 mode/scope/changed/计划、limits、每步 files/phase/timeoutMs/durationMs、原始 rawExitCode/signal、有效 exitCode、timedOut/outcome 以及整体退出码。`outcome` 为 passed、test-failure、spawn-error 或 timeout。只要计时器触发，有效 exitCode 就是 124，即使进程捕获 SIGTERM 后原始退出为 0；下游也停止。保留原始退出码用于诊断，不能据此覆盖有效超时失败。POSIX 超时仅终止执行器自己创建的进程组。

每阶段原始日志与 report 一起保留。历史失败、环境 EPERM、SDK 条件跳过和真实服务未验收应分别记录，不能互相替代。解释耗时时列相同机器/Node/命令/覆盖深度，区分首次反馈、退役子集、全套和失败诊断追加成本；不要按用例数比例推算提速。
