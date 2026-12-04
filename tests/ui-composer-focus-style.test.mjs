import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {parse,compileStyle} from '@vue/compiler-sfc';
test('compiled composer form focus ring is gated by the actual keyboard ancestor',async()=>{
 const source=await readFile(new URL('../src/ui/components/ChatComposer.vue',import.meta.url),'utf8');
 const {descriptor}=parse(source);
 const css=descriptor.styles.map(style=>compileStyle({source:style.content,filename:'ChatComposer.vue',id:'data-v-focus-test',scoped:style.scoped}).code).join('\n');
 const focusRule=css.match(/([^{}]*chat-composer[^{}]*:has\([^{}]*focus-visible[^{}]*)\{([^{}]*)\}/);
 assert.ok(focusRule,'the textarea still has a visible keyboard focus indication');
 assert.match(focusRule[1],/\.keyboard\s+\.chat-composer\[data-v-focus-test\]/,'Vue must preserve the ancestor and scoped form selector');
 assert.match(focusRule[2],/outline:\s*2px solid/);
 assert.doesNotMatch(css,/:root:not\(\.keyboard\)\s*\{\s*outline/,'a swallowed :global descendant must not silently style only the root');
});
