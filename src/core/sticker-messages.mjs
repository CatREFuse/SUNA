// Only outbox tasks produced by sendEmoji / send_message(emojiId) prove
// the old image block represents a sticker. Files and labels do not.
export function migrateStoredStickerMessages(db, clock) {
  const id = 'record-sticker-message-v1';
  if (db.prepare("SELECT 1 FROM entities WHERE kind='migration' AND id=?").get(id)) return;
  const candidates = db.prepare("SELECT id, payload FROM entities WHERE kind='outbox-task' AND json_type(payload,'$.emoji.emojiId')='text'");
  const imageMessage = db.prepare('SELECT payload FROM messages WHERE id=? AND conversation_id=?');
  const update = db.prepare('UPDATE messages SET payload=? WHERE id=?');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of candidates.iterate()) {
      const task = JSON.parse(row.payload);
      const published = task.published_message_ids;
      if (!Array.isArray(published) || !published.length || published.length !== task.expectedMessageCount) continue;
      const raw = imageMessage.get(published.at(-1), task.conversationId);
      if (!raw) continue;
      const message = JSON.parse(raw.payload);
      if (!Array.isArray(message.blocks) || message.blocks.length !== 1) continue;
      const [block] = message.blocks;
      if (message.taskId !== row.id || block?.type !== 'image' ||
          block.emojiId !== undefined || !task.emoji.emojiId || !task.emoji.url || block.url !== task.emoji.url ||
          (task.emoji.sha256 && block.sha256 !== task.emoji.sha256)) continue;
      block.emojiId = task.emoji.emojiId;
      update.run(JSON.stringify(message), message.id);
    }
    db.prepare("INSERT INTO entities(kind,id,version,payload) VALUES('migration',?,1,?)")
      .run(id, JSON.stringify({migratedAt: clock()}));
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
