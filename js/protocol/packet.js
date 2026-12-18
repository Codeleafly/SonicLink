import { computeCrc8 } from './crc8.js';
import { encodeHamming84, decodeHamming84 } from './hamming.js';
import { symbolToFreqs } from '../dsp/config.js';

export const MAX_PAYLOAD_BYTES = 180;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: false });

/**
 * Encodes a UTF-8 chat string into Hamming(8,4) protected symbol bytes.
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

  // Each raw byte splits into 2 Hamming(8,4) coded bytes (high nibble, low nibble)
  const symbols = new Uint8Array(rawFrame.length * 2);
  for (let i = 0; i < rawFrame.length; i++) {
    symbols[i * 2] = encodeHamming84((rawFrame[i] >> 4) & 0x0f);
    symbols[i * 2 + 1] = encodeHamming84(rawFrame[i] & 0x0f);
  }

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
 * Decodes a single raw byte from two Hamming(8,4)-coded symbol bytes.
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
 * Decodes full received symbol array into text + error-correction telemetry.
 */
export function decodePacketSymbols(symbols) {
  if (symbols.length < 8 || symbols.length % 2 !== 0) {
    return { valid: false, reason: 'Invalid symbol count' };
  }

  const rawLen = symbols.length / 2;
  const raw = new Uint8Array(rawLen);
  let correctedBits = 0;
  let doubleErrors = 0;

  for (let i = 0; i < rawLen; i++) {
    const res = decodeRawByte(symbols[i * 2], symbols[i * 2 + 1]);
    raw[i] = res.byte;
    correctedBits += res.correctedBits;
    doubleErrors += res.doubleErrors;
  }

  const payloadLen = raw[0];
  const meta = raw[1];
  if (payloadLen === 0 || payloadLen + 3 !== rawLen) {
    return { valid: false, reason: 'Length mismatch', correctedBits, doubleErrors };
  }

  const expectedCrc = computeCrc8(raw.subarray(0, 2 + payloadLen));
  const actualCrc = raw[2 + payloadLen];
  const crcValid = expectedCrc === actualCrc;

  const utf8 = raw.subarray(2, 2 + payloadLen);
  const text = textDecoder.decode(utf8);

  return {
    valid: crcValid,
    text,
    utf8,
    rawFrame: raw,
    payloadLen,
    senderId: meta & 0x0f,
    flags: (meta >> 4) & 0x0f,
    correctedBits,
    doubleErrors,
    crcValid
  };
}

/**
 * Builds human-readable inspection data for the Live Physics Pipeline panel.
 */
export function buildPipelineInspect(packet, bandId) {
  const previewBytes = Array.from(packet.utf8.slice(0, 6));
  const binaryStr = previewBytes
    .map((b) => b.toString(2).padStart(8, '0'))
    .join(' ') + (packet.utf8.length > 6 ? ' ...' : '');

  const hammingPreview = Array.from(packet.symbols.slice(0, 6))
    .map((s) => '0x' + s.toString(16).toUpperCase().padStart(2, '0'))
    .join(' ');

  const firstFreqs = symbolToFreqs(packet.symbols[4] ?? packet.symbols[0], bandId);
  const crcHex = '0x' + packet.rawFrame[packet.rawFrame.length - 1]
    .toString(16)
    .toUpperCase()
    .padStart(2, '0');

  return {
    text: `"${packet.text}" (${packet.utf8.length} bytes)`,
    binary: binaryStr,
    hamming: `${hammingPreview} ... | CRC-8: ${crcHex} (${packet.symbols.length} symbols)`,
    tones: `Symbol #1 chord: ${firstFreqs.map((f) => `${f} Hz`).join(' + ')}`
  };
}
