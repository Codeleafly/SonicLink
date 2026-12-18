import { TIMING, SYNC_SYMBOLS, getBand, symbolToFreqs } from './config.js';

/**
 * Pure-JS Acoustic Modulator with Linear Peak Normalization (Zero-IMD).
 *
 * Uses Schroeder low-PAPR phases and pure linear per-symbol peak scaling
 * (no non-linear waveshaping/tanh) so tiny phone speakers produce clean
 * sine waves without harmonic rattle or audible difference-tone buzzing.
 */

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
  // Pure linear ceiling: <= 0.78 musical, <= 0.52 silent (prevents high-band speaker rattle/IMD)
  const requestedGain = Math.min(0.80, Math.max(0.10, options.gain ?? 0.62));
  const linearPeak = bandId === 'silent'
    ? Math.min(0.52, requestedGain * 0.72)
    : Math.min(0.76, requestedGain);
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

  // 1. Pure linear upward FM wakeup chirp
  const chirpDur = chirpSamples / sampleRate;
  const f0 = band.chirpStartHz;
  const k = (band.chirpEndHz - f0) / chirpDur;
  const chirpAmp = linearPeak * 0.78;
  for (let i = 0; i < chirpSamples; i++) {
    const t = i / sampleRate;
    const phase = 2 * Math.PI * (f0 * t + 0.5 * k * t * t);
    out[cursor + i] = Math.sin(phase) * chirpAmp;
  }
  applyTukeyWindow(out, cursor, chirpSamples, Math.round(rampSamples * 2));
  cursor += chirpSamples + gapSamples;

  // 2. Schroeder-phased 4x4-FSK symbols with pure linear per-symbol peak normalization (0% IMD)
  for (let s = 0; s < fullSymbols.length; s++) {
    const freqs = symbolToFreqs(fullSymbols[s], bandId);
    let symMax = 1e-6;

    for (let i = 0; i < activeSymSamples; i++) {
      const t = i / sampleRate;
      let sum = 0;
      for (let c = 0; c < 4; c++) {
        const tilt = 1 + c * 0.05;
        sum += Math.sin(2 * Math.PI * freqs[c] * t + SCHROEDER_PHASES[c]) * tilt;
      }
      out[cursor + i] = sum;
      const absVal = Math.abs(sum);
      if (absVal > symMax) symMax = absVal;
    }

    const normScale = linearPeak / symMax;
    for (let i = 0; i < activeSymSamples; i++) {
      out[cursor + i] *= normScale;
    }

    applyTukeyWindow(out, cursor, activeSymSamples, rampSamples);
    cursor += symSamples;
  }

  return {
    samples: out,
    sampleRate,
    durationMs: Math.round((totalSamples / sampleRate) * 1000),
    totalSymbols: fullSymbols.length
  };
}
