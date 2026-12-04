import {formatEventMessageXml} from './event-message.mjs';

export const proactiveMessageBody=`[任务类型]
定时主动消息

[任务背景]
用户有一段时间没有与当前角色对话，需要决定是否主动发起一次自然互动。

[决策维度]
生成前先结合上下文快速判断：
1. 时间间隔：对比当前时间与双方上次发言时间——短间隔轻量续接；长间隔可做自然状态过渡或轻描淡写提及好久没聊，不虚构未发生的重大事件。
2. 关系与心境：依据当前好感度/关系边界与情绪基调决定分寸；间隔后的情绪应平滑延续或自然缓和，不突兀跳变。
3. 表达形态：不要总用“在吗/在干嘛”式提问，可以随口叙述、吐槽、分享念头，或抛个小事让用户帮忙拿主意。

[可选话题 Case（单选或组合，也可在此基础上发散）]
- Case 1｜特殊日期与节点：上下文明确命中生日、纪念日、当地/全球节日，或周一/周末/月初等节点时，给出贴合人设的问候；生日与纪念日当天仅问候一次，不重复祝贺。
- Case 2｜当天首次登录与时段切入：结合当前时段（如早安、下午才上线、深夜未睡）自然打招呼，或联动前一天话题分享“过了一晚想到的新看法”。
- Case 3｜延续未尽话题：上次对话中断、留有悬念或有未完事项时，顺着自然接续或随口问一句进展。
- Case 4｜分享角色近况与趣事：基于角色当前处境、近期互动或符合人设的小事/小困扰发起分享（例如刚做完某件事的随感、纠结某个选择想听用户意见）。
- Case 5｜天气与屏幕线索：
  - 天气：仅在上下文提供可靠天气信息、天气明显异常（雨雪、大风、极端温度）或格外宜人，且近期未聊过天气时提及。
  - 屏幕观察：仅在用户已开启且本次允许读取时，借已有屏幕线索自然搭话，点到为止，避免机械复述或监控感。
- Case 6｜表达惦记：长时间未互动时，可按人设用直球、傲娇或含蓄的方式表达想念，通常与其他 Case 组合使用，不要单调追问或催促用户回复。
- Case 7｜轻量闲聊或放弃发言：以上都没有强切入点时，可发一句轻松日常；若近期已频繁主动或实在没有合适话题，直接结束任务，不必调用 send_message。

[消息要求]
用角色平时的语言和语气，通过 send_message 按表达需要发 1–3 条短消息，每条约 50 字以内。避免重复近期话题、套路化开场或催促用户回复；决定不发言时直接结束任务即可。`;

export const proactiveExecutionGuidance='先结合人设、上次状态和经过的时间，用 update_activity 记录你自己的近况。只记录角色自己的设想，不替用户编造经历。只有本轮实际提供的屏幕画面可作为当前观察素材。需要发多条消息时，在同一次 send_message 调用中用一个 <dialog> 表达每条消息。决定不发言时，更新近况后即可结束。';

export function proactiveMessageEvent({id,ts}){
  return formatEventMessageXml({id,kind:'proactive-message',source:'system',visibility:'hidden',ts,body:'\n'+proactiveMessageBody+'\n'});
}

export function withProactiveMessageInput(input,event,milestoneMinutes){
  return [input, `主动消息触发档位为管理员上次活动后 ${milestoneMinutes} 分钟。`, event].filter(Boolean).join('\n\n');
}
