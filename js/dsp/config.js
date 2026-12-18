/**
 * Acoustic Band Configuration & Parallel 4x4-FSK Channel Map.
 *
 * Each 8-bit coded symbol is split into 4 parallel 2-bit sub-channels.
 * Every symbol plays 4 orthogonal sine tones simultaneously (1 tone per channel).
 * Core duration = 20 ms -> fundamental bin spacing = 50 Hz.
 * Intra-channel spacing = 150 Hz (exact 3x orthogonal multiple).
 * Inter-channel guard = 250 Hz.
 */

export const TIMING = {
  CHIRP_MS: 70,
  CHIRP_GAP_MS: 16,
  SYMBOL_MS: 26,      // 3 ms rise + 20 ms flat core + 3 ms fall
  CORE_MS: 20,
  RAMP_MS: 3,
  TAIL_SILENCE_MS: 20
};

export const SYNC_SYMBOLS = {
  A: 0x33, // Channels [3, 0, 3, 0] -> binary 00 11 00 11
  B: 0x99  // Channels [1, 2, 1, 2] -> binary 10 01 10 01
};

export const BANDS = {
  musical: {
    id: 'musical',
    label: 'Musical (1.8–4.4 kHz)',
    shortTag: '1.8–4.4 kHz',
    chirpStartHz: 1600,
    chirpEndHz: 4600,
    channels: [
      [1800, 1950, 2100, 2250],
      [2500, 2650, 2800, 2950],
      [3200, 3350, 3500, 3650],
      [3900, 4050, 4200, 4350]
    ]
  },
  silent: {
    id: 'silent',
    label: 'Near-Silent (15.0–17.5 kHz)',
    shortTag: '15.0–17.5 kHz',
    chirpStartHz: 14700,
    chirpEndHz: 17650,
    channels: [
      [15000, 15150, 15300, 15450],
      [15700, 15850, 16000, 16150],
      [16400, 16550, 16700, 16850],
      [17100, 17250, 17400, 17550]
    ]
  }
};

export function getBand(bandId) {
  return BANDS[bandId] || BANDS.musical;
}

/**
 * Maps an 8-bit symbol byte to 4 simultaneous carrier frequencies.
 */
export function symbolToFreqs(byte, bandId = 'musical') {
  const band = getBand(bandId);
  return [
    band.channels[0][(byte >> 0) & 0x03],
    band.channels[1][(byte >> 2) & 0x03],
    band.channels[2][(byte >> 4) & 0x03],
    band.channels[3][(byte >> 6) & 0x03]
  ];
}

/**
 * Estimates transmission duration and raw/protected bitrate.
 */
export function estimateTxStats(byteLength) {
  const rawFrameBytes = byteLength + 3; // len + meta + crc
  const symbolCount = rawFrameBytes * 2;
  const overheadMs = TIMING.CHIRP_MS + TIMING.CHIRP_GAP_MS + TIMING.SYMBOL_MS * 2 + TIMING.TAIL_SILENCE_MS;
  const totalMs = overheadMs + symbolCount * TIMING.SYMBOL_MS;
  const codedBps = Math.round((symbolCount * 8) / ((symbolCount * TIMING.SYMBOL_MS) / 1000));
  return {
    symbolCount,
    totalMs,
    codedBps
  };
}
