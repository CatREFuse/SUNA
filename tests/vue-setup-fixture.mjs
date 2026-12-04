import * as characterOutfits from '../src/core/character-outfits.mjs';
import * as appRefresh from '../src/ui/app-refresh.mjs';
import * as characterWork from '../src/ui/character-work.ts';
import * as outgoingStatus from '../src/ui/outgoing-message-status.mjs';
import * as toolPermissions from '../src/core/tool-permissions.mjs';
import * as localRoleUi from '../src/ui/local-role-ui.mjs';
import * as replyMotion from '../src/ui/reply-motion.mjs';
import * as directInputState from '../src/ui/direct-input-state.mjs';
import * as hookMessageUi from '../src/ui/hook-message-ui.mjs';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { parse, compileScript } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as Vue from 'vue';
import { VARIABLE_NAMES } from '../src/core/prompts.mjs';
import * as channelDisplay from '../src/core/channel-display.mjs';
import * as editorHelpers from '../src/ui/prompt-editor.mjs';
import * as accentColor from '../src/ui/accent-color.mjs';
import * as settingsNavigation from '../src/ui/settings-navigation.ts';
import * as grokMotion from '../src/ui/grok-motion.mjs';
import * as messageTextEntity from '../src/ui/message-text-entity.mjs';
import * as composerAttachments from '../src/ui/composer-attachments.mjs';
import * as sendMotionTokens from '../src/ui/send-motion-tokens.mjs';
import * as composerGeometry from '../src/ui/composer-geometry.mjs';
import * as modelTemperature from '../src/models/model-temperature.mjs';
import * as productVersion from '../src/shared/product-version.mjs';

const variableMetadata = JSON.parse(await fs.readFile(new URL('../src/ui/prompt-variables.json', import.meta.url), 'utf8'));
const appMetadata = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));

/** Run a real SFC setup with Vue lifecycle/reactivity and a deliberately minimal host. */
export async function componentFixture(t, file, initialProps, options = {}) {
  const source = await fs.readFile(new URL(`../src/ui/${file}`, import.meta.url), 'utf8');
  const { descriptor } = parse(source);
  const script = compileScript(descriptor, { id: 'ui-regression' });
  const compiled = ts.transpileModule(script.content, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  const calls = [], events = [], clipboard = [];
  const request = (url, body, method) => {
    const call = { url, body: body === undefined ? undefined : JSON.parse(JSON.stringify(body)), method };
    calls.push(call);
    if (options.request) return options.request(url, body, method).then(result => { call.result = result; return result; });
    return new Promise((resolve, reject) => Object.assign(call, { resolve, reject }));
  };
  const module = { exports: {} };
  vm.runInNewContext(compiled, {
    module, exports: module.exports,
    require(name) {
      if (options.modules?.[name]) return options.modules[name];
      if (name === '../../core/character-outfits.mjs') return characterOutfits;
      if (name === 'vue') return Vue;
      if (name === '../app-refresh.mjs') return appRefresh;
      if (name === '../character-work') return characterWork;
      if (name === '../local-role-ui.mjs') return localRoleUi;
      if (name === '../reply-motion.mjs') return replyMotion;
      if (name === '../outgoing-message-status.mjs') return outgoingStatus;
      if (name === '../direct-input-state.mjs') return directInputState;
      if (name === '../hook-message-ui.mjs') return hookMessageUi;
      if (name === '../../core/tool-permissions.mjs') return toolPermissions;
      if (name === '../../core/channel-display.mjs') return channelDisplay;
      if (name === '../api') return { request, download() {}, upload: options.upload ?? (() => {}) };
      if (name === '../../core/prompts.mjs') return { VARIABLE_NAMES };
      if (name === '../conversation-state.mjs') return options.conversationState ?? {conversationTime(){},conversationTimestamp(){}};
      if (name === '../prompt-editor.mjs') return editorHelpers;
      if (name === '../accent-color.mjs') return accentColor;
      if (name === '../settings-navigation') return settingsNavigation;
      if (name === '../grok-motion.mjs') return grokMotion;
      if (name === '../composer-attachments.mjs') return composerAttachments;
      if (name === '../composer-geometry.mjs') return composerGeometry;
      if (name === '../voice-recorder.mjs') return { voiceRecordingAvailable: () => false };
      if (name === '../send-motion-tokens.mjs') return sendMotionTokens;
      if (name === '../message-text-entity.mjs') return messageTextEntity;
      if (name === '../../models/model-temperature.mjs') return modelTemperature;
      if (name === '../../shared/product-version.mjs') return productVersion;
      if (name === '../prompt-variables.json') return variableMetadata;
      if (name === '../../../package.json') return appMetadata;
      if (name.endsWith('.vue')) return { default: {} };
      throw new Error(`Unexpected component import: ${name}`);
    },
    window: { addEventListener() {}, removeEventListener() {}, innerWidth: 1024, innerHeight: 768, ...options.window },
    document: { addEventListener() {}, removeEventListener() {} },
    Node: class Node {},
    navigator: { clipboard: { async writeText(value) { clipboard.push(value); } } },
    URLSearchParams, setInterval, clearInterval, requestAnimationFrame: callback => callback(),cancelAnimationFrame(){},
    ...(options.globals??{}),
  }, { filename: `${file}.compiled.cjs` });
  const props = Vue.reactive(initialProps);
  const renderer = Vue.createRenderer({
    createElement: tag => ({ tag, children: [] }), createText: text => ({ text }), createComment: text => ({ text }),
    insert(child, parent) { (parent.children ??= []).push(child); }, remove() {},
    setText() {}, setElementText() {}, parentNode() { return null; }, nextSibling() { return null; }, patchProp() {},
  });
  let ui;
  const component = module.exports.default;
  const wrapped = { ...component, setup(properties, context) { ui = component.setup(properties, context); return () => null; } };
  const app = renderer.createApp({ setup() { return () => Vue.h(wrapped, {
    ...props,
    onRefresh: () => events.push(['refresh']), onNotice: text => events.push(['notice', text]), onError: error => events.push(['error', error]),
    onChat: characterId => events.push(['chat', characterId]),
    'onUpdate:modelValue': value => { props.modelValue = value; events.push(['content', value]); },
    'onUpdate:xml': value => { props.xml = value; },
  }); } });
  app.mount({ children: [] });
  t.after(() => app.unmount());
  return { ui, props, state: props.state, calls, events, clipboard };
}

export async function settle(call, result) { call.resolve(result); await Promise.resolve(); await Vue.nextTick(); }
