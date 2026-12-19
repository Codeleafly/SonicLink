import {
  encodePacket,
  encodeAckPacket,
  encodeNackPacket,
  buildPipelineInspect,
  PKT_ACK,
  PKT_NACK,
  PKT_RSVD,
  NACK_REASON,
  NACK_REASON_LABELS
} from './protocol/packet.js';
import {
  ARQ_TURNAROUND_MS,
  ARQ_MAX_RETRIES,
  computeArqTimeoutMs,
  decideRetryStrategy,
  maySendNackForError,
  doesControlMatchPending,
  ArqSessionTracker
} from './protocol/arq.js';
import { getProfile, estimateTxStats } from './dsp/config.js';
import { evaluateLinkQuality } from './dsp/link-quality.js';
import { modulatePacket, shiftUltrasonicToAudible } from './dsp/modulator.js';
import { AcousticDemodulator } from './dsp/demodulator.js';
import { AcousticAudioEngine } from './audio/engine.js';
import { ThemeManager } from './ui/theme.js';
import { WaveLabVisualizer } from './ui/visualizer.js';
import { ChatFeedUI } from './ui/chat.js';
import { showSnackbar, openModal, initModalCloseHandlers, shareCurrentLink } from './ui/modals.js';

const PROFILE_ORDER = ['standard', 'longrange', 'turbo8'];
const PROFILE_DESCS = {
  standard: 'Balanced 4-channel ultrasonic link (14.6–16.5 kHz, 222 coded bps).',
  longrange: '2 channels + 50 ms integration + 2× MRC payload (+9 dB range margin!).',
  turbo8: '8 parallel channels in 14.2–16.7 kHz for 2× close-range speed (444 coded bps).'
};

/**
 * SonicLink v0.0.2 Application Coordinator (Pure Ultrasonic + Two-Way Auto-ARQ).
 */
class SonicLinkApp {
  constructor() {
    this.profileId = localStorage.getItem('soniclink-profile') || 'standard';
    const savedGain = Number(localStorage.getItem('soniclink-gain-v2'));
    this.gain = Number.isFinite(savedGain) && savedGain >= 0.25 && savedGain <= 0.80 ? savedGain : 0.62;
    const savedId = Number(localStorage.getItem('soniclink-sender-id'));
    this.senderId = Number.isInteger(savedId) && savedId >= 1 && savedId <= 15
      ? savedId
      : (Math.floor(Math.random() * 14) + 1);
    localStorage.setItem('soniclink-sender-id', String(this.senderId));

    // Core ARQ Preferences (default ON when Mic is active; auto-OFF when Mic is off)
    this.arqEnabled = this._readBool('soniclink-arq-v1', true);
    this.arqEscalate = this._readBool('soniclink-arq-escalate-v1', true);
    this.arqTracker = new ArqSessionTracker();
    this.pendingTx = null;
    this._arqReplyTimer = null;
    this._arqReplyType = null;
    this._arqReplyInFlight = false;
    this._loopbackSuppressNackUntil = 0;

    // Experimental Feature Flags (Auto-Detect RX ON by default!)
    this.exp = {
      autoDetect: this._readBool('soniclink-exp-auto', true),
      matchedFilter: this._readBool('soniclink-exp-mf', true),
      repeatBody: this._readBool('soniclink-exp-repeat', getProfile(this.profileId).defaultRepeatPayload),
      chimes: this._readBool('soniclink-exp-chimes', true),
      haptics: this._readBool('soniclink-exp-haptics', true),
      batReplay: this._readBool('soniclink-exp-bat', true),
      debugLog: this._readBool('soniclink-exp-debug', false)
    };

    this.packetsOkCount = 0;
    this.totalFixedBits = 0;
    this._lastLevelUiTime = 0;
    this.debugLines = [];
    this.recommendedProfileId = this.profileId;
    this._lastNoiseFloorDbfs = null;
    this._lastChannelSnrDb = [];
    this._stressRunning = false;
    this.stats = this._createEmptyStats();

    this.themeManager = new ThemeManager();
    this.chatUI = new ChatFeedUI(document.getElementById('chat-feed'));
    this.visualizer = new WaveLabVisualizer({
      spectrumCanvas: document.getElementById('canvas-spectrum'),
      waterfallCanvas: document.getElementById('canvas-waterfall'),
      waveCanvas: document.getElementById('canvas-wave'),
      profileId: this.profileId
    });

    this.demodulator = new AcousticDemodulator({
      profileId: this.profileId,
      autoDetect: this.exp.autoDetect,
      useMatchedFilter: this.exp.matchedFilter,
      onAutoDetected: (detectedId) => {
        const detProfile = getProfile(detectedId);
        this.visualizer.setProfile(detectedId);
        document.getElementById('lab-band-tag').textContent = `${detProfile.shortTag} (AUTO)`;
        document.getElementById('label-auto-rx').textContent = `RX: Auto → ${detProfile.channelCount}-Ch`;
      },
      onInputLevel: (dbfs) => {
        if (this.demodulator.state === 'IDLE' && Number.isFinite(dbfs)) {
          this._lastNoiseFloorDbfs = this._lastNoiseFloorDbfs === null
            ? dbfs
            : (dbfs < this._lastNoiseFloorDbfs
              ? 0.85 * this._lastNoiseFloorDbfs + 0.15 * dbfs
              : 0.96 * this._lastNoiseFloorDbfs + 0.04 * dbfs);
        }
        const now = performance.now();
        if (now - this._lastLevelUiTime < 140) return;
        this._lastLevelUiTime = now;
        const el = document.getElementById('lab-mic-level');
        if (!el) return;
        const rounded = Math.round(dbfs);
        el.textContent = rounded < -62 ? `${rounded} dBFS (Weak)` : `${rounded} dBFS`;
        el.style.color = rounded < -62
          ? 'var(--md-sys-color-warning)'
          : 'var(--md-sys-color-primary)';
        this._updateLinkAdvisor();
      },
      onCsiUpdate: (csi) => {
        this._lastChannelSnrDb = csi;
        this.visualizer.updateCsi(csi);
      },
      onDebug: (msg) => this._appendDebug(msg),
      onSync: ({ method, freqOffsetHz }) => {
        const dfStr = Number.isFinite(freqOffsetHz) && Math.abs(freqOffsetHz) >= 4
          ? ` · Δf ${freqOffsetHz > 0 ? '+' : ''}${Math.round(freqOffsetHz)}Hz`
          : '';
        document.getElementById('lab-rx-state').textContent = `LOCKED (${method}${dfStr})`;
      },
      onProgress: ({ receivedSymbols, totalSymbols, snrDb }) => {
        document.getElementById('lab-rx-state').textContent = `DECODING ${receivedSymbols}/${totalSymbols}`;
        document.getElementById('metric-snr').textContent = `${snrDb.toFixed(1)} dB`;
      },
      onError: (reason, errorMeta) => {
        document.getElementById('lab-rx-state').textContent = 'LISTENING';
        showSnackbar(reason, 2200);
        this._handleDemodError(reason, errorMeta);
      },
      onPacket: (pkt) => this._handleDecodedPacket(pkt)
    });

    this.audioEngine = new AcousticAudioEngine({
      onAudioChunk: (chunk) => {
        this.visualizer.pushAudioFrame(chunk);
        this.demodulator.pushSamples(chunk);
      },
      onTxStateChange: (active, modulated) => {
        const dot = document.getElementById('dot-mic');
        if (active) {
          dot.classList.add('tx');
          document.getElementById('lab-rx-state').textContent = 'TRANSMITTING';
          if (!this.audioEngine.isListening && modulated?.samples) {
            this._previewTxInVisualizer(modulated.samples);
          }
        } else {
          dot.classList.remove('tx');
          document.getElementById('lab-rx-state').textContent = this.audioEngine.isListening
            ? 'LISTENING'
            : 'MIC OFF';
        }
      },
      onRxStateChange: (listening, sampleRate) => {
        this.demodulator.setSampleRate(sampleRate);
        this.visualizer.setSampleRate(sampleRate);
        this._updateMicChip(listening);
        if (!listening) {
          this._cancelPendingArq('Mic turned off');
        }
        this._updateArqSettingsUI();
        this._refreshComposerEstimate();
      }
    });

    this._bindEvents();
    this._initNavigation();
    this._initOfflineAndNetworkStatus();
    this._updateAutoRxUI();
    this._updateProfileUI();
    this._updateArqSettingsUI();
    this._refreshComposerEstimate();
    this._updateDebugVisibility();
    this._updateSessionStatsUI();
    this._updateLinkAdvisor();
    this.visualizer.start();

    this.chatUI.addSystemMessage(
      'Welcome to SonicLink v0.0.2! Smart Auto-Detect RX, Carrier Drift Compensation, and Two-Way Auto-ARQ (when Mic is ON) are ready — receive 2-Ch, 4-Ch, or 8-Ch waves automatically!'
    );
  }

  _createEmptyStats() {
    return {
      okCount: 0,
      failCount: 0,
      arqRetries: 0,
      snrSum: 0,
      snrCount: 0,
      fixedSum: 0,
      bestEffectiveBps: 0,
      csvRows: []
    };
  }

  _recordTelemetryEvent(row) {
    const entry = {
      timestamp: new Date().toISOString(),
      event: row.event || 'RX_OK',
      profile: row.profile || this.profileId,
      channelCount: row.channelCount ?? getProfile(row.profile || this.profileId).channelCount,
      syncMethod: row.syncMethod || '',
      snrDb: Number.isFinite(row.snrDb) ? Number(row.snrDb.toFixed(1)) : '',
      freqOffsetHz: Number.isFinite(row.freqOffsetHz) ? Math.round(row.freqOffsetHz) : 0,
      codedBps: Number.isFinite(row.codedBps) ? Math.round(row.codedBps) : '',
      effectiveBps: Number.isFinite(row.effectiveBps) ? Math.round(row.effectiveBps) : '',
      correctedBits: Number.isFinite(row.correctedBits) ? row.correctedBits : 0,
      softRescued: Number.isFinite(row.softRescued) ? row.softRescued : 0,
      crcValid: typeof row.crcValid === 'boolean' ? row.crcValid : '',
      retries: Number.isFinite(row.retries) ? row.retries : 0,
      mrcPayload: Boolean(row.mrcPayload)
    };

    this.stats.csvRows.push(entry);
    if (this.stats.csvRows.length > 500) this.stats.csvRows.shift();

    if (entry.event === 'RX_OK' || entry.event === 'STRESS_OK') {
      this.stats.okCount++;
      this.stats.fixedSum += entry.correctedBits;
      if (Number.isFinite(row.snrDb)) {
        this.stats.snrSum += row.snrDb;
        this.stats.snrCount++;
      }
      if (Number.isFinite(row.effectiveBps) && row.effectiveBps > this.stats.bestEffectiveBps) {
        this.stats.bestEffectiveBps = Math.round(row.effectiveBps);
      }
    } else if (entry.event === 'CRC_FAIL' || entry.event === 'HEADER_FAIL' || entry.event === 'WEAK_SIGNAL' || entry.event === 'STRESS_FAIL') {
      this.stats.failCount++;
      if (Number.isFinite(row.snrDb)) {
        this.stats.snrSum += row.snrDb;
        this.stats.snrCount++;
      }
    } else if (entry.event === 'ARQ_RETRY') {
      this.stats.arqRetries++;
    }

    this._updateSessionStatsUI();
    this._updateLinkAdvisor();
  }

  _updateSessionStatsUI() {
    const total = this.stats.okCount + this.stats.failCount;
    const rateEl = document.getElementById('stat-success-rate');
    const snrEl = document.getElementById('stat-avg-snr');
    const retryEl = document.getElementById('stat-arq-retries');
    const bpsEl = document.getElementById('stat-best-bps');
    const countEl = document.getElementById('stats-row-count');

    if (rateEl) rateEl.textContent = total > 0 ? `${Math.round((this.stats.okCount / total) * 100)}%` : '--%';
    if (snrEl) snrEl.textContent = this.stats.snrCount > 0 ? `${(this.stats.snrSum / this.stats.snrCount).toFixed(1)} dB` : '-- dB';
    if (retryEl) retryEl.textContent = String(this.stats.arqRetries);
    if (bpsEl) bpsEl.textContent = this.stats.bestEffectiveBps > 0 ? `${this.stats.bestEffectiveBps} bps` : '-- bps';
    if (countEl) countEl.textContent = `${this.stats.csvRows.length} event${this.stats.csvRows.length === 1 ? '' : 's'}`;
  }

  _updateLinkAdvisor() {
    const scoreEl = document.getElementById('advisor-score');
    const gradeEl = document.getElementById('advisor-grade-pill');
    const noiseEl = document.getElementById('advisor-noise');
    const tiltEl = document.getElementById('advisor-tilt');
    const recEl = document.getElementById('advisor-rec-tag');
    const reasonEl = document.getElementById('advisor-reason');
    const btnEl = document.getElementById('btn-use-recommended');
    if (!scoreEl || !gradeEl || !btnEl) return;

    const total = this.stats.okCount + this.stats.failCount;
    const hasData = total > 0 || this._lastChannelSnrDb.length > 0 || this._lastNoiseFloorDbfs !== null;
    if (!hasData) {
      scoreEl.textContent = '--';
      gradeEl.textContent = 'Waiting';
      gradeEl.className = 'advisor-pill neutral';
      if (noiseEl) noiseEl.textContent = 'Room: --';
      if (tiltEl) tiltEl.textContent = 'Tilt: -- dB';
      if (recEl) recEl.textContent = `Rec: ${getProfile(this.profileId).channelCount}-Ch`;
      if (reasonEl) reasonEl.textContent = 'Send, receive, or run Stress Test to evaluate live acoustic conditions.';
      btnEl.disabled = true;
      btnEl.textContent = 'Use Recommended';
      return;
    }

    const avgSnr = this.stats.snrCount > 0 ? this.stats.snrSum / this.stats.snrCount : null;
    const successRatePct = total > 0 ? (this.stats.okCount / total) * 100 : null;
    const avgFixedBits = this.stats.okCount > 0 ? this.stats.fixedSum / this.stats.okCount : 0;

    const advice = evaluateLinkQuality({
      snrDb: avgSnr,
      channelSnrDb: this._lastChannelSnrDb,
      noiseFloorDbfs: this._lastNoiseFloorDbfs,
      successRatePct,
      avgFixedBits
    });

    this.recommendedProfileId = advice.recommendedProfile;
    const recProfile = getProfile(advice.recommendedProfile);

    scoreEl.textContent = String(advice.score);
    gradeEl.textContent = advice.grade;
    gradeEl.className = `advisor-pill ${advice.grade.toLowerCase()}`;
    if (noiseEl) noiseEl.textContent = `Room: ${advice.roomNoise}`;
    if (tiltEl) tiltEl.textContent = `Tilt: ${advice.channelTiltDb.toFixed(1)} dB`;
    if (recEl) {
      recEl.textContent = `Rec: ${recProfile.channelCount}-Ch ${recProfile.id === 'longrange' ? 'Range' : recProfile.id === 'turbo8' ? 'Turbo' : 'Fast'}`;
    }
    if (reasonEl) reasonEl.textContent = advice.reason;

    const alreadyUsing = this.profileId === advice.recommendedProfile;
    btnEl.disabled = alreadyUsing;
    btnEl.textContent = alreadyUsing
      ? `Active (${recProfile.channelCount}-Ch)`
      : `Use Recommended (${recProfile.channelCount}-Ch)`;
  }

  _exportSessionCsv() {
    if (this.stats.csvRows.length === 0) {
      showSnackbar('No telemetry events yet — send a packet or run Stress Test first.');
      return;
    }
    const headers = [
      'timestamp',
      'event',
      'profile',
      'channelCount',
      'syncMethod',
      'snrDb',
      'freqOffsetHz',
      'codedBps',
      'effectiveBps',
      'correctedBits',
      'softRescued',
      'crcValid',
      'retries',
      'mrcPayload'
    ];
    const escapeCsv = (val) => {
      if (typeof val === 'number' && Number.isFinite(val)) {
        return String(val);
      }
      let s = String(val ?? '');
      // Neutralize spreadsheet formula prefixes on non-numeric strings
      if (/^[=+\-@\t\r]/.test(s)) {
        s = `'${s}`;
      }
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [headers.join(',')];
    for (const row of this.stats.csvRows) {
      lines.push(headers.map((k) => escapeCsv(row[k])).join(','));
    }
    const blob = new Blob([lines.join('\n') + '\n'], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `soniclink-telemetry-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showSnackbar(`Exported ${this.stats.csvRows.length} telemetry row(s) to CSV.`);
  }

  _resetSessionStats() {
    this.stats = this._createEmptyStats();
    this._lastChannelSnrDb = [];
    this.packetsOkCount = 0;
    this.totalFixedBits = 0;
    document.getElementById('metric-fixed').textContent = '0';
    document.getElementById('metric-packets').textContent = '0';
    document.getElementById('metric-snr').textContent = '-- dB';
    document.getElementById('metric-bps').textContent = '-- bps';
    this.visualizer.clearWaterfall(true);
    this._updateSessionStatsUI();
    this._updateLinkAdvisor();
    showSnackbar('Session telemetry stats reset.');
  }

  _readBool(key, fallback) {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : raw === 'true';
  }

  _appendDebug(line) {
    const ts = new Date().toLocaleTimeString([], { hour12: false });
    this.debugLines.push(`[${ts}] ${line}`);
    if (this.debugLines.length > 30) this.debugLines.shift();
    const out = document.getElementById('debug-log-output');
    if (out) {
      out.textContent = this.debugLines.join('\n');
      out.scrollTop = out.scrollHeight;
    }
  }

  _updateDebugVisibility() {
    const card = document.getElementById('debug-log-card');
    if (card) card.style.display = this.exp.debugLog ? 'block' : 'none';
  }

  _isArqActive() {
    return Boolean(this.arqEnabled && this.audioEngine.isListening);
  }

  _isArqEscalateActive() {
    return Boolean(this._isArqActive() && this.arqEscalate);
  }

  _updateArqSettingsUI() {
    const micOn = this.audioEngine.isListening;
    const rowArq = document.getElementById('row-auto-arq');
    const rowEsc = document.getElementById('row-arq-escalate');
    const pill = document.getElementById('arq-status-pill');
    const desc = document.getElementById('arq-status-desc');
    const escDesc = document.getElementById('arq-escalate-desc');
    const cbArq = document.getElementById('setting-auto-arq');
    const cbEsc = document.getElementById('setting-arq-escalate');

    if (cbArq) cbArq.checked = this.arqEnabled;
    if (cbEsc) {
      cbEsc.checked = this.arqEscalate;
      cbEsc.disabled = !micOn || !this.arqEnabled;
    }

    if (!micOn) {
      rowArq?.classList.add('is-inactive');
      rowEsc?.classList.add('is-inactive');
      if (pill) {
        pill.className = 'arq-status-pill paused';
        pill.textContent = 'Mic Off';
      }
      if (desc) {
        desc.textContent = this.arqEnabled
          ? 'Inactive — turn on Mic to enable automatic ACK/NACK & retries'
          : 'Off — disabled manually (Mic is also off)';
      }
      if (escDesc) {
        escDesc.textContent = 'Inactive — requires Mic ON and Auto-ARQ enabled';
      }
    } else if (this.arqEnabled) {
      rowArq?.classList.remove('is-inactive');
      rowEsc?.classList.toggle('is-inactive', !this.arqEscalate);
      if (pill) {
        pill.className = 'arq-status-pill active';
        pill.textContent = 'Active';
      }
      if (desc) {
        desc.textContent = '2-way ACK/NACK handshake & automatic retries active';
      }
      if (escDesc) {
        escDesc.textContent = this.arqEscalate
          ? 'Auto-escalates retries to 2× MRC / 2-Ch Long-Range on NACK or timeout'
          : 'Off — retries stay on your current TX profile';
      }
    } else {
      rowArq?.classList.remove('is-inactive');
      rowEsc?.classList.add('is-inactive');
      if (pill) {
        pill.className = 'arq-status-pill';
        pill.textContent = 'Off';
      }
      if (desc) {
        desc.textContent = 'Disabled — messages send one-way without waiting for ACK';
      }
      if (escDesc) {
        escDesc.textContent = 'Inactive — enable Two-Way Auto-ARQ Handshake first';
      }
    }
  }

  _refreshComposerEstimate() {
    const msgInput = document.getElementById('msg-input');
    const charCount = document.getElementById('char-count');
    const txEstimate = document.getElementById('tx-estimate');
    if (!msgInput || !charCount || !txEstimate) return;

    const text = msgInput.value;
    const rawBytes = new TextEncoder().encode(text).length;
    const arqOverhead = this._isArqActive() ? 1 : 0;
    const bytes = rawBytes > 0 ? rawBytes + arqOverhead : 0;
    charCount.textContent = `${text.length}/140`;
    if (bytes > 0) {
      const est = estimateTxStats(bytes, this.profileId, this.exp.repeatBody);
      txEstimate.textContent = `~${(est.totalMs / 1000).toFixed(2)}s · ${est.codedBps} bps · ${est.symbolCount} sym${est.repeatPayload ? ' · 2x MRC' : ''}${this._isArqActive() ? ' · ARQ' : ''}`;
    } else {
      txEstimate.textContent = `Ready · Ultrasonic ${getProfile(this.profileId).label}${this._isArqActive() ? ' · Auto-ARQ' : ''}`;
    }
  }

  _bindEvents() {
    initModalCloseHandlers();

    const msgInput = document.getElementById('msg-input');
    msgInput.addEventListener('input', () => {
      msgInput.style.height = 'auto';
      msgInput.style.height = `${Math.min(96, msgInput.scrollHeight)}px`;
      this._refreshComposerEstimate();
    });

    msgInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this._sendCurrentMessage();
      }
    });

    document.getElementById('btn-send').addEventListener('click', () => this._sendCurrentMessage());

    document.querySelectorAll('.preset-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        msgInput.value = chip.getAttribute('data-text') || '';
        msgInput.dispatchEvent(new Event('input'));
        this._sendCurrentMessage();
      });
    });

    document.getElementById('chip-mic').addEventListener('click', () => this._toggleMic());
    document.getElementById('chip-auto-rx').addEventListener('click', () => {
      this._setAutoDetect(!this.exp.autoDetect);
    });
    document.getElementById('chip-profile').addEventListener('click', () => {
      const idx = (PROFILE_ORDER.indexOf(this.profileId) + 1) % PROFILE_ORDER.length;
      this._setProfile(PROFILE_ORDER[idx]);
    });
    document.getElementById('chip-self-test').addEventListener('click', () => this._runLoopbackTest());

    document.getElementById('btn-share-link').addEventListener('click', () => shareCurrentLink());
    document.getElementById('btn-banner-share').addEventListener('click', () => shareCurrentLink());

    document.getElementById('btn-theme-toggle').addEventListener('click', () => {
      const mode = this.themeManager.toggleTheme();
      showSnackbar(`Switched to ${mode} theme`);
    });

    document.getElementById('btn-settings').addEventListener('click', () => openModal('modal-settings'));

    document.getElementById('btn-clear-debug')?.addEventListener('click', () => {
      this.debugLines = [];
      const out = document.getElementById('debug-log-output');
      if (out) out.textContent = 'Log cleared.';
    });

    document.getElementById('btn-use-recommended')?.addEventListener('click', () => {
      if (this.recommendedProfileId && this.recommendedProfileId !== this.profileId) {
        this._setProfile(this.recommendedProfileId);
      }
    });

    document.getElementById('btn-stress-test')?.addEventListener('click', () => {
      this._runStressTestDriftVoice();
    });

    document.getElementById('btn-export-csv')?.addEventListener('click', () => {
      this._exportSessionCsv();
    });

    document.getElementById('btn-reset-stats')?.addEventListener('click', () => {
      this._resetSessionStats();
    });

    const gainSlider = document.getElementById('setting-gain');
    gainSlider.value = String(Math.round(this.gain * 100));
    gainSlider.addEventListener('input', () => {
      this.gain = Number(gainSlider.value) / 100;
      localStorage.setItem('soniclink-gain-v2', String(this.gain));
    });

    const echoGuardToggle = document.getElementById('setting-echo-guard');
    echoGuardToggle.addEventListener('change', () => {
      this.audioEngine.echoGuardEnabled = echoGuardToggle.checked;
    });

    document.getElementById('btn-calibrate').addEventListener('click', () => {
      this.demodulator.resetNoiseFloor();
      showSnackbar('Room noise floor recalibrated!');
    });

    // Core Auto-ARQ & Adaptive Link Recovery Settings (coupled to Mic state)
    const arqToggle = document.getElementById('setting-auto-arq');
    if (arqToggle) {
      arqToggle.checked = this.arqEnabled;
      arqToggle.addEventListener('change', () => {
        this.arqEnabled = arqToggle.checked;
        localStorage.setItem('soniclink-arq-v1', String(this.arqEnabled));
        if (!this.arqEnabled) {
          this._cancelPendingArq('Auto-ARQ disabled');
        }
        this._updateArqSettingsUI();
        this._refreshComposerEstimate();
        if (this.arqEnabled && !this.audioEngine.isListening) {
          showSnackbar('Auto-ARQ saved ON — turn on Mic to activate.');
        } else {
          showSnackbar(`Two-Way Auto-ARQ: ${this.arqEnabled ? 'ON' : 'OFF'}`);
        }
      });
    }

    const arqEscalateToggle = document.getElementById('setting-arq-escalate');
    if (arqEscalateToggle) {
      arqEscalateToggle.checked = this.arqEscalate;
      arqEscalateToggle.addEventListener('change', () => {
        this.arqEscalate = arqEscalateToggle.checked;
        localStorage.setItem('soniclink-arq-escalate-v1', String(this.arqEscalate));
        this._updateArqSettingsUI();
        showSnackbar(`Adaptive Link Recovery: ${this.arqEscalate ? 'ON' : 'OFF'}`);
      });
    }

    // Experimental Feature Controls
    document.querySelectorAll('[data-profile-choice]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this._setProfile(btn.getAttribute('data-profile-choice'));
      });
    });

    this._wireExpToggle('exp-auto-detect', 'soniclink-exp-auto', 'autoDetect', (on) => {
      this._setAutoDetect(on, true);
    });
    this._wireExpToggle('exp-matched-filter', 'soniclink-exp-mf', 'matchedFilter', (on) => {
      this.demodulator.setMatchedFilter(on);
      showSnackbar(`Chirp Matched-Filter Sync: ${on ? 'ON' : 'OFF (Goertzel)'}`);
    });
    this._wireExpToggle('exp-repeat-body', 'soniclink-exp-repeat', 'repeatBody', (on) => {
      this._refreshComposerEstimate();
      showSnackbar(`Payload 2× MRC Repetition: ${on ? 'ON (+3 dB)' : 'OFF'}`);
    });
    this._wireExpToggle('exp-chimes', 'soniclink-exp-chimes', 'chimes');
    this._wireExpToggle('exp-haptics', 'soniclink-exp-haptics', 'haptics');
    this._wireExpToggle('exp-bat-replay', 'soniclink-exp-bat', 'batReplay');
    this._wireExpToggle('exp-debug-log', 'soniclink-exp-debug', 'debugLog', () => {
      this._updateDebugVisibility();
    });

    document.querySelectorAll('#seed-swatches .swatch-btn').forEach((btn) => {
      const hue = Number(btn.getAttribute('data-hue'));
      btn.classList.toggle('active', hue === this.themeManager.hue);
      btn.addEventListener('click', () => {
        document.querySelectorAll('#seed-swatches .swatch-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        this.themeManager.setHue(hue);
      });
    });
  }

  _wireExpToggle(elId, storageKey, propName, onChange) {
    const el = document.getElementById(elId);
    if (!el) return;
    el.checked = this.exp[propName];
    el.addEventListener('change', () => {
      this.exp[propName] = el.checked;
      localStorage.setItem(storageKey, String(el.checked));
      if (onChange) onChange(el.checked);
    });
  }

  _initNavigation() {
    const navButtons = document.querySelectorAll('[data-nav]');
    const panels = {
      chat: document.getElementById('panel-chat'),
      lab: document.getElementById('panel-lab'),
      guide: document.getElementById('panel-guide')
    };

    navButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.getAttribute('data-nav');
        navButtons.forEach((b) => b.classList.toggle('active', b === btn));
        Object.entries(panels).forEach(([key, panel]) => {
          panel.classList.toggle('active', key === target);
        });
      });
    });

    const desktopTabs = document.querySelectorAll('[data-desktop-tab]');
    desktopTabs.forEach((tab) => {
      tab.addEventListener('click', () => {
        const target = tab.getAttribute('data-desktop-tab');
        desktopTabs.forEach((t) => t.classList.toggle('active', t === tab));
        panels.lab.classList.toggle('desktop-right-active', target === 'lab');
        panels.guide.classList.toggle('desktop-right-active', target === 'guide');
      });
    });
  }

  async _initOfflineAndNetworkStatus() {
    const offlineChip = document.getElementById('chip-offline');
    const netChip = document.getElementById('chip-network');

    const updateNet = () => {
      if (navigator.onLine) {
        netChip.textContent = 'Network: Online';
        netChip.className = 'chip';
      } else {
        netChip.textContent = 'Airplane / Offline Mode';
        netChip.className = 'chip success';
      }
    };
    window.addEventListener('online', updateNet);
    window.addEventListener('offline', updateNet);
    updateNet();

    if ('serviceWorker' in navigator) {
      try {
        await navigator.serviceWorker.register('./sw.js');
        offlineChip.style.display = 'inline-flex';
      } catch (err) {
        console.warn('Service Worker registration failed:', err);
      }
    }
  }

  async _toggleMic() {
    try {
      if (this.audioEngine.isListening) {
        this.audioEngine.stopListening();
        showSnackbar('Microphone receiver stopped.');
      } else {
        const sr = await this.audioEngine.startListening();
        this.demodulator.reset();
        showSnackbar(`Listening at ${sr} Hz (${getProfile(this.profileId).shortTag})`);
      }
    } catch (err) {
      showSnackbar(`Mic error: ${err.message}`, 3600);
    }
  }

  _updateMicChip(listening) {
    const chip = document.getElementById('chip-mic');
    const dot = document.getElementById('dot-mic');
    const label = document.getElementById('label-mic');
    const rxState = document.getElementById('lab-rx-state');

    chip.classList.toggle('selected', listening);
    dot.classList.toggle('live', listening);
    label.textContent = listening ? 'Mic Listening' : 'Start Mic Receiver';
    rxState.textContent = listening ? 'LISTENING' : 'MIC OFF';
  }

  _setAutoDetect(enabled, fromCheckbox = false) {
    this.exp.autoDetect = Boolean(enabled);
    localStorage.setItem('soniclink-exp-auto', String(this.exp.autoDetect));
    if (!fromCheckbox) {
      const cb = document.getElementById('exp-auto-detect');
      if (cb) cb.checked = this.exp.autoDetect;
    }
    this.demodulator.setAutoDetect(this.exp.autoDetect);
    this._updateAutoRxUI();
    showSnackbar(
      this.exp.autoDetect
        ? 'Smart Auto-Detect RX ON (2-Ch / 4-Ch / 8-Ch)'
        : `Manual RX locked to ${getProfile(this.profileId).label}`
    );
  }

  _updateAutoRxUI() {
    const chip = document.getElementById('chip-auto-rx');
    const lbl = document.getElementById('label-auto-rx');
    if (!chip || !lbl) return;
    if (this.exp.autoDetect) {
      chip.className = 'chip success';
      lbl.textContent = 'RX: Auto Detect';
    } else {
      chip.className = 'chip';
      lbl.textContent = `RX: ${getProfile(this.profileId).channelCount}-Ch Manual`;
    }
  }

  _setProfile(profileId) {
    this.profileId = profileId;
    const profile = getProfile(profileId);
    localStorage.setItem('soniclink-profile', profileId);

    this.exp.repeatBody = profile.defaultRepeatPayload;
    localStorage.setItem('soniclink-exp-repeat', String(this.exp.repeatBody));
    const repEl = document.getElementById('exp-repeat-body');
    if (repEl) repEl.checked = this.exp.repeatBody;

    this.demodulator.setProfile(profileId);
    this.visualizer.setProfile(profileId);
    this._updateProfileUI();
    this._updateAutoRxUI();
    this._refreshComposerEstimate();
    this._updateLinkAdvisor();
    showSnackbar(`TX Profile: ${profile.label}`);
  }

  _updateProfileUI() {
    const profile = getProfile(this.profileId);
    document.getElementById('label-profile').textContent = `TX: ${profile.channelCount}-Ch ${profile.id === 'longrange' ? 'Range' : profile.id === 'turbo8' ? 'Turbo' : 'Fast'}`;
    document.getElementById('lab-band-tag').textContent = profile.shortTag;
    const descEl = document.getElementById('profile-desc');
    if (descEl) descEl.textContent = PROFILE_DESCS[this.profileId] || '';

    document.querySelectorAll('[data-profile-choice]').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-profile-choice') === this.profileId);
    });
  }

  _makeHearWaveHandler(pkt, profileId) {
    if (!this.exp.batReplay) return null;
    return async () => {
      const sr = this.audioEngine.getSampleRate();
      const mod = modulatePacket(pkt.symbols, { sampleRate: sr, profileId, gain: 0.55 });
      const audible = shiftUltrasonicToAudible(mod.samples, sr, profileId);
      showSnackbar('Playing Bat-Detector pitch-shifted wave (1–3 kHz)...', 1800);
      await this.audioEngine.playAudibleSamples(audible, sr);
    };
  }

  _cancelPendingArq(statusReason = null) {
    if (this._arqReplyTimer) {
      clearTimeout(this._arqReplyTimer);
      this._arqReplyTimer = null;
      this._arqReplyType = null;
    }
    if (this.pendingTx) {
      const pending = this.pendingTx;
      if (pending.timeoutId) {
        clearTimeout(pending.timeoutId);
        pending.timeoutId = null;
      }
      this.pendingTx = null;
      if (statusReason && pending.msgEl) {
        this.chatUI.updateMessageStatus(pending.msgEl, {
          text: statusReason,
          kind: 'pending'
        });
      }
    }
  }

  _scheduleArqTimeout(pending) {
    if (pending.timeoutId) clearTimeout(pending.timeoutId);
    const timeoutMs = computeArqTimeoutMs(pending.profileId);
    pending.timeoutId = setTimeout(() => {
      if (this.pendingTx !== pending) return;
      this._handleArqRetry('TIMEOUT');
    }, timeoutMs);
  }

  _scheduleControlReply({ type, seqId, reasonCode = 0, snrDb = 0, replyProfileId = null, afterChime = false }) {
    if (!this._isArqActive()) return;
    // Never let a stray NACK cancel an already-queued ACK reply
    if (this._arqReplyTimer && this._arqReplyType === PKT_ACK && type === PKT_NACK) {
      this._appendDebug(`ARQ KEEP queued ACK (skipping stray NACK #${seqId})`);
      return;
    }
    if (this._arqReplyTimer) {
      clearTimeout(this._arqReplyTimer);
      this._arqReplyTimer = null;
      this._arqReplyType = null;
    }

    const targetProfileId = replyProfileId || this.profileId;
    const replyRepeat = getProfile(targetProfileId).defaultRepeatPayload;
    const reasonLabel = NACK_REASON_LABELS[reasonCode] || 'ERR';

    this._arqReplyType = type;
    this._arqReplyTimer = setTimeout(async () => {
      this._arqReplyTimer = null;
      this._arqReplyType = null;
      if (!this._isArqActive() || this.audioEngine.isTransmitting || this._arqReplyInFlight) {
        return;
      }
      // Never emit a NACK while we ourselves are awaiting an ACK/NACK reply
      if (type === PKT_NACK && this.pendingTx) {
        return;
      }

      this._arqReplyInFlight = true;
      try {
        const ctrlPkt = type === PKT_ACK
          ? encodeAckPacket(seqId, snrDb, this.senderId, { repeatBody: replyRepeat })
          : encodeNackPacket(seqId, reasonCode, snrDb, this.senderId, { repeatBody: replyRepeat });

        const tag = type === PKT_ACK
          ? `ACK #${seqId}`
          : `NACK #${seqId} (${reasonLabel})`;

        this._appendDebug(
          `ARQ TX ${tag} [${targetProfileId}${replyRepeat ? '+2xMRC' : ''}] snr=${Math.round(snrDb)}dB`
        );

        await this.audioEngine.transmitSymbols(ctrlPkt.symbols, {
          profileId: targetProfileId,
          gain: this.gain
        });

        this.chatUI.addSystemMessage(`Sent ${tag}`);

        if (afterChime && this.exp.chimes && !this.pendingTx && !this._arqReplyTimer) {
          setTimeout(() => {
            if (!this.audioEngine.isTransmitting && !this.pendingTx && !this._arqReplyTimer) {
              this.audioEngine.playChime('rx');
            }
          }, 40);
        }
      } catch (err) {
        this._appendDebug(`ARQ CTRL TX ERR: ${err.message}`);
      } finally {
        this._arqReplyInFlight = false;
      }
    }, ARQ_TURNAROUND_MS);
  }

  async _handleArqRetry(reasonCode) {
    const pending = this.pendingTx;
    if (!pending || pending.txInFlight) return;

    if (pending.timeoutId) {
      clearTimeout(pending.timeoutId);
      pending.timeoutId = null;
    }

    if (!this._isArqActive()) {
      this.pendingTx = null;
      this.chatUI.updateMessageStatus(pending.msgEl, {
        text: 'Sent (Mic off — no ACK wait)',
        kind: 'pending'
      });
      return;
    }

    // Avoid overlapping with an in-flight ACK/NACK or other TX; defer retry briefly
    if (this.audioEngine.isTransmitting || this._arqReplyInFlight) {
      pending.timeoutId = setTimeout(() => {
        if (this.pendingTx !== pending) return;
        this._handleArqRetry(reasonCode);
      }, 250);
      return;
    }

    const decision = decideRetryStrategy({
      currentProfileId: pending.profileId,
      currentRepeatBody: pending.repeatBody,
      reasonCode,
      retryCount: pending.retryCount,
      escalateEnabled: this._isArqEscalateActive()
    });

    if (!decision.shouldRetry) {
      this.pendingTx = null;
      this.chatUI.updateMessageStatus(pending.msgEl, {
        text: 'Unconfirmed',
        kind: 'error'
      });
      this._appendDebug(`ARQ FAIL seq=${pending.seqId} (max retries=${ARQ_MAX_RETRIES} reached)`);
      return;
    }

    pending.retryCount = decision.retryNum;
    pending.profileId = decision.profileId;
    pending.repeatBody = decision.repeatBody;
    pending.txInFlight = true;

    if (decision.escalated) {
      this._appendDebug(
        `ARQ ESCALATE seq=${pending.seqId} -> ${decision.profileId}${decision.repeatBody ? '+2xMRC' : ''}`
      );
    }
    this._appendDebug(
      `ARQ TX seq=${pending.seqId} retry=${decision.retryNum}/${ARQ_MAX_RETRIES} [${decision.profileId}${decision.repeatBody ? '+2xMRC' : ''}]`
    );

    this.chatUI.updateMessageStatus(pending.msgEl, {
      text: `Retry ${decision.retryNum}/${ARQ_MAX_RETRIES} (${decision.shortDesc})`,
      kind: 'fixed',
      mrcPayloadUsed: decision.repeatBody
    });

    this._recordTelemetryEvent({
      event: 'ARQ_RETRY',
      profile: decision.profileId,
      retries: decision.retryNum,
      mrcPayload: decision.repeatBody
    });

    try {
      const retryPkt = encodePacket(pending.text, this.senderId, 0, {
        repeatBody: pending.repeatBody,
        seqId: pending.seqId
      });
      this.visualizer.updatePipeline(buildPipelineInspect(retryPkt, pending.profileId));

      await this.audioEngine.transmitSymbols(retryPkt.symbols, {
        profileId: pending.profileId,
        gain: this.gain
      });

      if (this.pendingTx !== pending || !this._isArqActive()) {
        return;
      }
      pending.txInFlight = false;
      this._scheduleArqTimeout(pending);
    } catch (err) {
      pending.txInFlight = false;
      this._appendDebug(`ARQ RETRY ERR: ${err.message}`);
      this.pendingTx = null;
      this.chatUI.updateMessageStatus(pending.msgEl, {
        text: 'Unconfirmed',
        kind: 'error'
      });
    }
  }

  _handleDemodError(reason, errorMeta) {
    if (errorMeta) {
      this._recordTelemetryEvent({
        event: errorMeta.reasonLabel || 'HEADER_FAIL',
        profile: errorMeta.profileId || this.profileId,
        syncMethod: errorMeta.syncMethod || '',
        snrDb: errorMeta.avgSnrDb,
        crcValid: false,
        mrcPayload: Boolean(errorMeta.repeatBody)
      });
    }
    if (!this._isArqActive()) return;
    if (!errorMeta) return;
    if (performance.now() < this._loopbackSuppressNackUntil) {
      this._appendDebug(`ARQ SUPPRESS NACK (${errorMeta.reasonLabel || 'ERR'}) — loopback test active`);
      return;
    }

    if (this.pendingTx) {
      this._appendDebug(`ARQ SUPPRESS NACK (${errorMeta.reasonLabel || 'ERR'}) — awaiting ACK seq=${this.pendingTx.seqId}`);
      return;
    }

    if (!maySendNackForError(errorMeta, Boolean(this.pendingTx))) {
      return;
    }

    this._scheduleControlReply({
      type: PKT_NACK,
      seqId: errorMeta.seqId ?? 0,
      reasonCode: errorMeta.reasonCode || NACK_REASON.HEADER_FAIL,
      snrDb: errorMeta.avgSnrDb ?? 0,
      replyProfileId: errorMeta.profileId || this.profileId
    });
  }

  async _sendCurrentMessage() {
    const input = document.getElementById('msg-input');
    const text = input.value.trim();
    if (!text) return;

    if (this.audioEngine.isTransmitting || this._arqReplyInFlight || this._stressRunning) {
      showSnackbar('Transmitter busy — wait for the current wave to finish.');
      return;
    }

    const btn = document.getElementById('btn-send');
    btn.disabled = true;
    let createdPending = null;

    try {
      const arqActive = this._isArqActive();
      const seqId = arqActive ? this.arqTracker.nextSeqId() : null;
      const pkt = encodePacket(text, this.senderId, 0, {
        repeatBody: this.exp.repeatBody,
        seqId
      });
      this.visualizer.updatePipeline(buildPipelineInspect(pkt, this.profileId));

      if (arqActive && this.pendingTx) {
        this._cancelPendingArq('Superseded');
      }

      input.value = '';
      input.dispatchEvent(new Event('input'));

      const stats = estimateTxStats(pkt.payloadBytes.length, this.profileId, this.exp.repeatBody);
      let initialStatus = {};
      if (arqActive) {
        initialStatus = { statusText: 'Waiting ACK...', statusKind: 'pending' };
      } else if (this.arqEnabled && !this.audioEngine.isListening) {
        initialStatus = { statusText: 'Sent (Mic off — no ACK wait)', statusKind: 'pending' };
      }

      const msgEl = this.chatUI.addMessage({
        direction: 'outgoing',
        text,
        telemetry: {
          senderLabel: `You #${this.senderId}`,
          mrcPayloadUsed: pkt.repeatBody,
          bps: stats.codedBps,
          ...initialStatus
        },
        onHearWave: this._makeHearWaveHandler(pkt, this.profileId)
      });

      if (this.exp.haptics) this.audioEngine.triggerHaptic('tx');
      // Defer/suppress chimes during active ARQ exchanges so they never collide with turnaround replies
      if (this.exp.chimes && !arqActive) {
        await this.audioEngine.playChime('tx');
        await new Promise((r) => setTimeout(r, 175));
      }

      if (arqActive) {
        this._appendDebug(
          `ARQ TX seq=${seqId} [${this.profileId}${pkt.repeatBody ? '+2xMRC' : ''}]`
        );
      }

      const pending = arqActive
        ? {
            seqId,
            text,
            msgEl,
            profileId: this.profileId,
            repeatBody: pkt.repeatBody,
            retryCount: 0,
            timeoutId: null,
            txInFlight: true
          }
        : null;

      if (pending) {
        createdPending = pending;
        this.pendingTx = pending;
      }

      await this.audioEngine.transmitSymbols(pkt.symbols, {
        profileId: this.profileId,
        gain: this.gain
      });

      if (pending && this.pendingTx === pending) {
        if (this._isArqActive()) {
          pending.txInFlight = false;
          this._scheduleArqTimeout(pending);
        } else {
          this.pendingTx = null;
          this.chatUI.updateMessageStatus(msgEl, {
            text: 'Sent (Mic off — no ACK wait)',
            kind: 'pending'
          });
        }
      }
    } catch (err) {
      if (createdPending && this.pendingTx === createdPending) {
        this._cancelPendingArq('Unconfirmed');
      }
      showSnackbar(`Send failed: ${err.message}`, 3200);
    } finally {
      btn.disabled = false;
    }
  }

  async _runLoopbackTest() {
    if (this.audioEngine.isTransmitting || this._arqReplyInFlight || this._stressRunning) {
      showSnackbar('Transmitter busy — wait for the current wave to finish.');
      return;
    }

    const sampleMsg = 'SonicLink Ultrasonic Test!';
    const pkt = encodePacket(sampleMsg, this.senderId, 0, { repeatBody: this.exp.repeatBody });
    this.visualizer.updatePipeline(buildPipelineInspect(pkt, this.profileId));

    if (this.audioEngine.isListening) {
      showSnackbar(`Running live over-the-air test (${getProfile(this.profileId).label})...`);
      const est = estimateTxStats(pkt.payloadBytes.length, this.profileId, this.exp.repeatBody);
      this._loopbackSuppressNackUntil = performance.now() + est.totalMs + 1500;
      await this.audioEngine.transmitSymbols(pkt.symbols, {
        profileId: this.profileId,
        gain: this.gain,
        allowSelfReceive: true
      });
      this._loopbackSuppressNackUntil = Math.max(
        this._loopbackSuppressNackUntil,
        performance.now() + 900
      );
      return;
    }

    showSnackbar(`Mic off — simulating ${getProfile(this.profileId).label}...`);
    const sr = 48000;
    const mod = modulatePacket(pkt.symbols, { sampleRate: sr, profileId: this.profileId, gain: 0.55 });

    const noisy = new Float32Array(mod.samples.length + 5000);
    for (let i = 0; i < noisy.length; i++) {
      const sig = i >= 2200 && i - 2200 < mod.samples.length ? mod.samples[i - 2200] * 0.55 : 0;
      noisy[i] = sig + (Math.random() - 0.5) * 0.025;
    }

    this._previewTxInVisualizer(noisy);
    const simDemod = new AcousticDemodulator({
      sampleRate: sr,
      profileId: this.profileId,
      autoDetect: this.exp.autoDetect,
      useMatchedFilter: this.exp.matchedFilter,
      onAutoDetected: (detectedId) => {
        const detProfile = getProfile(detectedId);
        this.visualizer.setProfile(detectedId);
        document.getElementById('lab-band-tag').textContent = `${detProfile.shortTag} (AUTO)`;
        if (this.exp.autoDetect) {
          document.getElementById('label-auto-rx').textContent = `RX: Auto → ${detProfile.channelCount}-Ch`;
        }
      },
      onDebug: (msg) => this._appendDebug(`[SIM] ${msg}`),
      onPacket: (res) => this._handleDecodedPacket({ ...res, isSim: true })
    });

    for (let i = 0; i < noisy.length; i += 512) {
      simDemod.pushSamples(noisy.subarray(i, Math.min(noisy.length, i + 512)));
    }
  }

  async _runStressTestDriftVoice() {
    if (this._stressRunning) return;
    if (this.audioEngine.isTransmitting || this._arqReplyInFlight || this.pendingTx) {
      showSnackbar('Link busy (active TX / ARQ) — wait before running Stress Test.');
      return;
    }
    this._stressRunning = true;
    const prevSampleRate = this.visualizer.sampleRate;
    const btn = document.getElementById('btn-stress-test');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Running Stress Test...';
    }

    try {
      const sr = 48000;
      const profileId = this.profileId;
      const profile = getProfile(profileId);
      const driftHz = 16;
      const centerHz = (profile.chirpStartHz + profile.chirpEndHz) * 0.5;
      const resampleRate = 1 + driftHz / centerHz;
      const sampleMsg = 'SonicLink Drift+Voice OK!';
      const pkt = encodePacket(sampleMsg, this.senderId, 0, { repeatBody: this.exp.repeatBody });
      this.visualizer.updatePipeline(buildPipelineInspect(pkt, profileId));
      this.visualizer.setSampleRate(sr);
      this.visualizer.clearWaterfall(true);

      const mod = modulatePacket(pkt.symbols, { sampleRate: sr, profileId, gain: 0.58 });
      const shiftedLen = Math.max(1, Math.floor((mod.samples.length - 1) / resampleRate));
      const shifted = new Float32Array(shiftedLen);
      for (let i = 0; i < shiftedLen; i++) {
        const srcPos = i * resampleRate;
        const idx = Math.floor(srcPos);
        const frac = srcPos - idx;
        shifted[i] = mod.samples[idx] + frac * ((mod.samples[idx + 1] ?? 0) - mod.samples[idx]);
      }

      const prePad = Math.round(0.08 * sr);
      const postPad = Math.round(0.18 * sr);
      const echoDelay = Math.round(0.042 * sr);
      const totalLen = prePad + shifted.length + echoDelay + postPad;
      const channel = new Float32Array(totalLen);

      for (let i = 0; i < totalLen; i++) {
        const sIdx = i - prePad;
        const eIdx = sIdx - echoDelay;
        const direct = sIdx >= 0 && sIdx < shifted.length ? shifted[sIdx] * 0.65 : 0;
        const echo = eIdx >= 0 && eIdx < shifted.length ? shifted[eIdx] * 0.24 : 0;
        const t = i / sr;
        const voice =
          0.18 * Math.sin(2 * Math.PI * 800 * t) +
          0.10 * Math.sin(2 * Math.PI * 2200 * t);
        const noise = (Math.random() - 0.5) * 0.03;
        channel[i] = direct + echo + voice + noise;
      }

      showSnackbar(`Stress Test: ${profile.channelCount}-Ch +${driftHz}Hz drift + voice + echo...`, 2600);
      this._appendDebug(
        `[STRESS] Start profile=${profileId} drift=+${driftHz}Hz voice=800+2200Hz echo=42ms`
      );

      let sawPacket = false;
      const simDemod = new AcousticDemodulator({
        sampleRate: sr,
        profileId,
        autoDetect: true,
        useMatchedFilter: true,
        onAutoDetected: (detectedId) => {
          const detProfile = getProfile(detectedId);
          this.visualizer.setProfile(detectedId);
          document.getElementById('lab-band-tag').textContent = `${detProfile.shortTag} (AUTO)`;
          if (this.exp.autoDetect) {
            document.getElementById('label-auto-rx').textContent = `RX: Auto → ${detProfile.channelCount}-Ch`;
          }
        },
        onCsiUpdate: (csi) => {
          this._lastChannelSnrDb = csi;
          this.visualizer.updateCsi(csi);
        },
        onDebug: (msg) => this._appendDebug(`[STRESS] ${msg}`),
        onSync: ({ method, freqOffsetHz }) => {
          const dfStr = Number.isFinite(freqOffsetHz) && Math.abs(freqOffsetHz) >= 4
            ? ` · Δf ${freqOffsetHz > 0 ? '+' : ''}${Math.round(freqOffsetHz)}Hz`
            : '';
          document.getElementById('lab-rx-state').textContent = `STRESS (${method}${dfStr})`;
        },
        onPacket: (res) => {
          sawPacket = true;
          this._handleDecodedPacket({ ...res, isSim: true, isStress: true });
        }
      });

      // Stream into both real demodulator and live Waterfall/Spectrum/Scope
      const stepSamples = 1024;
      for (let i = 0; i < channel.length; i += stepSamples) {
        const slice = channel.subarray(i, Math.min(channel.length, i + stepSamples));
        this.visualizer.pushAudioFrame(slice);
        simDemod.pushSamples(slice);
        await new Promise((r) => setTimeout(r, 12));
      }

      if (!sawPacket) {
        this._recordTelemetryEvent({
          event: 'STRESS_FAIL',
          profile: profileId,
          syncMethod: 'AUTO-MF',
          freqOffsetHz: driftHz,
          crcValid: false,
          mrcPayload: this.exp.repeatBody
        });
        this.chatUI.addSystemMessage('Stress Test (Drift+Voice) did not lock — try 2-Ch Long-Range!');
        showSnackbar('Stress Test failed to decode under drift+voice.', 2600);
      }
    } finally {
      this._stressRunning = false;
      this.visualizer.setSampleRate(
        this.audioEngine.isListening ? this.audioEngine.getSampleRate() : prevSampleRate
      );
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Stress Test (Drift+Voice)';
      }
    }
  }

  _handleDecodedPacket(pkt) {
    document.getElementById('lab-rx-state').textContent = this.audioEngine.isListening
      ? 'LISTENING'
      : 'MIC OFF';

    // Handle ARQ Control Packets (ACK / NACK / RSVD) — NEVER trigger recursive replies!
    if (pkt.packetType === PKT_ACK) {
      if (!pkt.valid) {
        this._appendDebug(`ARQ RX ACK CORRUPT (ignored) snr=${pkt.snrDb}dB`);
        return;
      }
      if (!pkt.isSim && doesControlMatchPending(pkt, this.pendingTx)) {
        const pending = this.pendingTx;
        if (pending.timeoutId) clearTimeout(pending.timeoutId);
        this.pendingTx = null;
        this.chatUI.updateMessageStatus(pending.msgEl, {
          text: `✓✓ ACK · ${pkt.ackSnrDb} dB`,
          kind: 'ok'
        });
        this._appendDebug(`ARQ RX ACK seq=${pkt.seqId} snr=${pkt.ackSnrDb}dB`);
        if (this.exp.haptics) this.audioEngine.triggerHaptic('rx');
        if (this.exp.chimes) {
          setTimeout(() => {
            if (!this.audioEngine.isTransmitting && !this.pendingTx && !this._arqReplyTimer && !this._arqReplyInFlight) {
              this.audioEngine.playChime('rx');
            }
          }, 40);
        }
      } else {
        this._appendDebug(`ARQ RX ACK seq=${pkt.seqId} (unmatched, ignored)`);
      }
      return;
    }

    if (pkt.packetType === PKT_NACK) {
      if (!pkt.valid) {
        this._appendDebug(`ARQ RX NACK CORRUPT (ignored) snr=${pkt.snrDb}dB`);
        return;
      }
      if (!pkt.isSim && doesControlMatchPending(pkt, this.pendingTx)) {
        this._appendDebug(
          `ARQ RX NACK seq=${pkt.seqId} reason=${pkt.reasonLabel} snr=${pkt.nackSnrDb}dB`
        );
        this._handleArqRetry(pkt.reasonCode);
      } else {
        this._appendDebug(`ARQ RX NACK seq=${pkt.seqId} ${pkt.reasonLabel} (unmatched, ignored)`);
      }
      return;
    }

    if (pkt.packetType === PKT_RSVD) {
      return;
    }

    // PKT_DATA handling
    if (!pkt.valid) {
      this._appendDebug(`CRC FAIL dblErr=${pkt.doubleErrors || 0} snr=${pkt.snrDb}dB`);
      this._recordTelemetryEvent({
        event: pkt.isStress ? 'STRESS_FAIL' : 'CRC_FAIL',
        profile: pkt.profileId || this.profileId,
        syncMethod: pkt.syncMethod || '',
        snrDb: pkt.snrDb,
        freqOffsetHz: pkt.freqOffsetHz,
        codedBps: pkt.codedBps,
        correctedBits: pkt.correctedBits || 0,
        softRescued: pkt.softRescued || 0,
        crcValid: false,
        mrcPayload: Boolean(pkt.mrcPayloadUsed)
      });
      this.chatUI.addSystemMessage(
        `Noisy packet rejected (CRC mismatch${pkt.doubleErrors ? `, ${pkt.doubleErrors} uncorrectable nibbles` : ''}).`
      );
      if (!pkt.isSim && this._isArqActive()) {
        if (this.pendingTx) {
          this._appendDebug(`ARQ SUPPRESS NACK (CRC_FAIL) — awaiting ACK seq=${this.pendingTx.seqId}`);
        } else if (maySendNackForError(pkt, false)) {
          this._scheduleControlReply({
            type: PKT_NACK,
            seqId: pkt.hasArqSeq && pkt.seqId !== null ? pkt.seqId : 0,
            reasonCode: pkt.reasonCode || NACK_REASON.CRC_FAIL,
            snrDb: pkt.snrDb ?? 0,
            replyProfileId: pkt.profileId || this.profileId
          });
        }
      }
      return;
    }

    const shouldSendAck =
      !pkt.isSim &&
      this._isArqActive() &&
      pkt.hasArqSeq &&
      pkt.seqId !== null;

    // Receiver deduplication: re-send ACK for duplicate (senderId, seqId) without duplicating bubble
    if (!pkt.isSim && pkt.hasArqSeq && pkt.seqId !== null) {
      if (this.arqTracker.hasSeen(pkt.senderId, pkt.seqId)) {
        this._appendDebug(`ARQ RX DUP sender=#${pkt.senderId} seq=${pkt.seqId} -> re-send ACK`);
        if (shouldSendAck) {
          this._scheduleControlReply({
            type: PKT_ACK,
            seqId: pkt.seqId,
            snrDb: pkt.snrDb ?? 0,
            replyProfileId: pkt.profileId || this.profileId
          });
        }
        return;
      }
      this.arqTracker.markSeen(pkt.senderId, pkt.seqId);
    }

    this.packetsOkCount++;
    this.totalFixedBits += pkt.correctedBits || 0;

    document.getElementById('metric-snr').textContent = `${pkt.snrDb} dB`;
    document.getElementById('metric-bps').textContent = `${pkt.codedBps} bps`;
    document.getElementById('metric-fixed').textContent = String(this.totalFixedBits);
    document.getElementById('metric-packets').textContent = String(this.packetsOkCount);

    const payloadBytesCount = pkt.utf8 ? pkt.utf8.length : 0;
    const effectiveBps = pkt.durationMs > 0
      ? Math.round((payloadBytesCount * 8) / (pkt.durationMs / 1000))
      : pkt.codedBps;

    if (pkt.channelSnrDb) {
      this._lastChannelSnrDb = pkt.channelSnrDb;
      this.visualizer.setProfile(pkt.profileId);
      this.visualizer.updateCsi(pkt.channelSnrDb);
    }

    this._recordTelemetryEvent({
      event: pkt.isStress ? 'STRESS_OK' : 'RX_OK',
      profile: pkt.profileId || this.profileId,
      syncMethod: pkt.syncMethod || '',
      snrDb: pkt.snrDb,
      freqOffsetHz: pkt.freqOffsetHz,
      codedBps: pkt.codedBps,
      effectiveBps,
      correctedBits: pkt.correctedBits || 0,
      softRescued: pkt.softRescued || 0,
      crcValid: Boolean(pkt.crcValid),
      mrcPayload: Boolean(pkt.mrcPayloadUsed)
    });

    const detProfile = getProfile(pkt.profileId);
    let rebuilt = null;
    try {
      rebuilt = encodePacket(pkt.text, pkt.senderId, pkt.flags, {
        repeatBody: pkt.mrcPayloadUsed,
        seqId: pkt.hasArqSeq ? pkt.seqId : null
      });
      this.visualizer.updatePipeline(buildPipelineInspect(rebuilt, pkt.profileId));
    } catch (err) {
      this._appendDebug(`PIPELINE REBUILD SKIP: ${err.message}`);
    }
    const dfDebug = Number.isFinite(pkt.freqOffsetHz) && pkt.freqOffsetHz !== 0
      ? ` df=${pkt.freqOffsetHz > 0 ? '+' : ''}${Math.round(pkt.freqOffsetHz)}Hz`
      : '';
    this._appendDebug(
      `RX OK "${pkt.text}" [${detProfile.channelCount}-Ch] ${pkt.codedBps}bps SNR=${pkt.snrDb}dB fixed=${pkt.correctedBits} sync=${pkt.syncMethod}${dfDebug}${pkt.hasArqSeq ? ` seq=${pkt.seqId}` : ''}`
    );

    if (this.exp.haptics) this.audioEngine.triggerHaptic('rx');

    if (shouldSendAck) {
      // Defer RX chime until after ACK finishes so chime never collides with turnaround reply
      this._scheduleControlReply({
        type: PKT_ACK,
        seqId: pkt.seqId,
        snrDb: pkt.snrDb ?? 0,
        replyProfileId: pkt.profileId || this.profileId,
        afterChime: true
      });
    } else if (this.exp.chimes && !pkt.isSim) {
      setTimeout(() => {
        if (!this.audioEngine.isTransmitting && !this._arqReplyTimer && !this._arqReplyInFlight) {
          this.audioEngine.playChime('rx');
        }
      }, 40);
    }

    this.chatUI.addMessage({
      direction: 'incoming',
      text: pkt.text,
      telemetry: {
        senderLabel: pkt.isStress ? 'Stress Sim' : (pkt.isSim ? 'DSP Simulator' : `Air Wave #${pkt.senderId}`),
        crcValid: pkt.crcValid,
        correctedBits: pkt.correctedBits,
        softRescued: pkt.softRescued,
        syncMethod: `${pkt.syncMethod} · ${detProfile.channelCount}Ch`,
        mrcPayloadUsed: pkt.mrcPayloadUsed,
        bps: pkt.codedBps,
        snrDb: pkt.snrDb,
        freqOffsetHz: pkt.freqOffsetHz
      },
      onHearWave: rebuilt ? this._makeHearWaveHandler(rebuilt, pkt.profileId) : null
    });
  }

  _previewTxInVisualizer(samples) {
    const chunkSize = 1024;
    let idx = 0;
    const step = () => {
      if (idx >= samples.length) return;
      this.visualizer.pushAudioFrame(samples.subarray(idx, idx + chunkSize));
      idx += chunkSize;
      setTimeout(step, 20);
    };
    step();
  }
}

window.addEventListener('DOMContentLoaded', () => {
  new SonicLinkApp();
});
