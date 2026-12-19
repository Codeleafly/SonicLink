import { computeMagnitudeSpectrum } from '../dsp/fft.js';
import { getProfile } from '../dsp/config.js';

const WF_WIDTH = 256;
const WF_HEIGHT = 132;
const FFT_SIZE = 1024;

/**
 * Builds a 256-entry accessible SDR/submarine RGB palette LUT:
 * deep navy -> teal -> bright cyan -> warm gold -> white-hot.
 */
function buildWaterfallPalette() {
  const stops = [
    [0.00,   5,  10,  22],
    [0.24,  10,  52,  82],
    [0.50,  18, 165, 198],
    [0.74,  92, 232, 184],
    [0.88, 255, 209, 102],
    [1.00, 255, 250, 232]
  ];
  const lut = new Uint8Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let s0 = stops[0];
    let s1 = stops[stops.length - 1];
    for (let k = 0; k < stops.length - 1; k++) {
      if (t >= stops[k][0] && t <= stops[k + 1][0]) {
        s0 = stops[k];
        s1 = stops[k + 1];
        break;
      }
    }
    const span = Math.max(1e-6, s1[0] - s0[0]);
    const u = (t - s0[0]) / span;
    lut[i * 3]     = Math.round(s0[1] + (s1[1] - s0[1]) * u);
    lut[i * 3 + 1] = Math.round(s0[2] + (s1[2] - s0[2]) * u);
    lut[i * 3 + 2] = Math.round(s0[3] + (s1[3] - s0[3]) * u);
  }
  return lut;
}

/**
 * Real-Time Wave Lab Visualizer (FFT Spectrum, Scrolling Waterfall Spectrogram,
 * Oscilloscope, Dynamic 2/4/8-Ch CSI & Live Physics Pipeline).
 */
export class WaveLabVisualizer {
  constructor(options = {}) {
    this.spectrumCanvas = options.spectrumCanvas || null;
    this.waterfallCanvas = options.waterfallCanvas || null;
    this.waveCanvas = options.waveCanvas || null;
    this.profileId = options.profileId || 'standard';
    this.sampleRate = 48000;

    this.latestFrame = new Float32Array(FFT_SIZE);
    this._hasNewFrame = false;
    this._wfDirty = true;
    this._wfProfileId = this.profileId;
    this.rafId = null;

    // Offscreen waterfall ring buffer (zero per-frame GC allocation)
    this.wfPalette = buildWaterfallPalette();
    this.wfBufferCanvas = document.createElement('canvas');
    this.wfBufferCanvas.width = WF_WIDTH;
    this.wfBufferCanvas.height = WF_HEIGHT;
    this.wfBufferCtx = this.wfBufferCanvas.getContext('2d');
    this.wfRowImageData = this.wfBufferCtx ? this.wfBufferCtx.createImageData(WF_WIDTH, 1) : null;
    this.clearWaterfall();

    this.pipeTextEl = document.getElementById('pipe-text');
    this.pipeBinaryEl = document.getElementById('pipe-binary');
    this.pipeHammingEl = document.getElementById('pipe-hamming');
    this.pipeTonesEl = document.getElementById('pipe-tones');
    this.csiGridEl = document.getElementById('csi-grid');
    this.csiTagEl = document.getElementById('csi-count-tag');
    this.wfBandTagEl = document.getElementById('lab-waterfall-tag');

    this.rebuildCsiGrid();
  }

  setProfile(profileId) {
    if (profileId !== this.profileId) {
      this.profileId = profileId;
      this.rebuildCsiGrid();
      if (this._wfProfileId !== profileId) {
        this._wfProfileId = profileId;
        this.clearWaterfall();
      }
    }
  }

  setSampleRate(sr) {
    if (sr) this.sampleRate = sr;
  }

  clearWaterfall(resetAudio = false) {
    if (resetAudio) {
      this.latestFrame.fill(0);
      this._hasNewFrame = false;
    }
    this._wfDirty = false;
    if (!this.wfBufferCtx) return;
    this.wfBufferCtx.fillStyle = '#050a16';
    this.wfBufferCtx.fillRect(0, 0, WF_WIDTH, WF_HEIGHT);
  }

  rebuildCsiGrid() {
    const profile = getProfile(this.profileId);
    if (this.wfBandTagEl) {
      this.wfBandTagEl.textContent = `${(profile.spectrumMinHz / 1000).toFixed(1)}–${(profile.spectrumMaxHz / 1000).toFixed(1)} kHz`;
    }
    if (!this.csiGridEl) return;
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
    this._hasNewFrame = true;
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
      const specReady = this._isCanvasVisible(this.spectrumCanvas);
      const wfReady = this._isCanvasVisible(this.waterfallCanvas);
      const waveReady = this._isCanvasVisible(this.waveCanvas);

      if (specReady || wfReady) {
        // Compute FFT once per visible frame and share between Spectrum & Waterfall
        const mags = computeMagnitudeSpectrum(this.latestFrame, FFT_SIZE);
        if (specReady) this._drawSpectrum(mags);
        if (wfReady) this._drawWaterfall(mags);
      }
      if (waveReady) {
        this._drawWave();
      }
      this._hasNewFrame = false;
      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  _isCanvasVisible(canvas) {
    if (!canvas) return false;
    const rect = canvas.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  _prepareCanvas(canvas) {
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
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

  _drawSpectrum(mags) {
    const prep = this._prepareCanvas(this.spectrumCanvas);
    if (!prep) return;
    const { ctx, w, h, dpr } = prep;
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

    const binHz = this.sampleRate / FFT_SIZE;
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

  _drawWaterfall(mags) {
    const prep = this._prepareCanvas(this.waterfallCanvas);
    if (!prep) return;
    const { ctx, w, h, dpr } = prep;
    const profile = getProfile(this.profileId);
    const minHz = profile.spectrumMinHz;
    const maxHz = profile.spectrumMaxHz;
    const binHz = this.sampleRate / FFT_SIZE;

    // Shift waterfall down by 1 row only when fresh audio arrived (keeps chirps crisp & stationary when idle)
    if (this._hasNewFrame && this.wfBufferCtx && this.wfRowImageData) {
      this.wfBufferCtx.drawImage(
        this.wfBufferCanvas,
        0, 0, WF_WIDTH, WF_HEIGHT - 1,
        0, 1, WF_WIDTH, WF_HEIGHT - 1
      );

      const row = this.wfRowImageData.data;
      const lut = this.wfPalette;
      const spanHz = maxHz - minHz;
      const maxBin = mags.length - 1;

      for (let x = 0; x < WF_WIDTH; x++) {
        const freq = minHz + (x / (WF_WIDTH - 1)) * spanHz;
        const bin = Math.min(maxBin, Math.max(0, Math.round(freq / binHz)));
        const neighbor = Math.max(
          mags[bin],
          mags[Math.max(0, bin - 1)] * 0.8,
          mags[Math.min(maxBin, bin + 1)] * 0.8
        );
        const db = 20 * Math.log10(Math.max(1e-5, neighbor));
        const norm = Math.max(0, Math.min(1, (db + 84) / 56));
        const cIdx = Math.round(norm * 255) * 3;
        const p = x * 4;
        row[p] = lut[cIdx];
        row[p + 1] = lut[cIdx + 1];
        row[p + 2] = lut[cIdx + 2];
        row[p + 3] = 255;
      }

      this.wfBufferCtx.putImageData(this.wfRowImageData, 0, 0);
      this._wfDirty = false;
    }

    const plotH = h - 16 * dpr;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(this.wfBufferCanvas, 0, 0, WF_WIDTH, WF_HEIGHT, 0, 0, w, plotH);

    // Subtle carrier lane guides overlaid across spectrogram
    ctx.save();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
    ctx.lineWidth = Math.max(1, dpr * 0.8);
    ctx.setLineDash([3 * dpr, 4 * dpr]);
    for (let c = 0; c < profile.channelCount; c++) {
      const ch = profile.channels[c];
      const centerHz = (ch[0] + ch[3]) * 0.5;
      const x = ((centerHz - minHz) / (maxHz - minHz)) * w;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, plotH);
      ctx.stroke();
    }
    ctx.restore();

    // Footer strip with kHz ticks
    ctx.fillStyle = '#070e1c';
    ctx.fillRect(0, plotH, w, h - plotH);
    ctx.fillStyle = 'rgba(215, 232, 245, 0.78)';
    ctx.font = `${9.5 * dpr}px ui-monospace, monospace`;
    for (let hz = Math.ceil(minHz / 1000) * 1000; hz <= maxHz; hz += 1000) {
      const x = ((hz - minHz) / (maxHz - minHz)) * w;
      ctx.fillText(`${(hz / 1000).toFixed(0)}k`, Math.min(w - 20 * dpr, Math.max(2 * dpr, x + 2 * dpr)), h - 4 * dpr);
    }
    ctx.textAlign = 'right';
    ctx.fillStyle = 'rgba(130, 210, 226, 0.75)';
    ctx.fillText('NOW ▲', w - 6 * dpr, h - 4 * dpr);
    ctx.textAlign = 'left';
  }

  _drawWave() {
    const prep = this._prepareCanvas(this.waveCanvas);
    if (!prep) return;
    const { ctx, w, h, dpr } = prep;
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
