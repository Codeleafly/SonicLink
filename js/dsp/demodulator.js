import { TIMING, SYNC_SYMBOLS, getBand } from './config.js';
import { computeGoertzelPower } from './fft.js';
import { decodeRawByte, decodePacketSymbols, MAX_PAYLOAD_BYTES } from '../protocol/packet.js';

/**
 * Stateful Streaming Acoustic Demodulator (v0.1.1 Hardened for Weak Mics & Room Echo).
 *
 * Key resilience features:
 * - 1-pole 400 Hz high-pass filter removes DC offset, breathing, and 50/60 Hz hum.
 * - Asymmetric quiet-baseline noise floor (never spikes during wakeup chirp).
 * - Tolerant 3-of-4 SyncA trigger + joint SyncA/SyncB fine alignment with cross-rejection.
 * - Safe header-abort recovery (never skips past the real packet on false triggers).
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
    this.hopSamples = Math.max(64, Math.round(0.004 * this.sampleRate)); // ~4 ms scan hop
    this.fineStep = Math.max(16, Math.round(0.0015 * this.sampleRate)); // ~1.5 ms peak alignment

    // 1-pole High-Pass Filter (~400 Hz cutoff) to eliminate low-end rumble & DC offset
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
    this.decodedSymbols = [];
    this.expectedTotalSymbols = 0;
    this.noiseFloor = 1e-8;
    this.snrSamples = [];
    this.hpfPrevX = 0;
    this.hpfPrevY = 0;
  }

  resetNoiseFloor() {
    this.noiseFloor = 1e-8;
  }

  pushSamples(chunk) {
    if (!chunk || chunk.length === 0) return;

    // Apply 400 Hz High-Pass Filter + measure input RMS for Mic Diagnostics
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
    const dbfs = 20 * Math.log10(Math.max(1e-5, rms));
    this.onInputLevel(dbfs);

    const merged = new Float32Array(this.buffer.length + filtered.length);
    merged.set(this.buffer, 0);
    merged.set(filtered, this.buffer.length);
    this.buffer = merged;

    this._process();
    this._compactBuffer();
  }

  _analyzeWindow(startIdx) {
    const band = getBand(this.bandId);
    let symbolByte = 0;
    let sigSum = 0;
    let noiseSum = 0;
    let matchedPeakCount = 0;

    for (let c = 0; c < 4; c++) {
      const chFreqs = band.channels[c];
      let bestIdx = 0;
      let bestPow = -1;
      let chSum = 0;

      for (let f = 0; f < 4; f++) {
        const p = computeGoertzelPower(
          this.buffer,
          startIdx,
          this.coreSamples,
          chFreqs[f],
          this.sampleRate
        );
        chSum += p;
        if (p > bestPow) {
          bestPow = p;
          bestIdx = f;
        }
      }

      const avgOther = Math.max(1e-13, (chSum - bestPow) / 3);
      if (bestPow > avgOther * 1.65) {
        matchedPeakCount++;
      }

      sigSum += bestPow;
      noiseSum += avgOther;
      symbolByte |= (bestIdx & 0x03) << (c * 2);
    }

    const avgSig = sigSum / 4;
    const avgNoise = Math.max(1e-13, noiseSum / 4);
    const snrLinear = avgSig / Math.max(avgNoise, this.noiseFloor);

    return {
      symbolByte,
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

      const avgOther = Math.max(1e-13, otherSum / 3);
      const ratio = targetPow / Math.max(avgOther, this.noiseFloor * 0.4);
      if (targetPow > avgOther * 1.6 && targetPow > this.noiseFloor * 1.6) {
        hits++;
      }
      score += Math.min(ratio, 35);
    }

    return { score, hits };
  }

  _process() {
    while (true) {
      if (this.state === 'IDLE') {
        const needed = this.scanCursor + this.symSamples + this.coreSamples;
        if (this.buffer.length < needed) break;

        const candA = this._scoreExpectedSymbol(this.scanCursor, SYNC_SYMBOLS.A);

        // Trigger fine alignment even if only 3 of 4 channels hit SyncA cleanly
        if (candA.hits >= 3 && candA.score >= 8.5) {
          const halfSym = Math.round(this.symSamples * 0.55);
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

          // Cross-check: SyncA at bestOffset must beat SyncB at bestOffset (prevents chirp/broadband false locks)
          const verifyA = this._scoreExpectedSymbol(bestOffset, SYNC_SYMBOLS.A);
          const wrongBAtA = this._scoreExpectedSymbol(bestOffset, SYNC_SYMBOLS.B);
          const verifyB = this._scoreExpectedSymbol(bestOffset + this.symSamples, SYNC_SYMBOLS.B);
          const wrongAAtB = this._scoreExpectedSymbol(bestOffset + this.symSamples, SYNC_SYMBOLS.A);

          const isDistinctSync =
            verifyA.score > wrongBAtA.score * 1.35 &&
            verifyB.score > wrongAAtB.score * 1.35;

          if (bestHits >= 5 && isDistinctSync) {
            this.state = 'HEADER';
            this.triggerCursor = this.scanCursor;
            this.nextSymStart = bestOffset + 2 * this.symSamples;
            this.decodedSymbols = [];
            this.expectedTotalSymbols = 0;
            this.snrSamples = [];
            this.onSync({ bandId: this.bandId, syncHits: bestHits });
            continue;
          }
        }

        // Asymmetric quiet-baseline tracking: prevents loud chirp from spiking noiseFloor
        const wIdle = this._analyzeWindow(this.scanCursor);
        const quietSample = Math.max(1e-9, wIdle.avgNoise);
        if (quietSample < this.noiseFloor * 4) {
          const alpha = quietSample < this.noiseFloor ? 0.08 : 0.008;
          this.noiseFloor = (1 - alpha) * this.noiseFloor + alpha * quietSample;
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
          const avgHeaderSnr =
            this.snrSamples.reduce((a, b) => a + b, 0) / Math.max(1, this.snrSamples.length);
          const hint = avgHeaderSnr < 6 ? 'Weak signal — move phones closer or raise volume' : 'Noisy header — retrying';
          this.onError(hint);
          // Only step past triggerCursor + 1 hop so false sync never skips real SyncA/SyncB
          this.scanCursor = this.triggerCursor + this.hopSamples;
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
