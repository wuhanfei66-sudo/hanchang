# Third-party components

This test build uses the pinned versions recorded in package-lock.json.

- Express 5.1.0, ws 8.18.3 and Busboy 1.6.0: MIT licenses.
- opus-decoder 0.7.11: MIT wrapper; underlying Opus components retain their licenses.
- Capacitor 7.4.3: MIT; Android and iOS project dependencies retain their original notices.
- Electron 44.8.0: MIT; the Windows runtime includes LICENSE.electron.txt and LICENSES.chromium.html.
- AudioShift container readers and music_unlock helpers: MIT. See server/audioshift/LICENSE-MIT and LICENSE-Unlock-Music.txt.
- The QMC files under tests/fixtures are public upstream test vectors, not user songs or account keys. The other audio fixtures are synthetic.

FFmpeg and native libopus run on the server as operating-system packages. They are not bundled into the mobile or Windows application. Their licenses and source information are provided by the installed operating-system packages.

The developer-only browser QA uses Playwright and Chrome Headless Shell. Those test tools and browser profiles are excluded from the source delivery and application installers.
