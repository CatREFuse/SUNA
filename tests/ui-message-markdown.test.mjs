import test from 'node:test';
import assert from 'node:assert/strict';
import {renderMessageText,renderPlainMessageText} from '../src/ui/message-markdown.mjs';

test('messages render emphasis, line breaks, lists and explicitly clicked web links',()=>{
  const result=renderMessageText('**重点**\n下一行\n\n- 项目\n\n[网页](https://example.com)');
  assert.match(result,/<strong>重点<\/strong>/);assert.match(result,/<br>/);assert.match(result,/<li>项目<\/li>/);
  assert.match(result,/<a href="https:\/\/example.com" class="message-web-link" target="_blank" rel="noopener noreferrer"><svg[^>]+>.*<\/svg>网页<\/a>/);
});
test('message text never creates active HTML, embedded media or executable links',()=>{
  const attack='<script>alert(1)</script><img src=x onerror=alert(1)><iframe src="https://example.com"></iframe>';
  const html=renderMessageText(attack+'\n![remote](https://example.com/image.png)');
  assert.doesNotMatch(html,/<script|<img|<iframe|<a\s/i);assert.match(html,/&lt;script&gt;/);
  for(const target of ['javascript:alert%281%29','data:text/html;base64,abc','file:///tmp/file','/api/snapshot','//example.com','https://user:password@example.com']){
    assert.doesNotMatch(renderMessageText(`[链接](${target})`),/<a\s/i,target);
  }
});

const destinations=html=>[...html.matchAll(/<a href="([^"]+)"/g)].map(match=>match[1]);
test('bare and explicit links preserve Chinese punctuation, paths, queries and fragments',()=>{
  const value='看example.com/guide?q=1&part=2#toc，或者www.example.org。也可以打开http://127.0.0.1:4321/a。';
  for(const render of [renderMessageText,renderPlainMessageText]){
    const result=render(value);
    assert.deepEqual(destinations(result),['https://example.com/guide?q=1&amp;part=2#toc','https://www.example.org','http://127.0.0.1:4321/a']);
    assert.match(result,/<\/a>，或者<a/);
    assert.match(result,/<\/a>。也可以打开<a/);
    assert.equal((result.match(/class="message-link-globe"/g)??[]).length,3);
  }
});
test('recognizes supported Markdown labels in plain communication without rendering other formatting',()=>{
  const result=renderPlainMessageText('**重点**\n[网页](https://example.com/path)\n`example.org`');
  assert.match(result,/\*\*重点\*\*<br>/);
  assert.match(result,/<\/svg>网页<\/a>/);
  assert.match(result,/`example.org`/);
  assert.deepEqual(destinations(result),['https://example.com/path']);
});
test('fenced code and scheme-like or nested literal text stay inert',()=>{
  for(const render of [renderMessageText,renderPlainMessageText]){
    for(const text of ['`example.org`','```txt\nhttps://example.org/path\n```','javascript:https://example.org','file://example.org/path','mailto:person@example.org','//example.org/path','https://person:token@example.org','<img src="https://example.org">','<a\n href="https://example.org">raw</a>','![remote](https://example.org/image.png)','[bad](javascript:https://example.org)']){
      assert.deepEqual(destinations(render(text)),[],text);
    }
  }
});
