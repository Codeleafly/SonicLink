import { TIMING, SYNC_SYMBOLS, getBand, symbolToFreqs } from './config.js';

/**
 * Pure-JS Acoustic Modulator.
 * Generates ear-safe, Hann-windowed 4x4-FSK waveforms with a wakeup chirp.
 */

const CHANNEL_PHASE_OFFSETS = [0.0, 0.78, 1.93, 2.84]; // Reduces multi-tone crest factor

function applyTukeyWindow(samples, startIdx, length, rampSamples) {
  const r = Math.min(rampSamples, Math.floor(length / 2));
  if (r <= 0) return;

  for (let i = 0; i < r; i++) {
    const fadeIn = 0.5 * (1 - Math.cos((Math.PI * i) / r));
    const fadeOut = 0.5 * (1 - Math.cos((Math.PI * (r - 1 - i)) / r));
    samples[startIdx + i] *= fadeIn;
    samples[startIdx + length - 1 - i] *= fadeOut;
  }
}

export function modulatePacket(packetSymbols, options = {}) {
  const sampleRate = options.sampleRate || 48000;
  const bandId = options.bandId || 'musical';
  // Cap gain strictly <= 0.70 for ear safety
  const gain = Math.min(0.7, Math.max(0.05, options.gain ?? 0.42));
  const band = getBand(bandId);

  const chirpSamples = Math.round((TIMING.CHIRP_MS / 1000) * sampleRate);
  const gapSamples = Math.round((TIMING.CHIRP_GAP_MS / 1000) * sampleRate);
  const symSamples = Math.round((TIMING.SYMBOL_MS / 1000) * sampleRate);
  const rampSamples = Math.round((TIMING.RAMP_MS / 1000) * sampleRate);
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
    out[cursor + i] = Math.sin(phase) * 0.65;
  }
  applyTukeyWindow(out, cursor, chirpSamples, Math.round(rampSamples * 2));
  cursor += chirpSamples + gapSamples;

  // 2. Parallel 4x4-FSK Symbols (SyncA, SyncB, Header, Payload, CRC)
  const toneScale = 1 / 2.85; // Staggered phases keep peaks < 1.0 even with 4 tones
  for (let s = 0; s < fullSymbols.length; s++) {
    const freqs = symbolToFreqs(fullSymbols[s], bandId);
    for (let i = 0; i < symSamples; i++) {
      const t = i / sampleRate;
      let sum = 0;
      for (let c = 0; c < 4; c++) {
        sum += Math.sin(2 * Math.PI * freqs[c] * t + CHANNEL_PHASE_OFFSETS[c]);
      }
      out[cursor + i] = sum * toneScale;
    }
    applyTukeyWindow(out, cursor, symSamples, rampSamples);
    cursor += symSamples;
  }

  // 3. Apply ear-safe master gain + soft ceiling clamp
  for (let i = 0; i < out.length; i++) {
    const v = out[i] * gain;
    out[i] = v > 0.85 ? 0.85 : v < -0.85 ? -0.85 : v;
  }

  return {
    samples: out,
    sampleRate,
    durationMs: Math.round((totalSamples / sampleRate) * 1000),
    totalSymbols: fullSymbols.length
  };
}
