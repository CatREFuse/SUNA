export const DEFAULT_LOCAL_ASR_LANGUAGE = 'zh';
export const LOCAL_ASR_LANGUAGES = Object.freeze(['zh', 'en', 'ja']);
const formats = new Set(['wav', 'mp3', 'm4a', 'aac', 'flac', 'aif', 'aiff', 'caf']);
const outcomes = new Set(['pending', 'completed', 'empty', 'unavailable', 'failed']);

export function speechAudioExtension(name) {
  const extension = /\.([A-Za-z0-9]+)$/.exec(name ?? '')?.[1].toLowerCase();
  return formats.has(extension) ? extension : undefined;
}

export function voiceResult(result) {
  const status = outcomes.has(result?.status) ? result.status : 'failed';
  const transcript = status === 'completed' && typeof result.text === 'string'
    ? result.text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, 50000) : '';
  return {
    transcriptionStatus: status === 'completed' && !transcript ? 'empty' : status,
    ...(transcript ? { transcript } : {}),
    ...(LOCAL_ASR_LANGUAGES.includes(result?.language) ? { language: result.language } : {}),
  };
}

export function voiceContextText(block) {
  if (block.transcript) return '[语音转写] ' + block.transcript;
  if (block.transcriptionStatus === 'pending') return '[语音]';
  if (block.transcriptionStatus === 'empty') return '[语音：未识别到文字]';
  return '[语音：转写不可用]';
}

export function voiceTransportMessage(message) {
  const audio = message.blocks?.filter(block => block.type === 'audio') ?? [];
  if (!audio.length) return message;
  const { audioLanguage, hostFilesystemAuthoredText, ...rest } = message;
  const audioIds = new Set(audio.map(block => block.attachmentId));
  return {
    ...rest,
    blocks: message.blocks.filter(block => block.type !== 'audio'),
    ...(message.attachments ? { attachments: message.attachments.filter(item => !audioIds.has(item.id)) } : {}),
  };
}
