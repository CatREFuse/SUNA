import {petChatTarget} from '../src/shared/pet-chat.mjs';

export function createPetChatWindows({
  createWindow, readSnapshot, createConversation, rendererUrl, showWindow,
}) {
  const entries = new Map();
  const opening = new Map();

  async function open(characterId) {
    if (opening.has(characterId)) return opening.get(characterId);
    const task = openWindow(characterId);
    opening.set(characterId, task);
    try {
      return await task;
    } finally {
      if (opening.get(characterId) === task) opening.delete(characterId);
    }
  }

  async function openWindow(characterId) {
    const snapshot = await readSnapshot();
    let conversation = petChatTarget(snapshot, characterId);
    if (!conversation) {
      conversation = await createConversation(characterId);
      if (petChatTarget({
        characters: snapshot.characters,
        conversations: [conversation],
      }, characterId)?.id !== conversation.id) {
        throw new Error('未能确认桌宠私聊');
      }
    }
    const target = {characterId, conversationId: conversation.id};
    let entry = entries.get(characterId);
    if (entry?.window.isDestroyed()) {
      entries.delete(characterId);
      entry = undefined;
    }
    if (!entry) {
      const window = createWindow(target);
      entry = {window, target, loaded: false};
      entries.set(characterId, entry);
      window.once('closed', () => {
        if (entries.get(characterId) === entry) entries.delete(characterId);
      });
    }
    if (!entry.loaded || entry.target.conversationId !== target.conversationId) {
      entry.target = target;
      const url = new URL(rendererUrl());
      url.search = '';
      url.hash = '';
      url.searchParams.set('window', 'pet-chat');
      url.searchParams.set('conversationId', target.conversationId);
      url.searchParams.set('character', characterId);
      try {
        await entry.window.loadURL(url.href);
      } catch (error) {
        if (entries.get(characterId) === entry) entries.delete(characterId);
        if (!entry.window.isDestroyed()) {
          if (typeof entry.window.destroy === 'function') entry.window.destroy();
          else entry.window.close();
        }
        throw error;
      }
      if (entry.window.isDestroyed() || entries.get(characterId) !== entry) {
        throw new Error('桌宠私聊窗口已关闭');
      }
      entry.loaded = true;
    }
    showWindow(entry.window);
    return target;
  }

  function targetFor(contents) {
    for (const {window, target} of entries.values()) {
      if (!window.isDestroyed() && window.webContents === contents) return target;
    }
  }

  return {
    open,
    targetFor,
    windows: () => [...entries.values()]
      .map(entry => entry.window)
      .filter(window => !window.isDestroyed()),
  };
}
