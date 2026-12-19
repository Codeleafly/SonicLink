import { computeCrc8 } from './crc8.js';
import { encodeHamming84, decodeHamming84, decodeHamming84Soft } from './hamming.js';
import { rotateSymbolDibits, rotateLlrChannels, interleaveSymbols, deinterleaveLlrs } from './interleave.js';
import { symbolToFreqs, getProfile } from '../dsp/config.js';

export const MAX_PAYLOAD_BYTES = 180;
export const FLAG_REPEAT_BODY = 0x01;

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
 * Encodes UTF-8 text into protected Hamming(8,4) coded bytes:
 * - 8 Header bytes (4 Copy 1 + 4 channel-rotated Copy 2 for MRC)
 * - Interleaved Body bytes (sent 1x or 2x when `repeatBody` is enabled)
 */
export function encodePacket(text, senderId = 1, flags = 0, options = {}) {
  const utf8 = textEncoder.encode(text);
  if (utf8.length === 0 || utf8.length > MAX_PAYLOAD_BYTES) {
    throw new Error(`Message must be 1..${MAX_PAYLOAD_BYTES} UTF-8 bytes (got ${utf8.length}).`);
  }

  const repeatBody = Boolean(options.repeatBody);
  const fullFlags = repeatBody ? (flags | FLAG_REPEAT_BODY) : (flags & ~FLAG_REPEAT_BODY);
  const meta = (senderId & 0x0f) | ((fullFlags & 0x0f) << 4);

  const rawFrame = new Uint8Array(2 + utf8.length + 1);
  rawFrame[0] = utf8.length;
  rawFrame[1] = meta;
  rawFrame.set(utf8, 2);
  rawFrame[2 + utf8.length] = computeCrc8(rawFrame.subarray(0, 2 + utf8.length));

  const headerCodeds = encodeBytesToHamming(rawFrame.subarray(0, 2)); // 4 bytes
  const bodyCodeds = encodeBytesToHamming(rawFrame.subarray(2));      // 2*(len+1) bytes
  const interleavedBody = interleaveSymbols(bodyCodeds);

  const headerSection = new Uint8Array(8);
  headerSection.set(headerCodeds, 0);
  for (let i = 0; i < 4; i++) {
    headerSection[4 + i] = rotateSymbolDibits(headerCodeds[i], 2);
  }

  let symbols;
  if (repeatBody) {
    symbols = new Uint8Array(8 + interleavedBody.length * 2);
    symbols.set(headerSection, 0);
    symbols.set(interleavedBody, 8);
    // Copy 2 shifted by +2 channels for extra frequency diversity during MRC
    for (let i = 0; i < interleavedBody.length; i++) {
      symbols[8 + interleavedBody.length + i] = rotateSymbolDibits(interleavedBody[i], 2);
    }
  } else {
    symbols = new Uint8Array(8 + interleavedBody.length);
    symbols.set(headerSection, 0);
    symbols.set(interleavedBody, 8);
  }

  return {
    text,
    utf8,
    rawFrame,
    symbols,
    senderId: senderId & 0x0f,
    flags: fullFlags & 0x0f,
    repeatBody
  };
}

/**
 * Maximal-Ratio Combining (MRC) + Soft Hamming(8,4) Header Decoder.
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
  const meta = ((m0.nibble & 0x0f) << 4) | (m1.nibble & 0x0f);
  const flags = (meta >> 4) & 0x0f;

  return {
    payloadLen: ((h0.nibble & 0x0f) << 4) | (h1.nibble & 0x0f),
    meta,
    flags,
    repeatBody: Boolean(flags & FLAG_REPEAT_BODY),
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
 * Combines 2x MRC body copy (when enabled), de-interleaves, and Chase-2 soft-decodes.
 */
export function decodeBodyFromLlrs(payloadLen, meta, headerStats, bodyByteLlrs) {
  const singleLen = (payloadLen + 1) * 2;
  const isRepeat = Boolean(headerStats.repeatBody);
  const expectedLen = isRepeat ? singleLen * 2 : singleLen;

  if (bodyByteLlrs.length !== expectedLen) {
    return { valid: false, reason: 'Body length mismatch' };
  }

  let combinedLlrs;
  if (isRepeat) {
    combinedLlrs = Array.from({ length: singleLen }, (_, i) => {
      const c1 = bodyByteLlrs[i];
      const c2 = rotateLlrChannels(bodyByteLlrs[singleLen + i], -2);
      const sum = new Float32Array(8);
      for (let b = 0; b < 8; b++) sum[b] = c1[b] + c2[b];
      return sum;
    });
  } else {
    combinedLlrs = bodyByteLlrs;
  }

  const deinterleaved = deinterleaveLlrs(combinedLlrs);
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
    mrcHeaderUsed: true,
    mrcPayloadUsed: isRepeat
  };
}

/**
 * Builds inspection strings for the Live Physics Pipeline panel.
 */
export function buildPipelineInspect(packet, profileId) {
  const profile = getProfile(profileId);
  const previewBytes = Array.from(packet.utf8.slice(0, 6));
  const binaryStr = previewBytes
    .map((b) => b.toString(2).padStart(8, '0'))
    .join(' ') + (packet.utf8.length > 6 ? ' ...' : '');

  const hammingPreview = Array.from(packet.symbols.slice(8, 14))
    .map((s) => '0x' + s.toString(16).toUpperCase().padStart(2, '0'))
    .join(' ');

  const firstFreqs = symbolToFreqs(packet.symbols[8] ?? packet.symbols[0], profileId);
  const crcHex = '0x' + packet.rawFrame[packet.rawFrame.length - 1]
    .toString(16)
    .toUpperCase()
    .padStart(2, '0');

  return {
    text: `"${packet.text}" (${packet.utf8.length} bytes · ${profile.label})`,
    binary: binaryStr,
    hamming: `MRC Header${packet.repeatBody ? ' + 2x MRC Body' : ''} + Interleaved: ${hammingPreview} ... | CRC-8: ${crcHex}`,
    tones: `${profile.channelCount}-Ch Gray Chord: ${firstFreqs.map((f) => `${f} Hz`).join(' + ')}`
  };
}
