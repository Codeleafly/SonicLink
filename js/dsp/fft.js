/**
 * Pure-JavaScript Radix-2 Cooley-Tukey FFT, IFFT, Goertzel Detector,
 * and FFT-based Sonar Chirp Matched-Filter Cross-Correlation.
 * Zero external libraries.
 */

export function computeGoertzelPower(samples, startIdx, length, targetHz, sampleRate) {
  const omega = (2 * Math.PI * targetHz) / sampleRate;
  const coeff = 2 * Math.cos(omega);
  let q0 = 0;
  let q1 = 0;
  let q2 = 0;

  const end = startIdx + length;
  for (let i = startIdx; i < end; i++) {
    q0 = coeff * q1 - q2 + samples[i];
    q2 = q1;
    q1 = q0;
  }

  const real = q1 - q2 * Math.cos(omega);
  const imag = q2 * Math.sin(omega);
  return (real * real + imag * imag) / (length * length);
}

/**
 * In-place Complex Radix-2 Cooley-Tukey FFT / IFFT.
 */
export function fftComplex(re, im, inverse = false) {
  const n = re.length;
  let j = 0;
  for (let i = 1; i < n; i++) {
    let bit = n >> 1;
    while (j & bit) {
      j ^= bit;
      bit >>= 1;
    }
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }

  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const angle = (sign * 2 * Math.PI) / len;
    const wStepRe = Math.cos(angle);
    const wStepIm = Math.sin(angle);

    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let k = 0; k < half; k++) {
        const i1 = i + k;
        const i2 = i1 + half;
        const tRe = wRe * re[i2] - wIm * im[i2];
        const tIm = wRe * im[i2] + wIm * re[i2];
        re[i2] = re[i1] - tRe;
        im[i2] = im[i1] - tIm;
        re[i1] += tRe;
        im[i1] += tIm;

        const nextWRe = wRe * wStepRe - wIm * wStepIm;
        wIm = wRe * wStepIm + wIm * wStepRe;
        wRe = nextWRe;
      }
    }
  }

  if (inverse) {
    const invN = 1 / n;
    for (let i = 0; i < n; i++) {
      re[i] *= invN;
      im[i] *= invN;
    }
  }
}

/**
 * Returns magnitude spectrum array of length fftSize/2 for Wave Lab display.
 */
export function computeMagnitudeSpectrum(timeSamples, fftSize = 1024) {
  const n = fftSize;
  const re = new Float32Array(n);
  const im = new Float32Array(n);

  const copyLen = Math.min(timeSamples.length, n);
  const denom = Math.max(1, copyLen - 1);
  for (let i = 0; i < copyLen; i++) {
    const win = 0.5 * (1 - Math.cos((2 * Math.PI * i) / denom));
    re[i] = timeSamples[i] * win;
  }

  fftComplex(re, im, false);

  const mags = new Float32Array(n >> 1);
  const scale = 2 / n;
  for (let i = 0; i < mags.length; i++) {
    mags[i] = Math.hypot(re[i], im[i]) * scale;
  }
  return mags;
}

/**
 * Precomputes conjugated FFT template for Sonar Chirp Matched Filtering.
 */
export function buildChirpMatcher(templateSamples, fftSize = 8192) {
  const re = new Float32Array(fftSize);
  const im = new Float32Array(fftSize);
  let energy = 0;
  for (let i = 0; i < templateSamples.length; i++) {
    re[i] = templateSamples[i];
    energy += templateSamples[i] * templateSamples[i];
  }
  fftComplex(re, im, false);
  for (let i = 0; i < fftSize; i++) {
    im[i] = -im[i]; // Conjugate for cross-correlation
  }
  return {
    fftSize,
    templateLen: templateSamples.length,
    templateEnergy: Math.max(1e-9, energy),
    conjRe: re,
    conjIm: im
  };
}

/**
 * Runs FFT cross-correlation on a block of length <= fftSize.
 * Returns { bestLag, peakNorm, peakRaw } where `bestLag` is the chirp start index in `block`.
 */
export function matchChirpInBlock(block, startIdx, blockLen, matcher) {
  const n = matcher.fftSize;
  const re = new Float32Array(n);
  const im = new Float32Array(n);

  const end = Math.min(block.length, startIdx + blockLen);
  const actualLen = end - startIdx;
  for (let i = 0; i < actualLen; i++) {
    re[i] = block[startIdx + i];
  }

  fftComplex(re, im, false);

  const tRe = matcher.conjRe;
  const tIm = matcher.conjIm;
  for (let i = 0; i < n; i++) {
    const ar = re[i];
    const ai = im[i];
    re[i] = ar * tRe[i] - ai * tIm[i];
    im[i] = ar * tIm[i] + ai * tRe[i];
  }

  fftComplex(re, im, true);

  // Valid full-overlap lag range inside this block
  const maxLag = Math.max(0, actualLen - matcher.templateLen);
  let bestLag = 0;
  let bestAbs = 0;
  let meanAbs = 0;

  // Build prefix energy for exact local window normalization (scale-invariant!)
  const prefixE = new Float64Array(actualLen + 1);
  for (let i = 0; i < actualLen; i++) {
    const v = block[startIdx + i];
    prefixE[i + 1] = prefixE[i] + v * v;
  }

  let bestNorm = 0;
  for (let lag = 0; lag <= maxLag; lag++) {
    const absVal = Math.abs(re[lag]);
    meanAbs += absVal;
    const localE = prefixE[lag + matcher.templateLen] - prefixE[lag];
    const denom = Math.sqrt(Math.max(1e-10, localE) * matcher.templateEnergy);
    const norm = absVal / denom;
    if (norm > bestNorm) {
      bestNorm = norm;
      bestAbs = absVal;
      bestLag = lag;
    }
  }

  const avgAbs = meanAbs / Math.max(1, maxLag + 1);
  const peakToMean = bestAbs / Math.max(1e-10, avgAbs);

  return {
    bestLag,
    peakNorm: bestNorm,
    peakToMean
  };
}

/**
 * Runs multiple FFT Chirp Matched Filters over the SAME audio block using only
 * ONE forward FFT and ONE prefix-energy pass (used by Smart Auto-Detect RX).
 */
export function matchChirpsMulti(block, startIdx, blockLen, matchers) {
  if (!matchers || matchers.length === 0) return [];
  const n = matchers[0].fftSize;
  const re = new Float32Array(n);
  const im = new Float32Array(n);

  const end = Math.min(block.length, startIdx + blockLen);
  const actualLen = end - startIdx;
  for (let i = 0; i < actualLen; i++) {
    re[i] = block[startIdx + i];
  }

  // Single shared forward FFT
  fftComplex(re, im, false);

  // Single shared prefix energy array
  const prefixE = new Float64Array(actualLen + 1);
  for (let i = 0; i < actualLen; i++) {
    const v = block[startIdx + i];
    prefixE[i + 1] = prefixE[i] + v * v;
  }

  const out = [];
  const prodRe = new Float32Array(n);
  const prodIm = new Float32Array(n);

  for (let mIdx = 0; mIdx < matchers.length; mIdx++) {
    const m = matchers[mIdx];
    const tRe = m.conjRe;
    const tIm = m.conjIm;
    for (let i = 0; i < n; i++) {
      const ar = re[i];
      const ai = im[i];
      prodRe[i] = ar * tRe[i] - ai * tIm[i];
      prodIm[i] = ar * tIm[i] + ai * tRe[i];
    }

    fftComplex(prodRe, prodIm, true);

    const maxLag = Math.max(0, actualLen - m.templateLen);
    let bestLag = 0;
    let bestAbs = 0;
    let bestNorm = 0;
    let meanAbs = 0;

    for (let lag = 0; lag <= maxLag; lag++) {
      const absVal = Math.abs(prodRe[lag]);
      meanAbs += absVal;
      const localE = prefixE[lag + m.templateLen] - prefixE[lag];
      const denom = Math.sqrt(Math.max(1e-10, localE) * m.templateEnergy);
      const norm = absVal / denom;
      if (norm > bestNorm) {
        bestNorm = norm;
        bestAbs = absVal;
        bestLag = lag;
      }
    }

    const avgAbs = meanAbs / Math.max(1, maxLag + 1);
    out.push({
      id: m.id,
      bestLag,
      peakNorm: bestNorm,
      peakToMean: bestAbs / Math.max(1e-10, avgAbs),
      templateLen: m.templateLen
    });
  }

  return out;
}
