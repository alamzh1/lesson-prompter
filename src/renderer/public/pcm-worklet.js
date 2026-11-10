// Поток звука окна захвата. Контекст уже 16 кГц и один канал: остаётся собрать отсчёты Int16.
// Три кадра детектора за сообщение (96 мс): main режет их обратно на кадры, а пересылок втрое меньше.
const FRAME_SAMPLES = 512 * 3;

class PcmFrames extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Int16Array(FRAME_SAMPLES);
    this.filled = 0;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    for (let i = 0; i < channel.length; i++) {
      const sample = Math.max(-1, Math.min(1, channel[i]));
      this.frame[this.filled++] = sample < 0 ? sample * 32768 : sample * 32767;
      if (this.filled === FRAME_SAMPLES) {
        this.port.postMessage(this.frame.buffer, [this.frame.buffer]);
        this.frame = new Int16Array(FRAME_SAMPLES);
        this.filled = 0;
      }
    }
    return true;
  }
}

registerProcessor('pcm-frames', PcmFrames);
