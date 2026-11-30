// Microphone capture worklet.
//
// Runs on the audio thread at the AudioContext's native sample rate (usually 44.1 or
// 48 kHz), downsamples to the agent's input rate, converts to 16-bit PCM and posts
// fixed-size frames to the main thread. Using the native rate avoids Firefox's
// "AudioNodes from AudioContexts with different sample-rate" error.

class CaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { targetSampleRate = 16000, frameSamples = 1024 } = options.processorOptions || {};
    // `sampleRate` is a global in AudioWorkletGlobalScope.
    this.ratio = sampleRate / targetSampleRate;
    this.frameSamples = frameSamples;
    this.frame = new Int16Array(frameSamples);
    this.frameIndex = 0;
    // Box-filter accumulator: averages the input samples covered by each output sample,
    // which acts as a simple low-pass filter before decimation.
    this.position = 0;
    this.sum = 0;
    this.count = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;

    for (let i = 0; i < channel.length; i++) {
      this.sum += channel[i];
      this.count++;
      this.position += 1;
      if (this.position >= this.ratio) {
        this.position -= this.ratio;
        const sample = Math.max(-1, Math.min(1, this.sum / this.count));
        this.sum = 0;
        this.count = 0;
        this.frame[this.frameIndex++] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
        if (this.frameIndex === this.frameSamples) {
          // Transfer the buffer (zero copy); it is detached afterwards, so allocate a new one.
          this.port.postMessage(this.frame.buffer, [this.frame.buffer]);
          this.frame = new Int16Array(this.frameSamples);
          this.frameIndex = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('capture-processor', CaptureProcessor);
