# Moises Visual Metronome

A Tampermonkey userscript that adds a **visual beat indicator** to [Moises Studio](https://studio.moises.ai) - synced directly to the app's internal audio engine, not guesswork.

Built for drummers who practice with stem-separated tracks and want a peripheral visual click instead of (or alongside) the audio metronome.

![beat bar preview](https://img.shields.io/badge/status-working-00ffc8?style=flat-square) ![platform](https://img.shields.io/badge/platform-Chrome%20%2F%20Android-784ba0?style=flat-square) ![license](https://img.shields.io/badge/license-MIT-ff3cac?style=flat-square)

---

## How it works

Moises plays audio through an AudioWorklet (`overtone-session`) running in the `studio.moises.ai` page. The script:

1. Hooks `AudioNode.prototype.connect` at `document-start` to catch the worklet node as the player creates it
2. Listens to the `status` messages the worklet already sends (~60Hz), which give the playback position and state
3. Reads the beat map the app sends to the worklet - every beat's timestamp and its number in the bar
4. Uses a **predictive scheduler** (`setTimeout` chained to the next beat timestamp) rather than reacting to position updates - so timing doesn't depend on when messages arrive
5. Fires a flash animation on the bar at the bottom of the screen (and optionally a fullscreen overlay) at each beat

Flashes are timed to when the audio leaves the speakers, using the output latency the browser reports.

---

## Features

- **Synced to the player's own beat map** - the same beat timestamps Moises' metronome uses, not calculated from BPM
- **Low jitter** - predictive scheduler, typically within a few ms of the beat
- **Full-screen overlay mode** - covers the whole screen with a translucent flash, visible in peripheral vision
- **Beat 1 differentiation** - bar/overlay pulses cyan on the song's real downbeats, pink/purple on the other beats
- **Smooth falloff** - instant flash, 520ms ease-out decay
- **Manual BPM override** - +/- buttons and tap tempo if you want to override the detected tempo
- **Bar size control** - set from the song's time signature, adjustable by hand
- **SHIFT button** - nudges beat 1 alignment by one beat if the bar phase is off
- **Draggable widget** - position it anywhere on screen
- **Works on Android** - tested in Kiwi Browser with Tampermonkey

---

## Installation

### Desktop (Chrome / Firefox)

1. Install [Tampermonkey](https://www.tampermonkey.net/)
2. Click **Create new script**
3. Paste the contents of [`mvc.user.js`](./mvc.user.js)
4. Save (`Ctrl+S`)

Or visit the raw file URL directly in your browser - Tampermonkey will prompt to install automatically:

```
https://raw.githubusercontent.com/Sec-Dan/moises-visual-click/main/mvc.user.js
```

### Android tablet

You need a Chromium-based Android browser that supports Chrome extensions. [Lemur Browser](https://play.google.com/store/apps/details?id=com.lemurbrowser.exts) is a current working option - others exist, just avoid anything listed as archived or unmaintained.

1. Install your chosen Chromium+extensions Android browser
2. Install [Tampermonkey](https://chrome.google.com/webstore/detail/tampermonkey/dhdgffkkebhmkfjojejmpbldmpobfkfo) from the Chrome Web Store within that browser
3. Visit the raw script URL above - Tampermonkey auto-detects `.user.js` files and prompts to install
4. In the browser's extension settings, enable **Allow access to file URLs** for Tampermonkey

---

## Usage

1. Open [studio.moises.ai](https://studio.moises.ai) and load a track
2. The widget appears bottom-right - it shows **"waiting…"** until the player has loaded the song's beats
3. The BPM is then displayed and the visual click starts automatically when you hit play
4. Hit **FULLSCREEN** to toggle the full-screen overlay - useful when the tablet is off to the side

### Widget controls

| Control | Description |
|---|---|
| **− / +** | Override BPM manually (first click seeds from detected value) |
| **TAP** | Tap tempo to set BPM manually |
| **Bar − / +** | Beats per bar (default: the song's time signature) |
| **SHIFT** | Offset beat 1 by one position if bar alignment is wrong |
| **FULLSCREEN** | Toggle full-screen flash overlay |
| **BT OFFSET** | Delay the flashes to match Bluetooth headphones. Play a song and tap **TAP TO CALIBRATE** along with the beat you hear (6 steady taps), or use − / +. Saved in the browser for every song |

Calibrate on a slow or mid-tempo song: on a fast one, a long delay can be mistaken for the next beat.

---

## Customisation

All visual values are in the CSS block at the top of the parent-side code. Useful things to tweak:

```css
/* Bar height */
#mvc-bar { height: 52px; }

/* Fullscreen overlay brightness - increase for strong peripheral visibility */
#mvc-fs.c1 { background: rgba(0,255,200, .52); }   /* beat 1 */
#mvc-fs.cx { background: rgba(180,50,200, .44); }   /* other beats */

/* Flash decay time */
@keyframes mvc-out { from{opacity:1} to{opacity:0} }
#mvc-bar.go, #mvc-fs.go { animation: mvc-out 520ms ease-out forwards; }
```

---

## Technical notes

### Why not hook BPM from the Moises UI?

The BPM display is a single number, and is difficult to scrape reliably across page updates. The beat map has the time of every beat, so tempo changes and drift are already in it, along with where each bar starts.

### What about `studio1.moises.ai`?

The old player ran in an iframe at `studio1.moises.ai` and needed onset detection on `metronome.m4a`. Moises has since replaced it. The old code path is still in the script in case that player is served anywhere.

### Why a predictive scheduler instead of reacting to position updates?

Reacting to each status message would mean the flash fires whenever the next message happens to arrive after the beat, and that error varies in a pattern that looks like swing. Scheduling `setTimeout(delay)` for the exact moment of the next beat (calculated from the current estimated position and wall clock) avoids that.

---

## Compatibility

| Browser | Status |
|---|---|
| Chrome (desktop) | Working |
| Firefox + Tampermonkey | Should work, untested |
| Chromium-based Android browsers with extension support | Working |
| Safari | Not supported (no Tampermonkey) |

Any Android browser that supports Chrome extensions and runs a modern Chromium engine should work. Test with a small track first to confirm the beats load on your device.

Tested against Moises as of December 2026 (desktop Chrome). Moises could update their frontend at any time which may break the hook - if it stops working, the most likely culprit is a change to the worklet's `status` or `state` messages.

---

## Licence

MIT - do whatever you want with it.

---

*Built by [dansec](https://dansec.red)*