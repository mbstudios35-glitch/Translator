# Habla
Open it, talk as long as you like, press Translate. English comes back as spoken Spanish, Spanish as spoken English.

Static files, no build step, served by GitHub Pages. Each phone needs its own Gemini API key, entered once and stored only on that phone.

- Listening and translating: Google Gemini (`gemini.js`)
- Voice: Supertonic 3, runs on the phone, no limits (`voice.js`, `voice-worker.js`, model files in `voice/`; code MIT, `vector_estimator` re-packed here to run faster, `vocoder-clean` with its noisy activation rounding removed; model weights under Supertone's OpenRAIL-M licence)
- After changing app files, bump `CACHE` in `sw.js`.
