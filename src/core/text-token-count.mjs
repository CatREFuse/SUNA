import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let encoding;

export function countTextTokens(text) {
  if (!text) return 0;
  if (!encoding) {
    const { bpe_ranks, special_tokens, pat_str } = require('tiktoken/encoders/o200k_base.json');
    const { Tiktoken } = require('tiktoken/lite');
    encoding = new Tiktoken(bpe_ranks, special_tokens, pat_str);
  }
  // Literal model control markers in stored text count as ordinary text.
  return encoding.encode_ordinary(text).length;
}
