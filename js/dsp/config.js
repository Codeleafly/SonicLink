/**
 * Acoustic Band Configuration, Gray-Coded 4x4-FSK Map & Schroeder Phase Synthesis.
 *
 * Research enhancements in v0.0.1:
 * - Gray-coded dibit->tone mapping: adjacent frequency errors cause at most 1 bit flip.
 * - Schroeder low-PAPR phases: maximizes RMS acoustic power on weak phone speakers.
 * - Dual-diversity rotated Header + Time-Frequency Bit Interleaving.
 */

export const TIMING = {
  CHIRP_MS: 70,
  CHIRP_GAP_MS: 45,   // Lets chirp room echo decay before SyncA
  RAMP_MS: 3,         // 3 ms rise + 3 ms fall
  CORE_MS: 25,        // 25 ms flat analysis window (40 Hz orthogonal bins)
  GUARD_MS: 5,        // 5 ms inter-symbol echo guard
  SYMBOL_MS: 36,      // 36 ms total symbol period
  TAIL_SILENCE_MS: 25
};

export const SYNC_SYMBOLS = {
  A: 0x33,
  B: 0x99
};

// Gray code mapping between 2-bit dibit (0..3) and ordered tone index (0..3)
// 00 -> tone 0, 01 -> tone 1, 11 -> tone 2, 10 -> tone 3
export const DIBIT_TO_TONE = [0, 1, 3, 2];
export const TONE_TO_DIBIT = [0, 1, 3, 2];

export const BANDS = {
  musical: {
    id: 'musical',
    label: 'Musical (1.8–4.5 kHz)',
    shortTag: '1.8–4.5 kHz',
    chirpStartHz: 1640,
    chirpEndHz: 4680,
    channels: [
      [1840, 2000, 2160, 2320],
      [2560, 2720, 2880, 3040],
      [3280, 3440, 3600, 3760],
      [4000, 4160, 4320, 4480]
    ]
  },
  silent: {
    id: 'silent',
    label: 'Near-Silent (14.8–17.4 kHz)',
    shortTag: '14.8–17.4 kHz',
    chirpStartHz: 14560,
    chirpEndHz: 17640,
    channels: [
      [14800, 14960, 15120, 15280],
      [15520, 15680, 15840, 16000],
      [16240, 16400, 16560, 16720],
      [16960, 17120, 17280, 17440]
    ]
  }
};

export function getBand(bandId) {
  return BANDS[bandId] || BANDS.musical;
}

/**
 * Maps an 8-bit symbol byte to 4 Gray-coded carrier frequencies.
 */
export function symbolToFreqs(byte, bandId = 'musical') {
  const band = getBand(bandId);
  return [
    band.channels[0][DIBIT_TO_TONE[(byte >> 0) & 0x03]],
    band.channels[1][DIBIT_TO_TONE[(byte >> 2) & 0x03]],
    band.channels[2][DIBIT_TO_TONE[(byte >> 4) & 0x03]],
    band.channels[3][DIBIT_TO_TONE[(byte >> 6) & 0x03]]
  ];
}

/**
 * Estimates transmission duration and coded bitrate (accounting for 4-symbol MRC header copy).
 */
export function estimateTxStats(byteLength) {
  const headerSymbols = 8; // 4 symbols x 2 diversity copies
  const payloadAndCrcSymbols = (byteLength + 1) * 2;
  const symbolCount = headerSymbols + payloadAndCrcSymbols;
  const overheadMs =
    TIMING.CHIRP_MS +
    TIMING.CHIRP_GAP_MS +
    TIMING.SYMBOL_MS * 2 +
    TIMING.TAIL_SILENCE_MS;
  const totalMs = overheadMs + symbolCount * TIMING.SYMBOL_MS;
  const codedBps = Math.round((symbolCount * 8) / ((symbolCount * TIMING.SYMBOL_MS) / 1000));
  return {
    symbolCount,
    totalMs,
    codedBps
  };
}
