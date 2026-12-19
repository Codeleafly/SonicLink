/**
 * Pure-JS Link Quality Scoring & Adaptive Profile Advisor.
 * Zero DOM or Web Audio references — runs identically in browsers and Node.js.
 */

function toFiniteOrNull(value) {
  if (value === undefined || value === null || value === '' || typeof value === 'boolean') {
    return null;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function finiteOr(value, fallback) {
  const n = toFiniteOrNull(value);
  return n !== null ? n : fallback;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

/**
 * Evaluates current acoustic link conditions and recommends the best TX profile
 * without auto-forcing any setting.
 *
 * @param {object} metrics
 * @param {number} [metrics.snrDb]            Average packet or symbol SNR in dB.
 * @param {number[]} [metrics.channelSnrDb]   Per-channel CSI SNR readings in dB.
 * @param {number} [metrics.noiseFloorDbfs]   Estimated ambient noise floor in dBFS.
 * @param {number} [metrics.successRatePct]   Packet decode success rate (0..100).
 * @param {number} [metrics.avgFixedBits]     Average Hamming/Chase-2 bits corrected per packet.
 * @returns {{
 *   score: number,
 *   grade: 'Excellent'|'Good'|'Fair'|'Poor',
 *   roomNoise: 'Quiet'|'Moderate'|'Noisy Hall',
 *   recommendedProfile: 'turbo8'|'standard'|'longrange',
 *   reason: string,
 *   channelTiltDb: number
 * }}
 */
export function evaluateLinkQuality(metrics = {}) {
  const safe = metrics && typeof metrics === 'object' ? metrics : {};

  // Parse per-channel CSI tilt (dB spread between strongest and weakest lane)
  const validChannels = Array.isArray(safe.channelSnrDb)
    ? safe.channelSnrDb.map(toFiniteOrNull).filter((v) => v !== null)
    : [];

  let channelTiltDb = 0;
  let csiAvgSnr = null;
  if (validChannels.length > 0) {
    let sum = 0;
    let min = validChannels[0];
    let max = validChannels[0];
    for (let i = 0; i < validChannels.length; i++) {
      const v = validChannels[i];
      sum += v;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    csiAvgSnr = sum / validChannels.length;
    if (validChannels.length >= 2) {
      channelTiltDb = Number(Math.max(0, max - min).toFixed(1));
    }
  }

  const rawSnr = toFiniteOrNull(safe.snrDb);
  const hasSnr = rawSnr !== null || csiAvgSnr !== null;
  const effectiveSnr = rawSnr !== null
    ? rawSnr
    : (csiAvgSnr !== null ? csiAvgSnr : 12);

  const rawNoise = toFiniteOrNull(safe.noiseFloorDbfs);
  let roomNoise;
  if (rawNoise !== null) {
    if (rawNoise < -56) roomNoise = 'Quiet';
    else if (rawNoise <= -42) roomNoise = 'Moderate';
    else roomNoise = 'Noisy Hall';
  } else if (hasSnr) {
    if (effectiveSnr >= 15) roomNoise = 'Quiet';
    else if (effectiveSnr >= 8) roomNoise = 'Moderate';
    else roomNoise = 'Noisy Hall';
  } else {
    roomNoise = 'Moderate';
  }

  const rawSuccess = toFiniteOrNull(safe.successRatePct);
  const hasSuccess = rawSuccess !== null;
  const successRate = hasSuccess ? clamp(rawSuccess, 0, 100) : 80;

  const avgFixedBits = Math.max(0, finiteOr(safe.avgFixedBits, 0));

  // Weighted quality score (0..100)
  const snrPts = clamp((effectiveSnr / 24) * 55, 0, 55);
  const successPts = (successRate / 100) * 25;
  const noiseBonus = roomNoise === 'Quiet' ? 12 : (roomNoise === 'Moderate' ? 7 : 0);
  const tiltPenalty = clamp((channelTiltDb - 2) * 0.9, 0, 10);
  const fecPenalty = clamp(avgFixedBits * 1.6, 0, 10);
  const flatBonus = channelTiltDb <= 4 ? 8 : (channelTiltDb <= 8 ? 4 : 0);

  const score = Math.round(clamp(snrPts + successPts + noiseBonus + flatBonus - tiltPenalty - fecPenalty, 0, 100));

  let grade;
  if (score >= 80) grade = 'Excellent';
  else if (score >= 60) grade = 'Good';
  else if (score >= 38) grade = 'Fair';
  else grade = 'Poor';

  let recommendedProfile;
  let reason;

  if (
    score >= 82 &&
    roomNoise === 'Quiet' &&
    effectiveSnr >= 17 &&
    channelTiltDb <= 6 &&
    (!hasSuccess || successRate >= 85) &&
    avgFixedBits <= 1.5
  ) {
    recommendedProfile = 'turbo8';
    reason = 'Strong SNR & flat spectrum — 8-Ch Turbo can double throughput.';
  } else if (
    score < 52 ||
    roomNoise === 'Noisy Hall' ||
    effectiveSnr < 9 ||
    channelTiltDb >= 10 ||
    (hasSuccess && successRate < 65) ||
    avgFixedBits >= 4
  ) {
    recommendedProfile = 'longrange';
    if (roomNoise === 'Noisy Hall') {
      reason = 'High hall noise detected — 2-Ch Long-Range adds +9 dB margin.';
    } else if (channelTiltDb >= 10) {
      reason = `Large channel tilt (${channelTiltDb.toFixed(1)} dB) — 2-Ch narrows into the strongest band.`;
    } else if (hasSuccess && successRate < 65) {
      reason = 'Low decode rate — 2-Ch Long-Range with 2× MRC boosts reliability.';
    } else {
      reason = 'Weak ultrasonic margin — 2-Ch Long-Range improves range & stability.';
    }
  } else {
    recommendedProfile = 'standard';
    reason = 'Balanced room conditions — 4-Ch Standard is optimal for speed & reliability.';
  }

  return {
    score,
    grade,
    roomNoise,
    recommendedProfile,
    reason,
    channelTiltDb
  };
}
