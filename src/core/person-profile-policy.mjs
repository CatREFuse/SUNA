// Old archives contain untyped prose. Only promote recognizable observations;
// retain uncertain fragments verbatim for review instead of guessing their meaning.
const eventField=/^(?:事件|事务|事项|安排|计划|请求|时间线|履历事件|近期事项|最近互动|日程|任务|待办|活动记录|近期动态|聊天记录|发生的事|events?|tasks?|todo|schedule|timeline|lastInteraction|pendingTasks|recentEvents)\s*[:：]/i;
const eventText=/(?:今天|今日|明天|昨天|前天|后天|刚刚|刚才|上周|下周|本周|这次|这一次|最近一次|本次|当晚|当时|当天|那天|这天|今晚|上次|此次|刚才|刚刚|\d{4}[-年/]\d{1,2}[-月/]|\d{1,2}月\d{1,2}[日号]|约定.{0,10}[点时]|提醒.{0,12}[点时]|买了|发过|发了|参加了|提交了|完成了|约好了|发来|转发了|答应了|正在(?:制作|生成|修复|调试)|请求(?:制作|生成|修改|发送)|(?:请|要我|帮忙|需要我|拜托).{0,12}(?:制作|生成|提醒|修改|发送|预约)|计划去|要求.{0,18}(制作|生成|修改)|\b(?:yesterday|tomorrow|today|this week|last week|requested|attended|purchased)\b)/i;
const trait=/(?:身份|性格|性情|脾气|习惯|擅长|不擅长|专业|职业|从事|就读|任职|称呼|昵称|名字|爱好|喜欢|喜爱|偏好|倾向|讨厌|不喜欢|不爱|过敏|长期|通常|经常|一贯|常用|关系|(?:是|为|作为|互为|多年|认识多年的).{0,4}(?:朋友|伴侣|同事|好友|家人|老师)|使用|居住|定居|籍贯|来自|热爱|重视|在意|珍惜|在乎|认为|在读|主修|擅于|擅於|惯用|内向|外向|性别|职业|是(?:一[位名个])?(?:学生|工程师|设计师|教师|医生|开发者)|\b(?:prefers?|preferences?|enjoys?|likes?|dislikes?|usually|typically|occupation|nickname|personality|friend|colleague|works as|studies at|allergic)\b)/i;
const cognitiveField=/^(?:身份|职业|性格|关系|偏好|习惯|称呼|认知|长期偏好|稳定特征|identity|occupation|personality|relationships?|preferences?|habits?)\s*[:：]/i;
const dataLine=value=>value.replace(/^[\s#>*•\-]+/,'');
export function partitionProfile(profile,addressNames=[]){
  const observations=[],events=[],pending=[];
  let eventSection=false;
  // Never detach a subordinate clause from an unqualified or dated observation.
  for(const paragraph of profile.split(/\r?\n/)){
    if(/^\s*[[{]/.test(paragraph)){
      let object;
      try{object=JSON.parse(paragraph);}catch{}
      if(object && typeof object==='object'&&!Array.isArray(object)){
        for(const [field,value] of Object.entries(object)){
          const values=(Array.isArray(value)?value:[value]).map(v=>typeof v==='string'?v:JSON.stringify(v));
          if(eventField.test(field+':'))events.push(...values);
          else if(cognitiveField.test(field+':')){
            for(const value of values)(eventText.test(value)?events:observations).push(field+'：'+value);
          }else pending.push(field+'：'+JSON.stringify(value));
        }
      }else pending.push(paragraph);
      continue;
    }
    const line=dataLine(paragraph).trim();
    if(!line){eventSection=false;continue;}
    if(eventField.test(line)){eventSection=!line.replace(eventField,'').trim();const body=line.replace(eventField,'').trim();if(body)events.push(body);continue;}
    if(cognitiveField.test(line))eventSection=false;
    if(!cognitiveField.test(line)&&/^[\w\p{Script=Han}]{1,24}[:：]/u.test(line)){
      pending.push(paragraph);continue;
    }
    if(/^.{1,20}[:：]$/.test(line)){eventSection=false;pending.push(paragraph);continue;}
    const sentences=paragraph.match(/[^。；;！？!?]+[。；;！？!?]*/gu)??[];
    const parts=sentences.flatMap(sentence=>{
      const clauses=sentence.split(/[，,]/);
      return clauses.some(v=>eventText.test(v))&&clauses.some(v=>trait.test(v)&&!eventText.test(v))?clauses:[sentence];
    });
    for(const part of parts){
      if(eventSection||eventText.test(part)){events.push(part.trim());continue;}
      if(trait.test(part)){observations.push(part.trim());continue;}
      pending.push(part.trim());
    }
  }
  const names=addressNames.filter(name=>{
    if(name.length<=64&&!/[\r\n。；;]/.test(name)&&!eventField.test(name)&&!eventText.test(name))return true;
    pending.push(name);return false;
  });
  return {profile:events.length||pending.length||/^\s*[[{]/m.test(profile)?observations.join('\n'):profile,addressNames:names,events,pending};
}

export function explicitProfileEvents(data){
  return Object.entries(data).filter(([key])=>eventField.test(key+':')).flatMap(([,value])=>
    (Array.isArray(value)?value:[value]).filter(value=>value!=null).map(value=>typeof value==='string'?value:JSON.stringify(value))
  );
}
