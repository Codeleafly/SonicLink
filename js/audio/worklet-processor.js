/**
 * AudioWorkletProcessor capturing raw microphone PCM frames off the main thread.
 */
class SonicLinkCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input[0] && input[0].length > 0) {
      // Copy frame because Web Audio reuses the input buffer
      this.port.postMessage(new Float32Array(input[0]));
    }
    return true;
  }
}

registerProcessor('soniclink-capture', SonicLinkCaptureProcessor);
