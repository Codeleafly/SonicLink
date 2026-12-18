import { TIMING, SYNC_SYMBOLS, getBand, symbolToFreqs } from './config.js';

/**
 * Pure-JS Acoustic Modulator with Schroeder Low-PAPR Multi-Tone Synthesis.
 * Maximizes clean RMS speaker energy for weak phone speakers while preserving
 * smooth Tukey edges so the signal remains gentle and musical for human ears.
 */

// Schroeder phases: phi_k = -pi * k * (k - 1) / N for N = 4 carriers
const SCHROEDER_PHASES = [
  0,
  0,
  -Math.PI / 2,
  (-3 * Math.PI) / 2
];

function applyTukeyWindow(samples, startIdx, activeLength, rampSamples) {
  const r = Math.min(rampSamples, Math.floor(activeLength / 2));
  if (r <= 0) return;

  for (let i = 0; i < r; i++) {
    const fadeIn = 0.5 * (1 - Math.cos((Math.PI * i) / r));
    const fadeOut = 0.5 * (1 - Math.cos((Math.PI * (r - 1 - i)) / r));
    samples[startIdx + i] *= fadeIn;
    samples[startIdx + activeLength - 1 - i] *= fadeOut;
  }
}

export function modulatePacket(packetSymbols, options = {}) {
  const sampleRate = options.sampleRate || 48000;
  const bandId = options.bandId || 'musical';
  // High default gain (0.78) with smooth limiter for weak mobile speakers
  const gain = Math.min(0.95, Math.max(0.05, options.gain ?? 0.78));
  const band = getBand(bandId);

  const chirpSamples = Math.round((TIMING.CHIRP_MS / 1000) * sampleRate);
  const gapSamples = Math.round((TIMING.CHIRP_GAP_MS / 1000) * sampleRate);
  const symSamples = Math.round((TIMING.SYMBOL_MS / 1000) * sampleRate);
  const rampSamples = Math.round((TIMING.RAMP_MS / 1000) * sampleRate);
  const guardSamples = Math.round((TIMING.GUARD_MS / 1000) * sampleRate);
  const activeSymSamples = Math.max(16, symSamples - guardSamples);
  const tailSamples = Math.round((TIMING.TAIL_SILENCE_MS / 1000) * sampleRate);

  const fullSymbols = new Uint8Array(2 + packetSymbols.length);
  fullSymbols[0] = SYNC_SYMBOLS.A;
  fullSymbols[1] = SYNC_SYMBOLS.B;
  fullSymbols.set(packetSymbols, 2);

  const totalSamples =
    chirpSamples +
    gapSamples +
    fullSymbols.length * symSamples +
    tailSamples;

  const out = new Float32Array(totalSamples);
  let cursor = 0;

  // 1. Smooth upward FM wakeup chirp
  const chirpDur = chirpSamples / sampleRate;
  const f0 = band.chirpStartHz;
  const k = (band.chirpEndHz - f0) / chirpDur;
  for (let i = 0; i < chirpSamples; i++) {
    const t = i / sampleRate;
    const phase = 2 * Math.PI * (f0 * t + 0.5 * k * t * t);
    out[cursor + i] = Math.sin(phase) * 0.76;
  }
  applyTukeyWindow(out, cursor, chirpSamples, Math.round(rampSamples * 2));
  cursor += chirpSamples + gapSamples;

  // 2. Schroeder-phased 4x4-FSK symbols with 5 ms echo guard
  const toneScale = 1 / 2.25;
  for (let s = 0; s < fullSymbols.length; s++) {
    const freqs = symbolToFreqs(fullSymbols[s], bandId);
    for (let i = 0; i < activeSymSamples; i++) {
      const t = i / sampleRate;
      let sum = 0;
      for (let c = 0; c < 4; c++) {
        // Gentle upper-channel pre-emphasis (+7% per channel) for tiny speakers
        const tilt = 1 + c * 0.07;
        sum += Math.sin(2 * Math.PI * freqs[c] * t + SCHROEDER_PHASES[c]) * tilt;
      }
      out[cursor + i] = sum * toneScale;
    }
    applyTukeyWindow(out, cursor, activeSymSamples, rampSamples);
    cursor += symSamples;
  }

  // 3. Apply master gain + smooth tanh soft limiter (zero harsh digital clipping)
  for (let i = 0; i < out.length; i++) {
    const v = out[i] * gain;
    out[i] = Math.tanh(v * 1.25) * 0.90;
  }

  return {
    samples: out,
    sampleRate,
    durationMs: Math.round((totalSamples / sampleRate) * 1000),
    totalSymbols: fullSymbols.length
  };
}
