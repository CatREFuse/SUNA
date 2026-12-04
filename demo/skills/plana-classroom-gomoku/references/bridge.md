# 现有公开 CLI 协议

先 get_game。以下 JSON 中的实例、棋局、版本、事件、角色和频道必须从当前获准上下文/权威查询获得，不复制历史会话 ID；本地现有 Speech 校验要求 channel_id/character_id 与本实例的 plana 主会话绑定，不为迁移修改宿主或偷用其他会话。

将相应 JSON 作为 `python3 "$SKILL_DIR/scripts/game.py" ACTION 'JSON'` 参数：

- resign: `{"instance_id":"当前","game_id":"当前","revision":1,"event_id":"hook.event_id","x_revision":1}`。仅 O 活跃事件；成功 status=won、winner=X、reason=resignation、turn=null、revision+1，不伪造棋子。
- react: `{"instance_id":"当前","game_id":"当前","revision":2,"event_id":"reactions中的实际id","channel_id":"当前获准会话","character_id":"plana","public":true,"text":"愿公开的真实回应","emotion":"happy","animation":"happy"}`。仅当前、未过期、未回复的 headpat/terminal reaction。一个事件至多一次成功。
- show_speech: `{"instance_id":"当前","game_id":"当前","channel_id":"当前获准会话","character_id":"plana","public":true,"text":"真实公开短句"}`。无需 revision/event，不与落子CAS争版本；最长180 Unicode字符、展示12秒、替换旧气泡，重开清除。可加 emotion/animation。

emotion: auto/happy/sad/angry/surprised。
animation: idle（已有 Acknowledge）/headpat/happy/shy。只播放现有模型片段，不声称新落棋动画。

摸头即时本地 Headpat 与 Hook 异步反应分开；重复唤醒10秒合并、TTL120秒。`reactions` 不是 `hook` 落子事件。若正式 get_game 无 reactions 字段，不试 react/resign，只使用兼容 get_game/make_move/show_speech。

没有 send_message 自动同步能力，只有角色显式桥接；Hook 受理不是角色发言、动画或落子成功。对 react/show_speech 也检查 CLI 实际返回，并只读确认 speech/reactions 状态。不把合成测试当成真人应答验收。
