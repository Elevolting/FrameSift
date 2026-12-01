<p align="center">
  <img src="assets/framesift.svg" width="76" height="76" alt="FrameSift Logo" />
</p>

<h1 align="center">FrameSift</h1>

<p align="center">
  Local-first AI video frame extraction, multi-character cropping, and dataset studio.<br/>
  Available as both a standalone Windows desktop app (Tauri 2.0 + FFmpeg) and a single-file offline web app.
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

---

## Highlights

- **Lossless Source-Pixel Cropping** — Scrub frame by frame, draw freeform or locked aspect-ratio boxes (8 presets + margin padding), and export integer-pixel PNGs directly from decoded source frames.
- **Multi-Character Library & Same-Frame Detection** — Manage unlimited character profiles with 1–N reference images (no three-view restriction), per-character colors, padding, and trigger words persisted in IndexedDB. Detect and switch between multiple characters in a single frame.
- **Local Zero-Token Pre-Screening + 3×3 Grid Scan** — Combine scene-change sampling, Laplacian sharpness selection, 64-bit dHash deduplication, and optional 3×3 numbered contact-sheet coarse scanning to drastically cut vision API token costs before fine-grained bounding-box cropping.
- **Dual Extraction Modes** — Extract by character reference library or by pure natural-language target description (zero reference images required).
- **Dataset-Ready Packaging** — Filter by review status, character/target, confidence, and minimum crop side; review rapidly with keyboard shortcuts (`←/→`, `A`, `D`, `E`); export per-character folders with paired `.png` + UTF-8 `.txt` captions (both direct folder write and ZIP).
- **Desktop Format Compatibility & Zero CORS (Tauri 2.0 + FFmpeg)** — Automatically probes videos with `ffprobe` and routes through **Direct** (`mp4/webm`), **Lossless Remux** (`mkv/mov/ts/flv` H.264), or **Preview Transcode + Source-File Lossless Crop** (`10-bit HEVC`, `AVI`, `ProRes`, etc.). Routes AI requests through native Rust HTTP to bypass browser CORS limits.

---

## Quick Start

- **Windows Desktop**: Launch `FrameSift.exe` (uses system WebView2 and auto-detects local `ffmpeg` / `ffprobe`).
- **Offline Single-File Web**: Open `dist/index.html` directly in Chrome/Edge (`file://`). Video playback, manual cropping, gallery, and ZIP/directory export work 100% offline; AI features connect directly to your configured vision model API.

---

## Workflow

1. **Manual Capture** — Open a local video, step frame by frame with `←` / `→`, toggle playback with `Space`, drag to crop (freeform or 8 aspect presets + padding), and press `S` to save. Use **AI Locate** to detect all enabled characters in the current frame.
2. **Character Library** — Open **AI Extract → Character Library** to create profiles with 1–N reference images, colors, crop hints, and optional dataset trigger prefixes.
3. **AI Extract & Review** — Choose **Character Library** or **Text Description** mode, configure local pre-screening and optional 3×3 grid scan, and run extraction. Filter candidates and review with `←/→` (navigate), `A` (accept), `D` (reject), and `E` (export ZIP).
4. **Files & Export** — Choose an output folder in **Files** to write paired `PNG + UTF-8 TXT` files directly into per-character subdirectories with automatic collision avoidance (`(1)`, `(2)`). Desktop mode remembers the selected directory across restarts.
5. **Gallery** — Browse saved frames filtered by video or character, inspect full previews, and jump back to the exact source frame.

---

## Vision Model Configuration

- **OpenAI-Compatible**: Enter a base URL such as `https://api.openai.com/v1` (or a full `/chat/completions` endpoint), API key, and vision-capable model ID.
- **Gemini Native**: Enter a base URL such as `https://generativelanguage.googleapis.com/v1beta`, API key, and vision-capable model ID.
- Both protocols store their own independent settings locally (URL, key, model ID, upload max side, and extra prompt). Use **Test Connection** to verify reachability.
- Desktop mode sends requests via native Rust HTTP (no CORS restrictions). Standalone browser mode requires the endpoint to allow CORS (note that `file://` sends `Origin: null`).

---

## Development & Build

### Web Single-File Build

Requires **Node.js 22.12+** and **npm**:

```sh
npm ci
npx tsc --noEmit
npm run build
```

Outputs a standalone offline HTML bundle to `dist/index.html`. Run `npm run dev` for local development.

### Windows Desktop Build (Tauri 2.0)

Requires the **Rust MSVC toolchain**, **Visual Studio C++ Build Tools**, **WebView2**, and **FFmpeg / FFprobe** (auto-detected from `PATH` or configurable under **Settings → Desktop Decoding Engine**):

```sh
npm ci
npm run tauri:dev
cargo test --manifest-path src-tauri/Cargo.toml
npm run tauri:build
```

Outputs `src-tauri/target/release/FrameSift.exe`.

---

## Project Structure

| Path | Responsibility |
| --- | --- |
| `assets/` | Original vector SVG logo and multi-resolution app icons |
| `src/brand/`, `src/styles/` | Inline SVG icon set and Swiss editorial design tokens |
| `src/core/` | Strict types, IndexedDB/localStorage persistence, video decoding, crop math, AI vision client, runtime bridge, and exporter |
| `src/ui/` | Manual workbench, character library, AI extraction & review, gallery, files, and settings views |
| `src/main.ts` | App bootstrap, navigation, notifications, and scoped keyboard shortcuts |
| `src-tauri/` | Tauri 2.0 desktop shell, FFmpeg/FFprobe 3-tier pipeline, native HTTP client, and native filesystem export |
| `vite.config.ts` | Single-file production bundler configuration |

---

## License

MIT License. See [LICENSE](LICENSE) for details.
