import { modulatePacket } from '../dsp/modulator.js';

/**
 * Web Audio API Engine.
 * Handles ultrasonic speaker TX, raw mic RX capture (AudioWorklet + ScriptProcessor fallback),
 * Echo Guard, gentle UI Earcon Chimes, Haptic feedback, and Bat-Detector replay playback.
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
    this._allowSelfReceive = false;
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
    if (this.echoGuardEnabled && !this._allowSelfReceive && (this.isTransmitting || now < this.suppressRxUntil)) {
      return;
    }
    this.onAudioChunk(samples);
  }

  /**
   * Gentle non-interfering UI notification chime played OUTSIDE ultrasonic packets.
   */
  async playChime(type = 'rx') {
    try {
      const ctx = await this.ensureContext();
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';

      if (type === 'tx') {
        osc.frequency.setValueAtTime(520, now);
        osc.frequency.exponentialRampToValueAtTime(760, now + 0.08);
      } else {
        osc.frequency.setValueAtTime(660, now);
        osc.frequency.exponentialRampToValueAtTime(990, now + 0.11);
      }

      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(0.08, now + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.16);

      osc.connect(gain);
      gain.connect(ctx.destination);
      if (!this.isTransmitting) {
        this.suppressRxUntil = Math.max(this.suppressRxUntil, performance.now() + 260);
      }
      osc.start(now);
      osc.stop(now + 0.18);
    } catch (_) {
      // Ignore autoplay blocks
    }
  }

  triggerHaptic(type = 'rx') {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      try {
        navigator.vibrate(type === 'tx' ? 28 : [32, 35, 32]);
      } catch (_) {
        // Ignore unsupported vibration
      }
    }
  }

  /**
   * Plays audible Bat-Detector replay samples safely (with brief RX suppression).
   */
  async playAudibleSamples(samples, sampleRate) {
    const ctx = await this.ensureContext();
    const buf = ctx.createBuffer(1, samples.length, sampleRate);
    buf.copyToChannel(samples, 0);

    this.suppressRxUntil = Math.max(
      this.suppressRxUntil,
      performance.now() + (samples.length / sampleRate) * 1000 + 120
    );
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    src.start();
  }

  async transmitSymbols(symbols, options = {}) {
    const ctx = await this.ensureContext();
    const { profileId = 'standard', gain = 0.62, allowSelfReceive = false } = options;

    const modulated = modulatePacket(symbols, {
      sampleRate: ctx.sampleRate,
      profileId,
      gain
    });

    const audioBuffer = ctx.createBuffer(1, modulated.samples.length, ctx.sampleRate);
    audioBuffer.copyToChannel(modulated.samples, 0);

    if (allowSelfReceive) {
      this._allowSelfReceive = true;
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
          this._allowSelfReceive = false;
        } else {
          this.suppressRxUntil = Math.max(this.suppressRxUntil, performance.now() + 140);
        }
        this.onTxStateChange(false, modulated);
        resolve();
      };
      source.start();
    });

    return modulated;
  }
}
