import { TIMING, SYNC_SYMBOLS, TONE_TO_DIBIT, DIBIT_TO_TONE, getBand } from './config.js';
import { computeGoertzelPower } from './fft.js';
import { decodeHeaderFromLlrs, decodeBodyFromLlrs, MAX_PAYLOAD_BYTES } from '../protocol/packet.js';

/**
 * Research-Grade Streaming Acoustic Demodulator (v0.0.1).
 *
 * Pipeline:
 * 1. 400 Hz 1-pole High-Pass Filter (strips low-end rumble & DC offset)
 * 2. Asymmetric quiet-baseline noise floor tracker
 * 3. Joint SyncA/SyncB fine alignment (1.5 ms resolution) with cross-rejection
 * 4. Soft-Decision Gray LLR demapper (per-bit Log-Likelihood Ratios)
 * 5. Dual-Diversity Maximal-Ratio Combining (MRC) Header decoder
 * 6. Time-Frequency De-interleaver + Chase-2 Soft Hamming(8,4) decoder
 * 7. Per-channel Channel State Information (CSI) SNR telemetry
 */
export class AcousticDemodulator {
  constructor(options = {}) {
    this.sampleRate = options.sampleRate || 48000;
    this.bandId = options.bandId || 'musical';
    this.onPacket = options.onPacket || (() => {});
    this.onSync = options.onSync || (() => {});
    this.onProgress = options.onProgress || (() => {});
    this.onError = options.onError || (() => {});
    this.onInputLevel = options.onInputLevel || (() => {});
    this.onCsiUpdate = options.onCsiUpdate || (() => {});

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
    this.hopSamples = Math.max(64, Math.round(0.004 * this.sampleRate));
    this.fineStep = Math.max(16, Math.round(0.0015 * this.sampleRate));

    const rc = 1 / (2 * Math.PI * 400);
    const dt = 1 / this.sampleRate;
    this.hpfAlpha = rc / (rc + dt);
  }

  reset() {
    this.buffer = new Float32Array(0);
    this.state = 'IDLE'; // IDLE | HEADER | PAYLOAD
    this.scanCursor = 0;
    this.triggerCursor = 0;
    this.nextSymStart = 0;
    this.headerLlrs = [];
    this.headerInfo = null;
    this.bodyLlrs = [];
    this.expectedBodySymbols = 0;
    this.noiseFloor = 0;
    this.idleWarmupFrames = 0;
    this.consecutiveWeakSyms = 0;
    this.snrSamples = [];
    this.channelSnrAccum = [0, 0, 0, 0];
    this.channelSnrCount = 0;
    this.hpfPrevX = 0;
    this.hpfPrevY = 0;
  }

  resetNoiseFloor() {
    this.noiseFloor = 0;
    this.idleWarmupFrames = 0;
  }

  pushSamples(chunk) {
    if (!chunk || chunk.length === 0) return;

    const filtered = new Float32Array(chunk.length);
    const a = this.hpfAlpha;
    let prevX = this.hpfPrevX;
    let prevY = this.hpfPrevY;
    let sumSq = 0;

    for (let i = 0; i < chunk.length; i++) {
      const x = chunk[i];
      const y = a * (prevY + x - prevX);
      prevX = x;
      prevY = y;
      filtered[i] = y;
      sumSq += y * y;
    }

    this.hpfPrevX = prevX;
    this.hpfPrevY = prevY;

    const rms = Math.sqrt(sumSq / chunk.length);
    this.onInputLevel(20 * Math.log10(Math.max(1e-5, rms)));

    const merged = new Float32Array(this.buffer.length + filtered.length);
    merged.set(this.buffer, 0);
    merged.set(filtered, this.buffer.length);
    this.buffer = merged;

    this._process();
    this._compactBuffer();
  }

  /**
   * Computes Gray-coded soft bit LLRs (Float32Array(8)) and per-channel SNR for 1 symbol window.
   */
  _analyzeWindow(startIdx) {
    const band = getBand(this.bandId);
    const llrs8 = new Float32Array(8);
    const channelSnrDb = [0, 0, 0, 0];
    let symbolByte = 0;
    let sigSum = 0;
    let noiseSum = 0;
    let matchedPeakCount = 0;

    for (let c = 0; c < 4; c++) {
      const chFreqs = band.channels[c];
      const p = [0, 0, 0, 0];
      let bestTone = 0;
      let bestPow = -1;
      let chSum = 0;

      for (let t = 0; t < 4; t++) {
        const val = computeGoertzelPower(
          this.buffer,
          startIdx,
          this.coreSamples,
          chFreqs[t],
          this.sampleRate
        );
        p[t] = val;
        chSum += val;
        if (val > bestPow) {
          bestPow = val;
          bestTone = t;
        }
      }

      const avgOther = Math.max(1e-13, (chSum - bestPow) / 3);
      if (bestPow > avgOther * 1.65) {
        matchedPeakCount++;
      }

      const dibit = TONE_TO_DIBIT[bestTone];
      symbolByte |= (dibit & 0x03) << (c * 2);

      // Gray-coded Soft Bit LLRs:
      // Bit 0 (LSB): 0 for tones {0, 3}, 1 for tones {1, 2}
      // Bit 1 (MSB): 0 for tones {0, 1}, 1 for tones {2, 3}
      const eps = Math.max(1e-13, this.noiseFloor * 0.25);
      const pBit0Zero = Math.max(p[0], p[3]);
      const pBit0One = Math.max(p[1], p[2]);
      const pBit1Zero = Math.max(p[0], p[1]);
      const pBit1One = Math.max(p[2], p[3]);

      llrs8[c * 2] = Math.log((pBit0One + eps) / (pBit0Zero + eps));
      llrs8[c * 2 + 1] = Math.log((pBit1One + eps) / (pBit1Zero + eps));

      const chSnrLin = bestPow / Math.max(avgOther, this.noiseFloor);
      channelSnrDb[c] = 10 * Math.log10(Math.max(1, chSnrLin));

      sigSum += bestPow;
      noiseSum += avgOther;
    }

    const avgSig = sigSum / 4;
    const avgNoise = Math.max(1e-13, noiseSum / 4);
    const snrLinear = avgSig / Math.max(avgNoise, this.noiseFloor);

    return {
      symbolByte,
      llrs8,
      channelSnrDb,
      avgSig,
      avgNoise,
      snrLinear,
      matchedPeakCount
    };
  }

  _scoreExpectedSymbol(startIdx, expectedByte) {
    const band = getBand(this.bandId);
    let score = 0;
    let energyMargin = 0;
    let hits = 0;

    for (let c = 0; c < 4; c++) {
      const expectedDibit = (expectedByte >> (c * 2)) & 0x03;
      const targetTone = DIBIT_TO_TONE[expectedDibit];
      const chFreqs = band.channels[c];
      let targetPow = 0;
      let otherSum = 0;

      for (let t = 0; t < 4; t++) {
        const p = computeGoertzelPower(
          this.buffer,
          startIdx,
          this.coreSamples,
          chFreqs[t],
          this.sampleRate
        );
        if (t === targetTone) targetPow = p;
        else otherSum += p;
      }

      const avgOther = Math.max(1e-13, otherSum / 3);
      const ratio = targetPow / Math.max(avgOther, this.noiseFloor * 0.4);
      if (targetPow > avgOther * 1.55 && targetPow > this.noiseFloor * 1.5) {
        hits++;
      }
      score += Math.min(ratio, 35);
      energyMargin += Math.max(0, targetPow - avgOther);
    }

    return { score, energyMargin, hits };
  }

  _recordCsi(channelSnrDb) {
    for (let c = 0; c < 4; c++) {
      this.channelSnrAccum[c] += channelSnrDb[c];
    }
    this.channelSnrCount++;
    const avgCsi = this.channelSnrAccum.map((v) => Number((v / this.channelSnrCount).toFixed(1)));
    this.onCsiUpdate(avgCsi);
  }

  _process() {
    while (true) {
      if (this.state === 'IDLE') {
        const needed = this.scanCursor + this.symSamples + this.coreSamples;
        if (this.buffer.length < needed) break;

        const wIdle = this._analyzeWindow(this.scanCursor);
        const quietSample = Math.max(1e-9, wIdle.avgNoise);
        if (this.noiseFloor === 0) {
          this.noiseFloor = quietSample * 1.2;
        } else if (quietSample < this.noiseFloor * 4) {
          const alpha = quietSample < this.noiseFloor ? 0.08 : 0.015;
          this.noiseFloor = (1 - alpha) * this.noiseFloor + alpha * quietSample;
        }
        this.idleWarmupFrames++;

        if (this.idleWarmupFrames < 3) {
          this.scanCursor += this.hopSamples;
          continue;
        }

        const candA = this._scoreExpectedSymbol(this.scanCursor, SYNC_SYMBOLS.A);

        if (candA.hits >= 3 && candA.score >= 9.0) {
          const halfSym = Math.round(this.symSamples * 0.55);
          const searchStart = Math.max(0, this.scanCursor - halfSym);
          const searchEnd = this.scanCursor + halfSym;

          if (this.buffer.length < searchEnd + this.symSamples + this.coreSamples) {
            break;
          }

          let bestOffset = this.scanCursor;
          let bestEnergyMargin = -1;
          let bestHits = 0;

          for (let pos = searchStart; pos <= searchEnd; pos += this.fineStep) {
            const sA = this._scoreExpectedSymbol(pos, SYNC_SYMBOLS.A);
            const sB = this._scoreExpectedSymbol(pos + this.symSamples, SYNC_SYMBOLS.B);
            const totalHits = sA.hits + sB.hits;
            const margin = sA.energyMargin + sB.energyMargin;

            if (totalHits >= 6 && sA.hits >= 3 && sB.hits >= 3 && margin > bestEnergyMargin) {
              bestEnergyMargin = margin;
              bestOffset = pos;
              bestHits = totalHits;
            }
          }

          const verifyA = this._scoreExpectedSymbol(bestOffset, SYNC_SYMBOLS.A);
          const wrongBAtA = this._scoreExpectedSymbol(bestOffset, SYNC_SYMBOLS.B);
          const verifyB = this._scoreExpectedSymbol(bestOffset + this.symSamples, SYNC_SYMBOLS.B);
          const wrongAAtB = this._scoreExpectedSymbol(bestOffset + this.symSamples, SYNC_SYMBOLS.A);

          const isDistinctSync =
            verifyA.score >= 11.0 &&
            verifyB.score >= 11.0 &&
            verifyA.score > wrongBAtA.score * 1.35 &&
            verifyB.score > wrongAAtB.score * 1.35;

          if (bestHits >= 6 && isDistinctSync) {
            this.state = 'HEADER';
            this.triggerCursor = this.scanCursor;
            this.nextSymStart = bestOffset + 2 * this.symSamples;
            this.headerLlrs = [];
            this.headerInfo = null;
            this.bodyLlrs = [];
            this.expectedBodySymbols = 0;
            this.consecutiveWeakSyms = 0;
            this.snrSamples = [];
            this.channelSnrAccum = [0, 0, 0, 0];
            this.channelSnrCount = 0;
            this.onSync({ bandId: this.bandId, syncHits: bestHits });
            continue;
          }
        }

        this.scanCursor += this.hopSamples;
      } else if (this.state === 'HEADER') {
        // Wait for all 8 diversity header symbols (Copy 1 + Rotated Copy 2)
        const headerNeed = this.nextSymStart + 7 * this.symSamples + this.coreSamples;
        if (this.buffer.length < headerNeed) break;

        for (let k = 0; k < 8; k++) {
          const res = this._analyzeWindow(this.nextSymStart + k * this.symSamples);
          this.headerLlrs.push(res.llrs8);
          this.snrSamples.push(10 * Math.log10(Math.max(1, res.snrLinear)));
          this._recordCsi(res.channelSnrDb);
        }
        this.nextSymStart += 8 * this.symSamples;

        const hdr = decodeHeaderFromLlrs(this.headerLlrs);
        if (
          hdr.doubleErrors > 0 ||
          hdr.payloadLen === 0 ||
          hdr.payloadLen > MAX_PAYLOAD_BYTES
        ) {
          const avgHeaderSnr =
            this.snrSamples.reduce((a, b) => a + b, 0) / Math.max(1, this.snrSamples.length);
          const hint = avgHeaderSnr < 5.5
            ? 'Weak signal — raise speaker volume or hold closer'
            : 'Noisy header — retrying';
          this.onError(hint);
          this.scanCursor = this.triggerCursor + this.hopSamples;
          this.state = 'IDLE';
          continue;
        }

        this.headerInfo = hdr;
        this.expectedBodySymbols = (hdr.payloadLen + 1) * 2;
        this.state = 'PAYLOAD';
      } else if (this.state === 'PAYLOAD') {
        let aborted = false;
        while (
          this.bodyLlrs.length < this.expectedBodySymbols &&
          this.buffer.length >= this.nextSymStart + this.coreSamples
        ) {
          const res = this._analyzeWindow(this.nextSymStart);
          if (res.matchedPeakCount <= 1 && res.snrLinear < 1.8) {
            this.consecutiveWeakSyms++;
            if (this.consecutiveWeakSyms >= 4) {
              this.onError('Signal lost mid-packet — listening again');
              this.scanCursor = this.triggerCursor + this.hopSamples;
              this.state = 'IDLE';
              aborted = true;
              break;
            }
          } else {
            this.consecutiveWeakSyms = 0;
          }

          this.bodyLlrs.push(res.llrs8);
          this.snrSamples.push(10 * Math.log10(Math.max(1, res.snrLinear)));
          this._recordCsi(res.channelSnrDb);
          this.nextSymStart += this.symSamples;

          this.onProgress({
            receivedSymbols: this.bodyLlrs.length,
            totalSymbols: this.expectedBodySymbols,
            snrDb: this.snrSamples[this.snrSamples.length - 1]
          });
        }

        if (aborted) continue;

        if (this.bodyLlrs.length < this.expectedBodySymbols) {
          break;
        }

        const decoded = decodeBodyFromLlrs(
          this.headerInfo.payloadLen,
          this.headerInfo.meta,
          this.headerInfo,
          this.bodyLlrs
        );

        const avgSnrDb =
          this.snrSamples.reduce((a, b) => a + b, 0) / Math.max(1, this.snrSamples.length);
        const totalSymbols = 8 + this.expectedBodySymbols;
        const durationMs = Math.max(1, totalSymbols * TIMING.SYMBOL_MS);
        const codedBps = Math.round((totalSymbols * 8) / (durationMs / 1000));
        const channelSnrDb = this.channelSnrAccum.map((v) =>
          Number((v / Math.max(1, this.channelSnrCount)).toFixed(1))
        );

        this.onPacket({
          ...decoded,
          snrDb: Number(avgSnrDb.toFixed(1)),
          durationMs,
          codedBps,
          channelSnrDb,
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
