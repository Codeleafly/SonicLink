const CACHE_NAME = 'soniclink-cache-r11';

const CORE_ASSETS = [
  './',
  './index.html',
  './sonar.html',
  './manifest.webmanifest',
  './css/tokens.css',
  './css/base.css',
  './css/components.css',
  './css/layout.css',
  './css/sonar.css',
  './js/app.js',
  './js/protocol/crc8.js',
  './js/protocol/hamming.js',
  './js/protocol/interleave.js',
  './js/protocol/packet.js',
  './js/protocol/arq.js',
  './js/dsp/config.js',
  './js/dsp/fft.js',
  './js/dsp/modulator.js',
  './js/dsp/demodulator.js',
  './js/audio/worklet-processor.js',
  './js/audio/engine.js',
  './js/ui/theme.js',
  './js/ui/visualizer.js',
  './js/ui/chat.js',
  './js/ui/modals.js',
  './js/sonar/dsp.js',
  './js/sonar/engine.js',
  './js/sonar/view2d.js',
  './js/sonar/app.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(CORE_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  event.respondWith(
    caches.match(event.request).then((cached) => {
      const fetchPromise = fetch(event.request)
        .then((response) => {
          if (response && response.status === 200 && response.type === 'basic') {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return response;
        })
        .catch(() => cached);

      return cached || fetchPromise;
    })
  );
});
