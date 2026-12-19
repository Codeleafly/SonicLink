/**
 * Pure-Ultrasonic / Near-Silent Profile Configuration (Gray-Coded MFSK).
 *
 * Profiles:
 * - standard  (4-Ch, 8 bits/sym,  14.6–16.5 kHz): Default fast & balanced link.
 * - longrange (2-Ch, 4 bits/sym,  14.6–15.4 kHz): Experimental +9 dB link margin (2x–3x range).
 * - turbo8    (8-Ch, 16 bits/sym, 14.2–16.7 kHz): Experimental 2x speed close-range link.
 */

export const DIBIT_TO_TONE = [0, 1, 3, 2];
export const TONE_TO_DIBIT = [0, 1, 3, 2];

export const PROFILES = {
  standard: {
    id: 'standard',
    label: 'Silent 4-Ch (Balanced)',
    shortTag: '14.6–16.5 kHz · 4-Ch',
    channelCount: 4,
    bytesPerSymbol: 1,
    chirpMs: 80,
    chirpGapMs: 40,
    rampMs: 3,
    coreMs: 25,       // 40 Hz orthogonal bins
    guardMs: 5,
    symbolMs: 36,     // 3 + 25 + 3 + 5 = 36 ms
    tailSilenceMs: 25,
    chirpStartHz: 14400,
    chirpEndHz: 16720,
    spectrumMinHz: 13800,
    spectrumMaxHz: 17300,
    defaultRepeatPayload: false,
    linearPeakCap: 0.54,
    syncA: [0x33],
    syncB: [0x99],
    channels: [
      [14600, 14720, 14840, 14960],
      [15120, 15240, 15360, 15480],
      [15640, 15760, 15880, 16000],
      [16160, 16280, 16400, 16520]
    ]
  },
  longrange: {
    id: 'longrange',
    label: 'Long-Range 2-Ch (Exp.)',
    shortTag: '14.6–15.4 kHz · 2-Ch',
    channelCount: 2,
    bytesPerSymbol: 0.5, // 4 bits (1 nibble) per physical symbol -> 2 syms per byte
    chirpMs: 120,
    chirpGapMs: 45,
    rampMs: 4,
    coreMs: 50,       // 20 Hz orthogonal bins (+3 dB integration gain)
    guardMs: 6,
    symbolMs: 64,     // 4 + 50 + 4 + 6 = 64 ms
    tailSilenceMs: 30,
    chirpStartHz: 14300,
    chirpEndHz: 15680,
    spectrumMinHz: 13800,
    spectrumMaxHz: 16400,
    defaultRepeatPayload: true, // +3 dB MRC coding gain
    linearPeakCap: 0.60,
    // 4-bit sync patterns (stored as 1 nibble in [0..15])
    syncA: [0x03],
    syncB: [0x09],
    channels: [
      [14600, 14700, 14800, 14900],
      [15080, 15180, 15280, 15380]
    ]
  },
  turbo8: {
    id: 'turbo8',
    label: 'Turbo 8-Ch (Exp.)',
    shortTag: '14.2–16.7 kHz · 8-Ch',
    channelCount: 8,
    bytesPerSymbol: 2, // 16 bits (2 bytes) per physical symbol
    chirpMs: 80,
    chirpGapMs: 40,
    rampMs: 3,
    coreMs: 25,       // 40 Hz bins, 80 Hz spacing (2x orthogonal)
    guardMs: 5,
    symbolMs: 36,
    tailSilenceMs: 25,
    chirpStartHz: 14000,
    chirpEndHz: 16880,
    spectrumMinHz: 13600,
    spectrumMaxHz: 17300,
    defaultRepeatPayload: false,
    linearPeakCap: 0.54,
    syncA: [0x33, 0xCC],
    syncB: [0x99, 0x66],
    channels: [
      [14200, 14280, 14360, 14440],
      [14520, 14600, 14680, 14760],
      [14840, 14920, 15000, 15080],
      [15160, 15240, 15320, 15400],
      [15480, 15560, 15640, 15720],
      [15800, 15880, 15960, 16040],
      [16120, 16200, 16280, 16360],
      [16440, 16520, 16600, 16680]
    ]
  }
};

export function getProfile(profileId) {
  return PROFILES[profileId] || PROFILES.standard;
}

/**
 * Packs an array of 8-bit Hamming coded bytes into physical symbol channel-tone vectors.
 * Each physical symbol is an array of length `channelCount` containing dibits (0..3).
 */
export function bytesToPhysicalSymbols(bytes, profileId = 'standard') {
  const profile = getProfile(profileId);
  const phys = [];

  if (profile.channelCount === 2) {
    // 2 channels = 4 bits (1 nibble) per symbol -> 2 symbols per byte
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      phys.push([b & 0x03, (b >> 2) & 0x03]);
      phys.push([(b >> 4) & 0x03, (b >> 6) & 0x03]);
    }
  } else if (profile.channelCount === 8) {
    // 8 channels = 16 bits (2 bytes) per symbol
    for (let i = 0; i < bytes.length; i += 2) {
      const b0 = bytes[i];
      const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
      phys.push([
        b0 & 0x03, (b0 >> 2) & 0x03, (b0 >> 4) & 0x03, (b0 >> 6) & 0x03,
        b1 & 0x03, (b1 >> 2) & 0x03, (b1 >> 4) & 0x03, (b1 >> 6) & 0x03
      ]);
    }
  } else {
    // 4 channels = 8 bits (1 byte) per symbol
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      phys.push([b & 0x03, (b >> 2) & 0x03, (b >> 4) & 0x03, (b >> 6) & 0x03]);
    }
  }

  return phys;
}

/**
 * Converts a dibit array (one physical symbol) into Gray-coded carrier frequencies.
 */
export function dibitsToFreqs(dibits, profileId = 'standard') {
  const profile = getProfile(profileId);
  const freqs = new Array(profile.channelCount);
  for (let c = 0; c < profile.channelCount; c++) {
    freqs[c] = profile.channels[c][DIBIT_TO_TONE[dibits[c] & 0x03]];
  }
  return freqs;
}

/**
 * Helper for Wave Lab Pipeline preview (first byte's frequencies).
 */
export function symbolToFreqs(byte, profileId = 'standard') {
  const profile = getProfile(profileId);
  if (profile.channelCount === 2) {
    return dibitsToFreqs([byte & 0x03, (byte >> 2) & 0x03], profileId);
  }
  if (profile.channelCount === 8) {
    return dibitsToFreqs([
      byte & 0x03, (byte >> 2) & 0x03, (byte >> 4) & 0x03, (byte >> 6) & 0x03,
      0, 0, 0, 0
    ], profileId);
  }
  return dibitsToFreqs([
    byte & 0x03, (byte >> 2) & 0x03, (byte >> 4) & 0x03, (byte >> 6) & 0x03
  ], profileId);
}

/**
 * Returns expected physical symbol dibit arrays for SyncA and SyncB.
 */
export function getSyncDibits(profileId = 'standard') {
  const profile = getProfile(profileId);
  if (profile.channelCount === 2) {
    return {
      A: [profile.syncA[0] & 0x03, (profile.syncA[0] >> 2) & 0x03],
      B: [profile.syncB[0] & 0x03, (profile.syncB[0] >> 2) & 0x03]
    };
  }
  if (profile.channelCount === 8) {
    const [a0, a1] = profile.syncA;
    const [b0, b1] = profile.syncB;
    return {
      A: [
        a0 & 0x03, (a0 >> 2) & 0x03, (a0 >> 4) & 0x03, (a0 >> 6) & 0x03,
        a1 & 0x03, (a1 >> 2) & 0x03, (a1 >> 4) & 0x03, (a1 >> 6) & 0x03
      ],
      B: [
        b0 & 0x03, (b0 >> 2) & 0x03, (b0 >> 4) & 0x03, (b0 >> 6) & 0x03,
        b1 & 0x03, (b1 >> 2) & 0x03, (b1 >> 4) & 0x03, (b1 >> 6) & 0x03
      ]
    };
  }
  const a0 = profile.syncA[0];
  const b0 = profile.syncB[0];
  return {
    A: [a0 & 0x03, (a0 >> 2) & 0x03, (a0 >> 4) & 0x03, (a0 >> 6) & 0x03],
    B: [b0 & 0x03, (b0 >> 2) & 0x03, (b0 >> 4) & 0x03, (b0 >> 6) & 0x03]
  };
}

/**
 * Computes physical symbol count needed for `byteCount` coded bytes.
 */
export function byteCountToPhysicalCount(byteCount, profileId = 'standard') {
  const profile = getProfile(profileId);
  if (profile.channelCount === 2) return byteCount * 2;
  if (profile.channelCount === 8) return Math.ceil(byteCount / 2);
  return byteCount;
}

/**
 * Estimates transmission duration and coded bitrate for a message.
 */
export function estimateTxStats(byteLength, profileId = 'standard', repeatPayload = null) {
  const profile = getProfile(profileId);
  const useRepeat = repeatPayload ?? profile.defaultRepeatPayload;
  const headerBytes = 8;
  const bodyBytes = (byteLength + 1) * 2 * (useRepeat ? 2 : 1);
  const totalCodedBytes = headerBytes + bodyBytes;
  const symbolCount = byteCountToPhysicalCount(totalCodedBytes, profileId);
  const overheadMs = profile.chirpMs + profile.chirpGapMs + profile.symbolMs * 2 + profile.tailSilenceMs;
  const totalMs = overheadMs + symbolCount * profile.symbolMs;
  const codedBps = Math.round((totalCodedBytes * 8) / (Math.max(1, symbolCount * profile.symbolMs) / 1000));
  return {
    symbolCount,
    totalMs,
    codedBps,
    repeatPayload: useRepeat
  };
}
