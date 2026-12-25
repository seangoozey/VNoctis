// AudioWorklet PCM ring-buffer player for 16-bit mono PCM arriving at 44.1 kHz.
// Single sequential sample consumer: cannot overlap or stack scheduled buffers.

class VnmPcmRingProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = 44100 * 4; // 4 seconds of ring capacity
    this.ring = new Float32Array(this.size);
    this.writePos = 0;     // monotonic total samples written
    this.readPos = 0;      // monotonic (fractional) read cursor
    this.playing = false;
    this.prebufferSamples = Math.floor(44100 * 0.07); // 70 ms startup jitter buffer
    this.maxBacklog = Math.floor(44100 * 0.2);         // bound backlog to 200 ms (drop excess to avoid drift)

    this.port.onmessage = (event) => {
      const data = event.data;
      if (data === 'flush') {
        this.ring.fill(0);
        this.writePos = 0;
        this.readPos = 0;
        this.playing = false;
        return;
      }
      const input = data instanceof Float32Array ? data : new Float32Array(data);
      for (let i = 0; i < input.length; i++) {
        this.ring[this.writePos % this.size] = input[i];
        this.writePos++;
      }
      const backlog = this.writePos - this.readPos;
      if (backlog > this.maxBacklog) {
        this.readPos = this.writePos - this.maxBacklog;
      }
    };
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || !out.length) return true;
    const ch0 = out[0];
    const ratio = 44100 / sampleRate; // sampleRate is provided by AudioWorkletGlobalScope

    for (let i = 0; i < ch0.length; i++) {
      const available = this.writePos - this.readPos;
      if (!this.playing) {
        if (available >= this.prebufferSamples) {
          this.playing = true;
        } else {
          ch0[i] = 0;
          continue;
        }
      }
      if (available < 2) {
        // Underrun: emit digital silence and re-buffer cleanly instead of glitching.
        this.playing = false;
        ch0[i] = 0;
        continue;
      }
      const base = Math.floor(this.readPos);
      const frac = this.readPos - base;
      const idx = base % this.size;
      const s0 = this.ring[idx];
      const s1 = this.ring[(idx + 1) % this.size];
      ch0[i] = s0 + (s1 - s0) * frac;
      this.readPos += ratio;
    }

    for (let c = 1; c < out.length; c++) {
      out[c].set(ch0);
    }
    return true;
  }
}

registerProcessor('vnm-pcm-ring', VnmPcmRingProcessor);
