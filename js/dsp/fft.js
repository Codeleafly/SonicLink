/**
 * Pure-JavaScript Radix-2 Cooley-Tukey FFT and Goertzel Energy Detector.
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

  // Normalized power independent of N^2 scaling
  const real = q1 - q2 * Math.cos(omega);
  const imag = q2 * Math.sin(omega);
  return (real * real + imag * imag) / (length * length);
}

/**
 * In-place Radix-2 FFT for real-valued frames (power-of-two size).
 * Returns magnitude spectrum array of length N/2.
 */
export function computeMagnitudeSpectrum(timeSamples, fftSize = 1024) {
  const n = fftSize;
  const re = new Float32Array(n);
  const im = new Float32Array(n);

  // Apply Hann window to minimize spectral leakage in Wave Lab display
  const copyLen = Math.min(timeSamples.length, n);
  const denom = Math.max(1, copyLen - 1);
  for (let i = 0; i < copyLen; i++) {
    const win = 0.5 * (1 - Math.cos((2 * Math.PI * i) / denom));
    re[i] = timeSamples[i] * win;
  }

  // Bit-reversal permutation
  let j = 0;
  for (let i = 1; i < n; i++) {
    let bit = n >> 1;
    while (j & bit) {
      j ^= bit;
      bit >>= 1;
    }
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
    }
  }

  // Butterfly stages
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const angle = (-2 * Math.PI) / len;
    const wStepRe = Math.cos(angle);
    const wStepIm = Math.sin(angle);

    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let k = 0; k < half; k++) {
        const idx1 = i + k;
        const idx2 = idx1 + half;
        const tRe = wRe * re[idx2] - wIm * im[idx2];
        const tIm = wRe * im[idx2] + wIm * re[idx2];
        re[idx2] = re[idx1] - tRe;
        im[idx2] = im[idx1] - tIm;
        re[idx1] += tRe;
        im[idx1] += tIm;

        const nextWRe = wRe * wStepRe - wIm * wStepIm;
        wIm = wRe * wStepIm + wIm * wStepRe;
        wRe = nextWRe;
      }
    }
  }

  const mags = new Float32Array(n >> 1);
  const scale = 2 / n;
  for (let i = 0; i < mags.length; i++) {
    mags[i] = Math.hypot(re[i], im[i]) * scale;
  }
  return mags;
}
