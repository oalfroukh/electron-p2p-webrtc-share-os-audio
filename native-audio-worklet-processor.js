class NativeAudioRingProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.channels = 2;
    // ~1 second ring buffer at 48kHz — generous, since IPC jitter is small
    // and we'd rather have a little latency than underruns/clicks.
    this.capacityFrames = 48000;
    this.ring = [
      new Float32Array(this.capacityFrames),
      new Float32Array(this.capacityFrames),
    ];
    this.writeIdx = 0;
    this.readIdx = 0;
    this.framesAvailable = 0;

    this.port.onmessage = (e) => {
      // e.data: Float32Array pairs, interleaved [L,R,L,R,...]
      const interleaved = e.data;
      const frameCount = interleaved.length / this.channels;
      for (let i = 0; i < frameCount; i++) {
        const w = (this.writeIdx + i) % this.capacityFrames;
        this.ring[0][w] = interleaved[i * 2];
        this.ring[1][w] = interleaved[i * 2 + 1];
      }
      this.writeIdx = (this.writeIdx + frameCount) % this.capacityFrames;
      this.framesAvailable = Math.min(
        this.framesAvailable + frameCount,
        this.capacityFrames,
      );
    };
  }

  process(inputs, outputs) {
    const output = outputs[0];
    const frames = output[0].length;

    for (let ch = 0; ch < output.length; ch++) {
      const src = this.ring[Math.min(ch, 1)];
      for (let i = 0; i < frames; i++) {
        if (this.framesAvailable > 0) {
          output[ch][i] = src[(this.readIdx + i) % this.capacityFrames];
        } else {
          output[ch][i] = 0; // underrun — output silence rather than stale/garbage data
        }
      }
    }

    const consumed = Math.min(frames, this.framesAvailable);
    this.readIdx = (this.readIdx + frames) % this.capacityFrames;
    this.framesAvailable -= consumed;

    return true;
  }
}

registerProcessor("native-audio-ring-processor", NativeAudioRingProcessor);
