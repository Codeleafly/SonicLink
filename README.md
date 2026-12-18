# SonicLink v0.0.1

**Offline Real-Time Sound-Wave Messenger** — Built from scratch using pure **HTML, CSS, and Modular JavaScript** with zero external libraries.

Designed for the **Sriramik Science Exhibition (28 February 2027)** so visitors and parents can *hear, visualize, block, and feel* how physical waves carry digital information through air without Wi-Fi, Bluetooth, or Cellular data.

---

## Scientific Features

- **Schroeder Low-PAPR Multi-Tone Synthesis:** Optimizes carrier phase offsets with pure linear per-symbol peak normalization (`62%` default, zero intermodulation distortion).
- **Gray-Coded 4×4-FSK + Time-Frequency Interleaver:** Adjacent-tone confusion flips only 1 bit, and a bijective interleaver spreads burst noise or speaker frequency notches across codewords.
- **MRC Diversity Header:** Sends dual channel-rotated header copies and merges their soft LLRs via Maximal-Ratio Combining.
- **Chase-2 Soft Hamming(8,4) + CRC-8:** Uses analog Goertzel log-likelihood margins to rescue 2-bit erasures automatically.
- **Ear-Safe Acoustic Modes:**
  - **Musical Mode (`1.8–4.5 kHz`):** Gentle Tukey-windowed polyphonic chimes (`36 ms` symbol with `5 ms` echo guard).
  - **Near-Silent Mode (`14.8–17.4 kHz`):** High-band comparison mode.
- **Chirp Synchronization & CSI:** `70 ms` upward FM chirp + `45 ms` echo decay gap + fine `1.5 ms` alignment + live 4-channel SNR monitoring.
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
    │   ├── interleave.js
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
