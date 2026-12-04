#!/usr/bin/env node
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import {migrateLegacyTtmRecords} from '../src/core/event-message.mjs';

const target = process.argv[2] || path.resolve('.suna-dev/book/book.sqlite');
const db = new DatabaseSync(target);
try {
  const result = migrateLegacyTtmRecords(db);
  console.log(JSON.stringify({target, ...result}, null, 2));
} finally {
  db.close();
}
