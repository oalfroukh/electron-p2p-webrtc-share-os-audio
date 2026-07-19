class NativeAudioRingProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = options?.processorOptions || {};
    // `sampleRate` here is an AudioWorkletGlobalScope global — it always
    // equals the real AudioContext's actual sample rate, no need to pass
    // it explicitly from the main thread.
    this.nativeSampleRate = opts.nativeSampleRate || sampleRate;
    this.nativeChannels = opts.nativeChannels || 2;
    this.targetSampleRate = sampleRate;
    this.resampleRatio = this.nativeSampleRate / this.targetSampleRate;

    this.capacityFrames = this.targetSampleRate; // ~1 sec ring, at OUTPUT rate
    this.ring = [
      new Float32Array(this.capacityFrames),
      new Float32Array(this.capacityFrames),
    ];
    this.writeIdx = 0;
    this.readIdx = 0;
    this.framesAvailable = 0;

    // Linear-interpolation resampler state — persists across postMessage
    // chunk boundaries so there's no glitch/discontinuity at chunk edges.
    this.resamplePhase = 0;
    this.lastInputSample = [0, 0];

    this.port.onmessage = (e) => this._handleChunk(e.data);
  }

  _handleChunk(interleavedInput) {
    const nCh = this.nativeChannels;
    const inFrameCount = interleavedInput.length / nCh;
    if (inFrameCount === 0) return;

    const left = new Float32Array(inFrameCount);
    const right = new Float32Array(inFrameCount);
    for (let i = 0; i < inFrameCount; i++) {
      const l = interleavedInput[i * nCh];
      const r = nCh >= 2 ? interleavedInput[i * nCh + 1] : l; // mono -> duplicate to both
      left[i] = l;
      right[i] = r;
    }

    if (this.resampleRatio === 1) {
      this._writeToRing(left, right); // fast path — rates already match
      return;
    }

    // Extended arrays prepend the last sample from the previous chunk so
    // interpolation is continuous across chunk boundaries.
    const extLeft = new Float32Array(inFrameCount + 1);
    const extRight = new Float32Array(inFrameCount + 1);
    extLeft[0] = this.lastInputSample[0];
    extRight[0] = this.lastInputSample[1];
    extLeft.set(left, 1);
    extRight.set(right, 1);

    const outFrameCount = Math.floor(
      (inFrameCount - this.resamplePhase) / this.resampleRatio,
    );
    if (outFrameCount <= 0) return;

    const outLeft = new Float32Array(outFrameCount);
    const outRight = new Float32Array(outFrameCount);

    let pos = this.resamplePhase;
    for (let i = 0; i < outFrameCount; i++) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      outLeft[i] = extLeft[idx] + (extLeft[idx + 1] - extLeft[idx]) * frac;
      outRight[i] = extRight[idx] + (extRight[idx + 1] - extRight[idx]) * frac;
      pos += this.resampleRatio;
    }

    this.resamplePhase = pos - inFrameCount;
    this.lastInputSample = [left[inFrameCount - 1], right[inFrameCount - 1]];

    this._writeToRing(outLeft, outRight);
  }

  _writeToRing(left, right) {
    const n = left.length;
    for (let i = 0; i < n; i++) {
      const w = (this.writeIdx + i) % this.capacityFrames;
      this.ring[0][w] = left[i];
      this.ring[1][w] = right[i];
    }
    this.writeIdx = (this.writeIdx + n) % this.capacityFrames;
    this.framesAvailable = Math.min(
      this.framesAvailable + n,
      this.capacityFrames,
    );
  }

  process(inputs, outputs) {
    const output = outputs[0];
    const frames = output[0].length;

    for (let ch = 0; ch < output.length; ch++) {
      const src = this.ring[Math.min(ch, 1)];
      for (let i = 0; i < frames; i++) {
        output[ch][i] =
          this.framesAvailable > 0
            ? src[(this.readIdx + i) % this.capacityFrames]
            : 0;
      }
    }

    const consumed = Math.min(frames, this.framesAvailable);
    this.readIdx = (this.readIdx + frames) % this.capacityFrames;
    this.framesAvailable -= consumed;

    return true;
  }
}

registerProcessor("native-audio-ring-processor", NativeAudioRingProcessor);
