/**
 * Pure-JS Stop-and-Wait ARQ & Adaptive Link Recovery Helpers.
 * Zero DOM or Web Audio dependencies — directly testable in Node.js.
 */
import {
  PKT_ACK,
  PKT_NACK,
  PKT_RSVD,
  NACK_REASON,
  NACK_REASON_LABELS
} from './packet.js';
import { estimateTxStats } from '../dsp/config.js';

export const ARQ_TURNAROUND_MS = 280;
export const ARQ_MAX_RETRIES = 2;
export const ARQ_DEDUP_LIMIT = 32;
export const ARQ_TIMEOUT_MARGIN_MS = 1400;

/**
 * Computes conservative wait timeout for an ACK/NACK reply after DATA TX finishes.
 * Assumes the receiver replies on the same profile as the DATA attempt (worst-case 3-byte NACK).
 */
export function computeArqTimeoutMs(replyProfileId, replyRepeatBody = null) {
  const nackEst = estimateTxStats(3, replyProfileId, replyRepeatBody);
  return ARQ_TURNAROUND_MS + nackEst.totalMs + ARQ_TIMEOUT_MARGIN_MS;
}

/**
 * Decides the next retry parameters according to the Adaptive Link Escalation matrix.
 */
export function decideRetryStrategy({
  currentProfileId,
  currentRepeatBody,
  reasonCode = null, // NACK_REASON.* or null/'TIMEOUT'
  retryCount = 0,
  escalateEnabled = false
}) {
  if (retryCount >= ARQ_MAX_RETRIES) {
    return { shouldRetry: false, retryNum: retryCount };
  }

  const retryNum = retryCount + 1;
  const isTimeout = reasonCode === null || reasonCode === undefined || reasonCode === 'TIMEOUT';
  const reasonLabel = isTimeout
    ? 'ACK timeout'
    : (NACK_REASON_LABELS[reasonCode] || 'ERR');

  if (!escalateEnabled) {
    return {
      shouldRetry: true,
      retryNum,
      profileId: currentProfileId,
      repeatBody: Boolean(currentRepeatBody),
      escalated: false,
      reasonLabel,
      shortDesc: `${reasonLabel} → retry`
    };
  }

  let nextProfile = currentProfileId;
  let nextRepeat = Boolean(currentRepeatBody);

  if (reasonCode === NACK_REASON.CRC_FAIL) {
    if (!currentRepeatBody) {
      nextRepeat = true;
    } else if (currentProfileId !== 'longrange') {
      nextProfile = 'longrange';
      nextRepeat = true;
    }
  } else if (
    reasonCode === NACK_REASON.HEADER_FAIL ||
    reasonCode === NACK_REASON.WEAK_SIGNAL
  ) {
    nextProfile = 'longrange';
    nextRepeat = true;
  } else {
    // ACK timeout: Retry #1 -> 2x MRC, Retry #2 -> longrange + 2x MRC
    if (retryNum === 1) {
      nextRepeat = true;
    } else {
      nextProfile = 'longrange';
      nextRepeat = true;
    }
  }

  const escalated = nextProfile !== currentProfileId || nextRepeat !== Boolean(currentRepeatBody);
  let targetLabel = '';
  if (nextProfile === 'longrange' && nextRepeat) {
    targetLabel = '2-Ch + 2× MRC';
  } else if (nextProfile !== currentProfileId) {
    targetLabel = nextProfile;
  } else if (nextRepeat && !currentRepeatBody) {
    targetLabel = '2× MRC';
  } else {
    targetLabel = nextRepeat ? '2× MRC retry' : 'retry';
  }

  const friendlyReason =
    reasonCode === NACK_REASON.CRC_FAIL ? 'CRC fail'
    : reasonCode === NACK_REASON.HEADER_FAIL ? 'Header fail'
    : reasonCode === NACK_REASON.WEAK_SIGNAL ? 'Weak signal'
    : 'Timeout';

  return {
    shouldRetry: true,
    retryNum,
    profileId: nextProfile,
    repeatBody: nextRepeat,
    escalated,
    reasonLabel,
    shortDesc: `${friendlyReason} → ${targetLabel}`
  };
}

/**
 * Returns true if a failed/corrupted packet may trigger an outgoing NACK.
 * Control packets (ACK, NACK, RSVD) NEVER trigger a reply.
 */
export function maySendNackForError(errorMeta, hasPendingTx = false) {
  if (hasPendingTx) return false;
  if (!errorMeta) return false;
  const pktType = errorMeta.packetType;
  if (pktType === PKT_ACK || pktType === PKT_NACK || pktType === PKT_RSVD) {
    return false;
  }
  return true;
}

/**
 * Checks whether an incoming ACK/NACK matches the currently active Stop-and-Wait TX.
 * For HEADER_FAIL NACKs where the receiver couldn't read the header, seqId === 0 acts as wildcard.
 */
export function doesControlMatchPending(pkt, pendingTx) {
  if (!pkt || !pendingTx) return false;
  if (pkt.packetType === PKT_ACK) {
    return pkt.seqId === pendingTx.seqId;
  }
  if (pkt.packetType === PKT_NACK) {
    if (pkt.seqId === pendingTx.seqId) return true;
    if (
      (pkt.reasonCode === NACK_REASON.HEADER_FAIL || pkt.reasonCode === NACK_REASON.WEAK_SIGNAL) &&
      pkt.seqId === 0
    ) {
      return true;
    }
    return false;
  }
  return false;
}

/**
 * Tracks outgoing sequence IDs (1..255; 0 reserved for unknown seqId on HEADER_FAIL)
 * and bounded recent (senderId, seqId) deduplication on the receiver.
 */
export class ArqSessionTracker {
  constructor(dedupLimit = ARQ_DEDUP_LIMIT) {
    this.seqCounter = 0; // Incremented to 1..255
    this.dedupLimit = dedupLimit;
    this.seenKeys = [];
    this.seenSet = new Set();
  }

  nextSeqId() {
    this.seqCounter = (this.seqCounter % 255) + 1;
    return this.seqCounter;
  }

  hasSeen(senderId, seqId) {
    if (seqId === null || seqId === undefined) return false;
    return this.seenSet.has(`${senderId & 0x0f}:${seqId & 0xff}`);
  }

  markSeen(senderId, seqId) {
    if (seqId === null || seqId === undefined) return;
    const key = `${senderId & 0x0f}:${seqId & 0xff}`;
    if (this.seenSet.has(key)) return;
    this.seenSet.add(key);
    this.seenKeys.push(key);
    while (this.seenKeys.length > this.dedupLimit) {
      const oldest = this.seenKeys.shift();
      this.seenSet.delete(oldest);
    }
  }

  reset() {
    this.seenKeys = [];
    this.seenSet.clear();
  }
}
