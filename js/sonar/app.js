/**
 * SonarRoom v0.0.2 Application Coordinator.
 * Deeply integrated with SonicLink's shared theme, Service Worker, FFT core,
 * and localStorage chat bridge (`soniclink-pending-sonar-msg`).
 */

import { ThemeManager } from '../ui/theme.js';
import { showSnackbar, openModal, initModalCloseHandlers } from '../ui/modals.js';
import { speedOfSoundMs } from './dsp.js';
import { SonarEngine } from './engine.js';
import { EchoProfile2DView, RadarMap2DView } from './view2d.js';

const PENDING_CHAT_KEY = 'soniclink-pending-sonar-msg';
const MAX_CHAT_CHARS = 140;
const MAX_CHAT_UTF8_BYTES = 180;

function capChatMessage(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return '';
  const encoder = new TextEncoder();
  let out = '';
  let bytes = 0;
  for (const ch of trimmed) {
    if (out.length + ch.length > MAX_CHAT_CHARS) break;
    const chBytes = encoder.encode(ch).length;
    if (bytes + chBytes > MAX_CHAT_UTF8_BYTES) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}

class SonarRoomApp {
  constructor() {
    this.themeManager = new ThemeManager();
    this.tempC = this._readNumber('sonarroom-temp-c', 20, 0, 45);
    this.maxRangeM = this._readNumber('sonarroom-max-range', 3.0, 1.5, 4.5);
    this.gain = this._readNumber('sonarroom-gain', 0.65, 0.25, 0.85);
    this.thresholdFactor = this._readNumber('sonarroom-thresh', 4.5, 3.0, 8.0);
    this.lastFrame = null;
    this._currentPointSource = null; // 'live' | 'simulator' | null

    this.echoView = new EchoProfile2DView(document.getElementById('canvas-echo'));
    this.radarView = new RadarMap2DView(document.getElementById('canvas-radar'), {
      maxRangeM: this.maxRangeM
    });

    this.engine = new SonarEngine({
      tempC: this.tempC,
      maxRangeM: this.maxRangeM,
      gain: this.gain,
      thresholdFactor: this.thresholdFactor,
      onFrame: (frame) => this._handleFrame(frame),
      onOrientation: ({ yawDeg, pitchDeg }) => this._updateOrientationUI(yawDeg, pitchDeg),
      onStateChange: () => this._updateControlsUI(),
      onError: (err) => showSnackbar(`Sonar error: ${err.message}`, 3400)
    });

    this._initNavigation();
    this._bindEvents();
    this._initOfflineAndNetworkStatus();
    this._syncCalibrationUI();
    this._updateControlsUI();
    this.echoView.render();
    this.radarView.start();

    const rerenderAll = () => {
      this.echoView.render();
      this.radarView.render();
    };
    const cleanup = () => {
      this.engine.dispose();
      this.radarView.stop();
    };
    window.addEventListener('resize', rerenderAll);
    window.addEventListener('orientationchange', () => setTimeout(rerenderAll, 120));
    window.addEventListener('beforeunload', cleanup);
    window.addEventListener('pagehide', cleanup);
    window.addEventListener('pageshow', (e) => {
      if (e.persisted) {
        this.radarView.start();
        rerenderAll();
        this._updateControlsUI();
      }
    });
  }

  _writeStorage(key, value) {
    try {
      localStorage.setItem(key, value);
      return true;
    } catch (_) {
      return false;
    }
  }

  _readNumber(key, fallback, min, max) {
    try {
      const raw = localStorage.getItem(key);
      if (raw === null || raw === '') return fallback;
      const num = Number(raw);
      if (!Number.isFinite(num)) return fallback;
      return Math.max(min, Math.min(max, num));
    } catch (_) {
      return fallback;
    }
  }

  _clearMapData(message = null) {
    this.radarView.clear();
    this.echoView.clear();
    this.lastFrame = null;
    this._currentPointSource = null;
    document.getElementById('echo-pills').innerHTML = '';
    document.getElementById('metric-nearest').textContent = '-- m';
    document.getElementById('metric-sonar-snr').textContent = '-- dB';
    document.getElementById('metric-echo-count').textContent = '0';
    document.getElementById('bridge-summary').textContent = 'No echo captured yet.';
    document.getElementById('btn-send-to-chat').disabled = true;
    if (message) showSnackbar(message);
  }

  _initNavigation() {
    const mobileBtns = document.querySelectorAll('[data-sonar-nav]');
    const panels = {
      echo: document.getElementById('sonar-panel-echo'),
      radar: document.getElementById('sonar-panel-radar'),
      guide: document.getElementById('sonar-panel-guide')
    };

    mobileBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.getAttribute('data-sonar-nav');
        mobileBtns.forEach((b) => b.classList.toggle('active', b === btn));
        Object.entries(panels).forEach(([k, p]) => p.classList.toggle('active', k === target));
        if (target === 'echo') this.echoView.render();
        if (target === 'radar') this.radarView.render();
      });
    });

    const desktopTabs = document.querySelectorAll('[data-sonar-desktop-tab]');
    desktopTabs.forEach((tab) => {
      tab.addEventListener('click', () => {
        const target = tab.getAttribute('data-sonar-desktop-tab');
        desktopTabs.forEach((t) => t.classList.toggle('active', t === tab));
        panels.radar.classList.toggle('desktop-right-active', target === 'radar');
        panels.guide.classList.toggle('desktop-right-active', target === 'guide');
        if (target === 'radar') this.radarView.render();
      });
    });
  }

  _bindEvents() {
    initModalCloseHandlers();

    document.getElementById('btn-theme-toggle').addEventListener('click', () => {
      const mode = this.themeManager.toggleTheme();
      this.echoView.render();
      this.radarView.render();
      showSnackbar(`Switched to ${mode} theme`);
    });

    document.getElementById('btn-sonar-settings').addEventListener('click', () => {
      openModal('modal-sonar-settings');
    });

    document.getElementById('chip-sonar-mic').addEventListener('click', () => this._toggleMic());
    document.getElementById('chip-gyro').addEventListener('click', () => this._toggleGyro());
    document.getElementById('btn-radar-gyro').addEventListener('click', () => this._toggleGyro());
    const recenterHandler = () => {
      this.engine.recenterGyro();
      showSnackbar('Gyroscope recentered to 0°');
    };
    document.getElementById('chip-recenter').addEventListener('click', recenterHandler);
    document.getElementById('btn-radar-recenter').addEventListener('click', recenterHandler);

    document.getElementById('btn-ping-once').addEventListener('click', async () => {
      const simulate = !this.engine.isListening;
      const targetSource = simulate ? 'simulator' : 'live';
      if (this._currentPointSource && this._currentPointSource !== targetSource) {
        this._clearMapData(`Cleared previous points — switched to ${simulate ? 'SIMULATOR' : 'LIVE MIC'}.`);
      }
      await this.engine.pingOnce({ simulate });
    });

    document.getElementById('btn-auto-sweep').addEventListener('click', () => {
      if (this.engine.isSweeping) {
        this.engine.stopSweep();
      } else {
        const simulate = !this.engine.isListening;
        const targetSource = simulate ? 'simulator' : 'live';
        if (this._currentPointSource && this._currentPointSource !== targetSource) {
          this._clearMapData();
        }
        this.engine.startSweep({ simulate });
        showSnackbar(simulate ? 'Demo simulator sweep started' : 'Live ultrasonic sweep started');
      }
    });

    document.getElementById('btn-demo-scan').addEventListener('click', () => {
      if (this.engine.isSweeping && this.engine.mode === 'simulator') {
        this.engine.stopSweep();
        return;
      }
      this.engine.stopSweep();
      if (this._currentPointSource === 'live') {
        this._clearMapData();
      }
      this.engine.startSweep({ simulate: true });
      showSnackbar('Running SIMULATOR rectangular room sweep');
    });

    document.getElementById('btn-clear-map').addEventListener('click', () => {
      this._clearMapData('Sonar map cleared');
    });

    document.getElementById('btn-send-to-chat').addEventListener('click', () => {
      this._sendReadingToChat();
    });

    const yawSlider = document.getElementById('slider-yaw');
    const radarYawSlider = document.getElementById('slider-radar-yaw');
    const pitchSlider = document.getElementById('slider-pitch');
    yawSlider.addEventListener('input', () => {
      this.engine.setManualOrientation(Number(yawSlider.value), Number(pitchSlider.value));
    });
    radarYawSlider.addEventListener('input', () => {
      this.engine.setManualOrientation(Number(radarYawSlider.value), Number(pitchSlider.value));
    });
    pitchSlider.addEventListener('input', () => {
      this.engine.setManualOrientation(Number(yawSlider.value), Number(pitchSlider.value));
    });

    // Calibration modal sliders
    const tempSlider = document.getElementById('setting-temp');
    tempSlider.value = String(Math.round(this.tempC));
    tempSlider.addEventListener('input', () => {
      this.tempC = Number(tempSlider.value);
      this._writeStorage('sonarroom-temp-c', String(this.tempC));
      this.engine.setTemperature(this.tempC);
      this._syncCalibrationUI();
    });

    const rangeSlider = document.getElementById('setting-max-range');
    rangeSlider.value = String(Math.round(this.maxRangeM * 10));
    rangeSlider.addEventListener('input', () => {
      this.maxRangeM = Number(rangeSlider.value) / 10;
      this._writeStorage('sonarroom-max-range', String(this.maxRangeM));
      this.engine.setMaxRange(this.maxRangeM);
      this.radarView.setMaxRange(this.maxRangeM);
      this._syncCalibrationUI();
      this.echoView.render();
    });

    const gainSlider = document.getElementById('setting-sonar-gain');
    gainSlider.value = String(Math.round(this.gain * 100));
    gainSlider.addEventListener('input', () => {
      this.gain = Number(gainSlider.value) / 100;
      this._writeStorage('sonarroom-gain', String(this.gain));
      this.engine.setGain(this.gain);
      this._syncCalibrationUI();
    });

    const threshSlider = document.getElementById('setting-thresh');
    threshSlider.value = String(Math.round(this.thresholdFactor * 10));
    threshSlider.addEventListener('input', () => {
      this.thresholdFactor = Number(threshSlider.value) / 10;
      this._writeStorage('sonarroom-thresh', String(this.thresholdFactor));
      this.engine.setThresholdFactor(this.thresholdFactor);
      this._syncCalibrationUI();
    });

    // Dynamic Material You seed colors
    document.querySelectorAll('#seed-swatches .swatch-btn').forEach((btn) => {
      const hue = Number(btn.getAttribute('data-hue'));
      btn.classList.toggle('active', hue === this.themeManager.hue);
      btn.addEventListener('click', () => {
        document.querySelectorAll('#seed-swatches .swatch-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        this.themeManager.setHue(hue);
        this.echoView.render();
        this.radarView.render();
      });
    });
  }

  async _toggleMic() {
    try {
      if (this.engine.isListening) {
        this.engine.stopMic();
        if (this._currentPointSource === 'live') {
          this._clearMapData();
        }
        showSnackbar('Live mic stopped — switched to SIMULATOR mode.');
      } else {
        const sr = await this.engine.startMic();
        if (this._currentPointSource === 'simulator') {
          this._clearMapData();
        }
        showSnackbar(`LIVE MIC ready at ${sr} Hz! Point at a wall & tap Ping Once.`);
      }
    } catch (err) {
      showSnackbar(`Mic error: ${err.message}`, 3600);
    }
    this._updateControlsUI();
  }

  async _toggleGyro() {
    if (this.engine.gyroEnabled) {
      this.engine.disableGyro();
      showSnackbar('Gyroscope disabled — using manual Yaw slider.');
      this._updateControlsUI();
      return;
    }
    // Call enableGyro() directly inside user gesture (no preceding await for iOS Safari)
    try {
      await this.engine.enableGyro();
      showSnackbar('Gyroscope enabled! Pan your phone left/right to scan.');
    } catch (err) {
      showSnackbar(`Gyro unavailable: ${err.message} — using manual slider.`, 3400);
    }
    this._updateControlsUI();
  }

  _syncCalibrationUI() {
    const c = speedOfSoundMs(this.tempC);
    document.getElementById('lbl-temp-val').textContent = `${this.tempC}°C`;
    document.getElementById('lbl-range-val').textContent = `${this.maxRangeM.toFixed(1)} m`;
    document.getElementById('lbl-sonar-gain').textContent = `${Math.round(this.gain * 100)}%`;
    document.getElementById('lbl-thresh').textContent = `${this.thresholdFactor.toFixed(1)}×`;
    document.getElementById('metric-speed').textContent = c.toFixed(1);
    document.getElementById('chip-temp').textContent = `${this.tempC}°C · ${c.toFixed(1)} m/s`;
    document.getElementById('radar-angle-tag').textContent = `θ = ${Math.round(this.engine.yawDeg)}° · 0–${this.maxRangeM.toFixed(1)} m`;
  }

  _updateOrientationUI(yawDeg, pitchDeg) {
    const yawRound = Math.round(yawDeg);
    const pitchRound = Math.round(pitchDeg);
    const clampedYaw = String(Math.max(-90, Math.min(90, yawRound)));
    document.getElementById('val-yaw').textContent = `${yawRound}°`;
    document.getElementById('val-radar-yaw').textContent = `${yawRound}°`;
    document.getElementById('val-pitch').textContent = `${pitchRound}°`;
    document.getElementById('slider-yaw').value = clampedYaw;
    document.getElementById('slider-radar-yaw').value = clampedYaw;
    document.getElementById('slider-pitch').value = String(Math.max(-45, Math.min(45, pitchRound)));
    document.getElementById('radar-angle-tag').textContent = `θ = ${yawRound}° · 0–${this.maxRangeM.toFixed(1)} m`;
    this.radarView.setYaw(yawDeg);
  }

  _updateControlsUI() {
    const micChip = document.getElementById('chip-sonar-mic');
    const micDot = document.getElementById('dot-sonar-mic');
    const micLbl = document.getElementById('label-sonar-mic');
    const sourceBadge = document.getElementById('badge-source');
    const sweepBtn = document.getElementById('btn-auto-sweep');
    const demoBtn = document.getElementById('btn-demo-scan');
    const gyroChip = document.getElementById('chip-gyro');
    const gyroLbl = document.getElementById('label-gyro');
    const recenterChip = document.getElementById('chip-recenter');
    const radarGyroBtn = document.getElementById('btn-radar-gyro');
    const radarRecenterBtn = document.getElementById('btn-radar-recenter');
    const radarGyroStatus = document.getElementById('radar-gyro-status');

    const isLive = this.engine.isListening && (!this.engine.isSweeping || this.engine.mode === 'live');
    micChip.classList.toggle('selected', this.engine.isListening);
    micDot.classList.toggle('live', this.engine.isListening);
    micLbl.textContent = this.engine.isListening ? 'Live Mic ON' : 'Enable Live Mic';

    sourceBadge.className = `source-pill ${isLive ? 'live' : 'simulator'}`;
    sourceBadge.textContent = isLive ? 'LIVE MIC' : 'SIMULATOR';

    sweepBtn.textContent = this.engine.isSweeping ? 'Stop Sweep' : 'Start Auto-Sweep';
    demoBtn.textContent = (this.engine.isSweeping && this.engine.mode === 'simulator')
      ? 'Stop Demo'
      : 'Demo Room Sweep';

    const gStatus = this.engine.gyroStatus || (this.engine.gyroEnabled ? 'active' : 'idle');
    const statusMap = {
      active: { chip: 'Gyro: Active', btn: 'Disable Gyroscope', pill: 'Gyro: Active', cls: 'active' },
      waiting: { chip: 'Gyro: Starting…', btn: 'Disable Gyroscope', pill: 'Gyro: Waiting for sensor…', cls: '' },
      'no-data': { chip: 'Gyro: No Sensor', btn: 'Disable Gyroscope', pill: 'Gyro: No sensor — using slider', cls: 'warn' },
      denied: { chip: 'Gyro: Denied', btn: 'Retry Gyroscope', pill: 'Gyro: Denied — using slider', cls: 'warn' },
      unsupported: { chip: 'Gyro: N/A', btn: 'Gyro Not Supported', pill: 'Gyro: Not supported — using slider', cls: 'warn' },
      idle: { chip: 'Enable Gyro', btn: 'Enable Gyroscope', pill: 'Gyro: Off · Manual Slider', cls: '' }
    };
    const meta = statusMap[gStatus] || statusMap.idle;

    gyroChip.classList.toggle('selected', this.engine.gyroEnabled && gStatus === 'active');
    gyroLbl.textContent = meta.chip;
    recenterChip.style.display = this.engine.gyroEnabled ? 'inline-flex' : 'none';

    if (radarGyroBtn) {
      radarGyroBtn.textContent = meta.btn;
      radarGyroBtn.disabled = gStatus === 'unsupported';
    }
    if (radarRecenterBtn) {
      radarRecenterBtn.style.display = this.engine.gyroEnabled ? 'inline-flex' : 'none';
    }
    if (radarGyroStatus) {
      radarGyroStatus.textContent = meta.pill;
      radarGyroStatus.className = `gyro-status-pill ${meta.cls}`.trim();
    }
  }

  _handleFrame(frame) {
    // Strictly prevent mixing LIVE MIC and SIMULATOR points on the same map
    if (this._currentPointSource && this._currentPointSource !== frame.source) {
      this.radarView.clear();
    }
    this._currentPointSource = frame.source;
    this.lastFrame = frame;
    this.echoView.update(frame);
    this.radarView.addFrame(frame);

    const sourceBadge = document.getElementById('badge-source');
    const isLive = frame.source === 'live';
    sourceBadge.className = `source-pill ${isLive ? 'live' : 'simulator'}`;
    sourceBadge.textContent = isLive ? 'LIVE MIC' : 'SIMULATOR';

    const echoes = frame.echoes || [];
    document.getElementById('metric-echo-count').textContent = String(echoes.length);

    const pills = document.getElementById('echo-pills');
    pills.innerHTML = '';

    if (echoes.length > 0) {
      const nearest = echoes[0];
      const maxSnr = Math.max(...echoes.map((e) => e.snrDb));
      document.getElementById('metric-nearest').textContent = `${nearest.distanceM.toFixed(2)} m`;
      document.getElementById('metric-sonar-snr').textContent = `${maxSnr.toFixed(1)} dB`;

      for (const e of echoes) {
        const pill = document.createElement('span');
        pill.className = `echo-pill ${isLive ? 'live' : 'sim'}`;
        pill.textContent = `${e.distanceM.toFixed(2)} m · ${e.snrDb.toFixed(1)} dB`;
        pills.appendChild(pill);
      }

      const summary = `${isLive ? 'SonarRoom' : 'SonarRoom [SIM]'}: ${nearest.distanceM.toFixed(2)} m echo (${Math.round(this.tempC)}°C, ${nearest.snrDb.toFixed(1)} dB)`;
      document.getElementById('bridge-summary').textContent = summary;
      document.getElementById('btn-send-to-chat').disabled = false;
    } else {
      document.getElementById('metric-nearest').textContent = '-- m';
      document.getElementById('metric-sonar-snr').textContent = '-- dB';
      document.getElementById('bridge-summary').textContent = isLive
        ? 'No echo above threshold — point at a hard wall!'
        : 'No simulated echo in this direction.';
      document.getElementById('btn-send-to-chat').disabled = true;
    }
  }

  _sendReadingToChat() {
    if (!this.lastFrame || !this.lastFrame.echoes || this.lastFrame.echoes.length === 0) {
      showSnackbar('Capture an echo reading first!');
      return;
    }
    const e = this.lastFrame.echoes[0];
    const tag = this.lastFrame.source === 'live' ? 'SonarRoom' : 'SonarRoom [SIM]';
    const msg = capChatMessage(
      `${tag}: ${e.distanceM.toFixed(2)} m echo (${Math.round(this.tempC)}°C, ${e.snrDb.toFixed(1)} dB)`
    );
    if (!this._writeStorage(PENDING_CHAT_KEY, msg)) {
      showSnackbar('Cannot save reading — browser storage is blocked or private.', 3400);
      return;
    }
    window.location.href = './index.html';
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
}

window.addEventListener('DOMContentLoaded', () => {
  new SonarRoomApp();
});
