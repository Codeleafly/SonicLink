import { modulatePacket } from '../dsp/modulator.js';

/**
 * Web Audio API Engine.
 * Handles Speaker TX playback, Microphone RX capture (raw audio without browser DSP),
 * AudioWorklet capture with ScriptProcessor fallback, and Half-Duplex Echo Guard.
 */
export class AcousticAudioEngine {
  constructor(options = {}) {
    this.ctx = null;
    this.stream = null;
    this.sourceNode = null;
    this.workletNode = null;
    this.fallbackNode = null;
    this.analyserNode = null;

    this.isListening = false;
    this.isTransmitting = false;
    this.echoGuardEnabled = true;
    this.suppressRxUntil = 0;

    this.onAudioChunk = options.onAudioChunk || (() => {});
    this.onTxStateChange = options.onTxStateChange || (() => {});
    this.onRxStateChange = options.onRxStateChange || (() => {});
  }

  async ensureContext() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx({ latencyHint: 'interactive' });
    }
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }
    return this.ctx;
  }

  getSampleRate() {
    return this.ctx ? this.ctx.sampleRate : 48000;
  }

  async startListening() {
    if (this.isListening) return this.getSampleRate();

    const ctx = await this.ensureContext();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Microphone requires HTTPS or localhost.');
    }

    // Disable browser voice DSP so raw acoustic data tones pass untouched
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1
      }
    });

    this.sourceNode = ctx.createMediaStreamSource(this.stream);
    this.analyserNode = ctx.createAnalyser();
    this.analyserNode.fftSize = 2048;

    const silentGain = ctx.createGain();
    silentGain.gain.value = 0;

    let workletReady = false;
    if (ctx.audioWorklet) {
      try {
        await ctx.audioWorklet.addModule('./js/audio/worklet-processor.js');
        this.workletNode = new AudioWorkletNode(ctx, 'soniclink-capture');
        this.workletNode.port.onmessage = (e) => this._handleIncomingChunk(e.data);
        this.sourceNode.connect(this.analyserNode);
        this.sourceNode.connect(this.workletNode);
        this.workletNode.connect(silentGain);
        silentGain.connect(ctx.destination);
        workletReady = true;
      } catch (err) {
        console.warn('AudioWorklet fallback to ScriptProcessor:', err);
      }
    }

    if (!workletReady) {
      this.fallbackNode = ctx.createScriptProcessor(1024, 1, 1);
      this.fallbackNode.onaudioprocess = (e) => {
        const data = e.inputBuffer.getChannelData(0);
        this._handleIncomingChunk(new Float32Array(data));
      };
      this.sourceNode.connect(this.analyserNode);
      this.sourceNode.connect(this.fallbackNode);
      this.fallbackNode.connect(silentGain);
      silentGain.connect(ctx.destination);
    }

    this.isListening = true;
    this.onRxStateChange(true, ctx.sampleRate);
    return ctx.sampleRate;
  }

  stopListening() {
    if (!this.isListening) return;

    try {
      this.workletNode?.disconnect();
      this.fallbackNode?.disconnect();
      this.analyserNode?.disconnect();
      this.sourceNode?.disconnect();
      this.stream?.getTracks().forEach((t) => t.stop());
    } catch (_) {
      // Ignore cleanup errors
    }

    this.workletNode = null;
    this.fallbackNode = null;
    this.analyserNode = null;
    this.sourceNode = null;
    this.stream = null;
    this.isListening = false;
    this.onRxStateChange(false, this.getSampleRate());
  }

  _handleIncomingChunk(samples) {
    const now = performance.now();
    if (this.echoGuardEnabled && (this.isTransmitting || now < this.suppressRxUntil)) {
      // Feed quiet zeros or skip while own speaker is active
      return;
    }
    this.onAudioChunk(samples);
  }

  /**
   * Plays encoded packet over speaker.
   * Returns modulated buffer info for visualizer/loopback.
   */
  async transmitSymbols(symbols, options = {}) {
    const ctx = await this.ensureContext();
    const { bandId = 'musical', gain = 0.42, allowSelfReceive = false } = options;

    const modulated = modulatePacket(symbols, {
      sampleRate: ctx.sampleRate,
      bandId,
      gain
    });

    const audioBuffer = ctx.createBuffer(1, modulated.samples.length, ctx.sampleRate);
    audioBuffer.copyToChannel(modulated.samples, 0);

    const prevGuard = this.echoGuardEnabled;
    if (allowSelfReceive) {
      this.echoGuardEnabled = false;
    }

    this.isTransmitting = true;
    this.onTxStateChange(true, modulated);

    await new Promise((resolve) => {
      const source = ctx.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(ctx.destination);
      source.onended = () => {
        this.isTransmitting = false;
        if (allowSelfReceive) {
          this.echoGuardEnabled = prevGuard;
        } else {
          // 140 ms reverb guard tail after speaker finishes
          this.suppressRxUntil = performance.now() + 140;
        }
        this.onTxStateChange(false, modulated);
        resolve();
      };
      source.start();
    });

    return modulated;
  }
}
