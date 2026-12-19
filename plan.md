# plan.md — SonicLink Future Features Roadmap (60 Features)

A forward-looking roadmap for **SonicLink (`v0.0.2` → Exhibition 2027 & Beyond)**, built strictly around SonicLink's core principles: **pure HTML, CSS, and native ES Modules**, **zero external dependencies**, **no build step**, **offline-first PWA**, and **pure-ultrasonic acoustics (`14.2–16.7 kHz`)** for the **Sriramik Science Exhibition (28 February 2027)**.

> **Legend:**
> - **Near-Term** — High-value, lightweight improvements ideal before the exhibition.
> - **Mid-Term** — Deeper DSP, protocol, or exhibition interactivity features.
> - **Long-Term** — Research-grade extensions and multi-device networking experiments.
> - **Planned Only:** QR code onboarding (#37) and optional tiny pixel-art/binary transfer (#14) are documented here as future items only and are **not** implemented in `v0.0.2`.

---

## A. DSP & Physical Layer (Features 1–9)

1. **Dynamic Sub-Carrier Frequency Shift Compensation (Doppler/Clock Drift Tracking)** — `[Mid-Term]` Measure fractional carrier offset across `SyncA`/`SyncB` and adjust Goertzel frequencies dynamically to handle moving phones and cheap crystal clock skew (`±150 ppm`).
2. **Fractional Symbol Timing Recovery (Early-Late Gate)** — `[Mid-Term]` Track symbol-boundary drift over long packets (`> 100` bytes) with early/mid/late Goertzel energy taps so timing stays centered even on `44100 Hz` devices.
3. **Sub-Band Pre-Emphasis / Speaker-Mic Equalization** — `[Near-Term]` Apply an adaptive per-channel tilt curve derived from past `CSI` readings so weak upper carriers (`16.0–16.7 kHz`) get boosted on budget phones.
4. **OFDM Guard-Interval Experiment (Cyclic Prefix Profile)** — `[Long-Term]` Add an experimental IFFT/FFT multi-carrier profile using a cyclic prefix in `js/dsp/fft.js` to demonstrate multipath immunity alongside MFSK.
5. **Barker / Zadoff-Chu Chirp-Alternative Preamble** — `[Mid-Term]` Test constant-amplitude zero-autocorrelation (`CAZAC`) sequences in `modulator.js`/`demodulator.js` for sharper autocorrelation peaks in reflective halls.
6. **Narrowband Notch Interference Suppressor** — `[Near-Term]` Track persistent high-energy ultrasonic tones (e.g., CRT/inverter/fluorescent whine) in the idle noise baseline and down-weight their LLR confidence automatically.
7. **Reed-Solomon Outer Error-Correction Layer (`RS(n,k)` over `GF(2^8)`)** — `[Long-Term]` Implement a compact pure-JS Reed-Solomon encoder/decoder behind Hamming(8,4) to recover whole erased symbols during sudden hand-claps.
8. **Convolutional Code + Soft Viterbi Decoder Profile** — `[Long-Term]` Offer an experimental rate-1/2 constraint-length-7 Viterbi option in `js/protocol/` to compare coding gain live against Hamming(8,4) + Chase-2.
9. **Adaptive Quiet-Gap / Reverb Tail Calibration** — `[Mid-Term]` Measure room `RT60`-style echo decay from a short chirp impulse and tune `guardMs` and `chirpGapMs` automatically for classrooms vs. open auditoriums.

---

## B. Protocol, Mesh & Networking (Features 10–18)

10. **Selective Multi-Fragment Message Splitting (Long Messages > 180 B)** — `[Mid-Term]` Segment longer essays into numbered frames using the reserved header flags and reassemble them with per-fragment `ACK` confirmation.
11. **Persistent Cross-Device Sequence Window (Go-Back-N / Sliding Window)** — `[Long-Term]` Extend `js/protocol/arq.js` from Stop-and-Wait to a 2–4 frame sliding window to visualize throughput gains over TCP-style flow control.
12. **Acoustic Broadcast Presence Beacons (Neighbor Discovery)** — `[Mid-Term]` Emit periodic low-power ultrasonic "ping" frames carrying `senderId` + nickname so nearby phones populate a live air-gapped peer roster.
13. **Two-Hop Acoustic Relay / Mesh Forwarding** — `[Long-Term]` Allow a middle phone to store-and-forward packets with a TTL counter and loop-prevention hash to bridge two devices across a crowded hall.
14. **Optional Tiny Monochrome Pixel-Art / 16×16 Sticker Transfer (Planned Only)** — `[Mid-Term]` Compress 1-bit pixel doodles (`32` bytes raw, RLE-packed) into a dedicated payload type for memorable kid-friendly exhibition demos (deferred until explicitly requested).
15. **Compact Dictionary / Huffman Text Compression** — `[Near-Term]` Add a tiny pure-JS static English/emoji dictionary coder to shrink common exhibition phrases by ~30–45%, boosting effective bps without lowering SNR.
16. **Per-Sender Friendly Nicknames** — `[Near-Term]` Let visitors tag their `senderId` (`1..15`) with a short name (broadcast via an optional lightweight announce frame) instead of only `Air Wave #7`.
17. **Acoustic Ping / Round-Trip Time (RTT) & Distance Estimator** — `[Mid-Term]` Measure `TX→ACK` turnaround minus fixed `280 ms` delay using `performance.now()` and convert residual flight time (`v ≈ 343 m/s`) into an approximate meter readout.
18. **CSMA/CA Carrier-Sense Backoff (Listen-Before-Talk)** — `[Near-Term]` Check live ultrasonic band energy and random backoff before transmitting so two exhibition phones pressing Send together avoid collisions.

---

## C. Security & Privacy (Features 19–24)

19. **Web Crypto AES-GCM Optional Message Encryption** — `[Mid-Term]` Use the browser's built-in `crypto.subtle` API (zero dependencies) with a shared exhibition room passphrase so eavesdroppers only decode ciphertext.
20. **Short-SAS (Short Authentication String) Visual Key Check** — `[Mid-Term]` Derive a 2-emoji or 4-hex fingerprint from the shared key via SHA-256 so visitors can verify both phones share the same secret key.
21. **HMAC-Truncated Replay Protection & Nonce Window** — `[Long-Term]` Append a 2-byte truncated HMAC + rolling counter when encryption is active to reject replayed ultrasonic recordings.
22. **Ephemeral "No-History" Exhibition Kiosk Mode** — `[Near-Term]` Automatically clear chat bubbles and `localStorage` message logs after idle timeout while keeping calibration and theme preferences intact.
23. **Acoustic Jammer / Spoof Alert Indicator** — `[Mid-Term]` Surface a subtle warning chip when repeated invalid headers, unexpected energy spikes, or duplicate forged `senderId` frames hit the receiver.
24. **Per-Session Randomized Sender ID Rotation** — `[Near-Term]` Offer a one-tap button (or automatic option) to rotate `senderId` (`1..15`) between demo sessions to prevent stale deduplication collisions.

---

## D. Exhibition & Physics Visualizers (Features 25–34)

25. **Real-Time Rolling Spectrogram (Waterfall Display)** — `[Near-Term]` Render a scrolling time-frequency heatmap canvas (`13.8–17.3 kHz`) so visitors visibly see diagonal FM chirps and horizontal MFSK tone stairs.
26. **Interactive Wave-Block Challenge Mode** — `[Near-Term]` Display a guided live meter showing peak-vs-blocked SNR drop (`dB` delta) when a parent puts a notebook, hand, or glass between two phones.
27. **Live Chirp Matched-Filter Correlation Scope** — `[Mid-Term]` Plot `matchChirpsMulti()` output peaks in real time so judges can watch pulse compression snap above the noise floor even when waves look invisible.
28. **Bit-Error Constellation / LLR Confidence Strip** — `[Mid-Term]` Color-code each decoded symbol's 8-bit soft LLR margins (strong green → fragile amber → Chase-2 rescued purple) so visitors literally watch error correction work.
29. **Step-by-Step Slow-Motion Packet Inspector** — `[Near-Term]` Let judges tap any chat bubble to scrub through `UTF-8 → Bits → Hamming(8,4) → Interleave → Chirp → Tones` stage by stage.
30. **Interactive Frequency-vs-Distance Calculator Card** — `[Near-Term]` Include an offline physics widget illustrating atmospheric attenuation, inverse-square loss (`-6 dB` per doubling), and speed of sound vs. temperature.
31. **Audible "Slo-Mo" Wave Playback (0.25× Speed + Pitch Shift)** — `[Near-Term]` Extend the Bat-Detector replay button with a slowed-down mode so visitors can hear individual sync chirps, Guard Gaps, and chords clearly.
32. **Side-by-Side Profile Comparison Board** — `[Near-Term]` Visualize theoretical vs. measured airtime, bps, bandwidth, and SNR margin across `2-Ch Long-Range`, `4-Ch Standard`, and `8-Ch Turbo`.
33. **ARQ Exchange Timeline Diagram (Live Sequence Trace)** — `[Mid-Term]` Draw a mini real-time two-column `TX ↔ RX` sequence timeline inside Wave Lab showing each `DATA`, `NACK`, retry escalation, and `ACK`.
34. **Full-Screen Stage / Projector Kiosk Layout** — `[Near-Term]` Add a high-contrast large-font exhibition display mode showing the latest received message, SNR gauge, and waterfall across a busy hall.

---

## E. UX, Material You & Accessibility (Features 35–42)

35. **Live Message Draft Autosave & Preset Editor** — `[Near-Term]` Persist custom exhibition quick-send preset chips in `localStorage` so students can tailor messages for judges on the spot.
36. **Keyboard Shortcuts & Focus Trap Polish** — `[Near-Term]` Add `Ctrl/Cmd+K` profile cycle, `Alt+M` mic toggle, and full modal focus trapping for smooth laptop/presenter control.
37. **QR Code Share Link Generator (Planned Only)** — `[Mid-Term]` Generate a pure-JS inline SVG QR code of the app URL directly inside the Share modal so parents can scan offline (explicitly deferred until requested).
38. **Guided Interactive First-Run Walkthrough (3-Step Tour)** — `[Near-Term]` Offer a dismissible overlay showing *Start Mic → Send Wave → Watch Wave Lab* for new visitors on their own phones.
39. **High-Contrast Colorblind-Safe Theme & Patterned Badges** — `[Near-Term]` Add a toggle using distinct icons, line dashes, and Okabe-Ito-inspired channel colors so CSI bars and status chips stay unmistakable.
40. **Reduced-Motion Accessibility Support (`prefers-reduced-motion`)** — `[Near-Term]` Respect OS reduced-motion settings by softening canvas animation rates and disabling bubble bounce/dot-pulse animations.
41. **Multi-Language Exhibition UI Packs (English / Regional Scripts)** — `[Mid-Term]` Support optional pure-JSON string packs (keeping English as default) so parents who prefer local language labels can switch live during the expo.
42. **In-App Voice-to-Text / Screen-Reader Live Announcements** — `[Mid-Term]` Improve ARIA live regions for incoming messages and ARQ delivery updates so assistive technology announces delivery status clearly.

---

## F. Reliability, Calibration & Diagnostics (Features 43–50)

43. **Automated Speaker-Mic Self-Calibration Wizard** — `[Near-Term]` Play a gentle 3-level ultrasonic sweep to measure local speaker distortion/roll-off and recommend an optimal linear TX gain automatically.
44. **Background Noise Classifier Pill** — `[Near-Term]` Detect speech rumble vs. ultrasonic interference vs. quiet room and display an actionable hint (e.g., *"Hall noisy — try 2-Ch Long-Range"*).
45. **Exportable Session Telemetry Log (CSV / JSON Download)** — `[Near-Term]` Let students download anonymized packet SNR, BER, retry count, profile, and sync correlation stats for their exhibition poster charts.
46. **One-Tap Acoustic Stress-Test Runner (10-Packet Sweep)** — `[Near-Term]` Send a timed sequence of test packets across `4-Ch`, `2-Ch`, and `8-Ch` while logging delivery rate, median SNR, and auto-fixed bits.
47. **Automatic Thermal / CPU Throttling Guard** — `[Mid-Term]` Monitor `AudioWorklet` callback pacing and `requestAnimationFrame` delta times, automatically scaling Wave Lab canvas FPS (`60 → 20 fps`) on older phones so DSP never drops frames.
48. **Sample-Rate Mismatch & Bluetooth Warning Detector** — `[Near-Term]` Inspect active `MediaStreamTrack` label/settings and warn visitors when a Bluetooth headset or aggressive DSP profile hijacks mic audio.
49. **Persistent Room Profile Presets** — `[Mid-Term]` Save calibrated noise floor, preferred TX gain, and profile settings under named locations (e.g., *Quiet Lab*, *Main Hall*, *Outdoor Yard*).
50. **In-App Diagnostic Snapshot Card** — `[Near-Term]` Show `sampleRate`, `AudioWorklet` vs `ScriptProcessor` status, `sw.js` cache version, `online` state, and ARQ counters in a single copyable troubleshooting sheet.

---

## G. PWA, Offline & Hardware Integration (Features 51–55)

51. **Screen Wake Lock During Exhibition Hosting** — `[Near-Term]` Use `navigator.wakeLock.request('screen')` while Mic Listening is active so demo phones never sleep mid-presentation.
52. **Audio Output / Input Device Selector** — `[Mid-Term]` Enumerate microphones and speakers via `mediaDevices.enumerateDevices()` so laptop booths can pick an external USB mic or tweeter array.
53. **Periodic Cache Integrity Check & One-Tap Update Banner** — `[Near-Term]` Listen for `ServiceWorkerRegistration.onupdatefound` and surface a friendly *"New version ready — Tap to refresh"* snackbar instead of silent stale caches.
54. **Web Serial / Micro-Controller Bridge (Optional Lab Demo)** — `[Long-Term]` Pair SonicLink with an ultrasonic piezo buzzer/sensor on an Arduino/ESP32 via the browser Web Serial API to visualize hardware sound reception.
55. **Stereo / Dual-Speaker Spatial TX Experiment** — `[Long-Term]` Split even/odd carrier channels across Left/Right stereo speakers (where supported) to reduce single-speaker IMD and explore acoustic MIMO.

---

## H. Research & Benchmarking (Features 56–60)

56. **Built-In Synthetic Channel Simulator (AWGN + Echo + Doppler)** — `[Mid-Term]` Expose configurable noise SNR, multipath echo delay/gain, and voice-interference sliders right inside Wave Lab for repeatable judge experiments.
57. **BER vs. SNR Live Curve Plotter** — `[Mid-Term]` Run quick simulated sweeps in pure JS to plot measured bit-error-rate curves comparing `Uncoded` vs `Hamming(8,4)` vs `Chase-2 Soft` vs `2× MRC`.
58. **Ultrasonic vs. Near-Ultrasonic Safety & Audibility Study Mode** — `[Near-Term]` Document SPL/age-hearing roll-off facts inside the Physics Guide alongside live linear-peak readout (`dBFS`) to reassure parents.
59. **Headless Node.js Regression Benchmark Suite (`tests/`)** — `[Near-Term]` Formalize the Node DSP/ARQ/IMD verification scripts into a lightweight zero-dependency benchmark printing pass/fail matrices and throughput tables across `48000` & `44100 Hz`.
60. **Exhibition Field-Trial Report Template (`docs/field-trial.md`)** — `[Near-Term]` Provide a printable markdown sheet to record real-world distance tests (`0.5 m`, `1 m`, `2 m`, `3 m`, `5 m`), phone models, and crowd noise levels before 28 February 2027.
