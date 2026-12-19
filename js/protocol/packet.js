import { computeCrc8 } from './crc8.js';
import { encodeHamming84, decodeHamming84Soft } from './hamming.js';
import { rotateSymbolDibits, rotateLlrChannels, interleaveSymbols, deinterleaveLlrs } from './interleave.js';
import { symbolToFreqs, getProfile } from '../dsp/config.js';

export const MAX_PAYLOAD_BYTES = 180;

// meta byte layout: bits 0-3 = senderId (0..15), bits 4-7 = flags (0..15)
export const FLAG_REPEAT_BODY = 0x01; // bit 4 of meta: 2x MRC body repetition
export const FLAG_TYPE_MASK = 0x06;   // bits 5-6 of meta: packet type (0..3)
export const FLAG_TYPE_SHIFT = 1;
export const FLAG_ARQ_SEQ = 0x08;     // bit 7 of meta: DATA payload starts with 1-byte seqId

export const PKT_DATA = 0;
export const PKT_ACK = 1;
export const PKT_NACK = 2;
export const PKT_RSVD = 3;

export const NACK_REASON = {
  HEADER_FAIL: 1,
  CRC_FAIL: 2,
  WEAK_SIGNAL: 3
};

export const NACK_REASON_LABELS = {
  [NACK_REASON.HEADER_FAIL]: 'HEADER_FAIL',
  [NACK_REASON.CRC_FAIL]: 'CRC_FAIL',
  [NACK_REASON.WEAK_SIGNAL]: 'WEAK_SIGNAL'
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: false });

export function getPacketType(flags) {
  return ((flags & 0x0f) & FLAG_TYPE_MASK) >> FLAG_TYPE_SHIFT;
}

export function clampSnrDb(snrDb) {
  if (!Number.isFinite(snrDb)) return 0;
  return Math.max(0, Math.min(127, Math.round(snrDb)));
}

function encodeBytesToHamming(bytes) {
  const out = new Uint8Array(bytes.length * 2);
  for (let i = 0; i < bytes.length; i++) {
    out[i * 2] = encodeHamming84((bytes[i] >> 4) & 0x0f);
    out[i * 2 + 1] = encodeHamming84(bytes[i] & 0x0f);
  }
  return out;
}

function buildProtectedSymbols(payloadBytes, senderId = 1, flags = 0, options = {}) {
  if (payloadBytes.length === 0 || payloadBytes.length > MAX_PAYLOAD_BYTES) {
    throw new Error(`Payload must be 1..${MAX_PAYLOAD_BYTES} bytes (got ${payloadBytes.length}).`);
  }

  const repeatBody = Boolean(options.repeatBody);
  const fullFlags = (repeatBody ? (flags | FLAG_REPEAT_BODY) : (flags & ~FLAG_REPEAT_BODY)) & 0x0f;
  const cleanSenderId = senderId & 0x0f;
  const meta = cleanSenderId | (fullFlags << 4);

  const rawFrame = new Uint8Array(2 + payloadBytes.length + 1);
  rawFrame[0] = payloadBytes.length;
  rawFrame[1] = meta;
  rawFrame.set(payloadBytes, 2);
  rawFrame[2 + payloadBytes.length] = computeCrc8(rawFrame.subarray(0, 2 + payloadBytes.length));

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
    rawFrame,
    symbols,
    senderId: cleanSenderId,
    flags: fullFlags,
    packetType: getPacketType(fullFlags),
    repeatBody
  };
}

/**
 * Encodes UTF-8 text into protected Hamming(8,4) coded bytes:
 * - 8 Header bytes (4 Copy 1 + 4 channel-rotated Copy 2 for MRC)
 * - Interleaved Body bytes (sent 1x or 2x when `repeatBody` is enabled)
 * When `options.seqId` is provided (0..255), sets FLAG_ARQ_SEQ and prepends
 * the 1-byte sequence ID to the payload while keeping non-ARQ packets 100% compatible.
 */
export function encodePacket(text, senderId = 1, flags = 0, options = {}) {
  const utf8 = textEncoder.encode(text);
  const useSeq = options.seqId !== undefined && options.seqId !== null;
  const baseFlags = (flags & ~FLAG_TYPE_MASK) | ((PKT_DATA << FLAG_TYPE_SHIFT) & FLAG_TYPE_MASK);
  const fullFlags = useSeq ? (baseFlags | FLAG_ARQ_SEQ) : (baseFlags & ~FLAG_ARQ_SEQ);
  const maxTextBytes = useSeq ? MAX_PAYLOAD_BYTES - 1 : MAX_PAYLOAD_BYTES;

  if (utf8.length === 0 || utf8.length > maxTextBytes) {
    throw new Error(`Message must be 1..${maxTextBytes} UTF-8 bytes (got ${utf8.length}).`);
  }

  let payloadBytes;
  let seqId = null;
  if (useSeq) {
    seqId = options.seqId & 0xff;
    payloadBytes = new Uint8Array(1 + utf8.length);
    payloadBytes[0] = seqId;
    payloadBytes.set(utf8, 1);
  } else {
    payloadBytes = utf8;
  }

  const built = buildProtectedSymbols(payloadBytes, senderId, fullFlags, options);
  return {
    text,
    utf8,
    payloadBytes,
    ...built,
    hasArqSeq: useSeq,
    seqId
  };
}

/**
 * Encodes an ARQ control packet (PKT_ACK or PKT_NACK).
 * - PKT_ACK payload:  [seqId (1B), snrDbClamped (1B)]
 * - PKT_NACK payload: [seqId (1B), reasonCode (1B), avgSnrDb (1B)]
 */
export function encodeControlPacket(type, senderId = 1, payloadBytes = [], options = {}) {
  if (type !== PKT_ACK && type !== PKT_NACK) {
    throw new Error(`Unsupported control packet type: ${type}`);
  }
  const bytes = payloadBytes instanceof Uint8Array
    ? payloadBytes
    : Uint8Array.from(payloadBytes, (v) => v & 0xff);

  if (type === PKT_ACK && bytes.length !== 2) {
    throw new Error(`ACK payload must be exactly 2 bytes [seqId, snrDb] (got ${bytes.length}).`);
  }
  if (type === PKT_NACK && bytes.length !== 3) {
    throw new Error(`NACK payload must be exactly 3 bytes [seqId, reasonCode, avgSnrDb] (got ${bytes.length}).`);
  }

  const flags = (type << FLAG_TYPE_SHIFT) & FLAG_TYPE_MASK;
  const built = buildProtectedSymbols(bytes, senderId, flags, {
    repeatBody: Boolean(options.repeatBody)
  });

  const seqId = bytes[0];
  if (type === PKT_ACK) {
    return {
      text: '',
      utf8: bytes,
      payloadBytes: bytes,
      ...built,
      hasArqSeq: false,
      seqId,
      ackSnrDb: bytes[1]
    };
  }
  return {
    text: '',
    utf8: bytes,
    payloadBytes: bytes,
    ...built,
    hasArqSeq: false,
    seqId,
    reasonCode: bytes[1],
    reasonLabel: NACK_REASON_LABELS[bytes[1]] || 'UNKNOWN',
    nackSnrDb: bytes[2]
  };
}

export function encodeAckPacket(seqId, snrDb, senderId = 1, options = {}) {
  return encodeControlPacket(
    PKT_ACK,
    senderId,
    [seqId & 0xff, clampSnrDb(snrDb)],
    options
  );
}

export function encodeNackPacket(seqId, reasonCode, avgSnrDb, senderId = 1, options = {}) {
  return encodeControlPacket(
    PKT_NACK,
    senderId,
    [seqId & 0xff, reasonCode & 0xff, clampSnrDb(avgSnrDb)],
    options
  );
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
  const senderId = meta & 0x0f;
  const flags = (meta >> 4) & 0x0f;
  const packetType = getPacketType(flags);
  const hasArqSeq = packetType === PKT_DATA && Boolean(flags & FLAG_ARQ_SEQ);

  return {
    payloadLen: ((h0.nibble & 0x0f) << 4) | (h1.nibble & 0x0f),
    meta,
    senderId,
    flags,
    packetType,
    hasArqSeq,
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
 * Handles PKT_DATA (with optional FLAG_ARQ_SEQ prefix), PKT_ACK, and PKT_NACK.
 */
export function decodeBodyFromLlrs(payloadLen, meta, headerStats, bodyByteLlrs) {
  const singleLen = (payloadLen + 1) * 2;
  const isRepeat = Boolean(headerStats.repeatBody);
  const expectedLen = isRepeat ? singleLen * 2 : singleLen;

  const senderId = meta & 0x0f;
  const flags = (meta >> 4) & 0x0f;
  const packetType = getPacketType(flags);
  const hasArqSeq = packetType === PKT_DATA && Boolean(flags & FLAG_ARQ_SEQ);

  if (bodyByteLlrs.length !== expectedLen) {
    return {
      valid: false,
      reason: 'Body length mismatch',
      packetType,
      senderId,
      flags,
      hasArqSeq,
      crcValid: false
    };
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
  const payload = rawBody.subarray(0, payloadLen);

  const common = {
    payloadLen,
    senderId,
    flags,
    packetType,
    hasArqSeq,
    correctedBits,
    softRescued,
    doubleErrors,
    crcValid,
    mrcHeaderUsed: true,
    mrcPayloadUsed: isRepeat
  };

  if (packetType === PKT_ACK) {
    const validLen = payloadLen === 2;
    return {
      ...common,
      valid: crcValid && validLen,
      reason: validLen ? (crcValid ? null : 'ACK CRC mismatch') : 'Invalid ACK length',
      seqId: payloadLen >= 1 ? payload[0] : null,
      ackSnrDb: payloadLen >= 2 ? payload[1] : 0,
      utf8: payload,
      text: ''
    };
  }

  if (packetType === PKT_NACK) {
    const validLen = payloadLen === 3;
    const reasonCode = payloadLen >= 2 ? payload[1] : 0;
    return {
      ...common,
      valid: crcValid && validLen,
      reason: validLen ? (crcValid ? null : 'NACK CRC mismatch') : 'Invalid NACK length',
      seqId: payloadLen >= 1 ? payload[0] : null,
      reasonCode,
      reasonLabel: NACK_REASON_LABELS[reasonCode] || 'UNKNOWN',
      nackSnrDb: payloadLen >= 3 ? payload[2] : 0,
      utf8: payload,
      text: ''
    };
  }

  if (packetType === PKT_RSVD) {
    return {
      ...common,
      valid: false,
      reason: 'Reserved packet type',
      seqId: null,
      utf8: payload,
      text: ''
    };
  }

  // PKT_DATA (with optional FLAG_ARQ_SEQ leading seqId byte)
  if (hasArqSeq) {
    const validLen = payloadLen >= 2;
    const seqId = payloadLen >= 1 ? payload[0] : null;
    const utf8 = payloadLen >= 1 ? payload.subarray(1) : new Uint8Array(0);
    const text = textDecoder.decode(utf8);
    return {
      ...common,
      valid: crcValid && validLen,
      reason: validLen ? (crcValid ? null : 'CRC mismatch') : 'Invalid ARQ DATA length',
      seqId,
      utf8,
      text
    };
  }

  const text = textDecoder.decode(payload);
  return {
    ...common,
    valid: crcValid,
    reason: crcValid ? null : 'CRC mismatch',
    seqId: null,
    utf8: payload,
    text
  };
}

/**
 * Builds inspection strings for the Live Physics Pipeline panel.
 */
export function buildPipelineInspect(packet, profileId) {
  const profile = getProfile(profileId);
  const bytesForPreview = packet.payloadBytes || packet.utf8 || new Uint8Array(0);
  const previewBytes = Array.from(bytesForPreview.slice(0, 6));
  const binaryStr = previewBytes
    .map((b) => b.toString(2).padStart(8, '0'))
    .join(' ') + (bytesForPreview.length > 6 ? ' ...' : '');

  const hammingPreview = Array.from(packet.symbols.slice(8, 14))
    .map((s) => '0x' + s.toString(16).toUpperCase().padStart(2, '0'))
    .join(' ');

  const firstFreqs = symbolToFreqs(packet.symbols[8] ?? packet.symbols[0], profileId);
  const crcHex = '0x' + packet.rawFrame[packet.rawFrame.length - 1]
    .toString(16)
    .toUpperCase()
    .padStart(2, '0');

  let textDesc;
  if (packet.packetType === PKT_ACK) {
    textDesc = `ACK #${packet.seqId} · SNR ${packet.ackSnrDb} dB (2 bytes · ${profile.label})`;
  } else if (packet.packetType === PKT_NACK) {
    textDesc = `NACK #${packet.seqId} · ${packet.reasonLabel || 'ERR'} · SNR ${packet.nackSnrDb} dB (3 bytes · ${profile.label})`;
  } else {
    const seqTag = packet.hasArqSeq && packet.seqId !== null ? ` · seq #${packet.seqId}` : '';
    textDesc = `"${packet.text}" (${packet.utf8.length} bytes${seqTag} · ${profile.label})`;
  }

  return {
    text: textDesc,
    binary: binaryStr,
    hamming: `MRC Header${packet.repeatBody ? ' + 2x MRC Body' : ''} + Interleaved: ${hammingPreview} ... | CRC-8: ${crcHex}`,
    tones: `${profile.channelCount}-Ch Gray Chord: ${firstFreqs.map((f) => `${f} Hz`).join(' + ')}`
  };
}
