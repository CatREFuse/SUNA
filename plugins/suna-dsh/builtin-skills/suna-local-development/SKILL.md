---
name: suna-local-development
description: 用户要求使用本机 Codex 或 agy 做开发、测试或代码审查时，按授权目录选择前台命令或后台工具，并核实执行结果。
---

# 本机开发工具

## Codex

前台先在当前原生 Bash 环境用 `command -v codex` 和版本命令确认可执行文件。将已获准项目设置为 Bash 的 `workdir`，并把同一个绝对路径传给 `-C`。开发、测试和针对现有文件的审查使用 `exec`。在命令启动时加 `--skip-git-repo-check`，普通目录和 Git 工作树都可运行。目录授权、审批和沙箱继续按本轮配置执行。只读操作用 `read-only`，需要修改获准工作区时用 `workspace-write`。

```sh
"$codex_bin" exec -C "$project" --skip-git-repo-check -s "$sandbox_mode" -- "$task_prompt"
```

审查当前文件时，要求 Codex 根据实际源码给出文件、行号和发现。用户明确要求审查 Git 差异时，先确认同一工作目录的 Git 工作树和所需基线，再按范围运行 `codex review --uncommitted`、`codex review --base <分支>` 或 `codex review --commit <提交>`。缺少 Git 基线时如实说明；用户允许改为查看当前文件时，用上面的 `exec` 命令做文件级审查。

需要通过 `start_task` 后台委派时，保留用户的目标、获准项目目录和验收命令。委派任务内如有 `run_codex`，直接用它启动受控 Codex。通过已配置的本机授权与 PATH 运行，并根据实际退出码和输出，分别报告 Codex 进程、测试、构建和产物的结果。遇到目录、鉴权或进程启动错误时，回报对应步骤的具体原因。

## agy

前台在当前原生 Bash 环境中用 `command -v agy` 和 `agy --version` 确认本机 CLI，并将 Bash 的 `workdir` 设为已获准项目。使用这个环境中已有的原生登录与默认模型。用户明确指定模型时，使用 `--model` 选择该 CLI 支持的模型。启动和命令权限由当前 DSH 执行环境处理。

```sh
"$agy_bin" --print "$task_prompt"
```

后台委派使用 `start_task` 交代目标、项目和验收命令；子任务提供 `run_development_backend` 时，使用 `{"backend":"agy-acp","prompt":"任务内容"}`。默认使用本机已有的 agy 登录与默认模型。用户明确选择 Client 侧授权时加 `"auth":"client"`；使用 Client 侧指定供应商或模型时填 `provider` 或 `model`。按指定授权路径执行，保留实际失败原因和步骤回执。

区分 CLI 能启动、登录或模型能使用、实际命令已执行，以及测试、构建和产物已核验。运行受阻时报告当前步骤和原因。
