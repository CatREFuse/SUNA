import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import postcss from 'postcss';
import {parse} from '@vue/compiler-sfc';
const root=new URL('../src/ui/',import.meta.url);
const hasRelativeSpacing=value=>/\d(?:rem|em|vh|vw)\b|\d%/.test(value);
const spacing=/^(?:padding|margin)(?:-(?:top|right|bottom|left|inline(?:-start|-end)?|block(?:-start|-end)?))?$|^(?:gap|row-gap|column-gap|border-spacing|text-indent|scroll-padding(?:-.+)?)$/;
// Optical centering and an accessibility clipping recipe are not semantic spacing.
const exceptions=new Set([
 'components/AccentColorPicker.vue|.hue-control input::-webkit-slider-thumb|margin-top|-3px',
 'styles.css|.visually-hidden|margin|-1px',
 // The rotated 5px disclosure glyph needs opposite offsets in its open and closed states.
 'components/CharacterWorkList.vue|.work-title i|margin|-3px 2px 0 0',
 'components/CharacterWorkList.vue|details[open] .work-title i|margin-top|3px',
 // A 3×3 icon built from 2px dots on a 4px pitch, inside an independent avatar badge.
 'components/WorkIndicator.vue|.dot-matrix|gap|2px',
]);
async function inspect(){const failures=[],used=new Set();let files=0,decls=0;async function walk(dir){for(const entry of await fs.readdir(dir,{withFileTypes:true})){const file=new URL(entry.name+(entry.isDirectory()?'/':''),dir);if(entry.isDirectory()){await walk(file);continue}if(!/\.(css|vue)$/.test(entry.name))continue;files++;const text=await fs.readFile(file,'utf8'),relative=path.relative(root.pathname,file.pathname);const blocks=entry.name.endsWith('.vue')?parse(text).descriptor.styles.map(s=>s.content):[text];for(const block of blocks)postcss.parse(block).walkDecls(d=>{if(!spacing.test(d.prop))return;decls++;if(hasRelativeSpacing(d.value))failures.push(`${relative}: relative spacing ${d.prop}:${d.value}`);const bad=[...d.value.matchAll(/(-?\d*\.?\d+)px\b/g)].filter(m=>Number(m[1])%4!==0);if(!bad.length)return;const key=[relative,d.parent.selector,d.prop,d.value].join('|');if(exceptions.has(key)){used.add(key);return}failures.push(`${relative}: ${d.parent.selector} { ${d.prop}:${d.value} }`)})}}await walk(root);return{failures,used,files,decls}}
test('all production CSS and Vue spacing follows the four-pixel grid with only named optical exceptions',async()=>{const result=await inspect();assert.ok(result.files>50);assert.ok(result.decls>500);assert.deepEqual(result.failures,[]);assert.deepEqual([...result.used].sort(),[...exceptions].sort())});
test('shared scale defines an 8px primary rhythm and 4px supplementary increments',async()=>{const css=postcss.parse(await fs.readFile(new URL('spacing-tokens.css',root),'utf8'));const values={};css.walkDecls(d=>values[d.prop]=d.value);assert.equal(values['--sand-space-unit'],'4px');assert.equal(values['--sand-space-base'],'8px');for(const value of Object.values(values))assert.equal(parseFloat(value)%4,0)});
test('composer expanded measurement and its CSS padding agree',async()=>{const source=await fs.readFile(new URL('components/ChatComposer.vue',root),'utf8');assert.match(source,/expanded\.value\?8\+measuredContent\+48:44/);const css=postcss.parse(parse(source).descriptor.styles[0].content);const rules={};css.walkRules(r=>{if(r.selector==='.is-expanded .chat-composer-pad')r.walkDecls(d=>rules[d.prop]=d.value)});assert.equal(rules['padding-block'],'8px 48px');assert.equal(rules['padding-inline'],'12px')});
test('popup anchor gutter uses the same 8px spacing as its viewport margin',async()=>{const source=await fs.readFile(new URL('components/CustomSelect.vue',root),'utf8');assert.match(source,/gap=8,padding=8/)});

test('relative-spacing guard rejects percentages at end of value as well as font and viewport units',()=>{for(const value of ['50%','0 50%','calc(100% - 8px)','1.5em','2rem','4vw','3vh'])assert.equal(hasRelativeSpacing(value),true,value);for(const value of ['0','4px 8px','auto','var(--sand-space-base)'])assert.equal(hasRelativeSpacing(value),false,value)});
