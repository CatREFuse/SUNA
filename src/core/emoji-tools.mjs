export const emojiWriteTools = {
  add_emoji: {
    description:'将本轮提供的图片原件加入自己的表情包。ref 使用图片的 suna-media:// 引用、附件 ref 或 消息ID#内容块索引。',
    parameters: {type:'object',properties:{ref:{type:'string'},name:{type:'string',maxLength:200},description:{type:'string',maxLength:2000}},required:['ref','name'],additionalProperties:false},
  },
  update_emoji: {
    description:'修改自己表情包的名称和描述。id 来自 list_emojis。',
    parameters:{type:'object',properties:{id:{type:'string'},name:{type:'string',maxLength:200},description:{type:'string',maxLength:2000}},required:['id','name','description'],additionalProperties:false},
  },
  remove_emoji: {
    description:'从自己的表情包中移除指定条目。id 来自 list_emojis。',
    parameters:{type:'object',properties:{id:{type:'string'}},required:['id'],additionalProperties:false},
  },
};
export const emojiUsagePrompt = '在问候、庆祝、共情或轻松回应时，可以主动搜索自己的表情包，选贴合语境的一张，用 send_message 的 emojiId 发送。需要说明事实或回答问题时优先讲清内容，避免连续重复发送。';
