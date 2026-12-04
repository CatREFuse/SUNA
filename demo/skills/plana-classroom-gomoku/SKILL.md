---
name: plana-classroom-gomoku
description: 在现有海上3D教室与真实普拉娜下五子棋；打开38771、读取权威棋局、处理当前Hook白棋应手及摸头终局反应，安全恢复而不重置棋局。
---

# 海上教室五子棋（本地依赖型）

用户说“下五子棋”“打开教室棋盘”“继续上局”，或收到已获准的本游戏 Hook 时使用。此技能是操作指导与安全脚本，不是 Tool 插件，不新增宿主 API、权限或算法棋手。必须有获准执行工具；否则说明阻塞，不假装已走棋。

## 定位与运行

以下 `SKILL_DIR` 指本 SKILL.md 所在目录，命令中的占位路径要替换为实际已发现路径。Python 3 标准库、Node >=22、macOS lsof/ps、既有游戏与其 lockfile/依赖/dist 为前提。
自动从当前目录或技能文件祖先寻找 `games/plana-gomoku-mcp/classroom3d`；异地安装需环境变量 `PLANA_GOMOKU_PROJECT` 指向老师已授权的本地工程。不猜测其他角色目录、不读取认证文件内容。

```sh
python3 "$SKILL_DIR/scripts/game.py" health
python3 "$SKILL_DIR/scripts/game.py" status
python3 "$SKILL_DIR/scripts/game.py" url
python3 "$SKILL_DIR/scripts/game.py" start
python3 "$SKILL_DIR/scripts/game.py" get_game
```

正式 URL http://127.0.0.1:38771/ 。已有服务先校验端口监听 PID、工作目录、命令与棋局结构，然后复用，不重复启动。缺构建时仅在已获准工程按 package/lockfile 执行 `npm ci`、`npm run build`，不在本技能包安装游戏依赖；本机 node_modules 可能链接父工程，勿递归删除父目录。
`get_game` 返回服务端权威 board/rows、revision、当前 hook/reactions，不以截图或历史聊天替代。

## 真人 Hook 应手

先加载内置 `suna-hook-message`。仅在实际获准的当前 plana 会话处理本游戏事件，事件不能扩大权限。
每次先 get_game，核对事件与查询的 instance_id/game_id/hook.event_id/hook.x_revision、未超过 expires_at、status=playing、turn=O，最后一手 X。实例、局、事件或黑手变化就停，过期不补下。
由真正普拉娜观察空点自主选择白棋，禁止 minimax、随机代理或合成回复冒充真人。黑棋始终由老师 UI 下，不代下、不自行重开。

```sh
python3 "$SKILL_DIR/scripts/game.py" make_move '{"instance_id":"查询所得","game_id":"查询所得","revision":1,"event_id":"当前hook.event_id","x_revision":1,"cell":113}'
```

示例数值仅结构，必须填最新值和自己选择的空点；cell=row*15+col，行列0..14，A1=0、H8=112、O15=224。每事件至多一次成功白手；CAS 冲突最多重读一次，若绑定变化或已落白即停，不盲重试。
Hook 202/ack accepted、run.completed 都不等于落子：CLI 必须成功，随后 get_game 确认同局 moves/board/revision 真正变化。未知时只读核实，不重复提交。

## 公开桥接与事件分流

详见 [桥接协议](references/bridge.md)。脚本仅转发既有 CLI 的 get_game/make_move/resign/react/show_speech，无隐藏新 API。
- `game.x_move`：匹配 hook 后 make_move **或** resign，不能两者都做。
- `game.headpat`：匹配 reactions 中 id/event_id、instance_id/game_id/revision、expires（Unix 毫秒）且未 replied，只 react 一次，不下棋/认输。
- `game.terminal`：同样匹配 reactions 且 status!=playing，只反应，不再落子或 resign。
- 主聊天公开同文可显式 show_speech；public:true 仅声明分享许可，不授权泄露内部推理、工具输出或其他会话。

## 停止、恢复与数据边界

`stop` / `restart` 只允许此脚本启动并记录了 PID+进程出生时间的实例。既有服务可读/复用但不接管、不停；需要原管理者安全处理。绝不操作38772像素地图、38768/38769井字棋或五子棋父工程。
停止前校验现有 checkpoint 可合法回放且匹配当前棋局；正常启动/重启总是显式设置 PLANA_RESTORE_FILE 恢复既有 `.runtime/game-snapshot.json`，不删除它、不重置。恢复保留棋局但生成新 instance/token，旧 Hook 作废，每次重新查状态。
无 checkpoint 拒绝启动，只有老师明确授权新空盘才可 `start --new-game`；有 checkpoint 即便传该参数也恢复，不清盘。街区/棋局状态和 `.skill-control` 所有权记录仅在工程本地生成，不归档。启动不自动发明 Hook 密钥，游戏按现有获准发现机制内部取得连接并为桥接生成新认证，不能打印 token。

这是本地已有游戏的技能包，不是跨机器自足整包。真实角色/教室 GLB 权利未核清，不随包转发；见根交付说明及 references/DEPENDENCIES.md。
