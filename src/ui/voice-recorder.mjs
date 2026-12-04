import workletUrl from './voice-recorder-worklet.js?url&no-inline';

export function voiceRecordingAvailable() {
  return typeof globalThis.AudioContext === 'function' && typeof globalThis.AudioWorkletNode === 'function' && !!globalThis.navigator?.mediaDevices?.getUserMedia;
}

function wavFile(chunks, samples, sampleRate) {
  const header = new DataView(new ArrayBuffer(44));
  header.setUint32(0, 0x52494646); // RIFF
  header.setUint32(4, 36 + samples * 2, true);
  header.setUint32(8, 0x57415645); // WAVE
  header.setUint32(12, 0x666d7420); // fmt
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true); // PCM
  header.setUint16(22, 1, true);
  header.setUint32(24, sampleRate, true);
  header.setUint32(28, sampleRate * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  header.setUint32(36, 0x64617461); // data
  header.setUint32(40, samples * 2, true);
  return new File([header, ...chunks], '语音.wav', { type: 'audio/wav' });
}

export async function startVoiceCapture({ signal, onFailure }) {
  signal.throwIfAborted();
  const context = new AudioContext({ sampleRate: 16000 });
  const chunks = [];
  let stream, node, completion, samples = 0, disposed = false;

  function dispose() {
    if (disposed) return;
    disposed = true;
    signal.removeEventListener('abort', cancelled);
    for (const track of stream?.getTracks() ?? []) {
      track.removeEventListener('ended', disconnected);
      track.stop();
    }
    if (node) {
      node.port.close();
      node.disconnect();
    }
    if (context.state !== 'closed') void context.close().catch(() => {});
  }

  function cancelled() {
    completion?.reject(signal.reason);
    dispose();
  }

  function disconnected() {
    if (disposed) return;
    const error = new Error('录音已中断');
    completion?.reject(error);
    dispose();
    onFailure(error);
  }

  signal.addEventListener('abort', cancelled, { once: true });
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 }, video: false });
    if (signal.aborted) {
      for (const track of stream.getTracks()) track.stop();
      signal.throwIfAborted();
    }
    for (const track of stream.getTracks()) track.addEventListener('ended', disconnected);

    await context.audioWorklet.addModule(workletUrl);
    signal.throwIfAborted();
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 256;
    source.connect(analyser);
    node = new AudioWorkletNode(context, 'suna-voice-recorder', { channelCount: 1, channelCountMode: 'explicit' });
    node.onprocessorerror = disconnected;
    node.port.onmessage = ({ data }) => {
      if (data instanceof Int16Array) {
        chunks.push(data);
        samples += data.length;
      } else if (data === 'finished' && completion) {
        dispose();
        if (samples) completion.resolve(wavFile(chunks, samples, context.sampleRate));
        else completion.reject(new Error('录音没有内容，请重新录制'));
      }
    };
    // The processor writes silence to its output while capturing the microphone input.
    analyser.connect(node).connect(context.destination);
    await context.resume();
    signal.throwIfAborted();
    return {
      analyser,
      finish() {
        if (disposed) return Promise.reject(new Error('录音已中断'));
        completion = Promise.withResolvers();
        node.port.postMessage('finish');
        return completion.promise;
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
