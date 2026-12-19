# SonicLink v0.0.2

**Pure-Ultrasonic Offline Sound-Wave Messenger** — Built from scratch using pure **HTML, CSS, and Modular JavaScript** with zero external libraries.

Designed for the **Sriramik Science Exhibition (28 February 2027)** so visitors and parents can *see, feel, and even replay* how invisible physical waves carry digital messages through air without Wi-Fi, Bluetooth, or Cellular data.

---

## Core Architecture & Features

- **Two-Way Auto-ARQ Handshake & Adaptive Link Recovery:** Core setting (default **ON** when Mic is active; automatically **OFF/inactive** when Mic is off or permission is denied). Receivers reply after a quiet `280 ms` turnaround with pure-ultrasonic `ACK` or `NACK` (`HEADER_FAIL`, `CRC_FAIL`, `WEAK_SIGNAL`) packets. Senders automatically retry up to `2` times with adaptive escalation (`2× MRC` on `CRC_FAIL`, `2-Ch Long-Range + 2× MRC` on `HEADER_FAIL` / `WEAK_SIGNAL` / timeout), deduplicate lost-`ACK` retries, and never ping-pong on control packets.
- **Carrier Frequency-Offset Auto-Compensation (Doppler / Clock Drift):** After `SyncA`/`SyncB` timing lock, a lightweight `±24 Hz` (`6 Hz` step) matched-power sweep estimates carrier drift (requiring `> 4%` gain over `0 Hz` to avoid false shifts) and dynamically shifts Goertzel demodulator tones — reporting `Δf ±XXHz` in Wave Lab and chat telemetry.
- **Smart Auto-Detect Receiver (Default ON):** Uses a single shared 16384-pt FFT to simultaneously scan all 3 chirp signatures (`2-Ch Long-Range`, `4-Ch Standard`, `8-Ch Turbo`), auto-calibrate the room noise floor, and switch channel count, symbol timing, and `2× MRC` decoding automatically with zero manual setup!
- **Real-Time Scrolling Waterfall Spectrogram:** SDR-style Time–Frequency heatmap in Wave Lab displaying diagonal FM chirps, `SyncA`/`SyncB`, and parallel data lanes using a zero-GC-churn offscreen buffer shared with the FFT spectrum pass.
- **Smart Link Advisor & Session Benchmark CSV Export:** Scores live acoustic quality (`0–100`), classifies room noise (`Quiet`/`Moderate`/`Noisy Hall`), measures lane tilt (`dB`), recommends the optimal TX profile with a 1-tap `Use Recommended` button (never auto-forced), exports session telemetry as CSV, and includes a built-in **`Stress Test (Drift+Voice)`** simulator (`+16 Hz` drift + `800/2200 Hz` voice interference + echo).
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

---

## Module Architecture

```text
index.html                  SonicLink Messenger shell & Material You UI
manifest.webmanifest        Offline PWA manifest
sw.js                       Service Worker (soniclink-cache-r13)
css/                        tokens.css, base.css, components.css, layout.css
js/
├── app.js                  Coordinator, ARQ state machine, telemetry & stress test
├── protocol/
│   ├── crc8.js             CRC-8 (0x07) integrity check
│   ├── hamming.js          Hamming(8,4) SECDED + Chase-2 soft LLR decoder
│   ├── interleave.js       Bijective time-frequency interleaver
│   ├── packet.js           MRC header, DATA/ACK/NACK framing & FLAG_ARQ_SEQ
│   └── arq.js              Stop-and-Wait ARQ policy, timeouts & dedup tracker
├── dsp/
│   ├── config.js           2-Ch / 4-Ch / 8-Ch ultrasonic profiles
│   ├── fft.js              Radix-2 FFT/IFFT, Goertzel & multi-chirp matcher
│   ├── link-quality.js     Pure-JS link quality scorer & profile advisor
│   ├── modulator.js        Schroeder low-PAPR linear-norm TX & Bat-Detector
│   └── demodulator.js      2-stage 4 kHz HPF, Auto-Detect RX & Δf drift tracking
├── audio/
│   ├── engine.js           Web Audio TX/RX, Echo Guard, chimes & haptics
│   └── worklet-processor.js Off-thread raw PCM capture AudioWorklet
└── ui/
    ├── chat.js             Chat feed, live ARQ/Δf badges & Hear Wave button
    ├── modals.js           Dialogs, Escape close, share link & snackbar
    ├── theme.js            Dynamic M3 seed-hue light/dark theme manager
    └── visualizer.js       FFT spectrum, waterfall spectrogram, scope, CSI & pipeline
```
