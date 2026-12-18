import { computeMagnitudeSpectrum } from '../dsp/fft.js';
import { getBand } from '../dsp/config.js';

/**
 * Real-Time Wave Lab Visualizer (FFT Spectrum, Oscilloscope & Physics Pipeline).
 */
export class WaveLabVisualizer {
  constructor(options = {}) {
    this.spectrumCanvas = options.spectrumCanvas;
    this.waveCanvas = options.waveCanvas;
    this.bandId = options.bandId || 'musical';
    this.sampleRate = 48000;

    this.latestFrame = new Float32Array(1024);
    this.hasSignal = false;
    this.rafId = null;

    this.pipeTextEl = document.getElementById('pipe-text');
    this.pipeBinaryEl = document.getElementById('pipe-binary');
    this.pipeHammingEl = document.getElementById('pipe-hamming');
    this.pipeTonesEl = document.getElementById('pipe-tones');
  }

  setBand(bandId) {
    this.bandId = bandId;
  }

  setSampleRate(sr) {
    if (sr) this.sampleRate = sr;
  }

  pushAudioFrame(samples) {
    if (!samples || samples.length === 0) return;
    const len = this.latestFrame.length;
    if (samples.length >= len) {
      this.latestFrame.set(samples.subarray(samples.length - len));
    } else {
      this.latestFrame.copyWithin(0, samples.length);
      this.latestFrame.set(samples, len - samples.length);
    }
    this.hasSignal = true;
  }

  updatePipeline(info) {
    if (!info) return;
    this.pipeTextEl.textContent = info.text;
    this.pipeBinaryEl.textContent = info.binary;
    this.pipeHammingEl.textContent = info.hamming;
    this.pipeTonesEl.textContent = info.tones;
  }

  updateCsi(channelSnrDb) {
    if (!Array.isArray(channelSnrDb)) return;
    for (let c = 0; c < 4; c++) {
      const db = channelSnrDb[c] ?? 0;
      const valEl = document.getElementById(`csi-val-${c}`);
      const barEl = document.getElementById(`csi-bar-${c}`);
      if (valEl) valEl.textContent = `${db.toFixed(1)}dB`;
      if (barEl) {
        const pct = Math.max(8, Math.min(100, (db / 24) * 100));
        barEl.style.height = `${pct.toFixed(0)}%`;
      }
    }
  }

  start() {
    if (this.rafId) return;
    const loop = () => {
      this._drawSpectrum();
      this._drawWave();
      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  stop() {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  _prepareCanvas(canvas) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(200, Math.floor(rect.width * dpr));
    const h = Math.max(80, Math.floor(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    return { ctx: canvas.getContext('2d'), w, h, dpr };
  }

  _getColor(varName, fallback) {
    return getComputedStyle(document.documentElement).getPropertyValue(varName).trim() || fallback;
  }

  _drawSpectrum() {
    if (!this.spectrumCanvas) return;
    const { ctx, w, h, dpr } = this._prepareCanvas(this.spectrumCanvas);
    ctx.clearRect(0, 0, w, h);

    const primary = this._getColor('--md-sys-color-primary', '#136f85');
    const tertiary = this._getColor('--md-sys-color-tertiary', '#6b5b95');
    const outline = this._getColor('--md-sys-color-outline-variant', '#cccccc');
    const labelColor = this._getColor('--md-sys-color-on-surface-variant', '#666666');

    const band = getBand(this.bandId);
    const minHz = this.bandId === 'silent' ? 14000 : 1200;
    const maxHz = this.bandId === 'silent' ? 18200 : 5000;

    // Highlight the 4 active carrier channel zones
    ctx.fillStyle = primary + '22';
    for (let c = 0; c < 4; c++) {
      const ch = band.channels[c];
      const x1 = ((ch[0] - 50 - minHz) / (maxHz - minHz)) * w;
      const x2 = ((ch[3] + 50 - minHz) / (maxHz - minHz)) * w;
      ctx.fillRect(x1, 0, Math.max(4, x2 - x1), h);
    }

    // Draw subtle frequency axis ticks
    ctx.fillStyle = labelColor;
    ctx.font = `${10 * dpr}px ui-monospace, monospace`;
    const stepHz = this.bandId === 'silent' ? 1000 : 1000;
    for (let hz = Math.ceil(minHz / stepHz) * stepHz; hz <= maxHz; hz += stepHz) {
      const x = ((hz - minHz) / (maxHz - minHz)) * w;
      ctx.strokeStyle = outline + '66';
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h - 16 * dpr);
      ctx.stroke();
      ctx.fillText(`${(hz / 1000).toFixed(1)}k`, Math.min(w - 28 * dpr, x + 3 * dpr), h - 4 * dpr);
    }

    // Compute FFT magnitude spectrum
    const fftSize = 1024;
    const mags = computeMagnitudeSpectrum(this.latestFrame, fftSize);
    const binHz = this.sampleRate / fftSize;

    const plotH = h - 18 * dpr;
    ctx.beginPath();
    let started = false;

    for (let x = 0; x < w; x += Math.max(1, Math.floor(2 * dpr))) {
      const freq = minHz + (x / w) * (maxHz - minHz);
      const bin = Math.min(mags.length - 1, Math.max(0, Math.round(freq / binHz)));
      const neighbor = Math.max(
        mags[bin],
        mags[Math.max(0, bin - 1)] * 0.85,
        mags[Math.min(mags.length - 1, bin + 1)] * 0.85
      );
      const db = 20 * Math.log10(Math.max(1e-5, neighbor));
      const norm = Math.max(0, Math.min(1, (db + 78) / 58));
      const y = plotH - norm * (plotH - 6 * dpr);

      if (!started) {
        ctx.moveTo(x, y);
        started = true;
      } else {
        ctx.lineTo(x, y);
      }
    }

    ctx.strokeStyle = tertiary;
    ctx.lineWidth = 2.2 * dpr;
    ctx.stroke();
  }

  _drawWave() {
    if (!this.waveCanvas) return;
    const { ctx, w, h, dpr } = this._prepareCanvas(this.waveCanvas);
    ctx.clearRect(0, 0, w, h);

    const primary = this._getColor('--md-sys-color-primary', '#136f85');
    const outline = this._getColor('--md-sys-color-outline-variant', '#cccccc');

    // Center zero line
    ctx.strokeStyle = outline;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.stroke();

    ctx.strokeStyle = primary;
    ctx.lineWidth = 2 * dpr;
    ctx.beginPath();

    const len = this.latestFrame.length;
    const step = Math.max(1, Math.floor(len / (w / dpr)));
    let idx = 0;

    for (let x = 0; x <= w; x += Math.max(1, Math.floor(w / (len / step)))) {
      const sample = this.latestFrame[Math.min(len - 1, idx)] || 0;
      const y = h / 2 - sample * (h * 0.44);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
      idx += step;
    }
    ctx.stroke();
  }
}
