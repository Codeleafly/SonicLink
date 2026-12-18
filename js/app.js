import { encodePacket, buildPipelineInspect } from './protocol/packet.js';
import { getBand, estimateTxStats } from './dsp/config.js';
import { modulatePacket } from './dsp/modulator.js';
import { AcousticDemodulator } from './dsp/demodulator.js';
import { AcousticAudioEngine } from './audio/engine.js';
import { ThemeManager } from './ui/theme.js';
import { WaveLabVisualizer } from './ui/visualizer.js';
import { ChatFeedUI } from './ui/chat.js';
import { showSnackbar, openModal, initModalCloseHandlers, shareCurrentLink } from './ui/modals.js';

/**
 * SonicLink v0.1 Application Coordinator.
 */
class SonicLinkApp {
  constructor() {
    this.bandId = localStorage.getItem('soniclink-band') || 'musical';
    this.gain = Number(localStorage.getItem('soniclink-gain-v1') || 0.78);
    this.senderId = Number(localStorage.getItem('soniclink-sender-id') || Math.floor(Math.random() * 14) + 1);
    localStorage.setItem('soniclink-sender-id', String(this.senderId));

    this.packetsOkCount = 0;
    this.totalFixedBits = 0;
    this._lastLevelUiTime = 0;

    this.themeManager = new ThemeManager();
    this.chatUI = new ChatFeedUI(document.getElementById('chat-feed'));
    this.visualizer = new WaveLabVisualizer({
      spectrumCanvas: document.getElementById('canvas-spectrum'),
      waveCanvas: document.getElementById('canvas-wave'),
      bandId: this.bandId
    });

    this.demodulator = new AcousticDemodulator({
      bandId: this.bandId,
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
      onSync: () => {
        document.getElementById('lab-rx-state').textContent = 'SYNC LOCKED';
      },
      onProgress: ({ receivedSymbols, totalSymbols, snrDb }) => {
        document.getElementById('lab-rx-state').textContent = `DECODING ${receivedSymbols}/${totalSymbols}`;
        document.getElementById('metric-snr').textContent = `${snrDb.toFixed(1)} dB`;
      },
      onError: (reason) => {
        document.getElementById('lab-rx-state').textContent = 'LISTENING';
        showSnackbar(reason, 2000);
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
          // Feed generated waveform preview when mic is off so Wave Lab animates during TX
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
    this._updateBandUI();
    this.visualizer.start();

    this.chatUI.addSystemMessage(
      'Welcome to SonicLink v0.0.1! Tap "Start Mic Receiver" to listen, or type a message below to transmit via sound waves.'
    );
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
        const est = estimateTxStats(bytes);
        txEstimate.textContent = `~${(est.totalMs / 1000).toFixed(2)}s · ${est.codedBps} coded bps · ${est.symbolCount} symbols`;
      } else {
        txEstimate.textContent = 'Ready · Gray 4×4-FSK + Interleaver + Chase-2';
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
    document.getElementById('chip-band').addEventListener('click', () => {
      this._setBand(this.bandId === 'musical' ? 'silent' : 'musical');
    });
    document.getElementById('chip-self-test').addEventListener('click', () => this._runLoopbackTest());

    document.getElementById('btn-share-link').addEventListener('click', () => shareCurrentLink());
    document.getElementById('btn-banner-share').addEventListener('click', () => shareCurrentLink());

    document.getElementById('btn-theme-toggle').addEventListener('click', () => {
      const mode = this.themeManager.toggleTheme();
      showSnackbar(`Switched to ${mode} theme`);
    });

    document.getElementById('btn-settings').addEventListener('click', () => openModal('modal-settings'));

    const gainSlider = document.getElementById('setting-gain');
    gainSlider.value = String(Math.round(this.gain * 100));
    gainSlider.addEventListener('input', () => {
      this.gain = Number(gainSlider.value) / 100;
      localStorage.setItem('soniclink-gain-v1', String(this.gain));
    });

    document.querySelectorAll('[data-band-choice]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this._setBand(btn.getAttribute('data-band-choice'));
      });
    });

    const echoGuardToggle = document.getElementById('setting-echo-guard');
    echoGuardToggle.addEventListener('change', () => {
      this.audioEngine.echoGuardEnabled = echoGuardToggle.checked;
    });

    document.getElementById('btn-calibrate').addEventListener('click', () => {
      this.demodulator.resetNoiseFloor();
      showSnackbar('Room noise floor recalibrated!');
    });

    document.querySelectorAll('#seed-swatches .swatch-btn').forEach((btn) => {
      const hue = Number(btn.getAttribute('data-hue'));
      if (hue === this.themeManager.hue) btn.classList.add('active');
      else btn.classList.remove('active');

      btn.addEventListener('click', () => {
        document.querySelectorAll('#seed-swatches .swatch-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        this.themeManager.setHue(hue);
      });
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
        showSnackbar(`Listening at ${sr} Hz (${getBand(this.bandId).shortTag})`);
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

  _setBand(bandId) {
    this.bandId = bandId;
    localStorage.setItem('soniclink-band', bandId);
    this.demodulator.setBand(bandId);
    this.visualizer.setBand(bandId);
    this._updateBandUI();
    showSnackbar(`Acoustic band: ${getBand(bandId).label}`);
  }

  _updateBandUI() {
    const band = getBand(this.bandId);
    document.getElementById('label-band').textContent = band.label;
    document.getElementById('lab-band-tag').textContent = band.shortTag;
    document.querySelectorAll('[data-band-choice]').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-band-choice') === this.bandId);
    });
  }

  async _sendCurrentMessage() {
    const input = document.getElementById('msg-input');
    const text = input.value.trim();
    if (!text) return;

    const btn = document.getElementById('btn-send');
    btn.disabled = true;

    try {
      const pkt = encodePacket(text, this.senderId, 0);
      this.visualizer.updatePipeline(buildPipelineInspect(pkt, this.bandId));

      input.value = '';
      input.dispatchEvent(new Event('input'));

      const stats = estimateTxStats(pkt.utf8.length);
      this.chatUI.addMessage({
        direction: 'outgoing',
        text,
        telemetry: {
          senderLabel: `You #${this.senderId}`,
          bps: stats.codedBps
        }
      });

      await this.audioEngine.transmitSymbols(pkt.symbols, {
        bandId: this.bandId,
        gain: this.gain
      });
    } catch (err) {
      showSnackbar(`Send failed: ${err.message}`, 3200);
    } finally {
      btn.disabled = false;
    }
  }

  async _runLoopbackTest() {
    const sampleMsg = 'SonicLink Wave Test!';
    const pkt = encodePacket(sampleMsg, this.senderId, 1);
    this.visualizer.updatePipeline(buildPipelineInspect(pkt, this.bandId));

    if (this.audioEngine.isListening) {
      showSnackbar('Running over-the-air acoustic loopback...');
      await this.audioEngine.transmitSymbols(pkt.symbols, {
        bandId: this.bandId,
        gain: this.gain,
        allowSelfReceive: true
      });
      return;
    }

    // Digital channel simulator fallback when mic isn't enabled yet
    showSnackbar('Mic off — running DSP Channel Simulator loopback...');
    const sr = 48000;
    const mod = modulatePacket(pkt.symbols, { sampleRate: sr, bandId: this.bandId, gain: 0.45 });

    // Inject subtle synthetic room noise (-26 dB) to verify real demodulation & Hamming
    const noisy = new Float32Array(mod.samples.length + 2400);
    for (let i = 0; i < noisy.length; i++) {
      const sig = i >= 1200 && i - 1200 < mod.samples.length ? mod.samples[i - 1200] : 0;
      noisy[i] = sig + (Math.random() - 0.5) * 0.03;
    }

    this._previewTxInVisualizer(noisy);
    const simDemod = new AcousticDemodulator({
      sampleRate: sr,
      bandId: this.bandId,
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
      this.visualizer.updateCsi(pkt.channelSnrDb);
    }

    const rebuilt = encodePacket(pkt.text, pkt.senderId, pkt.flags);
    this.visualizer.updatePipeline(buildPipelineInspect(rebuilt, pkt.bandId));

    this.chatUI.addMessage({
      direction: 'incoming',
      text: pkt.text,
      telemetry: {
        senderLabel: pkt.isSim ? 'DSP Simulator' : `Air Wave #${pkt.senderId}`,
        crcValid: pkt.crcValid,
        correctedBits: pkt.correctedBits,
        softRescued: pkt.softRescued,
        mrcHeaderUsed: pkt.mrcHeaderUsed,
        bps: pkt.codedBps,
        snrDb: pkt.snrDb
      }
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
