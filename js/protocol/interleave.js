/**
 * Time-Frequency Bijective Interleaver & Diversity Rotation.
 * Spreads adjacent bit errors and single-channel speaker notches across
 * multiple symbols and frequency bands so Hamming(8,4) can repair them.
 */

/**
 * Cyclically rotates the four 2-bit channel dibits inside an 8-bit symbol.
 */
export function rotateSymbolDibits(byte, shift) {
  const s = ((shift % 4) + 4) % 4;
  let out = 0;
  for (let c = 0; c < 4; c++) {
    const dibit = (byte >> (c * 2)) & 0x03;
    const targetC = (c + s) % 4;
    out |= dibit << (targetC * 2);
  }
  return out;
}

/**
 * Cyclically shifts an 8-element LLR vector (4 channels x 2 bits) by `shift` channels.
 */
export function rotateLlrChannels(llrs8, shift) {
  const s = ((shift % 4) + 4) % 4;
  const out = new Float32Array(8);
  for (let c = 0; c < 4; c++) {
    const targetC = (c + s) % 4;
    out[targetC * 2] = llrs8[c * 2];
    out[targetC * 2 + 1] = llrs8[c * 2 + 1];
  }
  return out;
}

/**
 * Forward Time-Frequency Interleaver over M symbol bytes.
 * Guaranteed 1-to-1 bijection for any M >= 1.
 */
export function interleaveSymbols(symbols) {
  const m = symbols.length;
  const stride = Math.max(3, Math.floor(m / 4));
  const temp = new Array(m);
  for (let r = 0; r < m; r++) {
    temp[r] = [0, 0, 0, 0];
  }

  // Step 1: Cyclic time-shift per channel column with wide stride
  for (let r = 0; r < m; r++) {
    for (let c = 0; c < 4; c++) {
      const srcRow = (r + c * stride) % m;
      temp[r][c] = (symbols[srcRow] >> (c * 2)) & 0x03;
    }
  }

  // Step 2: Cyclic channel rotation per symbol row
  const tx = new Uint8Array(m);
  for (let r = 0; r < m; r++) {
    let byte = 0;
    for (let c = 0; c < 4; c++) {
      const dibit = temp[r][(c + r) % 4];
      byte |= dibit << (c * 2);
    }
    tx[r] = byte;
  }
  return tx;
}

/**
 * Inverse Time-Frequency De-interleaver operating on soft LLR arrays (M x Float32Array(8)).
 */
export function deinterleaveLlrs(txLlrs) {
  const m = txLlrs.length;
  const stride = Math.max(3, Math.floor(m / 4));
  const temp = Array.from({ length: m }, () => new Float32Array(8));
  const orig = Array.from({ length: m }, () => new Float32Array(8));

  // Inverse Step 2: Undo cyclic channel rotation per row
  for (let r = 0; r < m; r++) {
    for (let c = 0; c < 4; c++) {
      const srcC = (c + r) % 4;
      temp[r][srcC * 2] = txLlrs[r][c * 2];
      temp[r][srcC * 2 + 1] = txLlrs[r][c * 2 + 1];
    }
  }

  // Inverse Step 1: Undo cyclic time-shift per channel column
  for (let r = 0; r < m; r++) {
    for (let c = 0; c < 4; c++) {
      const origRow = (r + c * stride) % m;
      orig[origRow][c * 2] = temp[r][c * 2];
      orig[origRow][c * 2 + 1] = temp[r][c * 2 + 1];
    }
  }

  return orig;
}
