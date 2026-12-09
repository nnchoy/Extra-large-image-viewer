# Extra-large image viewer

A desktop viewer for very large images (up to 10 GB per file) that never loads the whole picture into memory. Images are streamed as 512×512 tiles through a multi-resolution pyramid, so a 5 GB, 80000×50000 px image opens in seconds and stays responsive at any zoom level.

Built with Node.js, Express and [sharp](https://sharp.pixelplumbing.com/) (libvips) on the server side, and [OpenSeadragon](https://openseadragon.github.io/) in the browser. Runs as a standalone desktop window (no browser chrome) via the Edge/Chrome `--app` mode.

---

## Features

- **Handles images up to 10 GB.** Only metadata is read up front; pixel data is decoded on demand per tile. Memory usage stays flat regardless of file size.
- **Lossless full-resolution tiles.** Tiles at the original resolution are encoded as lossless WebP, so zooming in shows the true pixels of the source file — no JPEG generation loss. Lower pyramid levels use high-quality JPEG (q95, 4:4:4 chroma).
- **Pixel-perfect display.** The canvas is locked to integer pixel dimensions and image smoothing is disabled at 1:1 and above, so the screen matches the source file exactly.
- **Fast first paint.** A coarse preview is generated in the background and laid underneath the tile canvas, so the viewport is never blank while the pyramid is being built.
- **No gaps.** If a pyramid level is not ready yet, the server answers `503` and the client retries automatically; meanwhile the preview image covers the area. Priority scheduling ensures the level the user is actually looking at gets built first.
- **Live navigator.** The minimap shows a highlighted sampling frame with a crosshair that tracks the current zoom ratio and viewport position in real time.
- **Non-destructive image adjustments.** Exposure, brightness, contrast, highlights, shadows, gamma, colour temperature, tint, saturation and hue — applied live in the browser through an SVG filter chain. The source file is never modified, and when every slider is at its default the filter is removed entirely so the pixel-perfect display is unaffected.
- **Desktop install.** One command installs the app to `%LOCALAPPDATA%`, creates Desktop and Start Menu shortcuts, and launches a chrome-less window.
- **Bilingual interface.** Simplified Chinese and English, switchable live from the toolbar without losing the open image or the adjustment sliders. See [Interface language](#interface-language).
- **Adapts to unusual displays.** Ultrawide (21:9, 32:9), portrait and small windows are all handled: the canvas follows the window exactly, and the toolbar, status bar, navigator and adjustment panel reflow instead of being clipped. See [Display modes](#display-modes).
- **Optional overclock beyond native resolution.** Zooming past 1:1 normally shows hard nearest-neighbour blocks. An experimental selector lets you switch to smooth interpolation or to smooth plus sharpening compensation. Off by default, and never active at 1:1 or below. See [Overclock (experimental)](#overclock-experimental).
- **Extras.** Pixel colour picker, 90° rotation, multi-page TIFF support, in-app folder browser, recent files list, disk cache management.

## Supported formats

JPEG, PNG, WebP, TIFF (including BigTIFF and multi-page), GIF, AVIF and SVG — anything libvips can decode.

## Requirements

- Windows 10/11 (the installer and launcher target Windows; the server itself is cross-platform)
- Node.js 18 or newer (developed on Node 22)
- Microsoft Edge or Google Chrome (used to render the standalone window)

## Quick start

```bash
npm install
npm start
```

Then open <http://127.0.0.1:8731> in a browser.

### Install as a desktop app

```bash
npm run install-app
```

This copies the application to `%LOCALAPPDATA%\LargeImageViewer`, writes a hidden launcher (`start.vbs`), and creates **超大图片查看器** shortcuts on the Desktop and in the Start Menu. Double-click the shortcut to launch; the server starts in the background if it is not already running.

### Open a specific file

```bash
node launch.js "D:\photos\huge.tif"
```

You can also deep-link to a position and zoom level:

```
http://127.0.0.1:8731/?open=<url-encoded path>&x=40000&y=25000&zoom=1
```

## Image adjustments

Press **调整** (or `A`) to open the adjustment panel. Every slider is a live, non-destructive preview: the original file is never touched and no tiles are re-requested.

| Group | Control | Range | Notes |
| --- | --- | --- | --- |
| Light | Exposure | −2 … +2 EV | Computed in linear light as `2^EV`, not as a plain sRGB multiplier |
| Light | Brightness | −100 … +100 | Overall offset |
| Light | Contrast | −100 … +100 | Pivots around mid-grey |
| Light | Highlights | −100 … +100 | Weighted towards bright areas |
| Light | Shadows | −100 … +100 | Weighted towards dark areas |
| Light | Gamma | 0.20 … 3.00 | |
| Colour | Temperature | −100 … +100 | Positive is warmer (red up, blue down) |
| Colour | Tint | −100 … +100 | Positive shifts towards magenta |
| Colour | Saturation | −100 … +100 | −100 is fully desaturated |
| Colour | Hue | −180° … +180° | |

Extras:

- **Double-click** a slider to reset that single control.
- **重置** resets everything.
- **对比原图** (or hold `Space`) temporarily removes the filter so you can compare against the original.
- Untick **实时预览** to apply changes only when you release the slider.
- Adjustments reset automatically when you open a different image.

### How the filter works

```
1) feColorMatrix(matrix)        colour temperature + tint (per-channel gains)
2) feComponentTransfer(table)   exposure / gamma / contrast / highlights / shadows / brightness
                                — all six folded into one 256-entry lookup table, so there is
                                  no error accumulation from chaining several primitives
3) feColorMatrix(hueRotate)     hue
4) feColorMatrix(saturate)      saturation
```

Two details matter:

- The filter declares `color-interpolation-filters="sRGB"`. Without it the browser computes in linear RGB, which lifts the mid-tones noticeably and makes colours disagree with conventional photo editors.
- When all sliders sit at their defaults the filter is **removed entirely** (`filter: none`), so the pixel-perfect 1:1 display established by the integer-pixel canvas is completely unaffected.

## Interface language

The UI ships with **Simplified Chinese** and **English**. The language is chosen in this order:

1. the `?lang=` query parameter — `?lang=en` or `?lang=zh` (also accepts `en-US`, `zh-CN`, `en-GB`, …)
2. the last choice saved in `localStorage` (`liv.lang`)
3. the browser's preferred language
4. Simplified Chinese as the fallback

You can switch at any time from the dropdown in the toolbar. Everything re-renders in place: the open image, the status bar, the adjustment panel and the recent-files list. Slider values and the active adjustment filter are preserved, so switching language mid-edit never loses your work.

Translations live in a single file, `public/i18n.js`, as two flat dictionaries of the same keys. Markup is annotated with `data-i18n` attributes and dynamic strings call `t('key', { var: value })`.

**Adding a language** takes two steps:

1. add an entry to `LANGS` in `public/i18n.js` — `{ code: 'ja-JP', label: '日本語' }`
2. add a matching `MESSAGES['ja-JP']` block

Any key you leave out falls back to Simplified Chinese and logs a console warning, so a partial translation degrades gracefully instead of showing blanks. `tools/i18n-probe.js` fails the build if the dictionaries drift apart or if a key referenced by the markup or the script has no entry.

## Display modes

The layout adapts to whatever window it is given — you can drag the window to any size, or run it fullscreen on an ultrawide, portrait or small display.

| Mode | Example | Behaviour |
| --- | --- | --- |
| Standard | 1920×1080 (16:9) | Full toolbar, full status bar, 260×176 navigator |
| Ultrawide | 2560×1080, 3440×1440 (21:9), 5120×1440 (32:9) | The canvas spans the whole window width with no letterboxing; toolbar and status bar stay pinned to the edges |
| Portrait | 1080×1920 | Same as standard, with the canvas filling the tall viewport |
| Small window | 1024×768, 800×600 | Brand name, file path and separator lines are dropped; buttons tighten up; status bar labels are hidden, values kept |
| Very narrow | 640×480 | Rotation buttons and the build-status text are hidden; the navigator shrinks; the adjustment panel auto-collapses when it would cover more than a third of the picture |

Three things make this work:

- **The canvas always follows the window.** The integer-pixel lock clears its previous fixed size before measuring, so the viewer container tracks the window on every resize instead of sticking at the size it had when the image was opened.
- **Resize work is coalesced.** Dragging a window edge fires `resize` continuously; the relayout, the OpenSeadragon viewport update, the navigator resize and the adjustment filter are all applied once per animation frame.
- **The navigator scales with the short edge.** OpenSeadragon takes the navigator size as an initial option and never updates it, so the app resizes it itself — down to half size on small or short windows — and re-derives the sampling frame and crosshair afterwards.

Verified by `tools/layout-probe.js` across nine window sizes (84 checks: nothing clipped, no horizontal overflow, no overlapping controls, navigator inside the window, canvas still on integer pixels, and the panel auto-collapsing on narrow windows).

## Overclock (experimental)

The rated display precision of an image is its native resolution (1:1). Past that point the viewer uses nearest-neighbour scaling, which is the honest thing to do — you see real pixels — but it has a cost: every source pixel becomes an N×N block, and at non-integer ratios (1.06×, 1.3×) the blocks come out unevenly wide, which looks like a broken grid.

The overclock selector in the toolbar offers three modes:

| Mode | Behaviour |
| --- | --- |
| Off (default) | Nearest neighbour. True pixels, blocky past 1:1. |
| Smooth | Turns on bilinear interpolation past 1:1. Even, but soft — bilinear is a low-pass filter that blurs edges. |
| Enhance | Smooth, plus an unsharp-mask pass that puts the lost edge contrast back. |

Three rules keep it safe:

- **It only ever acts above 1:1.** At 1:1 and below the display is bit-for-bit identical to the default behaviour, so the pixel-perfect guarantee is untouched. The status bar shows "idle" while you are at or below native resolution.
- **It is off by default.** Nothing changes unless you pick a mode, and the choice is a viewing preference: it survives switching images and is remembered in `localStorage`.
- **Hold `Space` to see the truth.** The overclock filter and the interpolation are both suspended while the key is held, so you can compare against the real pixels at the same zoom.

How the sharpening works: the SVG `feConvolveMatrix` kernel

```
[ 0  -a   0 ]
[-a  1+4a -a]
[ 0  -a   0 ]
```

is equivalent to *original + a·(original − blurred)*. With `divisor = 1` the kernel sums to exactly 1, so flat areas are not brightened or darkened. `a = 0.6` was chosen empirically: larger values amplify noise and put a light halo around text. `edgeMode="duplicate"` avoids the dark frame that zero-padding would produce around the canvas.

Measured on a test image at 1.6× (mean absolute Laplacian energy over the picture area — higher is sharper): off 42.0, smooth 18.0, enhance 52.6. In other words, smoothing really does lose detail, and the compensation recovers it.

Verified by `tools/oc-probe.js` (35 checks): default off, no filter and no interpolation at 1:1 or below, exactly one filter instance after repeated remounts, the filter fully detached while `Space` is held and restored afterwards, coexistence with the adjustment filter, and persistence across reloads.

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| `Ctrl+O` | Open image |
| `F` | Fit to window |
| `1` | 1:1 original pixels |
| `+` / `-` | Zoom in / out |
| `R` | Rotate 90° |
| `A` | Toggle the adjustment panel |
| `Space` (hold) | Compare against the original |
| Arrow keys | Pan |
| Mouse wheel | Zoom at cursor |
| Double click | Zoom in |
| `F11` | Fullscreen |

## How it works

```
server.js            Express API, binds to 127.0.0.1 only
lib/pyramid.js       Image session, pyramid building, tile extraction, caches
public/index.html    UI shell and styles
public/app.js        OpenSeadragon viewer, custom TileSource, navigator, dialogs
launch.js            Starts the server if needed, opens the standalone window
install.js           Desktop installation and shortcut creation
tools/               Diagnostics and test-image generators
```

**Pyramid.** For an image of size `W × H`, `maxLevel = ceil(log2(max(W, H)))`. Level `L` has dimensions `ceil(W / 2^(maxLevel - L)) × ceil(H / 2^(maxLevel - L))` and is cut into 512×512 tiles with no overlap. Levels below the original are stored as tiled TIFF caches; the top level is read straight from the source file.

**Acceleration cache.** Large non-TIFF files (such as JPEG, which must be decoded sequentially) get a tiled BigTIFF copy at full resolution in the background, so random tile access stays fast. Tiled TIFF sources are used directly.

**Preview.** The server samples a grid of 512×512 regions and stitches them into a ~1024 px preview JPEG. The client positions it exactly under the tile canvas as a background layer, so there is always something to look at while levels are being built.

**Caches.** Tiles are cached on disk with an LRU policy. Pyramid levels are rebuilt automatically if their cache file is missing or corrupted.

## Configuration

All settings are environment variables; the defaults are tuned for a typical desktop.

| Variable | Default | Description |
| --- | --- | --- |
| `LIV_PORT` | `8731` | Local port |
| `LIV_CACHE` | `./cache` | Cache directory |
| `MAX_GB` | `10` | Maximum accepted file size |
| `TILE_CACHE_GB` | `8` | Disk LRU budget for tiles |
| `LIV_TILE_QUALITY` | `95` | JPEG quality for lower pyramid levels |
| `LIV_FULL_TILE_LOSSLESS` | `1` | Set to `0` to encode full-resolution tiles as JPEG instead of lossless WebP (faster, smaller, slightly lossy) |
| `LIV_LEVEL_WAIT_MS` | `500` | How long a tile request waits for a level that is still building |
| `LIV_LOG_TILES` | `0` | Set to `1` to log every tile request |
| `EXTRACT_CONCURRENCY` | `4` | Parallel tile extractions |

## Diagnostics

The `tools/` folder contains the scripts used to validate correctness and sharpness. They expect a server running on port 8731.

| Script | Purpose |
| --- | --- |
| `make-test-image.js` | Generates a large test image with a verifiable grid |
| `make-sharp-test.js` | Generates a sharpness test image (1 px stripes, checkerboard, fine text) |
| `selftest.js` | Checks open time, pyramid, tile sizes, pixel alignment and concurrency |
| `tile-coverage.js` | Requests every tile of every level and verifies size and status |
| `probe.js` | Real-time CDP probe: drawn levels, hole ratio, navigator frame geometry |
| `sharp-probe.js` | Measures pixel error and high-frequency energy against the source file |
| `adjust-probe.js` | Verifies the adjustment panel: all 10 controls, effect direction, compare/reset, and that the default state leaves the filter detached |
| `oc-probe.js` | Verifies the overclock modes: never active at 1:1 or below, exactly one filter instance, suspended while `Space` is held, coexisting with the adjustment filter, and persistent across reloads |
| `i18n-probe.js` | Verifies both dictionaries agree, that every referenced key exists, that `?lang=` and the toolbar dropdown work, and that switching language preserves slider state and the pixel-perfect display |
| `layout-probe.js` | Measures nine window sizes (16:9, 21:9, 32:9, 16:10, 4:3, portrait, small and very narrow) and fails on clipped controls, horizontal overflow, overlapping elements, an out-of-window navigator or a non-integer canvas |
| `nav-diag.js` | Diagnostic: reports viewer and navigator geometry at each window size to confirm both follow the window |
| `adj-shot.js` | Screenshots the UI with the adjustment panel open and a set of parameters applied |
| `compare-view.js` | Compares an exported canvas region against the source image |
| `sharp-map.js` | Renders an error heat map for a screenshot region |
| `scanline.js` | Prints a pixel scan line from a screenshot and its reference |
| `bench-tile-encode.js` | Benchmarks tile encoding schemes (JPEG vs WebP vs PNG) |

```bash
node tools/make-test-image.js
node tools/selftest.js testdata/big-30000x20000.jpg
node tools/tile-coverage.js testdata/big-30000x20000.jpg
```

The probe scripts drive a real (non-headless) Edge instance over the Chrome DevTools Protocol and need no extra npm dependencies.

## Security notes

- The server binds to `127.0.0.1` only and rejects requests whose `Host` header is not `127.0.0.1` or `localhost`, which prevents DNS rebinding attacks.
- The server can read any file the current user can read, so do not expose the port to a network.

## License

MIT
