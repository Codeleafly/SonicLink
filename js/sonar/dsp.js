/**
 * Pure-JavaScript Ultrasonic Sonar DSP Module.
 * Zero DOM or Web Audio references — runs directly in Node.js and browsers.
 *
 * Reuses SonicLink's Radix-2 FFT & chirp matcher from ../dsp/fft.js.
 */

import { buildChirpMatcher, fftComplex } from '../dsp/fft.js';

export const DEFAULT_SONAR_CONFIG = {
  durationMs: 8,
  fStart: 14500,
  fEnd: 18000,
  gain: 0.65,
  tempC: 20,
  blankMs: 1.4,
  maxRangeM: 3.0,
  thresholdFactor: 4.5,
  minPeakSeparationMs: 0.65,
  maxEchoes: 6,
  minDirectRatio: 0.025
};

/**
 * Computes speed of sound in dry air (m/s) using standard linear approximation.
 */
export function speedOfSoundMs(tempC = DEFAULT_SONAR_CONFIG.tempC) {
  const t = Number.isFinite(tempC) ? tempC : DEFAULT_SONAR_CONFIG.tempC;
  return 331.3 + 0.606 * t;
}

/**
 * Generates a short ultrasonic linear FM chirp for pulse-compression echolocation.
 * Uses pure linear peak normalization (NO tanh or non-linear clipping — zero IMD).
 */
export function generateSonarChirp(sampleRate = 48000, options = {}) {
  const durationMs = options.durationMs ?? DEFAULT_SONAR_CONFIG.durationMs;
  const fStart = options.fStart ?? DEFAULT_SONAR_CONFIG.fStart;
  const nyquistSafe = sampleRate * 0.46;
  const fEnd = Math.min(options.fEnd ?? DEFAULT_SONAR_CONFIG.fEnd, nyquistSafe);
  const gain = Math.max(0.05, Math.min(0.95, options.gain ?? DEFAULT_SONAR_CONFIG.gain));
  const windowType = options.windowType || 'hann';

  const length = Math.max(32, Math.round((durationMs / 1000) * sampleRate));
  const durationS = length / sampleRate;
  const sweepRate = (fEnd - fStart) / durationS;
  const samples = new Float32Array(length);
  const denom = Math.max(1, length - 1);

  let maxAbs = 0;
  for (let i = 0; i < length; i++) {
    const t = i / sampleRate;
    const phase = 2 * Math.PI * (fStart * t + 0.5 * sweepRate * t * t);

    let win = 1;
    if (windowType === 'tukey') {
      const alpha = Math.max(0, Math.min(1, options.tukeyAlpha ?? 0.4));
      const u = i / denom;
      if (alpha > 1e-6) {
        if (u < alpha / 2) {
          win = 0.5 * (1 + Math.cos(Math.PI * ((2 * u) / alpha - 1)));
        } else if (u > 1 - alpha / 2) {
          win = 0.5 * (1 + Math.cos(Math.PI * ((2 * u) / alpha - 2 / alpha + 1)));
        }
      }
    } else {
      // Hann window gives ~31.5 dB sidelobe suppression for clean multi-echo separation.
      win = 0.5 * (1 - Math.cos((2 * Math.PI * i) / denom));
    }

    const v = Math.sin(phase) * win;
    samples[i] = v;
    const av = Math.abs(v);
    if (av > maxAbs) maxAbs = av;
  }

  // Pure linear peak normalization (zero harmonic/IMD distortion)
  const scale = maxAbs > 1e-9 ? gain / maxAbs : 0;
  for (let i = 0; i < length; i++) {
    samples[i] *= scale;
  }

  return samples;
}

/**
 * Returns the smallest power of two >= n.
 */
function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

/**
 * Builds a reusable conjugated FFT matcher sized for sonar echo frames.
 */
export function createSonarMatcher(chirpTemplate, recordedLength) {
  const fftSize = nextPow2(Math.max(256, recordedLength + chirpTemplate.length));
  return buildChirpMatcher(chirpTemplate, fftSize);
}

/**
 * Computes analytic cross-correlation envelope via FFT matched filtering.
 * Zeroes negative frequencies before IFFT to eliminate carrier oscillation ripples.
 */
function computeAnalyticEnvelope(recordedSamples, matcher) {
  const n = matcher.fftSize;
  const re = new Float32Array(n);
  const im = new Float32Array(n);

  const copyLen = Math.min(recordedSamples.length, n);
  for (let i = 0; i < copyLen; i++) {
    const v = recordedSamples[i];
    re[i] = Number.isFinite(v) ? v : 0;
  }

  fftComplex(re, im, false);

  const tRe = matcher.conjRe;
  const tIm = matcher.conjIm;
  const half = n >> 1;

  for (let i = 0; i < n; i++) {
    const ar = re[i];
    const ai = im[i];
    let pr = ar * tRe[i] - ai * tIm[i];
    let pi = ar * tIm[i] + ai * tRe[i];

    // Convert cross-correlation spectrum to analytic signal (single-sided)
    if (i > half) {
      pr = 0;
      pi = 0;
    } else if (i > 0 && i < half) {
      pr *= 2;
      pi *= 2;
    }

    re[i] = pr;
    im[i] = pi;
  }

  fftComplex(re, im, true);

  const validLen = Math.max(1, copyLen - matcher.templateLen + 1);
  const normScale = 1 / Math.max(1e-9, Math.sqrt(matcher.templateEnergy));
  const envelope = new Float32Array(validLen);
  for (let i = 0; i < validLen; i++) {
    envelope[i] = Math.hypot(re[i], im[i]) * normScale;
  }
  return envelope;
}

/**
 * Returns median of a Float64/Float32 slice (non-mutating).
 */
function computeMedian(values) {
  if (values.length === 0) return 0;
  const sorted = Float32Array.from(values);
  sorted.sort();
  const mid = sorted.length >> 1;
  return (sorted.length & 1) === 1
    ? sorted[mid]
    : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

/**
 * Parabolic sub-sample peak refinement around integer index `idx`.
 */
function refinePeakLag(env, idx) {
  if (idx <= 0 || idx >= env.length - 1) return idx;
  const y0 = env[idx - 1];
  const y1 = env[idx];
  const y2 = env[idx + 1];
  const denom = y0 - 2 * y1 + y2;
  if (Math.abs(denom) < 1e-12) return idx;
  const shift = 0.5 * (y0 - y2) / denom;
  return Math.max(0, Math.min(env.length - 1, idx + Math.max(-0.5, Math.min(0.5, shift))));
}

/**
 * Performs FFT matched-filter pulse compression on a recorded ping frame.
 * Finds Peak #1 (direct speaker-to-mic reference t0), blanks the direct path,
 * and extracts valid acoustic echo peaks converted to distance in meters.
 */
export function analyzeEchoFrame(recordedSamples, chirpTemplate, options = {}) {
  const sampleRate = options.sampleRate ?? 48000;
  const tempC = options.tempC ?? DEFAULT_SONAR_CONFIG.tempC;
  const blankMs = options.blankMs ?? DEFAULT_SONAR_CONFIG.blankMs;
  const maxRangeM = options.maxRangeM ?? DEFAULT_SONAR_CONFIG.maxRangeM;
  const thresholdFactor = options.thresholdFactor ?? DEFAULT_SONAR_CONFIG.thresholdFactor;
  const minPeakSeparationMs = options.minPeakSeparationMs ?? DEFAULT_SONAR_CONFIG.minPeakSeparationMs;
  const maxEchoes = options.maxEchoes ?? DEFAULT_SONAR_CONFIG.maxEchoes;
  const minDirectRatio = options.minDirectRatio ?? DEFAULT_SONAR_CONFIG.minDirectRatio;

  const c = speedOfSoundMs(tempC);
  const blankSamples = Math.max(1, Math.round((blankMs / 1000) * sampleRate));
  const sepSamples = Math.max(2, Math.round((minPeakSeparationMs / 1000) * sampleRate));
  const maxRangeSamples = Math.round(((2 * maxRangeM) / c) * sampleRate);

  if (!recordedSamples || !chirpTemplate || recordedSamples.length < 2 || chirpTemplate.length < 2) {
    return {
      directLag: 0,
      directPeak: 0,
      noiseLevel: 1e-9,
      threshold: 0,
      blankSamples,
      speedOfSound: c,
      echoes: [],
      envelope: new Float32Array(1),
      sampleRate,
      maxRangeM
    };
  }

  const requiredFftSize = nextPow2(Math.max(256, recordedSamples.length + chirpTemplate.length));
  const matcher = (options.matcher && options.matcher.fftSize >= requiredFftSize)
    ? options.matcher
    : buildChirpMatcher(chirpTemplate, requiredFftSize);

  const envelope = computeAnalyticEnvelope(recordedSamples, matcher);

  // Locate direct speaker-to-mic reference arrival (Peak #1)
  const directSearchLimit = (Number.isFinite(options.maxDirectLag) && options.maxDirectLag > 0)
    ? Math.min(envelope.length, Math.floor(options.maxDirectLag))
    : envelope.length;

  let directLagInt = 0;
  let directPeak = 0;
  for (let i = 0; i < directSearchLimit; i++) {
    const v = envelope[i];
    if (Number.isFinite(v) && v > directPeak) {
      directPeak = v;
      directLagInt = i;
    }
  }
  const directLag = refinePeakLag(envelope, directLagInt);

  const searchStart = Math.min(envelope.length, directLagInt + blankSamples);
  const searchEnd = Math.min(envelope.length, directLagInt + maxRangeSamples + 1);

  if (searchEnd - searchStart < 3 || !Number.isFinite(directPeak) || directPeak < 1e-8) {
    return {
      directLag,
      directPeak,
      noiseLevel: 1e-9,
      threshold: 0,
      blankSamples,
      speedOfSound: c,
      echoes: [],
      envelope,
      sampleRate,
      maxRangeM
    };
  }

  // Robust median + MAD noise floor inside the echo window
  const windowSlice = envelope.subarray(searchStart, searchEnd);
  const median = computeMedian(windowSlice);
  const deviations = new Float32Array(windowSlice.length);
  for (let i = 0; i < windowSlice.length; i++) {
    deviations[i] = Math.abs(windowSlice[i] - median);
  }
  const mad = computeMedian(deviations);
  const sigma = mad * 1.4826;
  const noiseLevel = Math.max(1e-9, median);

  // Adaptive threshold: stays above both noise floor spikes and residual chirp sidelobes
  const threshold = Math.max(
    median + thresholdFactor * Math.max(sigma, median * 0.18),
    noiseLevel * 2.8,
    directPeak * minDirectRatio
  );

  // Collect all local maxima exceeding the threshold
  const candidates = [];
  for (let i = searchStart + 1; i < searchEnd - 1; i++) {
    const val = envelope[i];
    if (val < threshold) continue;
    if (val >= envelope[i - 1] && val >= envelope[i + 1]) {
      candidates.push({ index: i, value: val });
    }
  }

  // Greedy non-maximum suppression ordered by strongest peak first
  candidates.sort((a, b) => b.value - a.value);
  const picked = [];
  for (let i = 0; i < candidates.length && picked.length < maxEchoes; i++) {
    const cand = candidates[i];
    let tooClose = false;
    for (let j = 0; j < picked.length; j++) {
      if (Math.abs(cand.index - picked[j].index) < sepSamples) {
        tooClose = true;
        break;
      }
    }
    if (!tooClose) picked.push(cand);
  }

  // Sort detected echoes from nearest to farthest
  picked.sort((a, b) => a.index - b.index);

  const echoes = picked
    .map((p) => {
      const refinedLag = refinePeakLag(envelope, p.index);
      const deltaT = (refinedLag - directLag) / sampleRate;
      const distanceM = (c * deltaT) / 2;
      const snrDb = 20 * Math.log10(Math.max(p.value, 1e-12) / noiseLevel);
      const strength = Math.max(
        0.05,
        Math.min(1, p.value / Math.max(directPeak * 0.35, noiseLevel * 12, 1e-9))
      );
      return {
        lag: refinedLag,
        distanceM,
        strength,
        snrDb
      };
    })
    .filter((e) => (
      Number.isFinite(e.distanceM) &&
      Number.isFinite(e.snrDb) &&
      Number.isFinite(e.strength) &&
      e.distanceM >= (c * (blankMs / 1000)) / 2 &&
      e.distanceM <= maxRangeM
    ));

  return {
    directLag,
    directPeak,
    noiseLevel,
    threshold,
    blankSamples,
    speedOfSound: c,
    echoes,
    envelope,
    sampleRate,
    maxRangeM
  };
}

/**
 * Converts polar range + yaw angle into 2D Cartesian coordinates (meters).
 * Convention: yawDeg = 0 faces straight ahead (+Y); positive yaw rotates right (+X).
 */
export function polarToCartesian2D(distanceM, yawDeg) {
  const rad = (yawDeg * Math.PI) / 180;
  return {
    x: distanceM * Math.sin(rad),
    y: distanceM * Math.cos(rad)
  };
}

/**
 * Converts spherical range + yaw/pitch angles into 3D right-handed Y-up coordinates (meters).
 * Convention: yaw = 0, pitch = 0 points straight ahead (+Z); +yaw = right (+X), +pitch = up (+Y).
 */
export function sphericalToCartesian3D(distanceM, yawDeg, pitchDeg = 0) {
  const yawRad = (yawDeg * Math.PI) / 180;
  const pitchRad = (pitchDeg * Math.PI) / 180;
  const horiz = distanceM * Math.cos(pitchRad);
  return {
    x: horiz * Math.sin(yawRad),
    y: distanceM * Math.sin(pitchRad),
    z: horiz * Math.cos(yawRad)
  };
}

/**
 * Ray-vs-AABB intersection distance (slab method). Returns smallest positive t or Infinity.
 */
function rayBoxIntersect(dir, minB, maxB) {
  let tMin = -Infinity;
  let tMax = Infinity;
  const axes = ['x', 'y', 'z'];

  for (let i = 0; i < 3; i++) {
    const a = axes[i];
    const d = dir[a];
    if (Math.abs(d) < 1e-8) {
      if (0 < minB[a] || 0 > maxB[a]) return Infinity;
    } else {
      let t1 = minB[a] / d;
      let t2 = maxB[a] / d;
      if (t1 > t2) {
        const tmp = t1;
        t1 = t2;
        t2 = tmp;
      }
      tMin = Math.max(tMin, t1);
      tMax = Math.min(tMax, t2);
      if (tMin > tMax) return Infinity;
    }
  }
  return tMin > 0.05 ? tMin : tMax > 0.05 ? tMax : Infinity;
}

/**
 * Ray-vs-inner-room-walls intersection distance (room contains the origin).
 */
function rayRoomWallDistance(dir, roomMin, roomMax) {
  let best = Infinity;
  if (dir.x > 1e-6) best = Math.min(best, roomMax.x / dir.x);
  else if (dir.x < -1e-6) best = Math.min(best, roomMin.x / dir.x);

  if (dir.y > 1e-6) best = Math.min(best, roomMax.y / dir.y);
  else if (dir.y < -1e-6) best = Math.min(best, roomMin.y / dir.y);

  if (dir.z > 1e-6) best = Math.min(best, roomMax.z / dir.z);
  else if (dir.z < -1e-6) best = Math.min(best, roomMin.z / dir.z);

  return Number.isFinite(best) && best > 0 ? best : 2.0;
}

/**
 * Synthesizes a realistic acoustic recording of a rectangular room + obstacle box
 * for the clearly labeled Demo / Simulator mode.
 *
 * Returns { samples, expectedDistancesM, directOffsetSamples }.
 */
export function generateSimulatedRoomEcho(
  sampleRate = 48000,
  chirpTemplate = null,
  tempC = DEFAULT_SONAR_CONFIG.tempC,
  yawDeg = 0,
  pitchDeg = 0
) {
  const chirp = chirpTemplate || generateSonarChirp(sampleRate);
  const c = speedOfSoundMs(tempC);

  const roomMin = { x: -1.65, y: -1.1, z: -1.7 };
  const roomMax = { x: 1.65, y: 1.45, z: 2.1 };
  const obstacleMin = { x: 0.25, y: -1.1, z: 0.65 };
  const obstacleMax = { x: 0.92, y: 0.35, z: 1.25 };

  const dir = sphericalToCartesian3D(1.0, yawDeg, pitchDeg);
  const wallDist = Math.min(3.0, rayRoomWallDistance(dir, roomMin, roomMax));
  const boxDist = rayBoxIntersect(dir, obstacleMin, obstacleMax);

  const reflections = [];
  if (boxDist < wallDist - 0.14 && boxDist >= 0.3 && boxDist <= 2.9) {
    // Partial beam hits obstacle box, remainder diffracts/spills to rear wall
    reflections.push({ distanceM: boxDist, reflectivity: 0.42 });
    reflections.push({ distanceM: wallDist, reflectivity: 0.32 });
  } else {
    reflections.push({ distanceM: wallDist, reflectivity: 0.46 });
    // Slight grazing bounce from nearest side wall for realistic multi-echo profile
    const sideYaw = yawDeg + (yawDeg >= 0 ? -24 : 24);
    const sideDir = sphericalToCartesian3D(1.0, sideYaw, pitchDeg);
    const sideDist = Math.min(2.9, rayRoomWallDistance(sideDir, roomMin, roomMax));
    if (Math.abs(sideDist - wallDist) > 0.25) {
      reflections.push({ distanceM: sideDist, reflectivity: 0.16 });
    }
  }

  const directOffsetSamples = Math.round(0.003 * sampleRate); // 3 ms lead-in
  const maxRoundTripS = (2 * 3.1) / c;
  const totalLen = Math.round((0.003 + maxRoundTripS) * sampleRate) + chirp.length + 128;
  const samples = new Float32Array(totalLen);

  // Subtle room background noise (Box-Muller-lite sum of uniforms)
  for (let i = 0; i < totalLen; i++) {
    const n = (Math.random() + Math.random() + Math.random() - 1.5) * 0.0065;
    samples[i] = n;
  }

  // Peak #1: Direct speaker-to-mic reference wave
  const directAmp = 0.62;
  for (let i = 0; i < chirp.length && directOffsetSamples + i < totalLen; i++) {
    samples[directOffsetSamples + i] += chirp[i] * directAmp;
  }

  // Echo reflections with realistic distance attenuation
  const expectedDistancesM = [];
  for (const ref of reflections) {
    const lag = directOffsetSamples + Math.round(((2 * ref.distanceM) / c) * sampleRate);
    if (lag + chirp.length >= totalLen) continue;
    const attenuation = ref.reflectivity / (1 + ref.distanceM * 0.72);
    const amp = directAmp * attenuation;
    // Slight phase inversion / randomness mimics acoustic boundary reflection
    const polarity = ref.reflectivity > 0.35 ? 1 : -1;
    for (let i = 0; i < chirp.length; i++) {
      samples[lag + i] += chirp[i] * amp * polarity;
    }
    expectedDistancesM.push(ref.distanceM);
  }

  return {
    samples,
    expectedDistancesM,
    directOffsetSamples
  };
}
