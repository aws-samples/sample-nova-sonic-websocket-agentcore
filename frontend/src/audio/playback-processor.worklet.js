// Assistant speech playback worklet.
//
// Plays 16-bit PCM chunks from a ring buffer without gaps between chunks. A short
// initial buffer absorbs network jitter. A "clear" message empties the buffer at
// once, which is how barge-in stops speech mid-sentence.
//
// Messages from the main thread:
//   ArrayBuffer (Int16 PCM at the AudioContext rate)  -> enqueue
//   { type: 'clear' }                                 -> drop queued audio
// Messages to the main thread:
//   { type: 'playing', playing: boolean }             -> playback state changes

const BUFFER_SECONDS = 120;
const PREBUFFER_SECONDS = 0.12;

class PlaybackProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Float32Array(Math.ceil(sampleRate * BUFFER_SECONDS));
    this.readIndex = 0;
    this.writeIndex = 0;
    this.prebuffer = Math.ceil(sampleRate * PREBUFFER_SECONDS);
    this.buffering = true;
    this.playing = false;
    this.port.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer) {
        this.enqueue(new Int16Array(event.data));
      } else if (event.data && event.data.type === 'clear') {
        this.readIndex = this.writeIndex;
        this.buffering = true;
        this.setPlaying(false);
      }
    };
  }

  get available() {
    return (this.writeIndex - this.readIndex + this.buffer.length) % this.buffer.length;
  }

  enqueue(pcm) {
    for (let i = 0; i < pcm.length; i++) {
      this.buffer[this.writeIndex] = pcm[i] / (pcm[i] < 0 ? 0x8000 : 0x7fff);
      this.writeIndex = (this.writeIndex + 1) % this.buffer.length;
      if (this.writeIndex === this.readIndex) {
        // Overflow: drop the oldest sample rather than corrupting the stream.
        this.readIndex = (this.readIndex + 1) % this.buffer.length;
      }
    }
  }

  setPlaying(playing) {
    if (playing !== this.playing) {
      this.playing = playing;
      this.port.postMessage({ type: 'playing', playing });
    }
  }

  process(_inputs, outputs) {
    const output = outputs[0][0];
    if (this.buffering && this.available >= this.prebuffer) {
      this.buffering = false;
    }
    if (this.buffering) {
      output.fill(0);
      return true;
    }
    let i = 0;
    for (; i < output.length && this.readIndex !== this.writeIndex; i++) {
      output[i] = this.buffer[this.readIndex];
      this.readIndex = (this.readIndex + 1) % this.buffer.length;
    }
    if (i < output.length) {
      output.fill(0, i);
      this.buffering = true; // drained: wait for the next prebuffer before resuming
    }
    this.setPlaying(i > 0);
    return true;
  }
}

registerProcessor('playback-processor', PlaybackProcessor);
