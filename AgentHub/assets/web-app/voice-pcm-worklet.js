class VoicePcmCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Int16Array(6400);
    this.offset = 0;
    this.active = true;
    this.port.onmessage = () => {
      if (!this.active) return;
      this.active = false;
      if (this.offset) this.flush();
      this.port.postMessage(null);
    };
  }

  flush() {
    const frame = this.samples.slice(0, this.offset).buffer;
    this.offset = 0;
    this.port.postMessage(frame, [frame]);
  }

  process([channels]) {
    if (!this.active) return false;
    const mono = channels[0];
    if (!mono) return true;
    for (const sample of mono) {
      this.samples[this.offset++] = Math.max(-32768, Math.min(32767, Math.round(sample * 32768)));
      if (this.offset === this.samples.length) this.flush();
    }
    return true;
  }
}

registerProcessor("voice-pcm-capture", VoicePcmCapture);
