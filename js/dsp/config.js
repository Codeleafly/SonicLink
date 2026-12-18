/**
 * Acoustic Band Configuration & Parallel 4x4-FSK Channel Map.
 *
 * Tuned for real-world phone speakers, microphones, and room reverberation:
 * - Core duration = 25 ms -> fundamental bin spacing = 40 Hz.
 * - Intra-channel spacing = 160 Hz (exact 4x orthogonal multiple).
 * - Inter-channel guard = 240 Hz.
 * - Symbol guard interval = 5 ms silence after fade-out to absorb room echo.
 */

export const TIMING = {
  CHIRP_MS: 70,
  CHIRP_GAP_MS: 45,   // Long enough for chirp room echo to decay before SyncA
  RAMP_MS: 3,         // 3 ms rise + 3 ms fall
  CORE_MS: 25,        // 25 ms flat analysis window (40 Hz orthogonal bins)
  GUARD_MS: 5,        // 5 ms inter-symbol echo guard
  SYMBOL_MS: 36,      // 3 + 25 + 3 + 5 = 36 ms total symbol period
  TAIL_SILENCE_MS: 25
};

export const SYNC_SYMBOLS = {
  A: 0x33, // Channels [3, 0, 3, 0]
  B: 0x99  // Channels [1, 2, 1, 2]
};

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
 * Estimates transmission duration and coded bitrate.
 */
export function estimateTxStats(byteLength) {
  const rawFrameBytes = byteLength + 3; // len + meta + crc
  const symbolCount = rawFrameBytes * 2;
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
