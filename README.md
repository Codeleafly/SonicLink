# SonicLink v0.0.2

**Pure-Ultrasonic Offline Sound-Wave Messenger** — Built from scratch using pure **HTML, CSS, and Modular JavaScript** with zero external libraries.

Designed for the **Sriramik Science Exhibition (28 February 2027)** so visitors and parents can *see, feel, and even replay* how invisible physical waves carry digital messages through air without Wi-Fi, Bluetooth, or Cellular data.

---

## Core Architecture & Features

- **Two-Way Auto-ARQ Handshake & Adaptive Link Recovery (New in v0.0.2):** Core setting (default **ON** when Mic is active; automatically **OFF/inactive** when Mic is off or permission is denied). Receivers reply after a quiet `280 ms` turnaround with pure-ultrasonic `ACK` or `NACK` (`HEADER_FAIL`, `CRC_FAIL`, `WEAK_SIGNAL`) packets. Senders automatically retry up to `2` times with adaptive escalation (`2× MRC` on `CRC_FAIL`, `2-Ch Long-Range + 2× MRC` on `HEADER_FAIL` / `WEAK_SIGNAL` / timeout), deduplicate lost-`ACK` retries, and never ping-pong on control packets.
- **Smart Auto-Detect Receiver (Default ON):** Uses a single shared 16384-pt FFT to simultaneously scan all 3 chirp signatures (`2-Ch Long-Range`, `4-Ch Standard`, `8-Ch Turbo`), auto-calibrate the room noise floor, and switch channel count, symbol timing, and `2× MRC` decoding automatically with zero manual setup!
- **Pure Ultrasonic Sweet Spot (`14.2–16.7 kHz`):** Operates above human speech, fan noise, and everyday room reverberation with zero-IMD linear peak normalization.
- **3 Ultrasonic Transmission Profiles (in Settings → Experimental Features):**
  - **Silent 4-Ch (Default):** `14.6–16.5 kHz`, 4 parallel Gray-coded channels, `222 coded bps`.
  - **Long-Range 2-Ch (Experimental):** `14.6–15.4 kHz`, 2 channels + `50 ms` integration + `2×` MRC payload repetition (`+9 dB` margin for 2×–3× range!).
  - **Turbo 8-Ch (Experimental):** `14.2–16.7 kHz`, 8 parallel orthogonal channels (`16` bits/symbol, `444 coded bps` close-range speed test!).
- **FFT Chirp Matched-Filter Sync:** Sonar-style pulse compression locks onto weak signals from farther away (toggleable vs Goertzel Sync).
- **2-Stage 4 kHz High-Pass Filter:** Rejects speech, laughter, shouting, and rumble before demodulation.
- **Bat-Detector "Hear Wave" Replay:** Heterodyne frequency shifting translates ultrasonic waves down to soft `~1–3 kHz` audible chimes so visitors can hear what traveled invisibly!
- **Audible UI Chimes & Haptic Vibration:** Gentle feedback outside data packets (suppressed during active ARQ windows) for a tactile parent demo.
- **MRC Diversity Header + Interleaver + Chase-2 Soft Hamming(8,4) + CRC-8.**
- **Live 2/4/8-Channel CSI & Offline PWA:** Real-time sub-carrier SNR bars plus Service Worker caching for **Airplane Mode** demonstrations.
- **SonarRoom Companion (`sonar.html`):** Zero-dependency 1D Echo Profile & 2D Polar Radar (Canvas 2D, 100% offline with Gyroscope permission handling + manual yaw slider fallback), temperature-calibrated speed of sound, and one-tap **Send to SonicLink Chat** bridge.

---

## Module Architecture

```text
index.html                  SonicLink Messenger shell & Material You UI
sonar.html                  SonarRoom (1D Echo & 2D Radar Canvas) scanner
manifest.webmanifest        Offline PWA manifest
sw.js                       Service Worker (soniclink-cache-r11)
css/                        tokens.css, base.css, components.css, layout.css, sonar.css
js/
├── app.js                  Coordinator, ARQ state machine & UI wiring
├── protocol/
│   ├── crc8.js             CRC-8 (0x07) integrity check
│   ├── hamming.js          Hamming(8,4) SECDED + Chase-2 soft LLR decoder
│   ├── interleave.js       Bijective time-frequency interleaver
│   ├── packet.js           MRC header, DATA/ACK/NACK framing & FLAG_ARQ_SEQ
│   └── arq.js              Stop-and-Wait ARQ policy, timeouts & dedup tracker
├── dsp/
│   ├── config.js           2-Ch / 4-Ch / 8-Ch ultrasonic profiles
│   ├── fft.js              Radix-2 FFT/IFFT, Goertzel & multi-chirp matcher
│   ├── modulator.js        Schroeder low-PAPR linear-norm TX & Bat-Detector
│   └── demodulator.js      2-stage 4 kHz HPF, Auto-Detect RX & soft LLR output
├── audio/
│   ├── engine.js           Web Audio TX/RX, Echo Guard, chimes & haptics
│   └── worklet-processor.js Off-thread raw PCM capture AudioWorklet
└── ui/
    ├── chat.js             Chat feed, live ARQ badges & Hear Wave button
    ├── modals.js           Dialogs, Escape close, share link & snackbar
    ├── theme.js            Dynamic M3 seed-hue light/dark theme manager
    └── visualizer.js       FFT spectrum, oscilloscope, CSI bars & pipeline
js/sonar/
├── dsp.js                  Pure-JS ultrasonic chirp, FFT envelope & room sim
├── engine.js               Mic ping/capture, gyro permission & mode guard
├── view2d.js               Built-in 1D Echo & 2D Polar Radar Canvas views
└── app.js                  SonarRoom UI coordinator & SonicLink Chat bridge
```
