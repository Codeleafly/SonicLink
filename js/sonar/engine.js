/**
 * Browser Ultrasonic Sonar Engine.
 * Handles raw mic capture (AudioWorklet + ScriptProcessor fallback),
 * single-phone echolocation ping-and-record windows, DeviceOrientation gyro/compass,
 * and clearly separated LIVE MIC vs SIMULATOR scan modes.
 */

import {
  DEFAULT_SONAR_CONFIG,
  generateSonarChirp,
  createSonarMatcher,
  analyzeEchoFrame,
  generateSimulatedRoomEcho
} from './dsp.js';

export class SonarEngine {
  constructor(options = {}) {
    this.ctx = null;
    this.stream = null;
    this.sourceNode = null;
    this.workletNode = null;
    this.fallbackNode = null;
    this.silentGain = null;

    this.isListening = false;
    this.isPinging = false;
    this.isSweeping = false;
    this.sweepTimer = null;

    this.mode = 'simulator'; // 'live' | 'simulator'
    this.tempC = options.tempC ?? DEFAULT_SONAR_CONFIG.tempC;
    this.maxRangeM = options.maxRangeM ?? DEFAULT_SONAR_CONFIG.maxRangeM;
    this.gain = options.gain ?? DEFAULT_SONAR_CONFIG.gain;
    this.blankMs = options.blankMs ?? DEFAULT_SONAR_CONFIG.blankMs;
    this.thresholdFactor = options.thresholdFactor ?? DEFAULT_SONAR_CONFIG.thresholdFactor;

    // Generous ping/capture window covers max round-trip + chirp + mobile audio latency
    this.captureWindowMs = options.captureWindowMs ?? this._computeCaptureWindowMs(this.maxRangeM);
    this.sweepIntervalMs = options.sweepIntervalMs ?? 280; // ~3.5 pings/sec

    // Reusable DSP buffers
    this.sampleRate = 48000;
    this.chirp = null;
    this.matcher = null;
    this.captureBuffer = null;
    this.captureWritePos = 0;
    this.isCapturing = false;
    this._captureResolve = null;
    this._captureTimer = null;
    this._activeTxSource = null;

    // Orientation state (gyro or manual slider fallback)
    this.yawDeg = 0;
    this.pitchDeg = 0;
    this.gyroEnabled = false;
    this.gyroSupported = typeof window !== 'undefined' && 'DeviceOrientationEvent' in window;
    this.gyroStatus = this.gyroSupported ? 'idle' : 'unsupported'; // 'idle' | 'waiting' | 'active' | 'denied' | 'no-data' | 'unsupported'
    this._gyroHasData = false;
    this._gyroCheckTimer = null;
    this._gyroZeroAlpha = null;
    this._rawAlpha = 0;
    this._onOrientationBound = (e) => this._handleOrientation(e);

    // Simulator auto-sweep angle
    this._simAngle = -60;
    this._simDir = 1;

    // Callbacks
    this.onFrame = options.onFrame || (() => {});
    this.onOrientation = options.onOrientation || (() => {});
    this.onStateChange = options.onStateChange || (() => {});
    this.onError = options.onError || (() => {});

    this._rebuildDsp(48000);
  }

  _computeCaptureWindowMs(maxRangeM) {
    // Generous built-in headroom (150 ms) covers Android AAudio/OpenSL latency
    // even on devices where ctx.outputLatency reports 0 or undefined.
    const roundTripMs = Math.round(((2 * maxRangeM) / 331.3) * 1000);
    return Math.max(175, roundTripMs + 150 + DEFAULT_SONAR_CONFIG.durationMs);
  }

  _rebuildDsp(sampleRate) {
    this.sampleRate = sampleRate || 48000;
    this.chirp = generateSonarChirp(this.sampleRate, {
      durationMs: DEFAULT_SONAR_CONFIG.durationMs,
      fStart: DEFAULT_SONAR_CONFIG.fStart,
      fEnd: DEFAULT_SONAR_CONFIG.fEnd,
      gain: this.gain
    });
    const maxCaptureSamples = Math.ceil(((this.captureWindowMs + 180) / 1000) * this.sampleRate) + this.chirp.length + 256;
    this.matcher = createSonarMatcher(this.chirp, maxCaptureSamples);
  }

  setGain(gain) {
    this.gain = Math.max(0.15, Math.min(0.9, Number(gain) || DEFAULT_SONAR_CONFIG.gain));
    this._rebuildDsp(this.sampleRate);
  }

  setTemperature(tempC) {
    if (Number.isFinite(tempC)) {
      this.tempC = Math.max(-20, Math.min(60, tempC));
    }
  }

  setMaxRange(maxRangeM) {
    if (Number.isFinite(maxRangeM)) {
      this.maxRangeM = Math.max(1.0, Math.min(5.0, maxRangeM));
      this.captureWindowMs = this._computeCaptureWindowMs(this.maxRangeM);
      this._rebuildDsp(this.sampleRate);
    }
  }

  setBlankMs(blankMs) {
    if (Number.isFinite(blankMs)) {
      this.blankMs = Math.max(0.8, Math.min(4.0, blankMs));
    }
  }

  setThresholdFactor(factor) {
    if (Number.isFinite(factor)) {
      this.thresholdFactor = Math.max(2.5, Math.min(10.0, factor));
    }
  }

  setManualOrientation(yawDeg, pitchDeg) {
    if (Number.isFinite(yawDeg)) {
      this.yawDeg = ((yawDeg + 180) % 360 + 360) % 360 - 180;
    }
    if (Number.isFinite(pitchDeg)) {
      this.pitchDeg = Math.max(-65, Math.min(65, pitchDeg));
    }
    this.onOrientation({ yawDeg: this.yawDeg, pitchDeg: this.pitchDeg, source: 'manual' });
  }

  recenterGyro() {
    this._gyroZeroAlpha = this._gyroHasData ? this._rawAlpha : null;
    this.yawDeg = 0;
    this.onOrientation({ yawDeg: 0, pitchDeg: this.pitchDeg, source: 'gyro' });
  }

  async enableGyro() {
    if (this.gyroEnabled) return true;
    const DOE = typeof window !== 'undefined' ? window.DeviceOrientationEvent : null;
    if (!this.gyroSupported || !DOE) {
      this.gyroStatus = 'unsupported';
      this.onStateChange({ gyroEnabled: false, gyroStatus: this.gyroStatus });
      throw new Error('DeviceOrientation API not supported on this device.');
    }
    if (typeof DOE.requestPermission === 'function') {
      let state;
      try {
        state = await DOE.requestPermission();
      } catch (err) {
        this.gyroStatus = 'denied';
        this.onStateChange({ gyroEnabled: false, gyroStatus: this.gyroStatus });
        throw err;
      }
      if (state !== 'granted') {
        this.gyroStatus = 'denied';
        this.onStateChange({ gyroEnabled: false, gyroStatus: this.gyroStatus });
        throw new Error('Motion/gyro permission denied.');
      }
    }
    this._gyroZeroAlpha = null;
    this._gyroHasData = false;
    this.gyroStatus = 'waiting';
    if (this._gyroCheckTimer) {
      clearTimeout(this._gyroCheckTimer);
      this._gyroCheckTimer = null;
    }
    window.addEventListener('deviceorientation', this._onOrientationBound, true);
    this.gyroEnabled = true;
    this.onStateChange({ gyroEnabled: true, gyroStatus: this.gyroStatus });
    // Detect browsers/devices that expose DeviceOrientationEvent but emit no sensor readings
    this._gyroCheckTimer = setTimeout(() => {
      this._gyroCheckTimer = null;
      if (this.gyroEnabled && !this._gyroHasData) {
        this.gyroStatus = 'no-data';
        this.onStateChange({ gyroEnabled: true, gyroStatus: this.gyroStatus });
      }
    }, 1500);
    return true;
  }

  disableGyro() {
    if (this._gyroCheckTimer) {
      clearTimeout(this._gyroCheckTimer);
      this._gyroCheckTimer = null;
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('deviceorientation', this._onOrientationBound, true);
    }
    if (!this.gyroEnabled) return;
    this.gyroEnabled = false;
    this._gyroHasData = false;
    this.gyroStatus = this.gyroSupported ? 'idle' : 'unsupported';
    this.onStateChange({ gyroEnabled: false, gyroStatus: this.gyroStatus });
  }

  _handleOrientation(e) {
    const hasAlpha = typeof e.alpha === 'number' && Number.isFinite(e.alpha);
    const hasBeta = typeof e.beta === 'number' && Number.isFinite(e.beta);
    if (!hasAlpha && !hasBeta) return;
    if (!this._gyroHasData) {
      this._gyroHasData = true;
      if (this._gyroCheckTimer) {
        clearTimeout(this._gyroCheckTimer);
        this._gyroCheckTimer = null;
      }
      this.gyroStatus = 'active';
      this.onStateChange({ gyroEnabled: true, gyroStatus: this.gyroStatus });
    }
    if (hasAlpha) {
      this._rawAlpha = e.alpha;
      if (this._gyroZeroAlpha === null) this._gyroZeroAlpha = e.alpha;
      let delta = e.alpha - this._gyroZeroAlpha;
      // Compass alpha increases counter-clockwise; negate for right-handed yaw (+ = right)
      delta = ((-delta + 180) % 360 + 360) % 360 - 180;
      this.yawDeg = delta;
    }
    if (hasBeta) {
      // Holding phone upright facing wall ≈ beta 90° -> pitch 0°
      const pitch = Math.max(-65, Math.min(65, e.beta - 90));
      this.pitchDeg = pitch;
    }
    this.onOrientation({ yawDeg: this.yawDeg, pitchDeg: this.pitchDeg, source: 'gyro' });
  }

  async ensureContext() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx({ latencyHint: 'interactive' });
    }
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }
    if (this.sampleRate !== this.ctx.sampleRate) {
      this._rebuildDsp(this.ctx.sampleRate);
    }
    return this.ctx;
  }

  async startMic() {
    if (this.isListening) {
      if (this.isSweeping && this.mode === 'simulator') {
        this.stopSweep();
      }
      this.mode = 'live';
      this.onStateChange({ isListening: true, mode: 'live', sampleRate: this.sampleRate });
      return this.sampleRate;
    }

    // Stop any running simulator sweep so its closure cannot emit SIM frames into LIVE MIC
    if (this.isSweeping && this.mode === 'simulator') {
      this.stopSweep();
    }

    const ctx = await this.ensureContext();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Microphone requires HTTPS or localhost.');
    }

    // Hard constraint: disable browser audio processing so ultrasonic echoes remain intact
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1
      }
    });

    this.sourceNode = ctx.createMediaStreamSource(this.stream);
    this.silentGain = ctx.createGain();
    this.silentGain.gain.value = 0;

    let workletReady = false;
    if (ctx.audioWorklet) {
      try {
        await ctx.audioWorklet.addModule('./js/audio/worklet-processor.js');
        this.workletNode = new AudioWorkletNode(ctx, 'soniclink-capture');
        this.workletNode.port.onmessage = (e) => this._handleAudioChunk(e.data);
        this.sourceNode.connect(this.workletNode);
        this.workletNode.connect(this.silentGain);
        this.silentGain.connect(ctx.destination);
        workletReady = true;
      } catch (err) {
        console.warn('Sonar AudioWorklet fallback to ScriptProcessor:', err);
      }
    }

    if (!workletReady) {
      this.fallbackNode = ctx.createScriptProcessor(512, 1, 1);
      this.fallbackNode.onaudioprocess = (e) => {
        const ch = e.inputBuffer.getChannelData(0);
        this._handleAudioChunk(new Float32Array(ch));
      };
      this.sourceNode.connect(this.fallbackNode);
      this.fallbackNode.connect(this.silentGain);
      this.silentGain.connect(ctx.destination);
    }

    this.isListening = true;
    this.mode = 'live';
    this.onStateChange({ isListening: true, mode: 'live', sampleRate: ctx.sampleRate });
    return ctx.sampleRate;
  }

  stopMic() {
    this.stopSweep();
    this._clearCaptureTimer();
    this.isCapturing = false;
    this.captureBuffer = null;
    this.captureWritePos = 0;
    if (this._captureResolve) {
      const resolve = this._captureResolve;
      this._captureResolve = null;
      resolve(null);
    }
    try {
      if (this._activeTxSource) {
        this._activeTxSource.stop();
        this._activeTxSource.disconnect();
      }
      if (this.workletNode) this.workletNode.port.onmessage = null;
      if (this.fallbackNode) this.fallbackNode.onaudioprocess = null;
      this.workletNode?.disconnect();
      this.fallbackNode?.disconnect();
      this.silentGain?.disconnect();
      this.sourceNode?.disconnect();
      this.stream?.getTracks().forEach((t) => t.stop());
    } catch (_) {
      // Ignore cleanup errors
    }
    this._activeTxSource = null;
    this.workletNode = null;
    this.fallbackNode = null;
    this.silentGain = null;
    this.sourceNode = null;
    this.stream = null;
    this.isListening = false;
    this.mode = 'simulator';
    this.onStateChange({ isListening: false, mode: this.mode, sampleRate: this.sampleRate });
  }

  _clearCaptureTimer() {
    if (this._captureTimer) {
      clearTimeout(this._captureTimer);
      this._captureTimer = null;
    }
  }

  _handleAudioChunk(chunk) {
    if (!this.isCapturing || !this.captureBuffer) return;
    const remaining = this.captureBuffer.length - this.captureWritePos;
    if (remaining <= 0) return;

    const toCopy = Math.min(remaining, chunk.length);
    this.captureBuffer.set(chunk.subarray(0, toCopy), this.captureWritePos);
    this.captureWritePos += toCopy;

    if (this.captureWritePos >= this.captureBuffer.length) {
      this._clearCaptureTimer();
      this.isCapturing = false;
      const done = this.captureBuffer;
      this.captureBuffer = null;
      this.captureWritePos = 0;
      const resolve = this._captureResolve;
      this._captureResolve = null;
      if (resolve) resolve(done);
    }
  }

  /**
   * Executes one sonar ping (either live ultrasonic TX/RX or clearly labeled simulator).
   */
  async pingOnce(options = {}) {
    if (this.isPinging) return null;
    const useSim = options.simulate === true || !this.isListening;
    this.isPinging = true;

    try {
      if (useSim) {
        const yaw = Number.isFinite(options.yawDeg) ? options.yawDeg : this.yawDeg;
        const pitch = Number.isFinite(options.pitchDeg) ? options.pitchDeg : this.pitchDeg;
        const sim = generateSimulatedRoomEcho(this.sampleRate, this.chirp, this.tempC, yaw, pitch);
        const analysis = analyzeEchoFrame(sim.samples, this.chirp, {
          sampleRate: this.sampleRate,
          tempC: this.tempC,
          blankMs: this.blankMs,
          maxRangeM: this.maxRangeM,
          thresholdFactor: this.thresholdFactor,
          matcher: this.matcher
        });
        const frame = {
          ...analysis,
          yawDeg: yaw,
          pitchDeg: pitch,
          source: 'simulator',
          expectedDistancesM: sim.expectedDistancesM,
          timestamp: Date.now()
        };
        this.onFrame(frame);
        return frame;
      }

      // Live microphone echolocation ping
      const ctx = await this.ensureContext();
      const baseLat = Number.isFinite(ctx.baseLatency) ? Math.max(0, ctx.baseLatency) : 0;
      const outLat = Number.isFinite(ctx.outputLatency) ? Math.max(0, ctx.outputLatency) : 0;
      const extraLatencyMs = Math.min(180, Math.round((baseLat + outLat) * 1000));
      const windowMs = this.captureWindowMs + extraLatencyMs;
      const targetLen = Math.ceil((windowMs / 1000) * ctx.sampleRate) + this.chirp.length + 256;
      const localBuf = new Float32Array(targetLen);
      this._clearCaptureTimer();
      this.captureBuffer = localBuf;
      this.captureWritePos = 0;
      this.isCapturing = true;

      const capturePromise = new Promise((resolve) => {
        this._captureResolve = resolve;
        this._captureTimer = setTimeout(() => {
          this._captureTimer = null;
          if (this.isCapturing && this.captureBuffer === localBuf) {
            this.isCapturing = false;
            const partial = localBuf.subarray(0, this.captureWritePos);
            this.captureBuffer = null;
            this.captureWritePos = 0;
            this._captureResolve = null;
            resolve(partial);
          }
        }, windowMs + 100);
      });

      const audioBuf = ctx.createBuffer(1, this.chirp.length, ctx.sampleRate);
      audioBuf.copyToChannel(this.chirp, 0);
      const src = ctx.createBufferSource();
      src.buffer = audioBuf;
      src.connect(ctx.destination);
      this._activeTxSource = src;
      src.onended = () => {
        if (this._activeTxSource === src) this._activeTxSource = null;
        try {
          src.disconnect();
        } catch (_) {
          // Ignore disconnect error
        }
      };
      src.start(ctx.currentTime + 0.002);

      const recorded = await capturePromise;
      if (!recorded || recorded.length < this.chirp.length + 16) {
        return null;
      }

      const analysis = analyzeEchoFrame(recorded, this.chirp, {
        sampleRate: ctx.sampleRate,
        tempC: this.tempC,
        blankMs: this.blankMs,
        maxRangeM: this.maxRangeM,
        thresholdFactor: this.thresholdFactor,
        matcher: this.matcher
      });

      const frame = {
        ...analysis,
        yawDeg: this.yawDeg,
        pitchDeg: this.pitchDeg,
        source: 'live',
        timestamp: Date.now()
      };
      this.onFrame(frame);
      return frame;
    } catch (err) {
      this.onError(err);
      return null;
    } finally {
      this.isPinging = false;
    }
  }

  startSweep(options = {}) {
    if (this.isSweeping) return;
    const simulate = options.simulate === true || !this.isListening;
    this.isSweeping = true;
    this.mode = simulate ? 'simulator' : 'live';
    this.onStateChange({ isSweeping: true, mode: this.mode });

    const tick = async () => {
      if (!this.isSweeping) return;
      if (simulate && !this.gyroEnabled) {
        // Gentle automatic arc sweep in demo simulator so room walls appear immediately
        this.yawDeg = this._simAngle;
        this._simAngle += this._simDir * 8;
        if (this._simAngle >= 68) this._simDir = -1;
        if (this._simAngle <= -68) this._simDir = 1;
        this.onOrientation({ yawDeg: this.yawDeg, pitchDeg: this.pitchDeg, source: 'sim-sweep' });
      }
      await this.pingOnce({ simulate, yawDeg: this.yawDeg, pitchDeg: this.pitchDeg });
      if (this.isSweeping) {
        this.sweepTimer = setTimeout(tick, this.sweepIntervalMs);
      }
    };
    tick();
  }

  stopSweep() {
    this.isSweeping = false;
    if (this.sweepTimer) {
      clearTimeout(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.onStateChange({ isSweeping: false, mode: this.isListening ? 'live' : 'simulator' });
  }

  dispose() {
    this.stopMic();
    this.disableGyro();
    try {
      this.ctx?.close();
    } catch (_) {
      // Ignore close error
    }
    this.ctx = null;
  }
}
