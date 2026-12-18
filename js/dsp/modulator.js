import { TIMING, SYNC_SYMBOLS, getBand, symbolToFreqs } from './config.js';

/**
 * Pure-JS Acoustic Modulator.
 * Generates ear-safe, Tukey-windowed 4x4-FSK waveforms with inter-symbol echo guards
 * and optimized multi-tone crest factor for clear projection on phone speakers.
 */

const CHANNEL_PHASE_OFFSETS = [0.0, 1.15, 2.51, 4.08];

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
  // Capped <= 0.85 with soft limiter for ear safety & strong speaker clarity
  const gain = Math.min(0.85, Math.max(0.05, options.gain ?? 0.58));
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
    out[cursor + i] = Math.sin(phase) * 0.68;
  }
  applyTukeyWindow(out, cursor, chirpSamples, Math.round(rampSamples * 2));
  cursor += chirpSamples + gapSamples;

  // 2. Parallel 4x4-FSK Symbols with 5 ms echo guard silence after each symbol
  const toneScale = 1 / 2.45;
  for (let s = 0; s < fullSymbols.length; s++) {
    const freqs = symbolToFreqs(fullSymbols[s], bandId);
    for (let i = 0; i < activeSymSamples; i++) {
      const t = i / sampleRate;
      let sum = 0;
      for (let c = 0; c < 4; c++) {
        // Gentle high-frequency pre-emphasis (+15% on upper channels) to counter phone speaker roll-off
        const tilt = 1 + c * 0.06;
        sum += Math.sin(2 * Math.PI * freqs[c] * t + CHANNEL_PHASE_OFFSETS[c]) * tilt;
      }
      out[cursor + i] = sum * toneScale;
    }
    applyTukeyWindow(out, cursor, activeSymSamples, rampSamples);
    cursor += symSamples;
  }

  // 3. Apply ear-safe master gain + smooth tanh soft-clipping ceiling
  for (let i = 0; i < out.length; i++) {
    const v = out[i] * gain;
    out[i] = Math.tanh(v * 1.15) * 0.85;
  }

  return {
    samples: out,
    sampleRate,
    durationMs: Math.round((totalSamples / sampleRate) * 1000),
    totalSymbols: fullSymbols.length
  };
}
