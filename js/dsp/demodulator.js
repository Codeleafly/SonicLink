import { TIMING, SYNC_SYMBOLS, getBand } from './config.js';
import { computeGoertzelPower } from './fft.js';
import { decodeRawByte, decodePacketSymbols, MAX_PAYLOAD_BYTES } from '../protocol/packet.js';

/**
 * Stateful Streaming Acoustic Demodulator.
 * Features adaptive room noise-floor tracking, Goertzel multi-tone detection,
 * fine-grained SyncA/SyncB peak alignment, and Hamming(8,4) + CRC-8 decoding.
 */
export class AcousticDemodulator {
  constructor(options = {}) {
    this.sampleRate = options.sampleRate || 48000;
    this.bandId = options.bandId || 'musical';
    this.onPacket = options.onPacket || (() => {});
    this.onSync = options.onSync || (() => {});
    this.onProgress = options.onProgress || (() => {});
    this.onError = options.onError || (() => {});

    this._configureTiming();
    this.reset();
  }

  setSampleRate(sampleRate) {
    if (sampleRate && sampleRate !== this.sampleRate) {
      this.sampleRate = sampleRate;
      this._configureTiming();
      this.reset();
    }
  }

  setBand(bandId) {
    if (bandId !== this.bandId) {
      this.bandId = bandId;
      this.reset();
    }
  }

  _configureTiming() {
    this.symSamples = Math.round((TIMING.SYMBOL_MS / 1000) * this.sampleRate);
    this.coreSamples = Math.round((TIMING.CORE_MS / 1000) * this.sampleRate);
    this.hopSamples = Math.max(64, Math.round(0.004 * this.sampleRate)); // ~4 ms hop
    this.fineStep = Math.max(16, Math.round(0.0015 * this.sampleRate)); // ~1.5 ms alignment
  }

  reset() {
    this.buffer = new Float32Array(0);
    this.state = 'IDLE'; // IDLE | HEADER | PAYLOAD
    this.scanCursor = 0;
    this.nextSymStart = 0;
    this.decodedSymbols = [];
    this.expectedTotalSymbols = 0;
    this.noiseFloor = 1e-7;
    this.snrSamples = [];
    this.syncTimestamp = 0;
  }

  resetNoiseFloor() {
    this.noiseFloor = 1e-7;
  }

  pushSamples(chunk) {
    if (!chunk || chunk.length === 0) return;

    const merged = new Float32Array(this.buffer.length + chunk.length);
    merged.set(this.buffer, 0);
    merged.set(chunk, this.buffer.length);
    this.buffer = merged;

    this._process();
    this._compactBuffer();
  }

  _analyzeWindow(startIdx) {
    const band = getBand(this.bandId);
    const powers = [];
    let symbolByte = 0;
    let sigSum = 0;
    let noiseSum = 0;
    let matchedPeakCount = 0;

    for (let c = 0; c < 4; c++) {
      const chFreqs = band.channels[c];
      let bestIdx = 0;
      let bestPow = -1;
      let chSum = 0;
      const chPows = [0, 0, 0, 0];

      for (let f = 0; f < 4; f++) {
        const p = computeGoertzelPower(
          this.buffer,
          startIdx,
          this.coreSamples,
          chFreqs[f],
          this.sampleRate
        );
        chPows[f] = p;
        chSum += p;
        if (p > bestPow) {
          bestPow = p;
          bestIdx = f;
        }
      }

      const avgOther = Math.max(1e-12, (chSum - bestPow) / 3);
      if (bestPow > avgOther * 2.0) {
        matchedPeakCount++;
      }

      sigSum += bestPow;
      noiseSum += avgOther;
      symbolByte |= (bestIdx & 0x03) << (c * 2);
      powers.push(chPows);
    }

    const avgSig = sigSum / 4;
    const avgNoise = Math.max(1e-12, noiseSum / 4);
    const snrLinear = avgSig / Math.max(avgNoise, this.noiseFloor);

    return {
      symbolByte,
      powers,
      avgSig,
      avgNoise,
      snrLinear,
      matchedPeakCount
    };
  }

  _scoreExpectedSymbol(startIdx, expectedByte) {
    const band = getBand(this.bandId);
    let score = 0;
    let hits = 0;

    for (let c = 0; c < 4; c++) {
      const targetTone = (expectedByte >> (c * 2)) & 0x03;
      const chFreqs = band.channels[c];
      let targetPow = 0;
      let otherSum = 0;

      for (let f = 0; f < 4; f++) {
        const p = computeGoertzelPower(
          this.buffer,
          startIdx,
          this.coreSamples,
          chFreqs[f],
          this.sampleRate
        );
        if (f === targetTone) targetPow = p;
        else otherSum += p;
      }

      const avgOther = Math.max(1e-12, otherSum / 3);
      const ratio = targetPow / Math.max(avgOther, this.noiseFloor * 0.5);
      if (targetPow > avgOther * 2.0 && targetPow > this.noiseFloor * 2.5) {
        hits++;
      }
      score += Math.min(ratio, 30);
    }

    return { score, hits };
  }

  _process() {
    while (true) {
      if (this.state === 'IDLE') {
        const needed = this.scanCursor + this.symSamples + this.coreSamples;
        if (this.buffer.length < needed) break;

        const wA = this._analyzeWindow(this.scanCursor);

        // Check if SyncA pattern matches strongly above noise floor
        if (
          wA.symbolByte === SYNC_SYMBOLS.A &&
          wA.matchedPeakCount >= 3 &&
          wA.avgSig > this.noiseFloor * 3.0
        ) {
          // Fine-scan around [scanCursor - 0.5*sym, scanCursor + 0.5*sym] to lock exact core center
          const halfSym = Math.round(this.symSamples * 0.5);
          const searchStart = Math.max(0, this.scanCursor - halfSym);
          const searchEnd = this.scanCursor + halfSym;

          if (this.buffer.length < searchEnd + this.symSamples + this.coreSamples) {
            break;
          }

          let bestOffset = this.scanCursor;
          let bestJointScore = -1;
          let bestHits = 0;

          for (let pos = searchStart; pos <= searchEnd; pos += this.fineStep) {
            const sA = this._scoreExpectedSymbol(pos, SYNC_SYMBOLS.A);
            const sB = this._scoreExpectedSymbol(pos + this.symSamples, SYNC_SYMBOLS.B);
            const joint = sA.score + sB.score;
            const totalHits = sA.hits + sB.hits;

            if (joint > bestJointScore) {
              bestJointScore = joint;
              bestOffset = pos;
              bestHits = totalHits;
            }
          }

          if (bestHits >= 7) {
            this.state = 'HEADER';
            this.nextSymStart = bestOffset + 2 * this.symSamples;
            this.decodedSymbols = [];
            this.expectedTotalSymbols = 0;
            this.snrSamples = [];
            this.syncTimestamp = Date.now();
            this.onSync({ bandId: this.bandId, syncHits: bestHits });
            continue;
          }
        }

        // Update adaptive noise floor smoothly while idle
        if (wA.matchedPeakCount <= 2) {
          const sampleNoise = Math.max(1e-8, wA.avgSig);
          this.noiseFloor = 0.96 * this.noiseFloor + 0.04 * sampleNoise;
        }
        this.scanCursor += this.hopSamples;
      } else if (this.state === 'HEADER') {
        const headerNeed = this.nextSymStart + 3 * this.symSamples + this.coreSamples;
        if (this.buffer.length < headerNeed) break;

        for (let k = 0; k < 4; k++) {
          const res = this._analyzeWindow(this.nextSymStart + k * this.symSamples);
          this.decodedSymbols.push(res.symbolByte);
          this.snrSamples.push(10 * Math.log10(Math.max(1, res.snrLinear)));
        }
        this.nextSymStart += 4 * this.symSamples;

        const lenRes = decodeRawByte(this.decodedSymbols[0], this.decodedSymbols[1]);
        const metaRes = decodeRawByte(this.decodedSymbols[2], this.decodedSymbols[3]);
        const payloadLen = lenRes.byte;

        if (
          lenRes.doubleErrors > 0 ||
          metaRes.doubleErrors > 0 ||
          payloadLen === 0 ||
          payloadLen > MAX_PAYLOAD_BYTES
        ) {
          this.onError('Signal lost or noisy header — listening again');
          this.scanCursor = this.nextSymStart;
          this.state = 'IDLE';
          continue;
        }

        this.expectedTotalSymbols = (2 + payloadLen + 1) * 2;
        this.state = 'PAYLOAD';
      } else if (this.state === 'PAYLOAD') {
        while (
          this.decodedSymbols.length < this.expectedTotalSymbols &&
          this.buffer.length >= this.nextSymStart + this.coreSamples
        ) {
          const res = this._analyzeWindow(this.nextSymStart);
          this.decodedSymbols.push(res.symbolByte);
          this.snrSamples.push(10 * Math.log10(Math.max(1, res.snrLinear)));
          this.nextSymStart += this.symSamples;

          this.onProgress({
            receivedSymbols: this.decodedSymbols.length,
            totalSymbols: this.expectedTotalSymbols,
            snrDb: this.snrSamples[this.snrSamples.length - 1]
          });
        }

        if (this.decodedSymbols.length < this.expectedTotalSymbols) {
          break;
        }

        const decoded = decodePacketSymbols(new Uint8Array(this.decodedSymbols));
        const avgSnrDb =
          this.snrSamples.reduce((a, b) => a + b, 0) / Math.max(1, this.snrSamples.length);
        const durationMs = Math.max(1, this.expectedTotalSymbols * TIMING.SYMBOL_MS);
        const codedBps = Math.round((this.expectedTotalSymbols * 8) / (durationMs / 1000));

        this.onPacket({
          ...decoded,
          snrDb: Number(avgSnrDb.toFixed(1)),
          durationMs,
          codedBps,
          bandId: this.bandId
        });

        this.scanCursor = this.nextSymStart;
        this.state = 'IDLE';
      }
    }
  }

  _compactBuffer() {
    if (this.state !== 'IDLE') return;
    const keepMargin = this.symSamples * 2;
    if (this.scanCursor > keepMargin * 4) {
      const cut = this.scanCursor - keepMargin;
      this.buffer = this.buffer.slice(cut);
      this.scanCursor -= cut;
    }
  }
}
