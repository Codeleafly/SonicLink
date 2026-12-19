# SonicLink v0.0.1

**Pure-Ultrasonic Offline Sound-Wave Messenger** — Built from scratch using pure **HTML, CSS, and Modular JavaScript** with zero external libraries.

Designed for the **Sriramik Science Exhibition (28 February 2027)** so visitors and parents can *see, feel, and even replay* how invisible physical waves carry digital messages through air without Wi-Fi, Bluetooth, or Cellular data.

---

## Core Architecture & Experimental Features

- **Smart Auto-Detect Receiver (Default ON):** Uses a single shared 16384-pt FFT to simultaneously scan all 3 chirp signatures (`2-Ch Long-Range`, `4-Ch Standard`, `8-Ch Turbo`), auto-calibrate the room noise floor, and switch channel count, symbol timing, and `2× MRC` decoding automatically with zero manual setup!
- **Pure Ultrasonic Sweet Spot (`14.2–16.7 kHz`):** Operates above human speech, fan noise, and everyday room reverberation with zero-IMD linear peak normalization.
- **3 Ultrasonic Transmission Profiles (in Settings → Experimental Features):**
  - **Silent 4-Ch (Default):** `14.6–16.5 kHz`, 4 parallel Gray-coded channels, `222 coded bps`.
  - **Long-Range 2-Ch (Experimental):** `14.6–15.4 kHz`, 2 channels + `50 ms` integration + `2×` MRC payload repetition (`+9 dB` margin for 2×–3× range!).
  - **Turbo 8-Ch (Experimental):** `14.2–16.7 kHz`, 8 parallel orthogonal channels (`16` bits/symbol, `444 coded bps` close-range speed test!).
- **FFT Chirp Matched-Filter Sync:** Sonar-style pulse compression locks onto weak signals from farther away (toggleable vs Goertzel Sync).
- **2-Stage 4 kHz High-Pass Filter:** Rejects speech, laughter, shouting, and rumble before demodulation.
- **Bat-Detector "Hear Wave" Replay:** Heterodyne frequency shifting translates ultrasonic waves down to soft `~1–3 kHz` audible chimes so visitors can hear what traveled invisibly!
- **Audible UI Chimes & Haptic Vibration:** Gentle feedback outside data packets for a tactile parent demo.
- **MRC Diversity Header + Interleaver + Chase-2 Soft Hamming(8,4) + CRC-8.**
- **Live 2/4/8-Channel CSI & Offline PWA:** Real-time sub-carrier SNR bars plus Service Worker caching for **Airplane Mode** demonstrations.
