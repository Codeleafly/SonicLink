import {
  PROFILES,
  getProfile,
  getSyncDibits,
  byteCountToPhysicalCount,
  DIBIT_TO_TONE
} from './config.js';
import {
  computeGoertzelPower,
  buildChirpMatcher,
  matchChirpInBlock,
  matchChirpsMulti
} from './fft.js';
import { generateChirpTemplate } from './modulator.js';
import {
  decodeHeaderFromLlrs,
  decodeBodyFromLlrs,
  MAX_PAYLOAD_BYTES,
  NACK_REASON,
  NACK_REASON_LABELS
} from '../protocol/packet.js';

const ALL_PROFILE_IDS = Object.keys(PROFILES);
const AUTO_FFT_SIZE = 16384;

/**
 * Pure-Ultrasonic Streaming Acoustic Demodulator with Smart Auto-Detect RX.
 *
 * When `autoDetect` is true (default), a SINGLE shared 16384-pt FFT simultaneously
 * monitors all 3 unique chirp signatures (4-Ch Standard, 2-Ch Long-Range, 8-Ch Turbo),
 * verifies SyncA/SyncB, auto-calibrates room noise floor, and switches channel count
 * & timing seamlessly with zero manual intervention.
 */
export class AcousticDemodulator {
  constructor(options = {}) {
    this.sampleRate = options.sampleRate || 48000;
    this.profileId = options.profileId || 'standard';
    this.useMatchedFilter = options.useMatchedFilter ?? true;
    this.autoDetect = options.autoDetect ?? true;

    this.onPacket = options.onPacket || (() => {});
    this.onSync = options.onSync || (() => {});
    this.onAutoDetected = options.onAutoDetected || (() => {});
    this.onProgress = options.onProgress || (() => {});
    this.onError = options.onError || (() => {});
    this.onInputLevel = options.onInputLevel || (() => {});
    this.onCsiUpdate = options.onCsiUpdate || (() => {});
    this.onDebug = options.onDebug || (() => {});

    this._buildAllProfileTables();
    this._activateRuntimeProfile(this.profileId);
    this.reset();
  }

  setSampleRate(sampleRate) {
    if (sampleRate && sampleRate !== this.sampleRate) {
      this.sampleRate = sampleRate;
      this._buildAllProfileTables();
      this._activateRuntimeProfile(this.profileId);
      this.reset();
    }
  }

  setProfile(profileId) {
    if (profileId !== this.profileId) {
      this.profileId = profileId;
      this._activateRuntimeProfile(profileId);
      this.reset();
    }
  }

  setAutoDetect(enabled) {
    const next = Boolean(enabled);
    if (next !== this.autoDetect) {
      this.autoDetect = next;
      this.reset();
    }
  }

  setMatchedFilter(enabled) {
    this.useMatchedFilter = Boolean(enabled);
  }

  _buildAllProfileTables() {
    // 2-stage 1-pole High-Pass Filter (~4 kHz cutoff) strips voice & hall noise
    const rc = 1 / (2 * Math.PI * 4000);
    const dt = 1 / this.sampleRate;
    this.hpfAlpha = rc / (rc + dt);

    this.profileTables = {};
    this.autoMatchers = [];
    let maxChirpLen = 0;

    for (const id of ALL_PROFILE_IDS) {
      const profile = getProfile(id);
      const symSamples = Math.round((profile.symbolMs / 1000) * this.sampleRate);
      const coreSamples = Math.round((profile.coreMs / 1000) * this.sampleRate);
      const chirpSamples = Math.round((profile.chirpMs / 1000) * this.sampleRate);
      const gapSamples = Math.round((profile.chirpGapMs / 1000) * this.sampleRate);
      const syncDibits = getSyncDibits(id);

      const rawChirp = generateChirpTemplate(id, this.sampleRate, 1.0);
      const filtChirp = this._filterStateless(rawChirp);

      const manualFftSize = rawChirp.length > 4400 ? 16384 : 8192;
      const manualMatcher = buildChirpMatcher(filtChirp, manualFftSize);
      manualMatcher.id = id;

      const sharedMatcher = buildChirpMatcher(filtChirp, AUTO_FFT_SIZE);
      sharedMatcher.id = id;
      this.autoMatchers.push(sharedMatcher);

      if (rawChirp.length > maxChirpLen) maxChirpLen = rawChirp.length;

      this.profileTables[id] = {
        id,
        profile,
        symSamples,
        coreSamples,
        chirpSamples,
        gapSamples,
        syncDibits,
        manualMatcher,
        mfStep: Math.max(1024, manualFftSize - rawChirp.length)
      };
    }

    this.maxChirpLen = maxChirpLen;
    this.autoStep = Math.max(1024, AUTO_FFT_SIZE - maxChirpLen);
    this.hopSamples = Math.max(64, Math.round(0.005 * this.sampleRate));
    this.fineStep = Math.max(16, Math.round(0.0015 * this.sampleRate));
  }

  _activateRuntimeProfile(profileId) {
    const tbl = this.profileTables[profileId] || this.profileTables.standard;
    this.activeProfileId = tbl.id;
    this.profile = tbl.profile;
    this.symSamples = tbl.symSamples;
    this.coreSamples = tbl.coreSamples;
    this.chirpSamples = tbl.chirpSamples;
    this.gapSamples = tbl.gapSamples;
    this.syncDibits = tbl.syncDibits;
    this.chirpMatcher = tbl.manualMatcher;
    this.mfStep = tbl.mfStep;
    this.headerPhysCount = byteCountToPhysicalCount(8, tbl.id);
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
    this.headerPhysCount = byteCountToPhysicalCount(8, this.activeProfileId);
    this.headerInfo = null;
    this.bodyByteLlrs = [];
    this.expectedBodyByteCount = 0;
    this.expectedBodyPhysCount = 0;
    this.pendingNibbleLlrs = null;

    this.noiseFloor = 0;
    this.idleWarmupFrames = 0;
    this.consecutiveWeakSyms = 0;
    this.snrSamples = [];
    this.channelSnrAccum = new Array(this.profile.channelCount).fill(0);
    this.channelSnrCount = 0;
    this.lastSyncMethod = 'NONE';
    this.lastMatchPeak = 0;
    this.lastAbortAdvanceCursor = 0;
    this.freqOffsetHz = 0;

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

  _analyzeWindow(startIdx, tbl = null, freqOffsetHz = this.freqOffsetHz) {
    const pTbl = tbl || this.profileTables[this.activeProfileId];
    const chCount = pTbl.profile.channelCount;
    const coreSamples = pTbl.coreSamples;
    const df = Number.isFinite(freqOffsetHz) ? freqOffsetHz : 0;
    const llrs = new Float32Array(chCount * 2);
    const channelSnrDb = new Array(chCount).fill(0);
    let sigSum = 0;
    let noiseSum = 0;
    let matchedPeakCount = 0;

    for (let c = 0; c < chCount; c++) {
      const chFreqs = pTbl.profile.channels[c];
      const p = [0, 0, 0, 0];
      let bestPow = -1;
      let chSum = 0;

      for (let t = 0; t < 4; t++) {
        const val = computeGoertzelPower(
          this.buffer,
          startIdx,
          coreSamples,
          chFreqs[t] + df,
          this.sampleRate
        );
        p[t] = val;
        chSum += val;
        if (val > bestPow) bestPow = val;
      }

      const avgOther = Math.max(1e-13, (chSum - bestPow) / 3);
      if (bestPow > avgOther * 1.65) matchedPeakCount++;

      const eps = Math.max(1e-13, this.noiseFloor * 0.25);
      llrs[c * 2] = Math.log((Math.max(p[1], p[2]) + eps) / (Math.max(p[0], p[3]) + eps));
      llrs[c * 2 + 1] = Math.log((Math.max(p[2], p[3]) + eps) / (Math.max(p[0], p[1]) + eps));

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

  _scoreExpectedDibits(startIdx, expectedDibits, tbl = null, freqOffsetHz = 0) {
    const pTbl = tbl || this.profileTables[this.activeProfileId];
    const chCount = pTbl.profile.channelCount;
    const coreSamples = pTbl.coreSamples;
    const df = Number.isFinite(freqOffsetHz) ? freqOffsetHz : 0;
    let score = 0;
    let energyMargin = 0;
    let hits = 0;

    for (let c = 0; c < chCount; c++) {
      const targetTone = DIBIT_TO_TONE[expectedDibits[c] & 0x03];
      const chFreqs = pTbl.profile.channels[c];
      let targetPow = 0;
      let otherSum = 0;

      for (let t = 0; t < 4; t++) {
        const p = computeGoertzelPower(
          this.buffer,
          startIdx,
          coreSamples,
          chFreqs[t] + df,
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

  /**
   * Fine carrier frequency-offset estimator (±24 Hz in 6 Hz steps).
   * Evaluates SyncA + SyncB matched energy margin and only adopts a shift
   * when it beats df = 0 by >4% to prevent false drift on clean stationary links.
   */
  _estimateFreqOffset(bestOffset, tbl = null) {
    const pTbl = tbl || this.profileTables[this.activeProfileId];
    const symB = bestOffset + pTbl.symSamples;
    if (bestOffset < 0 || symB + pTbl.coreSamples > this.buffer.length) {
      return 0;
    }

    const zeroA = this._scoreExpectedDibits(bestOffset, pTbl.syncDibits.A, pTbl, 0);
    const zeroB = this._scoreExpectedDibits(symB, pTbl.syncDibits.B, pTbl, 0);
    const zeroMargin = zeroA.energyMargin + zeroB.energyMargin;

    let bestDf = 0;
    let bestMargin = zeroMargin;

    const offsets = [-24, -18, -12, -6, 6, 12, 18, 24];
    for (let i = 0; i < offsets.length; i++) {
      const df = offsets[i];
      const sA = this._scoreExpectedDibits(bestOffset, pTbl.syncDibits.A, pTbl, df);
      const sB = this._scoreExpectedDibits(symB, pTbl.syncDibits.B, pTbl, df);
      const margin = sA.energyMargin + sB.energyMargin;
      if (margin > bestMargin) {
        bestMargin = margin;
        bestDf = df;
      }
    }

    if (bestDf !== 0 && zeroMargin > 0 && bestMargin > zeroMargin * 1.04) {
      return bestDf;
    }
    return 0;
  }

  _refineOffsetWithDrift(initialOffset, searchStart, searchEnd, tbl, freqOffsetHz) {
    if (freqOffsetHz === 0) return initialOffset;
    const pTbl = tbl || this.profileTables[this.activeProfileId];
    // Widen past ±4.5 ms so drift-compensated alignment can escape early gap locks
    const pad = Math.round(0.016 * this.sampleRate);
    const lo = Math.max(searchStart, initialOffset - pad);
    const hi = Math.min(searchEnd, initialOffset + pad);
    let bestOffset = initialOffset;
    let bestMargin = -1;

    for (let pos = lo; pos <= hi; pos += this.fineStep) {
      if (pos + pTbl.symSamples + pTbl.coreSamples > this.buffer.length) break;
      const sA = this._scoreExpectedDibits(pos, pTbl.syncDibits.A, pTbl, freqOffsetHz);
      const sB = this._scoreExpectedDibits(pos + pTbl.symSamples, pTbl.syncDibits.B, pTbl, freqOffsetHz);
      const margin = sA.energyMargin + sB.energyMargin;
      if (margin > bestMargin) {
        bestMargin = margin;
        bestOffset = pos;
      }
    }
    return bestOffset;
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

  _updateNoiseFloor(startIdx) {
    const wIdle = this._analyzeWindow(startIdx, null, 0);
    const quietSample = Math.max(1e-9, wIdle.avgNoise);
    if (this.noiseFloor === 0) {
      this.noiseFloor = quietSample * 1.2;
    } else if (quietSample < this.noiseFloor * 4) {
      const alpha = quietSample < this.noiseFloor ? 0.08 : 0.015;
      this.noiseFloor = (1 - alpha) * this.noiseFloor + alpha * quietSample;
    }
  }

  _lockAt(bestOffset, syncHits, method, matchPeak = 0, freqOffsetHz = 0) {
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
    this.freqOffsetHz = Number.isFinite(freqOffsetHz) ? Math.round(freqOffsetHz) : 0;
    // Advance past the matched chirp on abort so the same failing chirp never loops
    this.lastAbortAdvanceCursor =
      method === 'AUTO-MF' || method === 'CHIRP-MF'
        ? bestOffset
        : this.triggerCursor + this.hopSamples;
    this.onSync({
      profileId: this.activeProfileId,
      syncHits,
      method,
      matchPeak: this.lastMatchPeak,
      freqOffsetHz: this.freqOffsetHz
    });
    const dfTag = this.freqOffsetHz !== 0 ? ` df=${this.freqOffsetHz > 0 ? '+' : ''}${this.freqOffsetHz}Hz` : '';
    this.onDebug(`SYNC [${method} → ${this.activeProfileId}] hits=${syncHits}/${this.profile.channelCount * 2} corr=${this.lastMatchPeak}${dfTag}`);
  }

  _process() {
    while (true) {
      if (this.state === 'IDLE') {
        if (this.autoDetect) {
          // SMART AUTO-DETECT: Single shared 16384-pt FFT scans ALL 3 profiles at once!
          if (this.buffer.length < this.scanCursor + AUTO_FFT_SIZE) break;

          this._updateNoiseFloor(this.scanCursor);

          const matches = matchChirpsMulti(
            this.buffer,
            this.scanCursor,
            AUTO_FFT_SIZE,
            this.autoMatchers
          );

          const candidates = matches.filter(
            (m) => m.peakNorm >= 0.22 && m.peakToMean >= 4.8
          );

          if (candidates.length > 0) {
            const searchPad = Math.round(0.014 * this.sampleRate);
            let maxNeeded = 0;
            for (const cand of candidates) {
              const tbl = this.profileTables[cand.id];
              const predSyncA = this.scanCursor + cand.bestLag + tbl.chirpSamples + tbl.gapSamples;
              const need = predSyncA + searchPad + tbl.symSamples + tbl.coreSamples;
              if (need > maxNeeded) maxNeeded = need;
            }
            if (this.buffer.length < maxNeeded) break;

            let winner = null;
            for (const cand of candidates) {
              const tbl = this.profileTables[cand.id];
              const chCount = tbl.profile.channelCount;
              const predSyncA = this.scanCursor + cand.bestLag + tbl.chirpSamples + tbl.gapSamples;
              const searchStart = Math.max(0, predSyncA - searchPad);
              const searchEnd = predSyncA + searchPad;

              let bestOffset = predSyncA;
              let bestMargin = -1;
              let bestHits = 0;

              for (let pos = searchStart; pos <= searchEnd; pos += this.fineStep) {
                const sA = this._scoreExpectedDibits(pos, tbl.syncDibits.A, tbl);
                const sB = this._scoreExpectedDibits(pos + tbl.symSamples, tbl.syncDibits.B, tbl);
                const margin = sA.energyMargin + sB.energyMargin;
                if (margin > bestMargin) {
                  bestMargin = margin;
                  bestOffset = pos;
                  bestHits = sA.hits + sB.hits;
                }
              }

              const estDf = this._estimateFreqOffset(bestOffset, tbl);
              const refinedOffset = this._refineOffsetWithDrift(bestOffset, searchStart, searchEnd, tbl, estDf);
              const vA = this._scoreExpectedDibits(refinedOffset, tbl.syncDibits.A, tbl, estDf);
              const vB = this._scoreExpectedDibits(refinedOffset + tbl.symSamples, tbl.syncDibits.B, tbl, estDf);
              const scoreSum = vA.score + vB.score;

              if (scoreSum >= chCount * 3.8) {
                const verifyPerCh = scoreSum / chCount;
                const confidence = cand.peakNorm * verifyPerCh;
                if (!winner || confidence > winner.confidence) {
                  winner = {
                    id: cand.id,
                    bestOffset: refinedOffset,
                    bestHits: estDf !== 0 ? vA.hits + vB.hits : bestHits,
                    peakNorm: cand.peakNorm,
                    confidence,
                    freqOffsetHz: estDf
                  };
                }
              }
            }

            if (winner) {
              this._activateRuntimeProfile(winner.id);
              this.onAutoDetected(winner.id, winner.peakNorm);
              this._lockAt(winner.bestOffset, winner.bestHits, 'AUTO-MF', winner.peakNorm, winner.freqOffsetHz);
              continue;
            }
          }

          this.scanCursor += this.autoStep;
        } else if (this.useMatchedFilter) {
          // Manual profile with Chirp Matched-Filter
          const fftSize = this.chirpMatcher.fftSize;
          if (this.buffer.length < this.scanCursor + fftSize) break;
          this._updateNoiseFloor(this.scanCursor);

          const res = matchChirpInBlock(this.buffer, this.scanCursor, fftSize, this.chirpMatcher);
          if (res.peakNorm >= 0.22 && res.peakToMean >= 5.0) {
            const predSyncA = this.scanCursor + res.bestLag + this.chirpSamples + this.gapSamples;
            const searchPad = Math.round(0.014 * this.sampleRate);
            const searchStart = Math.max(0, predSyncA - searchPad);
            const searchEnd = predSyncA + searchPad;
            if (this.buffer.length < searchEnd + this.symSamples + this.coreSamples) break;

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

            const estDf = this._estimateFreqOffset(bestOffset);
            const refinedOffset = this._refineOffsetWithDrift(bestOffset, searchStart, searchEnd, null, estDf);
            const vA = this._scoreExpectedDibits(refinedOffset, this.syncDibits.A, null, estDf);
            const vB = this._scoreExpectedDibits(refinedOffset + this.symSamples, this.syncDibits.B, null, estDf);
            if (vA.score + vB.score >= this.profile.channelCount * 4.0) {
              this._lockAt(
                refinedOffset,
                estDf !== 0 ? vA.hits + vB.hits : bestHits,
                'CHIRP-MF',
                res.peakNorm,
                estDf
              );
              continue;
            }
          }

          this.scanCursor += this.mfStep;
        } else {
          // Manual profile with Goertzel SyncA/SyncB fallback
          const chCount = this.profile.channelCount;
          const minChannelHits = Math.max(2, Math.ceil(chCount * 0.72));
          const needed = this.scanCursor + this.symSamples + this.coreSamples;
          if (this.buffer.length < needed) break;

          this._updateNoiseFloor(this.scanCursor);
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

            const estDf = this._estimateFreqOffset(bestOffset);
            const refinedOffset = this._refineOffsetWithDrift(bestOffset, searchStart, searchEnd, null, estDf);
            const vA = this._scoreExpectedDibits(refinedOffset, this.syncDibits.A, null, estDf);
            const wB = this._scoreExpectedDibits(refinedOffset, this.syncDibits.B, null, estDf);
            const vB = this._scoreExpectedDibits(refinedOffset + this.symSamples, this.syncDibits.B, null, estDf);
            const wA = this._scoreExpectedDibits(refinedOffset + this.symSamples, this.syncDibits.A, null, estDf);
            const finalHits = estDf !== 0 ? vA.hits + vB.hits : bestHits;

            const distinct =
              vA.score >= chCount * 2.6 &&
              vB.score >= chCount * 2.6 &&
              vA.score > wB.score * 1.3 &&
              vB.score > wA.score * 1.3;

            if (finalHits >= minChannelHits * 2 && distinct) {
              this._lockAt(refinedOffset, finalHits, 'GOERTZEL', 0, estDf);
              continue;
            }
          }

          this.scanCursor += this.hopSamples;
        }
      } else if (this.state === 'HEADER') {
        const lastIdx = this.nextSymStart + (this.headerPhysCount - 1) * this.symSamples + this.coreSamples;
        if (this.buffer.length < lastIdx) break;

        let hdrSigSum = 0;
        for (let k = 0; k < this.headerPhysCount; k++) {
          const res = this._analyzeWindow(this.nextSymStart + k * this.symSamples);
          this._pushPhysLlrsToByteList(res.llrs, this.headerByteLlrs);
          this.snrSamples.push(10 * Math.log10(Math.max(1, res.snrLinear)));
          hdrSigSum += res.avgSig;
          this._recordCsi(res.channelSnrDb);
        }
        this.nextSymStart += this.headerPhysCount * this.symSamples;
        this.pendingNibbleLlrs = null;

        const avgHeaderSig = hdrSigSum / Math.max(1, this.headerPhysCount);
        const headerTooWeak = this.noiseFloor > 0 && avgHeaderSig < this.noiseFloor * 3.8;
        const hdr = decodeHeaderFromLlrs(this.headerByteLlrs);
        if (
          headerTooWeak ||
          hdr.doubleErrors > 0 ||
          hdr.payloadLen === 0 ||
          hdr.payloadLen > MAX_PAYLOAD_BYTES
        ) {
          const avgHeaderSnr =
            this.snrSamples.reduce((a, b) => a + b, 0) / Math.max(1, this.snrSamples.length);
          const hint = avgHeaderSnr < 5.5
            ? 'Weak ultrasonic signal — point speaker toward mic or try Long-Range 2-Ch'
            : 'Noisy header — retrying';
          this.onError(hint, {
            reasonCode: NACK_REASON.HEADER_FAIL,
            reasonLabel: NACK_REASON_LABELS[NACK_REASON.HEADER_FAIL],
            avgSnrDb: Number(avgHeaderSnr.toFixed(1)),
            senderId: null,
            seqId: 0,
            flags: null,
            packetType: null,
            hasArqSeq: false,
            repeatBody: false,
            profileId: this.activeProfileId,
            syncMethod: this.lastSyncMethod
          });
          this.onDebug(`HEADER ABORT len=${hdr.payloadLen} dblErr=${hdr.doubleErrors} snr=${avgHeaderSnr.toFixed(1)}dB`);
          this.freqOffsetHz = 0;
          this.scanCursor = Math.max(this.triggerCursor + this.hopSamples, this.lastAbortAdvanceCursor);
          this.state = 'IDLE';
          continue;
        }

        this.headerInfo = hdr;
        const singleBodyBytes = (hdr.payloadLen + 1) * 2;
        this.expectedBodyByteCount = hdr.repeatBody ? singleBodyBytes * 2 : singleBodyBytes;
        this.expectedBodyPhysCount = byteCountToPhysicalCount(this.expectedBodyByteCount, this.activeProfileId);
        this.state = 'PAYLOAD';
      } else if (this.state === 'PAYLOAD') {
        const chCount = this.profile.channelCount;
        let aborted = false;
        while (
          this.bodyByteLlrs.length < this.expectedBodyByteCount &&
          this.buffer.length >= this.nextSymStart + this.coreSamples
        ) {
          const res = this._analyzeWindow(this.nextSymStart);
          const lowPower =
            this.noiseFloor > 0
              ? (res.avgSig < this.noiseFloor * 4.0 && res.snrLinear < 3.6)
              : res.snrLinear < 1.65;
          const isWeak =
            lowPower ||
            (res.matchedPeakCount <= Math.floor(chCount * 0.25) && res.snrLinear < 1.65);
          if (isWeak) {
            this.consecutiveWeakSyms++;
            if (this.consecutiveWeakSyms >= 5) {
              const avgAbortSnr =
                this.snrSamples.reduce((a, b) => a + b, 0) / Math.max(1, this.snrSamples.length);
              this.onError('Signal lost mid-packet — listening again', {
                reasonCode: NACK_REASON.WEAK_SIGNAL,
                reasonLabel: NACK_REASON_LABELS[NACK_REASON.WEAK_SIGNAL],
                avgSnrDb: Number(avgAbortSnr.toFixed(1)),
                senderId: this.headerInfo?.senderId ?? null,
                seqId: 0,
                flags: this.headerInfo?.flags ?? null,
                packetType: this.headerInfo?.packetType ?? null,
                hasArqSeq: Boolean(this.headerInfo?.hasArqSeq),
                repeatBody: Boolean(this.headerInfo?.repeatBody),
                profileId: this.activeProfileId,
                syncMethod: this.lastSyncMethod
              });
              this.onDebug(`PAYLOAD ABORT weak_syms=5 snr=${avgAbortSnr.toFixed(1)}dB type=${this.headerInfo?.packetType ?? '?'}`);
              this.freqOffsetHz = 0;
              this.scanCursor = Math.max(this.triggerCursor + this.hopSamples, this.lastAbortAdvanceCursor);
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

        const failReasonCode = !decoded.valid
          ? (!decoded.crcValid ? NACK_REASON.CRC_FAIL : NACK_REASON.HEADER_FAIL)
          : null;

        const packetFreqOffsetHz = this.freqOffsetHz;
        this.onPacket({
          ...decoded,
          reasonCode: decoded.reasonCode ?? failReasonCode,
          reasonLabel: decoded.reasonLabel ?? (failReasonCode ? NACK_REASON_LABELS[failReasonCode] : null),
          avgSnrDb: Number(avgSnrDb.toFixed(1)),
          snrDb: Number(avgSnrDb.toFixed(1)),
          durationMs,
          codedBps,
          channelSnrDb,
          profileId: this.activeProfileId,
          syncMethod: this.lastSyncMethod,
          matchPeak: this.lastMatchPeak,
          freqOffsetHz: packetFreqOffsetHz
        });

        this.freqOffsetHz = 0;
        this.scanCursor = this.nextSymStart;
        this.state = 'IDLE';
      }
    }
  }

  _compactBuffer() {
    if (this.state !== 'IDLE') return;
    const keepMargin = this.maxChirpLen + this.symSamples * 2;
    if (this.scanCursor > keepMargin * 2) {
      const cut = this.scanCursor - keepMargin;
      this.buffer = this.buffer.slice(cut);
      this.scanCursor -= cut;
    }
  }
}
