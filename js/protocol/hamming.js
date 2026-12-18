/**
 * Extended Hamming(8,4) SECDED (Single Error Correction, Double Error Detection).
 * Encodes a 4-bit nibble into an 8-bit codeword and repairs any 1-bit flip.
 */

export function encodeHamming84(nibble) {
  const d0 = nibble & 1;
  const d1 = (nibble >> 1) & 1;
  const d2 = (nibble >> 2) & 1;
  const d3 = (nibble >> 3) & 1;

  const p1 = d0 ^ d1 ^ d3;
  const p2 = d0 ^ d2 ^ d3;
  const p4 = d1 ^ d2 ^ d3;

  // Positions 1..7 mapped to bits 0..6
  const code7 =
    (p1 << 0) |
    (p2 << 1) |
    (d0 << 2) |
    (p4 << 3) |
    (d1 << 4) |
    (d2 << 5) |
    (d3 << 6);

  // Overall even parity in bit 7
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
      // Single-bit error in positions 1..7 -> repair it
      b ^= 1 << (syndrome - 1);
      corrected = true;
    } else {
      // Two-bit error detected (uncorrectable)
      doubleError = true;
    }
  } else if (overall === 1) {
    // Error in overall parity bit 7 only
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
