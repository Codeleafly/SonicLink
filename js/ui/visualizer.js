import { computeMagnitudeSpectrum } from '../dsp/fft.js';
import { getProfile } from '../dsp/config.js';

/**
 * Real-Time Wave Lab Visualizer (FFT Spectrum, Oscilloscope, Dynamic 2/4/8-Ch CSI & Pipeline).
 */
export class WaveLabVisualizer {
  constructor(options = {}) {
    this.spectrumCanvas = options.spectrumCanvas;
    this.waveCanvas = options.waveCanvas;
    this.profileId = options.profileId || 'standard';
    this.sampleRate = 48000;

    this.latestFrame = new Float32Array(1024);
    this.rafId = null;

    this.pipeTextEl = document.getElementById('pipe-text');
    this.pipeBinaryEl = document.getElementById('pipe-binary');
    this.pipeHammingEl = document.getElementById('pipe-hamming');
    this.pipeTonesEl = document.getElementById('pipe-tones');
    this.csiGridEl = document.getElementById('csi-grid');
    this.csiTagEl = document.getElementById('csi-count-tag');

    this.rebuildCsiGrid();
  }

  setProfile(profileId) {
    this.profileId = profileId;
    this.rebuildCsiGrid();
  }

  setSampleRate(sr) {
    if (sr) this.sampleRate = sr;
  }

  rebuildCsiGrid() {
    if (!this.csiGridEl) return;
    const profile = getProfile(this.profileId);
    const chCount = profile.channelCount;
    this.csiGridEl.style.setProperty('--csi-cols', String(chCount));
    if (this.csiTagEl) this.csiTagEl.textContent = `${chCount}-Ch Live CSI`;

    this.csiGridEl.innerHTML = '';
    for (let c = 0; c < chCount; c++) {
      const col = document.createElement('div');
      col.className = 'csi-col';
      col.innerHTML = `
        <span class="csi-val mono" id="csi-val-${c}">--</span>
        <div class="csi-bar-wrap"><div class="csi-bar-fill" id="csi-bar-${c}"></div></div>
        <span class="csi-lbl mono">C${c + 1}</span>
      `;
      this.csiGridEl.appendChild(col);
    }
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
  }

  updatePipeline(info) {
    if (!info) return;
    if (this.pipeTextEl) this.pipeTextEl.textContent = info.text;
    if (this.pipeBinaryEl) this.pipeBinaryEl.textContent = info.binary;
    if (this.pipeHammingEl) this.pipeHammingEl.textContent = info.hamming;
    if (this.pipeTonesEl) this.pipeTonesEl.textContent = info.tones;
  }

  updateCsi(channelSnrDb) {
    if (!Array.isArray(channelSnrDb)) return;
    for (let c = 0; c < channelSnrDb.length; c++) {
      const db = channelSnrDb[c] ?? 0;
      const valEl = document.getElementById(`csi-val-${c}`);
      const barEl = document.getElementById(`csi-bar-${c}`);
      if (valEl) valEl.textContent = `${db.toFixed(0)}dB`;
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

    const profile = getProfile(this.profileId);
    const minHz = profile.spectrumMinHz;
    const maxHz = profile.spectrumMaxHz;

    // Highlight active carrier channel zones (2, 4, or 8 lanes)
    ctx.save();
    ctx.fillStyle = primary;
    ctx.globalAlpha = 0.14;
    for (let c = 0; c < profile.channelCount; c++) {
      const ch = profile.channels[c];
      const x1 = ((ch[0] - 25 - minHz) / (maxHz - minHz)) * w;
      const x2 = ((ch[3] + 25 - minHz) / (maxHz - minHz)) * w;
      ctx.fillRect(x1, 0, Math.max(3, x2 - x1), h);
    }
    ctx.restore();

    ctx.fillStyle = labelColor;
    ctx.font = `${10 * dpr}px ui-monospace, monospace`;
    for (let hz = Math.ceil(minHz / 1000) * 1000; hz <= maxHz; hz += 1000) {
      const x = ((hz - minHz) / (maxHz - minHz)) * w;
      ctx.save();
      ctx.strokeStyle = outline;
      ctx.globalAlpha = 0.45;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h - 16 * dpr);
      ctx.stroke();
      ctx.restore();
      ctx.fillText(`${(hz / 1000).toFixed(0)}k`, Math.min(w - 22 * dpr, x + 3 * dpr), h - 4 * dpr);
    }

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
      const norm = Math.max(0, Math.min(1, (db + 82) / 60));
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
    const points = Math.min(len, Math.max(64, Math.floor(w / dpr)));
    for (let i = 0; i < points; i++) {
      const sampleIdx = Math.min(len - 1, Math.floor((i / Math.max(1, points - 1)) * (len - 1)));
      const x = (i / Math.max(1, points - 1)) * w;
      const sample = this.latestFrame[sampleIdx] || 0;
      const y = h / 2 - sample * (h * 0.44);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
}
