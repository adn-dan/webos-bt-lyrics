# webOS BT Lyrics

Synced lyrics, album art and a live spectrum analyzer for music played over Bluetooth to an LG webOS TV.

When a phone streams music to the TV over Bluetooth, webOS opens its built-in **Sound Share** app, which only shows a "connected" screen with basic controls. This project adds a full-screen overlay to Sound Share:

- **Synced lyrics** that scroll with the song (from [LRCLIB](https://lrclib.net)), with plain lyrics as a fallback.
- **Album art** (iTunes Search API, Deezer as a fallback) and a blurred background.
- **Track info**: title, artist, album (long text scrolls), elapsed time and duration, name of the connected device.
- **Live spectrum analyzer**: 32 frequency bands computed from the TV's actual audio output, shown when the controls are hidden.
- **Remote control**: previous, play/pause, next, screen off, standby blocker and quit buttons.
- **OLED care**: slow pixel shift, controls hidden after 15 s, dimming after 2 min of pause, standby is blocked only while music is playing.
- **Interface languages**: English, French, German, Spanish, Italian, Portuguese and Dutch, chosen from the TV's language.

## Screenshots

| Sound Share (stock) | With BT Lyrics |
| --- | --- |
| ![Stock Sound Share](docs/before.jpg) | ![Sound Share with BT Lyrics](docs/after.jpg) |

## Requirements

- An LG webOS TV **rooted** with the [Homebrew Channel](https://github.com/webosbrew/webos-homebrew-channel), with SSH enabled (Homebrew Channel settings) and key-based login set up for `root`.
- A Linux or macOS computer with `ssh` and `tar`.

Tested on an **LG OLED55BX6LB, webOS 5 (firmware 5.x)**, with an Android phone. Other webOS versions and models may work but are untested (see [Known limitations](#known-limitations)).

> Rooting is your responsibility. Read [rootmy.tv/warning](https://rootmy.tv/warning) first.

## How it works

```
Phone ──Bluetooth──> TV: btaudiosnk service ──> Sound Share app (com.webos.app.btspeakerapp)
                                 │                        │  + lyrics.js / lyrics.css (overlay)
           track info, position, │ luna bus               │
           play state, controls  └────────────────────────┤
                                                          │ HTTP (LRCLIB, iTunes, Deezer)
TV audio output ──ALSA capture──> spectrum.js (Node) ─SSE─┘ http://127.0.0.1:47321/bands
```

- The overlay is injected into a **copy** of Sound Share stored in `/home/root/btlyrics/app`. That copy is **bind-mounted** over the original app directory. Nothing is written to `/usr` or any system partition: the mount lives in memory and disappears when the TV shuts down.
- Sound Share keeps running underneath, so Bluetooth audio, its permissions and its launch on connection are unchanged.
- Track info, position and play state come from `luna://com.webos.service.btaudiosnk` (AVRCP). Controls use the same service.
- The spectrum daemon captures the TV's audio output (`hw:0,12`, read-only) **only while the overlay displays the bars**. It listens on `127.0.0.1` only and writes nothing to disk.
- Lyrics and covers are cached in memory only. The app uses two tiny `localStorage` keys (lyrics offset, standby setting). Disk usage is fixed at about 6 MB and does not grow.

## Installation

1. Clone the repository on your computer and create your configuration:

   ```sh
   cp .env.example .env
   # edit .env: set TV_HOST to the TV's IP address (and TV_KEY if needed)
   ```

2. Install and test (until next reboot):

   ```sh
   ./deploy.sh --install
   ```

   This copies the files to `/home/root/btlyrics` on the TV, prepares the patched copy of Sound Share, mounts it and starts the spectrum daemon. Connect your phone and play music.

3. Once you are happy with it, start it automatically at boot:

   ```sh
   ./deploy.sh --autostart
   ```

   This installs `/var/lib/webosbrew/init.d/90-btlyrics`, which redoes the mount and starts the spectrum daemon at each boot (about a minute after power on). If the stock Sound Share has changed (LG firmware update), the script mounts nothing and the stock app is used. Run `./deploy.sh --install` again to rebuild the copy.

### Updating

Run `./deploy.sh --install` again. If the overlay is already mounted, only the overlay files are replaced and Sound Share is closed so it reloads them.

### Uninstalling

```sh
./deploy.sh --uninstall
```

This closes Sound Share, unmounts the copy, removes the autostart script and stops the spectrum daemon. You can also delete `/home/root/btlyrics` afterwards. In an emergency, starting the TV in Homebrew Channel failsafe mode skips all autostart scripts.

## Configuration

`.env` (see `.env.example`):

| Variable | Default | Description |
| --- | --- | --- |
| `TV_HOST` | (required) | IP address of the TV |
| `TV_USER` | `root` | SSH user |
| `TV_KEY` | `~/.ssh/lgtv_ed25519` | SSH private key allowed on the TV |

On the TV, the spectrum daemon reads two optional environment variables: `BTL_SPECTRUM_PORT` (default `47321`) and `BTL_SPECTRUM_DEVICE` (default `hw:0,12`).

### Remote control

| Key | Action |
| --- | --- |
| Left / Right | Select a button |
| OK | Activate the selected button |
| Up / Down | Shift the lyrics timing by ±0.1 s (saved) |
| Play, Pause, Rewind, Fast forward | Play, pause, previous, next |
| Back | Quit |
| Any key while the screen is off | Turn the screen back on (the key does nothing else) |

After 15 s without a key press the buttons are hidden. The first arrow or OK press only shows them again.

## Known limitations

- Tested on a single model (OLED55BX6LB, webOS 5). The audio capture device (`hw:0,12`, "MARS DSNOOP") is specific to this Realtek-based platform and may differ on other models. Without it, everything except the spectrum works.
- Lyrics come from LRCLIB, a community database: some songs are missing or have wrong lyrics. When several versions exist, the most common lyrics among versions with a matching duration are used.
- Lyrics timing relies on the position reported by the phone over AVRCP. Use Up/Down to adjust if needed.
- The standby blocker (screen saver refusal and auto power-off timer reset) uses undocumented webOS services and has not yet been verified over a full multi-hour session.
- Requires an internet connection on the TV for lyrics and covers.
- An LG firmware update that changes Sound Share disables the overlay until `./deploy.sh --install` is run again.
- Code comments are in French.

## Development

- `test/core.test.js`: lyrics parsing, lyrics and cover selection, languages, time formatting (calls LRCLIB).
- `test/spectrum.test.js`: spectrum computation.
- `dev/preview.html`: runs the overlay in a desktop browser with a mocked webOS service bus.
- `dev/scenario.js`, `dev/scroll.js`: browser tests replaying real event sequences (Playwright, Firefox).

```sh
npm test               # unit tests (Node 18+)
npm install && npx playwright install firefox
npm run test:ui        # browser scenarios
```

The overlay targets Chromium 68 (no optional chaining, no `??`). The spectrum daemon targets Node 8.

## Credits

- Lyrics: [LRCLIB](https://lrclib.net).
- Covers: iTunes Search API, Deezer API.
- Rooting and homebrew: [webosbrew](https://www.webosbrew.org/), [RootMyTV](https://rootmy.tv/).

Not affiliated with LG Electronics. LG, webOS and Sound Share are trademarks of their respective owners. Album covers in the screenshots belong to their respective rights holders.

## License

[PolyForm Noncommercial License 1.0.0](LICENSE): free for personal, research, hobby and other noncommercial use. Commercial use is not permitted.

Required Notice: Copyright (c) 2026 adn-dan (https://github.com/adn-dan)
