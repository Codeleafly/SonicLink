/**
 * Chat Feed Renderer with Telemetry Badges (CRC, Auto-Fixed Bits, SNR, Throughput).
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

  addMessage({ direction, text, time, telemetry = {} }) {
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

    if (telemetry.mrcHeaderUsed) {
      const mrcBadge = document.createElement('span');
      mrcBadge.className = 'telemetry-badge';
      mrcBadge.textContent = 'MRC';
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

    row.appendChild(bubble);
    row.appendChild(meta);
    this.feedEl.appendChild(row);
    this._scrollToBottom();
  }

  _scrollToBottom() {
    this.feedEl.scrollTop = this.feedEl.scrollHeight;
  }
}
