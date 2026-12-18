import { computeCrc8 } from './crc8.js';
import { encodeHamming84, decodeHamming84, decodeHamming84Soft } from './hamming.js';
import { rotateSymbolDibits, rotateLlrChannels, interleaveSymbols, deinterleaveLlrs } from './interleave.js';
import { symbolToFreqs } from '../dsp/config.js';

export const MAX_PAYLOAD_BYTES = 180;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: false });

function encodeBytesToHamming(bytes) {
  const out = new Uint8Array(bytes.length * 2);
  for (let i = 0; i < bytes.length; i++) {
    out[i * 2] = encodeHamming84((bytes[i] >> 4) & 0x0f);
    out[i * 2 + 1] = encodeHamming84(bytes[i] & 0x0f);
  }
  return out;
}

/**
 * Encodes UTF-8 chat text using:
 * - Dual-diversity channel-rotated Header (8 symbols)
 * - Time-Frequency interleaved Hamming(8,4) Payload + CRC-8
 */
export function encodePacket(text, senderId = 1, flags = 0) {
  const utf8 = textEncoder.encode(text);
  if (utf8.length === 0 || utf8.length > MAX_PAYLOAD_BYTES) {
    throw new Error(`Message must be 1..${MAX_PAYLOAD_BYTES} UTF-8 bytes (got ${utf8.length}).`);
  }

  const meta = (senderId & 0x0f) | ((flags & 0x0f) << 4);
  const rawFrame = new Uint8Array(2 + utf8.length + 1);
  rawFrame[0] = utf8.length;
  rawFrame[1] = meta;
  rawFrame.set(utf8, 2);
  rawFrame[2 + utf8.length] = computeCrc8(rawFrame.subarray(0, 2 + utf8.length));

  const headerCodeds = encodeBytesToHamming(rawFrame.subarray(0, 2)); // 4 symbols
  const bodyCodeds = encodeBytesToHamming(rawFrame.subarray(2));      // 2*(len+1) symbols
  const interleavedBody = interleaveSymbols(bodyCodeds);

  // Header Diversity: Copy 1 + Channel-Rotated Copy 2 (rotation by +2 channels)
  const symbols = new Uint8Array(8 + interleavedBody.length);
  symbols.set(headerCodeds, 0);
  for (let i = 0; i < 4; i++) {
    symbols[4 + i] = rotateSymbolDibits(headerCodeds[i], 2);
  }
  symbols.set(interleavedBody, 8);

  return {
    text,
    utf8,
    rawFrame,
    symbols,
    senderId: senderId & 0x0f,
    flags: flags & 0x0f
  };
}

/**
 * Maximal-Ratio Combining (MRC) + Soft Hamming(8,4) Header Decoder.
 * Expects 8 symbol LLR vectors (Copy 1 [0..3] + Rotated Copy 2 [4..7]).
 */
export function decodeHeaderFromLlrs(headerLlrs8) {
  const combined = Array.from({ length: 4 }, (_, k) => {
    const c1 = headerLlrs8[k];
    const c2 = rotateLlrChannels(headerLlrs8[k + 4], -2);
    const sum = new Float32Array(8);
    for (let b = 0; b < 8; b++) {
      sum[b] = c1[b] + c2[b];
    }
    return sum;
  });

  const h0 = decodeHamming84Soft(combined[0]);
  const h1 = decodeHamming84Soft(combined[1]);
  const m0 = decodeHamming84Soft(combined[2]);
  const m1 = decodeHamming84Soft(combined[3]);

  return {
    payloadLen: ((h0.nibble & 0x0f) << 4) | (h1.nibble & 0x0f),
    meta: ((m0.nibble & 0x0f) << 4) | (m1.nibble & 0x0f),
    correctedBits:
      (h0.corrected ? 1 : 0) + (h1.corrected ? 1 : 0) +
      (m0.corrected ? 1 : 0) + (m1.corrected ? 1 : 0),
    softRescued:
      (h0.softRescued ? 1 : 0) + (h1.softRescued ? 1 : 0) +
      (m0.softRescued ? 1 : 0) + (m1.softRescued ? 1 : 0),
    doubleErrors:
      (h0.doubleError ? 1 : 0) + (h1.doubleError ? 1 : 0) +
      (m0.doubleError ? 1 : 0) + (m1.doubleError ? 1 : 0)
  };
}

/**
 * De-interleaves and Chase-2 soft-decodes Payload + CRC-8 from symbol LLRs.
 */
export function decodeBodyFromLlrs(payloadLen, meta, headerStats, bodyLlrs) {
  const expectedBodySyms = (payloadLen + 1) * 2;
  if (bodyLlrs.length !== expectedBodySyms) {
    return { valid: false, reason: 'Body length mismatch' };
  }

  const deinterleaved = deinterleaveLlrs(bodyLlrs);
  const rawBody = new Uint8Array(payloadLen + 1);

  let correctedBits = headerStats.correctedBits || 0;
  let softRescued = headerStats.softRescued || 0;
  let doubleErrors = headerStats.doubleErrors || 0;

  for (let i = 0; i < rawBody.length; i++) {
    const hi = decodeHamming84Soft(deinterleaved[i * 2]);
    const lo = decodeHamming84Soft(deinterleaved[i * 2 + 1]);
    rawBody[i] = ((hi.nibble & 0x0f) << 4) | (lo.nibble & 0x0f);

    if (hi.corrected) correctedBits++;
    if (lo.corrected) correctedBits++;
    if (hi.softRescued) softRescued++;
    if (lo.softRescued) softRescued++;
    if (hi.doubleError) doubleErrors++;
    if (lo.doubleError) doubleErrors++;
  }

  const fullCheckBuf = new Uint8Array(2 + payloadLen);
  fullCheckBuf[0] = payloadLen;
  fullCheckBuf[1] = meta;
  fullCheckBuf.set(rawBody.subarray(0, payloadLen), 2);

  const expectedCrc = computeCrc8(fullCheckBuf);
  const actualCrc = rawBody[payloadLen];
  const crcValid = expectedCrc === actualCrc;

  const utf8 = rawBody.subarray(0, payloadLen);
  const text = textDecoder.decode(utf8);

  return {
    valid: crcValid,
    text,
    utf8,
    payloadLen,
    senderId: meta & 0x0f,
    flags: (meta >> 4) & 0x0f,
    correctedBits,
    softRescued,
    doubleErrors,
    crcValid,
    mrcHeaderUsed: true
  };
}

/**
 * Legacy/simple hard-symbol decoder helper kept for direct unit testing.
 */
export function decodeRawByte(symHi, symLo) {
  const hi = decodeHamming84(symHi);
  const lo = decodeHamming84(symLo);
  return {
    byte: ((hi.nibble & 0x0f) << 4) | (lo.nibble & 0x0f),
    correctedBits: (hi.corrected ? 1 : 0) + (lo.corrected ? 1 : 0),
    doubleErrors: (hi.doubleError ? 1 : 0) + (lo.doubleError ? 1 : 0)
  };
}

/**
 * Builds inspection strings for the Live Physics Pipeline panel.
 */
export function buildPipelineInspect(packet, bandId) {
  const previewBytes = Array.from(packet.utf8.slice(0, 6));
  const binaryStr = previewBytes
    .map((b) => b.toString(2).padStart(8, '0'))
    .join(' ') + (packet.utf8.length > 6 ? ' ...' : '');

  const hammingPreview = Array.from(packet.symbols.slice(8, 14))
    .map((s) => '0x' + s.toString(16).toUpperCase().padStart(2, '0'))
    .join(' ');

  const firstFreqs = symbolToFreqs(packet.symbols[8] ?? packet.symbols[0], bandId);
  const crcHex = '0x' + packet.rawFrame[packet.rawFrame.length - 1]
    .toString(16)
    .toUpperCase()
    .padStart(2, '0');

  return {
    text: `"${packet.text}" (${packet.utf8.length} bytes)`,
    binary: binaryStr,
    hamming: `MRC Header + Interleaved: ${hammingPreview} ... | CRC-8: ${crcHex}`,
    tones: `Gray-Coded Chord: ${firstFreqs.map((f) => `${f} Hz`).join(' + ')}`
  };
}
