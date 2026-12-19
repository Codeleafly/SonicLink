/**
 * Built-in HTML5 Canvas 2D Visualizers for SonarRoom.
 * - EchoProfile2DView: 1D pulse-compressed correlation envelope vs distance (m)
 * - RadarMap2DView: 2D polar radar floor map with sweep beam & persistent echo dots
 *
 * Uses dynamic Material You CSS tokens with ctx.globalAlpha (never invalid hsl() concat).
 */

import { polarToCartesian2D } from './dsp.js';

function getToken(name, fallback) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

function prepareHiDpiCanvas(canvas, minW = 240, minH = 140) {
  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) {
    return null;
  }
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const width = Math.max(minW, Math.floor(rect.width * dpr));
  const height = Math.max(minH, Math.floor(rect.height * dpr));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const ctx = canvas.getContext('2d');
  return { ctx, width, height, dpr };
}

export class EchoProfile2DView {
  constructor(canvas) {
    this.canvas = canvas;
    this.lastFrame = null;
    this.maxRangeM = 3.0;
  }

  update(frame) {
    this.lastFrame = frame;
    if (frame && Number.isFinite(frame.maxRangeM) && frame.maxRangeM > 0) {
      this.maxRangeM = frame.maxRangeM;
    }
    this.render();
  }

  clear() {
    this.lastFrame = null;
    this.render();
  }

  render() {
    if (!this.canvas) return;
    const prep = prepareHiDpiCanvas(this.canvas, 240, 150);
    if (!prep) return;
    const { ctx, width: w, height: h, dpr } = prep;
    ctx.clearRect(0, 0, w, h);

    const primary = getToken('--md-sys-color-primary', '#136f85');
    const tertiary = getToken('--md-sys-color-tertiary', '#6c58b3');
    const warning = getToken('--md-sys-color-warning', '#8a5100');
    const success = getToken('--md-sys-color-success', '#146c2e');
    const outline = getToken('--md-sys-color-outline-variant', '#bfc8cc');
    const textMuted = getToken('--md-sys-color-on-surface-variant', '#40484b');
    const textMain = getToken('--md-sys-color-on-surface', '#171c1e');
    const surfaceBg = getToken('--md-sys-color-surface-container-low', '#f1f5f7');

    const padL = 38 * dpr;
    const padR = 14 * dpr;
    const padT = 22 * dpr;
    const padB = 26 * dpr;
    const plotW = Math.max(40, w - padL - padR);
    const plotH = Math.max(40, h - padT - padB);
    const maxR = Number.isFinite(this.maxRangeM) && this.maxRangeM > 0 ? this.maxRangeM : 3.0;

    ctx.fillStyle = surfaceBg;
    ctx.fillRect(0, 0, w, h);

    // Distance gridlines (every 0.5 m)
    ctx.lineWidth = 1 * dpr;
    ctx.font = `${10 * dpr}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    ctx.textAlign = 'center';

    const stepM = 0.5;
    const labelEveryM = maxR > 3.5 && plotW < 340 * dpr ? 1.0 : 0.5;
    for (let m = 0; m <= maxR + 0.001; m += stepM) {
      const x = padL + (m / maxR) * plotW;
      const isMajor = m === 0 || Math.abs(m - Math.round(m)) < 0.01;
      ctx.strokeStyle = outline;
      ctx.globalAlpha = isMajor ? 0.55 : 0.25;
      ctx.beginPath();
      ctx.moveTo(x, padT);
      ctx.lineTo(x, padT + plotH);
      ctx.stroke();

      if (labelEveryM <= 0.5 || isMajor) {
        ctx.globalAlpha = 0.85;
        ctx.fillStyle = textMuted;
        ctx.fillText(`${m.toFixed(1)}m`, x, h - 8 * dpr);
      }
    }

    // Horizontal baseline & guide lines
    for (let g = 0; g <= 2; g++) {
      const y = padT + (g / 2) * plotH;
      ctx.strokeStyle = outline;
      ctx.globalAlpha = g === 2 ? 0.65 : 0.2;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    const frame = this.lastFrame;
    if (!frame || !frame.envelope || frame.envelope.length < 4) {
      ctx.fillStyle = textMuted;
      ctx.globalAlpha = 0.8;
      ctx.font = `${12 * dpr}px system-ui, -apple-system, sans-serif`;
      ctx.textAlign = 'center';
      ctx.fillText('Tap "Ping Once" or "Auto-Sweep" to capture echo profile', padL + plotW / 2, padT + plotH / 2);
      ctx.globalAlpha = 1;
      return;
    }

    const { envelope, sampleRate, speedOfSound, blankSamples, threshold, echoes } = frame;
    const directLag = Number.isFinite(frame.directLag) ? frame.directLag : 0;
    const directPeak = Number.isFinite(frame.directPeak) ? frame.directPeak : 0;
    const safeSampleRate = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 48000;
    const c = Number.isFinite(speedOfSound) && speedOfSound > 0 ? speedOfSound : 343.4;
    const blankDistM = (c * ((Number.isFinite(blankSamples) ? blankSamples : Math.round(0.0014 * safeSampleRate)) / safeSampleRate)) / 2;

    // Direct-path blanking dead-zone shading
    const blankW = Math.min(plotW, (blankDistM / maxR) * plotW);
    ctx.fillStyle = warning;
    ctx.globalAlpha = 0.14;
    ctx.fillRect(padL, padT, blankW, plotH);

    ctx.strokeStyle = warning;
    ctx.globalAlpha = 0.6;
    ctx.setLineDash([4 * dpr, 4 * dpr]);
    ctx.beginPath();
    ctx.moveTo(padL + blankW, padT);
    ctx.lineTo(padL + blankW, padT + plotH);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;

    ctx.fillStyle = warning;
    ctx.font = `600 ${9 * dpr}px system-ui, sans-serif`;
    ctx.textAlign = 'left';
    ctx.fillText('Dead zone', padL + 4 * dpr, padT + 11 * dpr);

    // Direct Path t=0 marker
    ctx.strokeStyle = tertiary;
    ctx.lineWidth = 2 * dpr;
    ctx.globalAlpha = 0.9;
    ctx.beginPath();
    ctx.moveTo(padL, padT);
    ctx.lineTo(padL, padT + plotH);
    ctx.stroke();
    ctx.globalAlpha = 1;

    ctx.fillStyle = tertiary;
    ctx.textAlign = 'right';
    ctx.fillText('t=0', padL - 5 * dpr, padT + 10 * dpr);

    // Scale envelope so echoes are super legible (cap at 0.45 * directPeak or auto-fit echoes)
    const finiteEchoVals = (echoes || []).map((e) => {
      if (!Number.isFinite(e.lag)) return 0;
      const idx = Math.min(envelope.length - 1, Math.max(0, Math.round(e.lag)));
      const v = envelope[idx];
      return Number.isFinite(v) ? v : 0;
    });
    const maxEchoVal = finiteEchoVals.length > 0 ? Math.max(...finiteEchoVals) : 0;
    const safeThresh = Number.isFinite(threshold) && threshold > 0 ? threshold : 0;
    const scaleMax = Math.max(directPeak * 0.45, maxEchoVal * 1.25, safeThresh * 3.0, 1e-6);

    // Threshold line
    if (safeThresh > 0) {
      const ty = padT + plotH - Math.min(1, safeThresh / scaleMax) * plotH;
      ctx.strokeStyle = success;
      ctx.lineWidth = 1.2 * dpr;
      ctx.globalAlpha = 0.65;
      ctx.setLineDash([5 * dpr, 4 * dpr]);
      ctx.beginPath();
      ctx.moveTo(padL + blankW, ty);
      ctx.lineTo(padL + plotW, ty);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = success;
      ctx.textAlign = 'right';
      ctx.font = `600 ${9 * dpr}px ui-monospace, monospace`;
      ctx.fillText('threshold', padL + plotW - 4 * dpr, Math.max(padT + 10 * dpr, ty - 4 * dpr));
      ctx.globalAlpha = 1;
    }

    // Correlation envelope curve (sample across plot pixels)
    const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
    grad.addColorStop(0, primary);
    grad.addColorStop(1, tertiary);

    ctx.beginPath();
    ctx.moveTo(padL, padT + plotH);
    const numSamples = Math.min(360, Math.floor(plotW / dpr) * 2);
    for (let i = 0; i <= numSamples; i++) {
      const distM = (i / numSamples) * maxR;
      const lag = directLag + ((2 * distM) / c) * safeSampleRate;
      const idx = Math.min(envelope.length - 1, Math.max(0, Math.round(lag)));
      const rawVal = envelope[idx];
      const norm = Math.min(1, Math.max(0, (Number.isFinite(rawVal) ? rawVal : 0) / scaleMax));
      const x = padL + (distM / maxR) * plotW;
      const y = padT + plotH - norm * plotH;
      ctx.lineTo(x, y);
    }
    ctx.lineTo(padL + plotW, padT + plotH);
    ctx.closePath();

    ctx.fillStyle = primary;
    ctx.globalAlpha = 0.18;
    ctx.fill();

    // Stroke curve
    ctx.globalAlpha = 0.95;
    ctx.strokeStyle = grad;
    ctx.lineWidth = 2 * dpr;
    ctx.beginPath();
    for (let i = 0; i <= numSamples; i++) {
      const distM = (i / numSamples) * maxR;
      const lag = directLag + ((2 * distM) / c) * safeSampleRate;
      const idx = Math.min(envelope.length - 1, Math.max(0, Math.round(lag)));
      const rawVal = envelope[idx];
      const norm = Math.min(1, Math.max(0, (Number.isFinite(rawVal) ? rawVal : 0) / scaleMax));
      const x = padL + (distM / maxR) * plotW;
      const y = padT + plotH - norm * plotH;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.globalAlpha = 1;

    // Echo peak markers & distance labels
    if (echoes && echoes.length > 0) {
      ctx.font = `700 ${10 * dpr}px ui-monospace, SFMono-Regular, Menlo, monospace`;
      for (let i = 0; i < echoes.length; i++) {
        const echo = echoes[i];
        if (!Number.isFinite(echo.distanceM) || !Number.isFinite(echo.lag)) continue;
        const x = padL + (echo.distanceM / maxR) * plotW;
        const idx = Math.min(envelope.length - 1, Math.max(0, Math.round(echo.lag)));
        const rawVal = envelope[idx];
        const norm = Math.min(1, Math.max(0, (Number.isFinite(rawVal) ? rawVal : 0) / scaleMax));
        const y = padT + plotH - norm * plotH;

        ctx.fillStyle = success;
        ctx.beginPath();
        ctx.arc(x, y, 4.5 * dpr, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = textMain;
        ctx.lineWidth = 1 * dpr;
        ctx.globalAlpha = 0.4;
        ctx.beginPath();
        ctx.arc(x, y, 7 * dpr, 0, Math.PI * 2);
        ctx.stroke();
        ctx.globalAlpha = 1;

        const label = `${echo.distanceM.toFixed(2)} m`;
        const lx = Math.max(padL + 22 * dpr, Math.min(padL + plotW - 22 * dpr, x));
        const ly = Math.max(padT + 12 * dpr, y - 10 * dpr);
        ctx.fillStyle = textMain;
        ctx.textAlign = 'center';
        ctx.fillText(label, lx, ly);
      }
    }

    // Y-axis mini label
    ctx.save();
    ctx.fillStyle = textMuted;
    ctx.globalAlpha = 0.75;
    ctx.font = `${9 * dpr}px system-ui, sans-serif`;
    ctx.translate(12 * dpr, padT + plotH / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'center';
    ctx.fillText('Echo Amp', 0, 0);
    ctx.restore();
    ctx.globalAlpha = 1;
  }
}

export class RadarMap2DView {
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.maxRangeM = options.maxRangeM ?? 3.0;
    this.maxPoints = options.maxPoints ?? 220;
    this.yawDeg = 0;
    this.points = []; // { x, y, distanceM, strength, snrDb, source, createdAt }
    this.rafId = null;
    this.fadeMs = 22000;
  }

  setMaxRange(maxRangeM) {
    if (Number.isFinite(maxRangeM) && maxRangeM > 0) {
      this.maxRangeM = maxRangeM;
      this.render();
    }
  }

  setYaw(yawDeg) {
    if (Number.isFinite(yawDeg)) {
      this.yawDeg = yawDeg;
    }
  }

  addFrame(frame) {
    if (!frame) return;
    if (Number.isFinite(frame.yawDeg)) this.yawDeg = frame.yawDeg;
    if (Number.isFinite(frame.maxRangeM) && frame.maxRangeM > 0) this.maxRangeM = frame.maxRangeM;
    const now = performance.now();
    for (const echo of frame.echoes || []) {
      if (!Number.isFinite(echo.distanceM) || !Number.isFinite(echo.strength) || !Number.isFinite(echo.snrDb)) {
        continue;
      }
      const pos = polarToCartesian2D(echo.distanceM, this.yawDeg);
      if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y)) continue;
      this.points.push({
        x: pos.x,
        y: pos.y,
        distanceM: echo.distanceM,
        strength: Math.max(0.05, Math.min(1, echo.strength)),
        snrDb: echo.snrDb,
        source: frame.source || 'simulator',
        createdAt: now
      });
    }
    if (this.points.length > this.maxPoints) {
      this.points.splice(0, this.points.length - this.maxPoints);
    }
  }

  clear() {
    this.points = [];
    this.render();
  }

  start() {
    if (this.rafId) return;
    const loop = () => {
      this.render();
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

  render() {
    if (!this.canvas) return;
    const prep = prepareHiDpiCanvas(this.canvas, 260, 240);
    if (!prep) return;
    const { ctx, width: w, height: h, dpr } = prep;
    ctx.clearRect(0, 0, w, h);

    const primary = getToken('--md-sys-color-primary', '#136f85');
    const tertiary = getToken('--md-sys-color-tertiary', '#6c58b3');
    const success = getToken('--md-sys-color-success', '#146c2e');
    const warning = getToken('--md-sys-color-warning', '#8a5100');
    const outline = getToken('--md-sys-color-outline-variant', '#bfc8cc');
    const textMuted = getToken('--md-sys-color-on-surface-variant', '#40484b');
    const surfaceBg = getToken('--md-sys-color-surface-container-lowest', '#ffffff');

    ctx.fillStyle = surfaceBg;
    ctx.fillRect(0, 0, w, h);

    const padBottom = 26 * dpr;
    const padTop = 26 * dpr;
    const padSide = 22 * dpr;
    const cx = w / 2;
    const cy = h - padBottom;
    const radius = Math.max(60, Math.min((w - padSide * 2) / 2, h - padTop - padBottom));
    const maxR = Number.isFinite(this.maxRangeM) && this.maxRangeM > 0 ? this.maxRangeM : 3.0;

    // Subtle sonar backdrop dome
    ctx.fillStyle = primary;
    ctx.globalAlpha = 0.04;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, radius, Math.PI, Math.PI * 2);
    ctx.closePath();
    ctx.fill();
    ctx.globalAlpha = 1;

    // Polar range rings (0.5 m increments across front 180° hemisphere)
    ctx.lineWidth = 1 * dpr;
    ctx.font = `${9.5 * dpr}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    ctx.textAlign = 'center';

    for (let m = 0.5; m <= maxR + 0.001; m += 0.5) {
      const r = (m / maxR) * radius;
      ctx.strokeStyle = m === Math.round(m) ? primary : outline;
      ctx.globalAlpha = m === Math.round(m) ? 0.32 : 0.25;
      ctx.beginPath();
      ctx.arc(cx, cy, r, Math.PI, Math.PI * 2);
      ctx.stroke();

      if (m === Math.round(m) || maxR <= 2.0) {
        ctx.fillStyle = textMuted;
        ctx.globalAlpha = 0.85;
        ctx.fillText(`${m.toFixed(m % 1 === 0 ? 0 : 1)}m`, cx + 14 * dpr, cy - r + 11 * dpr);
      }
    }

    // Angle radial spokes (-90° to +90°)
    const angles = [-60, -30, 0, 30, 60];
    for (const deg of angles) {
      const rad = (deg * Math.PI) / 180;
      const ex = cx + Math.sin(rad) * radius;
      const ey = cy - Math.cos(rad) * radius;
      ctx.strokeStyle = outline;
      ctx.globalAlpha = deg === 0 ? 0.48 : 0.26;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(ex, ey);
      ctx.stroke();

      const lx = cx + Math.sin(rad) * (radius + 11 * dpr);
      const ly = cy - Math.cos(rad) * (radius + 11 * dpr);
      ctx.fillStyle = textMuted;
      ctx.globalAlpha = 0.82;
      ctx.fillText(`${deg > 0 ? '+' : ''}${deg}°`, lx, ly + 3 * dpr);
    }

    // Live sweep cone & beam line
    const safeYaw = Number.isFinite(this.yawDeg) ? this.yawDeg : 0;
    const clampedYaw = Math.max(-90, Math.min(90, safeYaw));
    const beamAngle = -Math.PI / 2 + (clampedYaw * Math.PI) / 180;
    const coneHalf = (11 * Math.PI) / 180;

    ctx.fillStyle = primary;
    ctx.globalAlpha = 0.14;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, radius, beamAngle - coneHalf, beamAngle + coneHalf);
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = primary;
    ctx.lineWidth = 2.2 * dpr;
    ctx.globalAlpha = 0.9;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(beamAngle) * radius, cy + Math.sin(beamAngle) * radius);
    ctx.stroke();
    ctx.globalAlpha = 1;

    // Echo blips with persistence fade
    const now = performance.now();
    this.points = this.points.filter((p) => now - p.createdAt < this.fadeMs);

    for (const p of this.points) {
      const age = (now - p.createdAt) / this.fadeMs;
      const alpha = Math.max(0.14, 1 - age * 0.85);
      const distRatio = Math.hypot(p.x, p.y) / maxR;
      if (distRatio > 1.02) continue;

      const px = cx + (p.x / maxR) * radius;
      const py = cy - (p.y / maxR) * radius;
      if (py > cy + 4 * dpr) continue;

      const dotR = (3.4 + p.strength * 4.2) * dpr;
      const color = p.source === 'live'
        ? (p.snrDb >= 14 ? success : primary)
        : (p.snrDb >= 14 ? tertiary : warning);

      // Soft halo
      ctx.fillStyle = color;
      ctx.globalAlpha = alpha * 0.28;
      ctx.beginPath();
      ctx.arc(px, py, dotR * 2.0, 0, Math.PI * 2);
      ctx.fill();

      // Core dot
      ctx.globalAlpha = alpha;
      ctx.beginPath();
      ctx.arc(px, py, dotR, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    // Phone origin marker at bottom-center
    ctx.fillStyle = primary;
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(cx - 8 * dpr, cy - 11 * dpr, 16 * dpr, 22 * dpr, 4 * dpr);
    } else {
      ctx.rect(cx - 8 * dpr, cy - 11 * dpr, 16 * dpr, 22 * dpr);
    }
    ctx.fill();
    ctx.fillStyle = surfaceBg;
    ctx.beginPath();
    ctx.arc(cx, cy + 6 * dpr, 1.8 * dpr, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = textMuted;
    ctx.font = `600 ${9 * dpr}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillText('PHONE', cx, h - 6 * dpr);
  }
}
