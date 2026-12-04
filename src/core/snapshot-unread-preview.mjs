import {resolveMessageReply} from './message-reply-reference.mjs';

// Drive from main-chat IDs and seek backwards in each unread index range.
// Stop at the first eligible role message; never aggregate its entire history.
export function snapshotUnreadPreviews(db, conversationIds, visibleMessage) {
  if (!conversationIds.length) return new Map();
  const rows=db.prepare(`SELECT latest.payload FROM json_each(?) AS requested
    JOIN messages AS latest ON latest.id=(
    SELECT messages.id
    FROM messages JOIN entities AS conversation
      ON conversation.kind='conversation' AND conversation.id=messages.conversation_id
    WHERE messages.conversation_id=requested.value
      AND messages.sequence>COALESCE((SELECT json_extract(payload,'$.sequence')
        FROM entities WHERE kind='conversation-read' AND id=requested.value),0)
      AND ${visibleMessage}
      AND json_extract(messages.payload,'$.role')='assistant'
      AND json_extract(messages.payload,'$.sender.type')='character'
      AND json_extract(messages.payload,'$.sender.id')=json_extract(conversation.payload,'$.participantIds[0]')
      AND json_extract(messages.payload,'$.status')='delivered'
      AND COALESCE(json_extract(messages.payload,'$.internal'),0)=0
      AND COALESCE(json_extract(messages.payload,'$.source.internal'),0)=0
      AND COALESCE(json_extract(messages.payload,'$.hidden'),0)=0
      AND json_extract(messages.payload,'$.deletedAt') IS NULL
      AND json_extract(messages.payload,'$.channelRecalledAt') IS NULL
    ORDER BY messages.sequence DESC LIMIT 1
  )`).all(JSON.stringify(conversationIds));
  return new Map(rows.map(row=>{
    const message=JSON.parse(row.payload);
    const {preview}=resolveMessageReply({conversationId:message.conversationId,messageId:message.id,findMessage:()=>message});
    return [message.conversationId,{messageId:message.id,sequence:message.sequence,text:preview.text.slice(0,160),createdAt:message.createdAt}];
  }));
}
