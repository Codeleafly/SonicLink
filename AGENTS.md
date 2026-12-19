# AGENTS.md

Instructions and non-obvious constraints for AI coding agents working on **SonicLink**.

## Hard Constraints
- **Zero external dependencies & no build step:** Pure HTML, CSS, and native ES Modules (`type="module"`) only. Do not add npm packages, bundlers, frameworks, or other languages.
- **Feature branches:** Always create a new branch (e.g. `feature/<name>`) for any new feature; keep `main` untouched until verified and approved for merge/deploy.
- **App language & version:** All UI copy, comments, guides, and docs must stay in **English**. Keep the user-facing version label at **`v0.0.2`** unless explicitly asked to bump it.
- **Deferred features:** Do **not** add a QR code generator until requested. Do **not** re-add the removed audible Musical Mode (`1.8–4.5 kHz`); data runs exclusively in the pure-ultrasonic/near-silent band (`14.2–16.7 kHz`).
- **Offline-first PWA:** Relative paths only (`./...`) so the app works on both `http://localhost` and the GitHub Pages subpath (`/SonicLink/`).

## Architecture & Module Rules
- **`js/protocol/`** — Pure JS framing/FEC with zero DOM or Web Audio references (must stay runnable directly in Node.js):
  - `crc8.js`: CRC-8 (`0x07`).
  - `hamming.js`: Hamming(8,4) SECDED + Chase-2 soft LLR decoder (`decodeHamming84Soft`).
  - `interleave.js`: Bijective time-frequency interleaver (uses wide `stride = Math.max(3, Math.floor(m / 4))` and row rotation). Keep forward/inverse mappings exact bijections for any `m >= 1`.
  - `packet.js`: Encodes 8-byte MRC dual-diversity header (Copy 2 rotated by `+2` channels) + interleaved body. `FLAG_REPEAT_BODY` (`0x01`) is stored inside `meta` so the receiver auto-detects `1×` vs `2× MRC` body repetition. Bits `5–6` encode packet type (`PKT_DATA`, `PKT_ACK`, `PKT_NACK`) and `FLAG_ARQ_SEQ` (`0x08`) marks the leading `seqId` byte on ARQ `DATA` frames.
  - `arq.js`: Pure-JS Stop-and-Wait ARQ policy, `computeArqTimeoutMs`, `decideRetryStrategy`, `maySendNackForError`, `doesControlMatchPending` (`seqId === 0` wildcard on `HEADER_FAIL` / `WEAK_SIGNAL`), and `ArqSessionTracker` (bounded `(senderId, seqId)` dedup). Auto-ARQ is default **ON** when Mic is active and auto-**OFF** when Mic is off.
- **`js/dsp/`** — Pure JS DSP with zero DOM or Web Audio references (must run directly in Node.js):
  - `config.js`: Profiles `standard` (`4-Ch`, `14.6–16.5 kHz`), `longrange` (`2-Ch`, `14.6–15.4 kHz`, `50 ms` core, default `2× MRC`), `turbo8` (`8-Ch`, `14.2–16.7 kHz`). Gray-coded (`DIBIT_TO_TONE` / `TONE_TO_DIBIT`).
  - `fft.js`: Radix-2 FFT/IFFT, Goertzel power detector, and `matchChirpsMulti()` (single shared forward FFT across all chirp templates).
  - `link-quality.js`: Pure-JS link quality scorer & adaptive profile advisor (`evaluateLinkQuality`).
  - `modulator.js`: Schroeder low-PAPR phases + **pure linear per-symbol peak normalization**. Never add `tanh` or non-linear clipping — it causes intermodulation distortion (IMD) buzzing on small phone speakers and fake tones inside adjacent channels.
  - `demodulator.js`: 2-stage `4 kHz` high-pass filter, shared `16384`-pt FFT Smart Auto-Detect (`autoDetect: true` default), Goertzel fallback, `±24 Hz` carrier frequency-offset estimation/auto-compensation (`freqOffsetHz`, reset to `0` on `IDLE`), asymmetric quiet-baseline noise floor (prevents chirp spikes), and mid-packet weak-symbol watchdog. Always derive timing dynamically from `sampleRate` (never hardcode `48000` Hz; support both `48000` and `44100` Hz).
- **`js/audio/`** — Web Audio capture/playback:
  - `engine.js`: Must request `echoCancellation: false`, `noiseSuppression: false`, `autoGainControl: false`. Uses `AudioWorklet` (`worklet-processor.js`) with `ScriptProcessorNode` fallback and Half-Duplex Echo Guard.
  - UI chimes and Bat-Detector replay (`shiftUltrasonicToAudible`) must play **outside** ultrasonic packet windows and suppress RX briefly so they never self-trigger.
- **`js/ui/` & `css/`** — Mobile-first Material Design 3 from scratch (`tokens.css` dynamic `--md-seed-h` palette). `visualizer.js` renders FFT spectrum, zero-GC-churn scrolling waterfall spectrogram (`#canvas-waterfall`), oscilloscope, and dynamic `2/4/8`-channel CSI bars from `getProfile(profileId)`.

## Critical Gotchas
- **Service Worker cache (`sw.js`):** Whenever you add, remove, or rename a JS/CSS/HTML asset, update `CORE_ASSETS` in `sw.js` (missing files break `cache.addAll`). Whenever you change runtime behavior, bump `CACHE_NAME` (e.g. `soniclink-cache-r6` → `r7`) so installed/offline phones refresh.
- **Chirp matched-filter phase match:** When filtering incoming mic audio with the 2-stage `4 kHz` HPF in `demodulator.js`, chirp templates in `_buildAllProfileTables()` must pass through `_filterStateless()` using the exact same `hpfAlpha`.
- **Fine sync alignment:** Maximize `energyMargin` (`targetPow - avgOther`), not clipped SNR ratio — clipped ratio locks early inside the silent chirp gap under room echo.
- **Gain key versioning:** If default TX gain changes, bump the `localStorage` key (`soniclink-gain-v2`) so previously saved values do not pin users to an old distorted level.

## Verification & Local Dev
- **Syntax check all JS modules:**
  ```bash
  find js -name '*.js' -exec node --check {} +
  ```
- **Verify `sw.js` cached asset paths exist:**
  Parse `./...` entries in `sw.js` and assert each file exists on disk before committing.
- **DSP / Modem round-trip tests (Node.js):**
  Import `js/protocol/packet.js`, `js/dsp/modulator.js`, and `js/dsp/demodulator.js` directly in Node. Test both `48000` and `44100` Hz across all 3 profiles (`standard`, `longrange`, `turbo8`), both `autoDetect: true` (multi-profile continuous stream) and manual (`useMatchedFilter: true/false`), plus added noise/voice interference (`800 + 2200 Hz`) and room echo.
- **Local browser test** (required for ES Modules & `getUserMedia`):
  ```bash
  python3 -m http.server 8080
  ```
  Open `http://localhost:8080`.

## Deployment
- Hosted from the `main` branch root on **GitHub Pages** (keep `.nojekyll` present):
  - Repo: `https://github.com/Codeleafly/SonicLink`
  - Live HTTPS URL: `https://codeleafly.github.io/SonicLink/`
- After pushing to `main`, verify Pages build completes (`gh api /repos/Codeleafly/SonicLink/pages/builds/latest`).
