/**
 * Extended Hamming(8,4) SECDED + Soft-Decision Chase-2 Decoder.
 * Hard decoding repairs 1-bit flips and detects 2-bit errors.
 * Soft Chase-2 decoding uses analog LLR margins to rescue 2-bit erasures.
 */

export function encodeHamming84(nibble) {
  const d0 = nibble & 1;
  const d1 = (nibble >> 1) & 1;
  const d2 = (nibble >> 2) & 1;
  const d3 = (nibble >> 3) & 1;

  const p1 = d0 ^ d1 ^ d3;
  const p2 = d0 ^ d2 ^ d3;
  const p4 = d1 ^ d2 ^ d3;

  const code7 =
    (p1 << 0) |
    (p2 << 1) |
    (d0 << 2) |
    (p4 << 3) |
    (d1 << 4) |
    (d2 << 5) |
    (d3 << 6);

  const p0 = p1 ^ p2 ^ d0 ^ p4 ^ d1 ^ d2 ^ d3;
  return code7 | (p0 << 7);
}

export function decodeHamming84(byte) {
  let b = byte & 0xff;

  const b0 = (b >> 0) & 1;
  const b1 = (b >> 1) & 1;
  const b2 = (b >> 2) & 1;
  const b3 = (b >> 3) & 1;
  const b4 = (b >> 4) & 1;
  const b5 = (b >> 5) & 1;
  const b6 = (b >> 6) & 1;
  const b7 = (b >> 7) & 1;

  const s1 = b0 ^ b2 ^ b4 ^ b6;
  const s2 = b1 ^ b2 ^ b5 ^ b6;
  const s4 = b3 ^ b4 ^ b5 ^ b6;
  const syndrome = (s4 << 2) | (s2 << 1) | s1;
  const overall = b0 ^ b1 ^ b2 ^ b3 ^ b4 ^ b5 ^ b6 ^ b7;

  let corrected = false;
  let doubleError = false;

  if (syndrome !== 0) {
    if (overall === 1) {
      b ^= 1 << (syndrome - 1);
      corrected = true;
    } else {
      doubleError = true;
    }
  } else if (overall === 1) {
    b ^= 1 << 7;
    corrected = true;
  }

  const nibble =
    (((b >> 2) & 1) << 0) |
    (((b >> 4) & 1) << 1) |
    (((b >> 5) & 1) << 2) |
    (((b >> 6) & 1) << 3);

  return { nibble, corrected, doubleError };
}

/**
 * Soft-Decision Chase-2 Hamming(8,4) Decoder.
 * Takes 8 bit Log-Likelihood Ratios (positive = 1, negative = 0).
 */
export function decodeHamming84Soft(llrs8) {
  let hardByte = 0;
  for (let i = 0; i < 8; i++) {
    if (llrs8[i] >= 0) hardByte |= 1 << i;
  }

  const primary = decodeHamming84(hardByte);
  if (!primary.doubleError) {
    return { ...primary, softRescued: false };
  }

  // Locate the 2 lowest-confidence bits (smallest |LLR|)
  let i1 = 0;
  let i2 = 1;
  if (Math.abs(llrs8[i2]) < Math.abs(llrs8[i1])) {
    i1 = 1;
    i2 = 0;
  }
  for (let i = 2; i < 8; i++) {
    const mag = Math.abs(llrs8[i]);
    if (mag < Math.abs(llrs8[i1])) {
      i2 = i1;
      i1 = i;
    } else if (mag < Math.abs(llrs8[i2])) {
      i2 = i;
    }
  }

  const candidates = [
    hardByte ^ (1 << i1),
    hardByte ^ (1 << i2),
    hardByte ^ (1 << i1) ^ (1 << i2)
  ];

  let bestNibble = primary.nibble;
  let bestScore = -Infinity;
  let rescued = false;

  for (const candByte of candidates) {
    const res = decodeHamming84(candByte);
    if (res.doubleError) continue;

    const validCode = encodeHamming84(res.nibble);
    let score = 0;
    for (let k = 0; k < 8; k++) {
      score += ((validCode >> k) & 1) ? llrs8[k] : -llrs8[k];
    }
    if (score > bestScore) {
      bestScore = score;
      bestNibble = res.nibble;
      rescued = true;
    }
  }

  if (rescued) {
    return {
      nibble: bestNibble,
      corrected: true,
      doubleError: false,
      softRescued: true
    };
  }

  return { ...primary, softRescued: false };
}
