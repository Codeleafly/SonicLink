import {
  getProfile,
  bytesToPhysicalSymbols,
  dibitsToFreqs,
  getSyncDibits
} from './config.js';

/**
 * Pure-JS Ultrasonic Acoustic Modulator (Zero-IMD Linear Normalization)
 * Supports 2-Ch Long-Range, 4-Ch Standard, and 8-Ch Turbo profiles,
 * plus Heterodyne "Bat-Detector" frequency shifting for audible parent demos.
 */

function getSchroederPhases(n) {
  const phases = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    phases[k] = (-Math.PI * k * (k - 1)) / n;
  }
  return phases;
}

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

/**
 * Generates the exact Linear FM wakeup chirp template (used by both TX and RX Matched Filter).
 */
export function generateChirpTemplate(profileId = 'standard', sampleRate = 48000, amplitude = 1.0) {
  const profile = getProfile(profileId);
  const chirpSamples = Math.round((profile.chirpMs / 1000) * sampleRate);
  const rampSamples = Math.round((profile.rampMs / 1000) * sampleRate);
  const chirpDur = chirpSamples / sampleRate;
  const f0 = profile.chirpStartHz;
  const k = (profile.chirpEndHz - f0) / chirpDur;
  const out = new Float32Array(chirpSamples);

  for (let i = 0; i < chirpSamples; i++) {
    const t = i / sampleRate;
    const phase = 2 * Math.PI * (f0 * t + 0.5 * k * t * t);
    out[i] = Math.sin(phase) * amplitude;
  }
  applyTukeyWindow(out, 0, chirpSamples, Math.round(rampSamples * 2));
  return out;
}

export function modulatePacket(packetSymbols, options = {}) {
  const sampleRate = options.sampleRate || 48000;
  const profileId = options.profileId || 'standard';
  const profile = getProfile(profileId);

  // Pure linear ceiling prevents ultrasonic speaker intermodulation buzz
  const requestedGain = Math.min(0.80, Math.max(0.10, options.gain ?? 0.62));
  const linearPeak = Math.min(profile.linearPeakCap, requestedGain * (profile.linearPeakCap / 0.62));

  const chirpSamples = Math.round((profile.chirpMs / 1000) * sampleRate);
  const gapSamples = Math.round((profile.chirpGapMs / 1000) * sampleRate);
  const symSamples = Math.round((profile.symbolMs / 1000) * sampleRate);
  const rampSamples = Math.round((profile.rampMs / 1000) * sampleRate);
  const guardSamples = Math.round((profile.guardMs / 1000) * sampleRate);
  const activeSymSamples = Math.max(16, symSamples - guardSamples);
  const tailSamples = Math.round((profile.tailSilenceMs / 1000) * sampleRate);

  const sync = getSyncDibits(profileId);
  const payloadPhys = bytesToPhysicalSymbols(packetSymbols, profileId);
  const fullPhys = [sync.A, sync.B, ...payloadPhys];

  const totalSamples =
    chirpSamples +
    gapSamples +
    fullPhys.length * symSamples +
    tailSamples;

  const out = new Float32Array(totalSamples);
  let cursor = 0;

  // 1. Pure linear upward FM wakeup chirp
  const chirp = generateChirpTemplate(profileId, sampleRate, linearPeak * 0.88);
  out.set(chirp, cursor);
  cursor += chirpSamples + gapSamples;

  // 2. Schroeder-phased multi-tone symbols with linear per-symbol peak normalization (0% IMD)
  const phases = getSchroederPhases(profile.channelCount);
  for (let s = 0; s < fullPhys.length; s++) {
    const freqs = dibitsToFreqs(fullPhys[s], profileId);
    let symMax = 1e-6;

    for (let i = 0; i < activeSymSamples; i++) {
      const t = i / sampleRate;
      let sum = 0;
      for (let c = 0; c < profile.channelCount; c++) {
        // Gentle upper-channel pre-emphasis (+4% per channel) for budget speaker roll-off
        const tilt = 1 + c * (profile.channelCount === 8 ? 0.025 : 0.045);
        sum += Math.sin(2 * Math.PI * freqs[c] * t + phases[c]) * tilt;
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
    totalSymbols: fullPhys.length,
    profileId
  };
}

/**
 * Heterodyne "Bat-Detector" Translator:
 * Shifts ultrasonic 14.2–16.8 kHz signals down into gentle audible ~0.9–3.5 kHz chimes
 * so parents and judges can literally hear what traveled invisibly through air!
 */
export function shiftUltrasonicToAudible(samples, sampleRate = 48000, profileId = 'standard') {
  const profile = getProfile(profileId);
  const loHz = profile.chirpStartHz - 950; // Places lowest tone around ~0.95–1.15 kHz
  const out = new Float32Array(samples.length);

  // 2-stage low-pass filter (~3800 Hz) removes upper mixing image (f + f_LO)
  const rc = 1 / (2 * Math.PI * 3800);
  const dt = 1 / sampleRate;
  const alpha = dt / (rc + dt);
  let lp1 = 0;
  let lp2 = 0;
  let peak = 1e-6;

  for (let i = 0; i < samples.length; i++) {
    const t = i / sampleRate;
    const mixed = samples[i] * Math.cos(2 * Math.PI * loHz * t) * 2.0;
    lp1 += alpha * (mixed - lp1);
    lp2 += alpha * (lp1 - lp2);
    out[i] = lp2;
    const av = Math.abs(lp2);
    if (av > peak) peak = av;
  }

  // Normalize softly to 0.30 peak for ear-friendly demonstration playback
  const scale = 0.30 / peak;
  for (let i = 0; i < out.length; i++) {
    out[i] *= scale;
  }

  return out;
}
