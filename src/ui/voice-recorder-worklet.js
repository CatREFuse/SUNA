class VoiceRecorderProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Int16Array(4096);
    this.length = 0;
    this.finished = false;
    this.port.onmessage = ({ data }) => {
      if (data !== 'finish') return;
      this.finished = true;
      this.flush();
      this.port.postMessage('finished');
    };
  }

  flush() {
    if (!this.length) return;
    const chunk = this.length === this.buffer.length ? this.buffer : this.buffer.slice(0, this.length);
    this.port.postMessage(chunk, [chunk.buffer]);
    this.buffer = new Int16Array(4096);
    this.length = 0;
  }

  process(inputs) {
    if (this.finished) return false;
    for (const sample of inputs[0]?.[0] ?? []) {
      const bounded = Math.max(-1, Math.min(1, sample));
      this.buffer[this.length++] = bounded * (bounded < 0 ? 32768 : 32767);
      if (this.length === this.buffer.length) this.flush();
    }
    return true;
  }
}

registerProcessor('suna-voice-recorder', VoiceRecorderProcessor);
