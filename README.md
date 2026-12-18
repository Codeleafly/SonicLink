# SonicLink v0.1

**Offline Real-Time Sound-Wave Messenger** — Built from scratch using pure **HTML, CSS, and Modular JavaScript** with zero external libraries.

Designed for the **Sriramik Science Exhibition (28 February 2027)** so visitors and parents can *hear, visualize, block, and feel* how physical waves carry digital information through air without Wi-Fi, Bluetooth, or Cellular data.

---

## Scientific Features

- **Parallel Multi-Tone 4×4-FSK (Mini-OFDM):** Transmits 4 orthogonal sine frequencies simultaneously per `36 ms` symbol (`8` coded bits/symbol, ~`222 coded bps`) with a `5 ms` inter-symbol echo guard.
- **Ear-Safe Acoustic Modes:**
  - **Musical Mode (`1.8–4.5 kHz`):** Gentle Hann-windowed polyphonic chimes capped at a safe soft-limited ceiling (`<= 85%` gain).
  - **Near-Silent Mode (`14.8–17.4 kHz`):** High-band comparison mode.
- **Chirp Synchronization:** `70 ms` upward FM chirp + `45 ms` echo decay gap + dual-symbol (`0x33`, `0x99`) fine peak alignment at ~`1.5 ms` resolution.
- **Hamming(8,4) SECDED + CRC-8:** Automatically repairs single-bit errors caused by exhibition hall noise and detects double-bit errors.
- **Pure-JS DSP Engine:** Custom Goertzel tone detector + Radix-2 Cooley-Tukey FFT + `AudioWorklet` capture (with `ScriptProcessorNode` fallback) + raw mic constraints (`echoCancellation: false`, `noiseSuppression: false`, `autoGainControl: false`).
- **True Offline Proof (PWA):** Service Worker caches all modules so visitors can enable **Airplane Mode** after loading and still exchange messages over sound waves.
- **Material You (M3) Mobile-First UI:** Dynamic seed color themes, light/dark mode, live FFT spectrum, oscilloscope, SNR/throughput telemetry, and a step-by-step **Live Physics Pipeline**.

## Modular Structure

```text
SonicLink/
├── index.html
├── manifest.webmanifest
├── sw.js
├── css/
│   ├── tokens.css
│   ├── base.css
│   ├── components.css
│   └── layout.css
└── js/
    ├── app.js
    ├── audio/
    │   ├── engine.js
    │   └── worklet-processor.js
    ├── dsp/
    │   ├── config.js
    │   ├── demodulator.js
    │   ├── fft.js
    │   └── modulator.js
    ├── protocol/
    │   ├── crc8.js
    │   ├── hamming.js
    │   └── packet.js
    └── ui/
        ├── chat.js
        ├── modals.js
        ├── theme.js
        └── visualizer.js
```

## Running Locally

Because ES Modules and `getUserMedia` require `localhost` or `HTTPS`:

```bash
python3 -m http.server 8080
```

Then open `http://localhost:8080` in your browser.
