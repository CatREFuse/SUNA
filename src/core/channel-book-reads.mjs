// Narrow, uncached reads for channel routing and presentation. Keep the original
// row order when more than one legacy record matches the same platform target.
export function createChannelBookReads(db) {
  db.exec(`CREATE INDEX IF NOT EXISTS channel_conversation_target
    ON entities(json_extract(payload,'$.channelTarget.targetId'))
    WHERE kind='conversation' AND json_extract(payload,'$.channel')='onebot'`);

  const byTarget = db.prepare(`SELECT payload FROM entities
    WHERE kind='conversation' AND json_extract(payload,'$.channel')='onebot'
      AND json_extract(payload,'$.channelTarget.targetId')=?
      AND (?='group' OR (json_extract(payload,'$.kind')='direct'
        AND json_array_length(payload,'$.participantIds')=1
        AND json_extract(payload,'$.participantIds[0]')=?))
    ORDER BY rowid LIMIT 1`);
  const byAccount = db.prepare(`SELECT payload FROM entities
    WHERE kind='conversation' AND json_extract(payload,'$.channel')='onebot'
      AND json_extract(payload,'$.channelTarget.accountId')=? ORDER BY rowid`);
  // Include participants for delivery, previous owners when binding an account,
  // and identities belonging to an addressed QQ user (also outside the group).
  const accountFields = "id, CASE WHEN json_type(payload,'$.accounts')='array' THEN json_extract(payload,'$.accounts') ELSE '[]' END AS accounts";
  const identity = db.prepare(`SELECT ${accountFields} FROM entities WHERE kind='character' AND id=?`);
  const identities = db.prepare(`SELECT ${accountFields}
    FROM entities WHERE kind='character' AND (id IN (SELECT value FROM json_each(?))
      OR EXISTS (SELECT 1 FROM json_each(payload,'$.accounts') AS account
        WHERE account.type='object' AND (json_extract(account.value,'$.accountId')=?
          OR (json_extract(account.value,'$.platform')=?
            AND CAST(json_extract(account.value,'$.userId') AS TEXT) IN (SELECT value FROM json_each(?))))))
    ORDER BY rowid`);
  const sender = db.prepare(`SELECT json_extract(payload,'$.conversationId') AS conversationId,
    json_extract(payload,'$.sender') AS sender FROM messages
    WHERE conversation_id=? AND id=? AND json_extract(payload,'$.id')=id AND json_type(payload,'$.sender')='object'`);
  const readIdentity = row => ({id:row.id,accounts:JSON.parse(row.accounts)});

  return {
    findChannelConversation(targetId, kind, characterId) {
      const row = byTarget.get(targetId,kind,characterId);
      return row ? JSON.parse(row.payload) : null;
    },
    listAccountChannelConversations(accountId) {
      return byAccount.all(accountId).map(row=>JSON.parse(row.payload));
    },
    getChannelCharacter(characterId) {
      const row = identity.get(characterId);
      return row ? readIdentity(row) : null;
    },
    findChannelCharacters({characterIds=[], accountId=null, platform=null, userIds=[]}) {
      return identities.all(JSON.stringify(characterIds),accountId,platform,JSON.stringify(userIds))
        .map(readIdentity);
    },
    getStoredMessageSender(conversationId,messageId) {
      const row = sender.get(conversationId,messageId);
      return row?.sender && row.conversationId===conversationId
        ? {conversationId,sender:JSON.parse(row.sender)} : null;
    }
  };
}
