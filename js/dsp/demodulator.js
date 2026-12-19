import {
  getProfile,
  getSyncDibits,
  byteCountToPhysicalCount,
  TONE_TO_DIBIT,
  DIBIT_TO_TONE
} from './config.js';
import {
  computeGoertzelPower,
  buildChirpMatcher,
  matchChirpInBlock
} from './fft.js';
import { generateChirpTemplate } from './modulator.js';
import { decodeHeaderFromLlrs, decodeBodyFromLlrs, MAX_PAYLOAD_BYTES } from '../protocol/packet.js';

/**
 * Pure-Ultrasonic Streaming Acoustic Demodulator (v0.0.1 Experimental Edition).
 *
 * Features:
 * - 2-stage 4 kHz High-Pass Filter (strips voice, shouting, fan noise, and rumble)
 * - FFT Sonar Chirp Matched-Filter Sync (toggleable vs Goertzel Sync)
 * - Supports 2-Ch Long-Range, 4-Ch Standard, and 8-Ch Turbo profiles
 * - Gray-coded Soft LLR demapping + MRC Header + 2x MRC Payload + Chase-2 Hamming
 * - Live N-Channel CSI (2, 4, or 8 bars) and scientific debug telemetry
 */
export class AcousticDemodulator {
  constructor(options = {}) {
    this.sampleRate = options.sampleRate || 48000;
    this.profileId = options.profileId || 'standard';
    this.useMatchedFilter = options.useMatchedFilter ?? true;

    this.onPacket = options.onPacket || (() => {});
    this.onSync = options.onSync || (() => {});
    this.onProgress = options.onProgress || (() => {});
    this.onError = options.onError || (() => {});
    this.onInputLevel = options.onInputLevel || (() => {});
    this.onCsiUpdate = options.onCsiUpdate || (() => {});
    this.onDebug = options.onDebug || (() => {});

    this._configureProfile();
    this.reset();
  }

  setSampleRate(sampleRate) {
    if (sampleRate && sampleRate !== this.sampleRate) {
      this.sampleRate = sampleRate;
      this._configureProfile();
      this.reset();
    }
  }

  setProfile(profileId) {
    if (profileId !== this.profileId) {
      this.profileId = profileId;
      this._configureProfile();
      this.reset();
    }
  }

  setMatchedFilter(enabled) {
    this.useMatchedFilter = Boolean(enabled);
  }

  _configureProfile() {
    this.profile = getProfile(this.profileId);
    this.symSamples = Math.round((this.profile.symbolMs / 1000) * this.sampleRate);
    this.coreSamples = Math.round((this.profile.coreMs / 1000) * this.sampleRate);
    this.chirpSamples = Math.round((this.profile.chirpMs / 1000) * this.sampleRate);
    this.gapSamples = Math.round((this.profile.chirpGapMs / 1000) * this.sampleRate);
    this.hopSamples = Math.max(64, Math.round(0.005 * this.sampleRate));
    this.fineStep = Math.max(16, Math.round(0.0015 * this.sampleRate));
    this.syncDibits = getSyncDibits(this.profileId);

    // 2-stage 1-pole High-Pass Filter (~4 kHz cutoff) to strip voice & hall noise
    const rc = 1 / (2 * Math.PI * 4000);
    const dt = 1 / this.sampleRate;
    this.hpfAlpha = rc / (rc + dt);

    // Build FFT Chirp Matched-Filter template through the exact same HPF
    const rawChirp = generateChirpTemplate(this.profileId, this.sampleRate, 1.0);
    const filtChirp = this._filterStateless(rawChirp);
    const fftSize = rawChirp.length > 4400 ? 16384 : 8192;
    this.chirpMatcher = buildChirpMatcher(filtChirp, fftSize);
    this.mfStep = Math.max(1024, fftSize - rawChirp.length);
  }

  _filterStateless(samples) {
    const out = new Float32Array(samples.length);
    const a = this.hpfAlpha;
    let x1 = 0, y1 = 0, x2 = 0, y2 = 0;
    for (let i = 0; i < samples.length; i++) {
      const s1 = a * (y1 + samples[i] - x1);
      x1 = samples[i];
      y1 = s1;
      const s2 = a * (y2 + s1 - x2);
      x2 = s1;
      y2 = s2;
      out[i] = s2;
    }
    return out;
  }

  reset() {
    this.buffer = new Float32Array(0);
    this.state = 'IDLE'; // IDLE | HEADER | PAYLOAD
    this.scanCursor = 0;
    this.triggerCursor = 0;
    this.nextSymStart = 0;

    this.headerByteLlrs = [];
    this.headerPhysCount = byteCountToPhysicalCount(8, this.profileId);
    this.headerInfo = null;
    this.bodyByteLlrs = [];
    this.expectedBodyByteCount = 0;
    this.expectedBodyPhysCount = 0;
    this.pendingNibbleLlrs = null; // Used by 2-Ch mode to pack 2 symbols into 1 byte

    this.noiseFloor = 0;
    this.idleWarmupFrames = 0;
    this.consecutiveWeakSyms = 0;
    this.snrSamples = [];
    this.channelSnrAccum = new Array(this.profile.channelCount).fill(0);
    this.channelSnrCount = 0;
    this.lastSyncMethod = 'NONE';
    this.lastMatchPeak = 0;

    this.hpfX1 = 0; this.hpfY1 = 0;
    this.hpfX2 = 0; this.hpfY2 = 0;
  }

  resetNoiseFloor() {
    this.noiseFloor = 0;
    this.idleWarmupFrames = 0;
  }

  pushSamples(chunk) {
    if (!chunk || chunk.length === 0) return;

    const filtered = new Float32Array(chunk.length);
    const a = this.hpfAlpha;
    let x1 = this.hpfX1, y1 = this.hpfY1;
    let x2 = this.hpfX2, y2 = this.hpfY2;
    let sumSq = 0;

    for (let i = 0; i < chunk.length; i++) {
      const s1 = a * (y1 + chunk[i] - x1);
      x1 = chunk[i];
      y1 = s1;
      const s2 = a * (y2 + s1 - x2);
      x2 = s1;
      y2 = s2;
      filtered[i] = s2;
      sumSq += s2 * s2;
    }
    this.hpfX1 = x1; this.hpfY1 = y1;
    this.hpfX2 = x2; this.hpfY2 = y2;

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
   * Analyzes 1 physical symbol window and returns Gray-coded LLRs (length 2 * channelCount)
   * plus per-channel SNR (length channelCount).
   */
  _analyzeWindow(startIdx) {
    const chCount = this.profile.channelCount;
    const llrs = new Float32Array(chCount * 2);
    const channelSnrDb = new Array(chCount).fill(0);
    let sigSum = 0;
    let noiseSum = 0;
    let matchedPeakCount = 0;

    for (let c = 0; c < chCount; c++) {
      const chFreqs = this.profile.channels[c];
      const p = [0, 0, 0, 0];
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
        if (val > bestPow) bestPow = val;
      }

      const avgOther = Math.max(1e-13, (chSum - bestPow) / 3);
      if (bestPow > avgOther * 1.65) matchedPeakCount++;

      const eps = Math.max(1e-13, this.noiseFloor * 0.25);
      const pBit0Zero = Math.max(p[0], p[3]);
      const pBit0One = Math.max(p[1], p[2]);
      const pBit1Zero = Math.max(p[0], p[1]);
      const pBit1One = Math.max(p[2], p[3]);

      llrs[c * 2] = Math.log((pBit0One + eps) / (pBit0Zero + eps));
      llrs[c * 2 + 1] = Math.log((pBit1One + eps) / (pBit1Zero + eps));

      const chSnrLin = bestPow / Math.max(avgOther, this.noiseFloor);
      channelSnrDb[c] = 10 * Math.log10(Math.max(1, chSnrLin));

      sigSum += bestPow;
      noiseSum += avgOther;
    }

    const avgSig = sigSum / chCount;
    const avgNoise = Math.max(1e-13, noiseSum / chCount);
    const snrLinear = avgSig / Math.max(avgNoise, this.noiseFloor);

    return {
      llrs,
      channelSnrDb,
      avgSig,
      avgNoise,
      snrLinear,
      matchedPeakCount
    };
  }

  /**
   * Unpacks a physical symbol's LLR vector into 1 or 2 full 8-bit coded byte LLR arrays.
   */
  _pushPhysLlrsToByteList(physLlrs, targetList) {
    const chCount = this.profile.channelCount;
    if (chCount === 2) {
      if (!this.pendingNibbleLlrs) {
        this.pendingNibbleLlrs = physLlrs;
      } else {
        const combined = new Float32Array(8);
        combined.set(this.pendingNibbleLlrs, 0);
        combined.set(physLlrs, 4);
        targetList.push(combined);
        this.pendingNibbleLlrs = null;
      }
    } else if (chCount === 8) {
      targetList.push(physLlrs.slice(0, 8));
      targetList.push(physLlrs.slice(8, 16));
    } else {
      targetList.push(physLlrs);
    }
  }

  _scoreExpectedDibits(startIdx, expectedDibits) {
    const chCount = this.profile.channelCount;
    let score = 0;
    let energyMargin = 0;
    let hits = 0;

    for (let c = 0; c < chCount; c++) {
      const targetTone = DIBIT_TO_TONE[expectedDibits[c] & 0x03];
      const chFreqs = this.profile.channels[c];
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
      if (targetPow > avgOther * 1.5 && targetPow > this.noiseFloor * 1.4) hits++;
      score += Math.min(ratio, 35);
      energyMargin += Math.max(0, targetPow - avgOther);
    }

    return { score, energyMargin, hits };
  }

  _recordCsi(channelSnrDb) {
    for (let c = 0; c < channelSnrDb.length; c++) {
      this.channelSnrAccum[c] += channelSnrDb[c];
    }
    this.channelSnrCount++;
    const avgCsi = this.channelSnrAccum.map((v) =>
      Number((v / this.channelSnrCount).toFixed(1))
    );
    this.onCsiUpdate(avgCsi);
  }

  _lockAt(bestOffset, syncHits, method, matchPeak = 0) {
    this.state = 'HEADER';
    this.triggerCursor = this.scanCursor;
    this.nextSymStart = bestOffset + 2 * this.symSamples;
    this.headerByteLlrs = [];
    this.headerInfo = null;
    this.bodyByteLlrs = [];
    this.expectedBodyByteCount = 0;
    this.expectedBodyPhysCount = 0;
    this.pendingNibbleLlrs = null;
    this.consecutiveWeakSyms = 0;
    this.snrSamples = [];
    this.channelSnrAccum = new Array(this.profile.channelCount).fill(0);
    this.channelSnrCount = 0;
    this.lastSyncMethod = method;
    this.lastMatchPeak = Number(matchPeak.toFixed(2));
    this.onSync({
      profileId: this.profileId,
      syncHits,
      method,
      matchPeak: this.lastMatchPeak
    });
    this.onDebug(`SYNC [${method}] hits=${syncHits}/${this.profile.channelCount * 2} corr=${this.lastMatchPeak}`);
  }

  _process() {
    const chCount = this.profile.channelCount;
    const minChannelHits = Math.max(2, Math.ceil(chCount * 0.72));

    while (true) {
      if (this.state === 'IDLE') {
        if (this.useMatchedFilter) {
          // FFT Sonar Chirp Matched-Filter path
          const fftSize = this.chirpMatcher.fftSize;
          if (this.buffer.length < this.scanCursor + fftSize) break;

          // Update baseline noiseFloor from quiet middle sample
          const wIdle = this._analyzeWindow(this.scanCursor);
          const quietSample = Math.max(1e-9, wIdle.avgNoise);
          if (this.noiseFloor === 0) this.noiseFloor = quietSample * 1.2;
          else if (quietSample < this.noiseFloor * 4) {
            const alpha = quietSample < this.noiseFloor ? 0.08 : 0.015;
            this.noiseFloor = (1 - alpha) * this.noiseFloor + alpha * quietSample;
          }

          const res = matchChirpInBlock(this.buffer, this.scanCursor, fftSize, this.chirpMatcher);
          if (res.peakNorm >= 0.22 && res.peakToMean >= 5.0) {
            const predSyncA = this.scanCursor + res.bestLag + this.chirpSamples + this.gapSamples;
            const searchPad = Math.round(0.014 * this.sampleRate);
            const searchStart = Math.max(0, predSyncA - searchPad);
            const searchEnd = predSyncA + searchPad;

            if (this.buffer.length < searchEnd + this.symSamples + this.coreSamples) {
              break;
            }

            let bestOffset = predSyncA;
            let bestMargin = -1;
            let bestHits = 0;

            for (let pos = searchStart; pos <= searchEnd; pos += this.fineStep) {
              const sA = this._scoreExpectedDibits(pos, this.syncDibits.A);
              const sB = this._scoreExpectedDibits(pos + this.symSamples, this.syncDibits.B);
              const margin = sA.energyMargin + sB.energyMargin;
              if (margin > bestMargin) {
                bestMargin = margin;
                bestOffset = pos;
                bestHits = sA.hits + sB.hits;
              }
            }

            const vA = this._scoreExpectedDibits(bestOffset, this.syncDibits.A);
            const vB = this._scoreExpectedDibits(bestOffset + this.symSamples, this.syncDibits.B);
            if (vA.score + vB.score >= chCount * 4.0) {
              this._lockAt(bestOffset, bestHits, 'CHIRP-MF', res.peakNorm);
              continue;
            }
          }

          this.scanCursor += this.mfStep;
        } else {
          // Goertzel SyncA/SyncB fallback path
          const needed = this.scanCursor + this.symSamples + this.coreSamples;
          if (this.buffer.length < needed) break;

          const wIdle = this._analyzeWindow(this.scanCursor);
          const quietSample = Math.max(1e-9, wIdle.avgNoise);
          if (this.noiseFloor === 0) this.noiseFloor = quietSample * 1.2;
          else if (quietSample < this.noiseFloor * 4) {
            const alpha = quietSample < this.noiseFloor ? 0.08 : 0.015;
            this.noiseFloor = (1 - alpha) * this.noiseFloor + alpha * quietSample;
          }
          this.idleWarmupFrames++;
          if (this.idleWarmupFrames < 3) {
            this.scanCursor += this.hopSamples;
            continue;
          }

          const candA = this._scoreExpectedDibits(this.scanCursor, this.syncDibits.A);
          if (candA.hits >= minChannelHits && candA.score >= chCount * 2.2) {
            const halfSym = Math.round(this.symSamples * 0.55);
            const searchStart = Math.max(0, this.scanCursor - halfSym);
            const searchEnd = this.scanCursor + halfSym;
            if (this.buffer.length < searchEnd + this.symSamples + this.coreSamples) break;

            let bestOffset = this.scanCursor;
            let bestMargin = -1;
            let bestHits = 0;

            for (let pos = searchStart; pos <= searchEnd; pos += this.fineStep) {
              const sA = this._scoreExpectedDibits(pos, this.syncDibits.A);
              const sB = this._scoreExpectedDibits(pos + this.symSamples, this.syncDibits.B);
              if (
                sA.hits >= minChannelHits &&
                sB.hits >= minChannelHits &&
                sA.energyMargin + sB.energyMargin > bestMargin
              ) {
                bestMargin = sA.energyMargin + sB.energyMargin;
                bestOffset = pos;
                bestHits = sA.hits + sB.hits;
              }
            }

            const vA = this._scoreExpectedDibits(bestOffset, this.syncDibits.A);
            const wB = this._scoreExpectedDibits(bestOffset, this.syncDibits.B);
            const vB = this._scoreExpectedDibits(bestOffset + this.symSamples, this.syncDibits.B);
            const wA = this._scoreExpectedDibits(bestOffset + this.symSamples, this.syncDibits.A);

            const distinct =
              vA.score >= chCount * 2.6 &&
              vB.score >= chCount * 2.6 &&
              vA.score > wB.score * 1.3 &&
              vB.score > wA.score * 1.3;

            if (bestHits >= minChannelHits * 2 && distinct) {
              this._lockAt(bestOffset, bestHits, 'GOERTZEL', 0);
              continue;
            }
          }

          this.scanCursor += this.hopSamples;
        }
      } else if (this.state === 'HEADER') {
        const lastIdx = this.nextSymStart + (this.headerPhysCount - 1) * this.symSamples + this.coreSamples;
        if (this.buffer.length < lastIdx) break;

        for (let k = 0; k < this.headerPhysCount; k++) {
          const res = this._analyzeWindow(this.nextSymStart + k * this.symSamples);
          this._pushPhysLlrsToByteList(res.llrs, this.headerByteLlrs);
          this.snrSamples.push(10 * Math.log10(Math.max(1, res.snrLinear)));
          this._recordCsi(res.channelSnrDb);
        }
        this.nextSymStart += this.headerPhysCount * this.symSamples;
        this.pendingNibbleLlrs = null;

        const hdr = decodeHeaderFromLlrs(this.headerByteLlrs);
        if (
          hdr.doubleErrors > 0 ||
          hdr.payloadLen === 0 ||
          hdr.payloadLen > MAX_PAYLOAD_BYTES
        ) {
          const avgHeaderSnr =
            this.snrSamples.reduce((a, b) => a + b, 0) / Math.max(1, this.snrSamples.length);
          const hint = avgHeaderSnr < 5.5
            ? 'Weak ultrasonic signal — point speaker toward mic or try Long-Range 2-Ch'
            : 'Noisy header — retrying';
          this.onError(hint);
          this.onDebug(`HEADER ABORT len=${hdr.payloadLen} dblErr=${hdr.doubleErrors} snr=${avgHeaderSnr.toFixed(1)}dB`);
          this.scanCursor = this.triggerCursor + this.hopSamples;
          this.state = 'IDLE';
          continue;
        }

        this.headerInfo = hdr;
        const singleBodyBytes = (hdr.payloadLen + 1) * 2;
        this.expectedBodyByteCount = hdr.repeatBody ? singleBodyBytes * 2 : singleBodyBytes;
        this.expectedBodyPhysCount = byteCountToPhysicalCount(this.expectedBodyByteCount, this.profileId);
        this.state = 'PAYLOAD';
      } else if (this.state === 'PAYLOAD') {
        let aborted = false;
        while (
          this.bodyByteLlrs.length < this.expectedBodyByteCount &&
          this.buffer.length >= this.nextSymStart + this.coreSamples
        ) {
          const res = this._analyzeWindow(this.nextSymStart);
          if (res.matchedPeakCount <= Math.floor(chCount * 0.25) && res.snrLinear < 1.65) {
            this.consecutiveWeakSyms++;
            if (this.consecutiveWeakSyms >= 5) {
              this.onError('Signal lost mid-packet — listening again');
              this.scanCursor = this.triggerCursor + this.hopSamples;
              this.state = 'IDLE';
              aborted = true;
              break;
            }
          } else {
            this.consecutiveWeakSyms = 0;
          }

          this._pushPhysLlrsToByteList(res.llrs, this.bodyByteLlrs);
          this.snrSamples.push(10 * Math.log10(Math.max(1, res.snrLinear)));
          this._recordCsi(res.channelSnrDb);
          this.nextSymStart += this.symSamples;

          this.onProgress({
            receivedSymbols: this.bodyByteLlrs.length,
            totalSymbols: this.expectedBodyByteCount,
            snrDb: this.snrSamples[this.snrSamples.length - 1]
          });
        }

        if (aborted) continue;
        if (this.bodyByteLlrs.length < this.expectedBodyByteCount) break;

        const decoded = decodeBodyFromLlrs(
          this.headerInfo.payloadLen,
          this.headerInfo.meta,
          this.headerInfo,
          this.bodyByteLlrs
        );

        const avgSnrDb =
          this.snrSamples.reduce((a, b) => a + b, 0) / Math.max(1, this.snrSamples.length);
        const totalPhys = this.headerPhysCount + this.expectedBodyPhysCount;
        const durationMs = Math.max(1, totalPhys * this.profile.symbolMs);
        const codedBytes = 8 + this.expectedBodyByteCount;
        const codedBps = Math.round((codedBytes * 8) / (durationMs / 1000));
        const channelSnrDb = this.channelSnrAccum.map((v) =>
          Number((v / Math.max(1, this.channelSnrCount)).toFixed(1))
        );

        this.onPacket({
          ...decoded,
          snrDb: Number(avgSnrDb.toFixed(1)),
          durationMs,
          codedBps,
          channelSnrDb,
          profileId: this.profileId,
          syncMethod: this.lastSyncMethod,
          matchPeak: this.lastMatchPeak
        });

        this.scanCursor = this.nextSymStart;
        this.state = 'IDLE';
      }
    }
  }

  _compactBuffer() {
    if (this.state !== 'IDLE') return;
    const keepMargin = this.chirpSamples + this.symSamples * 2;
    if (this.scanCursor > keepMargin * 2) {
      const cut = this.scanCursor - keepMargin;
      this.buffer = this.buffer.slice(cut);
      this.scanCursor -= cut;
    }
  }
}
