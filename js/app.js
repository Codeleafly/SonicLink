import { encodePacket, buildPipelineInspect } from './protocol/packet.js';
import { getProfile, estimateTxStats } from './dsp/config.js';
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
 * SonicLink v0.0.1 Application Coordinator (Pure Ultrasonic + Experimental Lab).
 */
class SonicLinkApp {
  constructor() {
    this.profileId = localStorage.getItem('soniclink-profile') || 'standard';
    this.gain = Number(localStorage.getItem('soniclink-gain-v2') || 0.62);
    this.senderId = Number(localStorage.getItem('soniclink-sender-id') || Math.floor(Math.random() * 14) + 1);
    localStorage.setItem('soniclink-sender-id', String(this.senderId));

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

    this.themeManager = new ThemeManager();
    this.chatUI = new ChatFeedUI(document.getElementById('chat-feed'));
    this.visualizer = new WaveLabVisualizer({
      spectrumCanvas: document.getElementById('canvas-spectrum'),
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
      },
      onCsiUpdate: (csi) => this.visualizer.updateCsi(csi),
      onDebug: (msg) => this._appendDebug(msg),
      onSync: ({ method }) => {
        document.getElementById('lab-rx-state').textContent = `LOCKED (${method})`;
      },
      onProgress: ({ receivedSymbols, totalSymbols, snrDb }) => {
        document.getElementById('lab-rx-state').textContent = `DECODING ${receivedSymbols}/${totalSymbols}`;
        document.getElementById('metric-snr').textContent = `${snrDb.toFixed(1)} dB`;
      },
      onError: (reason) => {
        document.getElementById('lab-rx-state').textContent = 'LISTENING';
        showSnackbar(reason, 2200);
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
      }
    });

    this._bindEvents();
    this._initNavigation();
    this._initOfflineAndNetworkStatus();
    this._updateAutoRxUI();
    this._updateProfileUI();
    this._updateDebugVisibility();
    this.visualizer.start();

    this.chatUI.addSystemMessage(
      'Welcome to SonicLink v0.0.1! Smart Auto-Detect RX is ON — receive 2-Ch Long-Range, 4-Ch Standard, or 8-Ch Turbo automatically with zero manual setup!'
    );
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

  _bindEvents() {
    initModalCloseHandlers();

    const msgInput = document.getElementById('msg-input');
    const charCount = document.getElementById('char-count');
    const txEstimate = document.getElementById('tx-estimate');

    msgInput.addEventListener('input', () => {
      msgInput.style.height = 'auto';
      msgInput.style.height = `${Math.min(96, msgInput.scrollHeight)}px`;
      const text = msgInput.value;
      const bytes = new TextEncoder().encode(text).length;
      charCount.textContent = `${text.length}/140`;
      if (bytes > 0) {
        const est = estimateTxStats(bytes, this.profileId, this.exp.repeatBody);
        txEstimate.textContent = `~${(est.totalMs / 1000).toFixed(2)}s · ${est.codedBps} bps · ${est.symbolCount} sym${est.repeatPayload ? ' · 2x MRC' : ''}`;
      } else {
        txEstimate.textContent = `Ready · Ultrasonic ${getProfile(this.profileId).label}`;
      }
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
      document.getElementById('debug-log-output').textContent = 'Log cleared.';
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

  async _sendCurrentMessage() {
    const input = document.getElementById('msg-input');
    const text = input.value.trim();
    if (!text) return;

    const btn = document.getElementById('btn-send');
    btn.disabled = true;

    try {
      const pkt = encodePacket(text, this.senderId, 0, { repeatBody: this.exp.repeatBody });
      this.visualizer.updatePipeline(buildPipelineInspect(pkt, this.profileId));

      input.value = '';
      input.dispatchEvent(new Event('input'));

      const stats = estimateTxStats(pkt.utf8.length, this.profileId, this.exp.repeatBody);
      this.chatUI.addMessage({
        direction: 'outgoing',
        text,
        telemetry: {
          senderLabel: `You #${this.senderId}`,
          mrcPayloadUsed: pkt.repeatBody,
          bps: stats.codedBps
        },
        onHearWave: this._makeHearWaveHandler(pkt, this.profileId)
      });

      if (this.exp.haptics) this.audioEngine.triggerHaptic('tx');
      if (this.exp.chimes) {
        await this.audioEngine.playChime('tx');
        await new Promise((r) => setTimeout(r, 175));
      }

      await this.audioEngine.transmitSymbols(pkt.symbols, {
        profileId: this.profileId,
        gain: this.gain
      });
    } catch (err) {
      showSnackbar(`Send failed: ${err.message}`, 3200);
    } finally {
      btn.disabled = false;
    }
  }

  async _runLoopbackTest() {
    const sampleMsg = 'SonicLink Ultrasonic Test!';
    const pkt = encodePacket(sampleMsg, this.senderId, 0, { repeatBody: this.exp.repeatBody });
    this.visualizer.updatePipeline(buildPipelineInspect(pkt, this.profileId));

    if (this.audioEngine.isListening) {
      showSnackbar(`Running live over-the-air test (${getProfile(this.profileId).label})...`);
      await this.audioEngine.transmitSymbols(pkt.symbols, {
        profileId: this.profileId,
        gain: this.gain,
        allowSelfReceive: true
      });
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
        document.getElementById('label-auto-rx').textContent = `RX: Auto → ${detProfile.channelCount}-Ch`;
      },
      onDebug: (msg) => this._appendDebug(`[SIM] ${msg}`),
      onPacket: (res) => this._handleDecodedPacket({ ...res, isSim: true })
    });

    for (let i = 0; i < noisy.length; i += 512) {
      simDemod.pushSamples(noisy.subarray(i, Math.min(noisy.length, i + 512)));
    }
  }

  _handleDecodedPacket(pkt) {
    document.getElementById('lab-rx-state').textContent = this.audioEngine.isListening
      ? 'LISTENING'
      : 'MIC OFF';

    if (!pkt.valid) {
      this._appendDebug(`CRC FAIL dblErr=${pkt.doubleErrors || 0} snr=${pkt.snrDb}dB`);
      this.chatUI.addSystemMessage(
        `Noisy packet rejected (CRC mismatch${pkt.doubleErrors ? `, ${pkt.doubleErrors} uncorrectable nibbles` : ''}).`
      );
      return;
    }

    this.packetsOkCount++;
    this.totalFixedBits += pkt.correctedBits || 0;

    document.getElementById('metric-snr').textContent = `${pkt.snrDb} dB`;
    document.getElementById('metric-bps').textContent = `${pkt.codedBps} bps`;
    document.getElementById('metric-fixed').textContent = String(this.totalFixedBits);
    document.getElementById('metric-packets').textContent = String(this.packetsOkCount);

    if (pkt.channelSnrDb) {
      this.visualizer.setProfile(pkt.profileId);
      this.visualizer.updateCsi(pkt.channelSnrDb);
    }

    const detProfile = getProfile(pkt.profileId);
    const rebuilt = encodePacket(pkt.text, pkt.senderId, pkt.flags, { repeatBody: pkt.mrcPayloadUsed });
    this.visualizer.updatePipeline(buildPipelineInspect(rebuilt, pkt.profileId));
    this._appendDebug(`RX OK "${pkt.text}" [${detProfile.channelCount}-Ch] ${pkt.codedBps}bps SNR=${pkt.snrDb}dB fixed=${pkt.correctedBits} sync=${pkt.syncMethod}`);

    if (this.exp.haptics) this.audioEngine.triggerHaptic('rx');
    if (this.exp.chimes && !pkt.isSim) {
      setTimeout(() => this.audioEngine.playChime('rx'), 40);
    }

    this.chatUI.addMessage({
      direction: 'incoming',
      text: pkt.text,
      telemetry: {
        senderLabel: pkt.isSim ? 'DSP Simulator' : `Air Wave #${pkt.senderId}`,
        crcValid: pkt.crcValid,
        correctedBits: pkt.correctedBits,
        softRescued: pkt.softRescued,
        syncMethod: `${pkt.syncMethod} · ${detProfile.channelCount}Ch`,
        mrcPayloadUsed: pkt.mrcPayloadUsed,
        bps: pkt.codedBps,
        snrDb: pkt.snrDb
      },
      onHearWave: this._makeHearWaveHandler(rebuilt, pkt.profileId)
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
