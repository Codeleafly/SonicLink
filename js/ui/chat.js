/**
 * Chat Feed Renderer with Telemetry Badges & Bat-Detector "Hear Wave" Replay Button.
 */
export class ChatFeedUI {
  constructor(feedEl) {
    this.feedEl = feedEl;
  }

  addSystemMessage(text) {
    const row = document.createElement('div');
    row.className = 'msg-row system';

    const bubble = document.createElement('div');
    bubble.className = 'msg-bubble';
    bubble.textContent = text;

    row.appendChild(bubble);
    this.feedEl.appendChild(row);
    this._scrollToBottom();
  }

  addMessage({ direction, text, time, telemetry = {}, onHearWave = null }) {
    const row = document.createElement('div');
    row.className = `msg-row ${direction}`;

    const bubble = document.createElement('div');
    bubble.className = 'msg-bubble';
    bubble.textContent = text;

    const meta = document.createElement('div');
    meta.className = 'msg-meta';

    const timeSpan = document.createElement('span');
    timeSpan.textContent = time || new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    meta.appendChild(timeSpan);

    if (telemetry.senderLabel) {
      const badge = document.createElement('span');
      badge.className = 'telemetry-badge';
      badge.textContent = telemetry.senderLabel;
      meta.appendChild(badge);
    }

    if (typeof telemetry.crcValid === 'boolean') {
      const crcBadge = document.createElement('span');
      crcBadge.className = `telemetry-badge ${telemetry.crcValid ? 'ok' : 'fixed'}`;
      crcBadge.textContent = telemetry.crcValid ? 'CRC OK' : 'CRC WARN';
      meta.appendChild(crcBadge);
    }

    if (telemetry.correctedBits > 0) {
      const fixBadge = document.createElement('span');
      fixBadge.className = 'telemetry-badge fixed';
      const rescueText = telemetry.softRescued > 0 ? ` (${telemetry.softRescued} Chase-2)` : '';
      fixBadge.textContent = `${telemetry.correctedBits} bit${telemetry.correctedBits > 1 ? 's' : ''} fixed${rescueText}`;
      meta.appendChild(fixBadge);
    }

    if (telemetry.syncMethod) {
      const syncBadge = document.createElement('span');
      syncBadge.className = 'telemetry-badge';
      syncBadge.textContent = telemetry.syncMethod;
      meta.appendChild(syncBadge);
    }

    if (telemetry.mrcPayloadUsed) {
      const mrcBadge = document.createElement('span');
      mrcBadge.className = 'telemetry-badge ok mrc-badge';
      mrcBadge.textContent = '2x MRC';
      meta.appendChild(mrcBadge);
    }

    if (telemetry.bps) {
      const bpsBadge = document.createElement('span');
      bpsBadge.className = 'telemetry-badge';
      bpsBadge.textContent = `${telemetry.bps} bps`;
      meta.appendChild(bpsBadge);
    }

    if (telemetry.snrDb !== undefined) {
      const snrBadge = document.createElement('span');
      snrBadge.className = 'telemetry-badge';
      snrBadge.textContent = `${telemetry.snrDb} dB`;
      meta.appendChild(snrBadge);
    }

    if (Number.isFinite(telemetry.freqOffsetHz) && Math.abs(telemetry.freqOffsetHz) >= 4) {
      const dfVal = Math.round(telemetry.freqOffsetHz);
      const dfBadge = document.createElement('span');
      dfBadge.className = 'telemetry-badge';
      dfBadge.title = 'Auto-compensated carrier frequency / Doppler offset';
      dfBadge.textContent = `Δf ${dfVal > 0 ? '+' : ''}${dfVal}Hz`;
      meta.appendChild(dfBadge);
    }

    if (telemetry.statusText) {
      const statusBadge = document.createElement('span');
      statusBadge.className = `telemetry-badge arq-status-badge ${telemetry.statusKind || ''}`.trim();
      statusBadge.textContent = telemetry.statusText;
      meta.appendChild(statusBadge);
    }

    if (typeof onHearWave === 'function') {
      const hearBtn = document.createElement('button');
      hearBtn.type = 'button';
      hearBtn.className = 'hear-wave-btn';
      hearBtn.textContent = '▶ Hear Wave';
      hearBtn.title = 'Play pitch-shifted audible version of this ultrasonic wave';
      hearBtn.addEventListener('click', onHearWave);
      meta.appendChild(hearBtn);
    }

    row.appendChild(bubble);
    row.appendChild(meta);
    this.feedEl.appendChild(row);
    this._scrollToBottom();
    return row;
  }

  /**
   * Live-updates an outgoing message bubble's ARQ delivery status badge
   * (e.g., "Waiting ACK..." -> "Retry 1/2 (CRC fail → 2× MRC)" -> "✓✓ ACK · 18 dB").
   */
  updateMessageStatus(msgEl, status = {}) {
    if (!msgEl) return;
    const meta = msgEl.querySelector('.msg-meta');
    if (!meta) return;

    let statusBadge = meta.querySelector('.arq-status-badge');
    if (!status.text) {
      if (statusBadge) statusBadge.remove();
      return;
    }

    if (!statusBadge) {
      statusBadge = document.createElement('span');
      const hearBtn = meta.querySelector('.hear-wave-btn');
      if (hearBtn) {
        meta.insertBefore(statusBadge, hearBtn);
      } else {
        meta.appendChild(statusBadge);
      }
    }

    statusBadge.className = `telemetry-badge arq-status-badge ${status.kind || ''}`.trim();
    statusBadge.textContent = status.text;

    if (status.mrcPayloadUsed && !meta.querySelector('.mrc-badge')) {
      const mrcBadge = document.createElement('span');
      mrcBadge.className = 'telemetry-badge ok mrc-badge';
      mrcBadge.textContent = '2x MRC';
      meta.insertBefore(mrcBadge, statusBadge);
    }

    this._scrollToBottom();
  }

  _scrollToBottom() {
    this.feedEl.scrollTop = this.feedEl.scrollHeight;
  }
}
