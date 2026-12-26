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

- **Lossless Source-Pixel Cropping** — Step through decoded frames and export integer-pixel PNGs with freeform boxes or 8 aspect-ratio presets and padding. Desktop crops map preview coordinates to rotated source pixels with sample aspect ratio (SAR) accounted for, and record the decoded frame's presentation timestamp (PTS) and the original and final boxes. On the desktop `transcode` path, multiple detections in one frame share a single source decode.
- **Multi-Character Library & Same-Frame Detection** — Store character profiles with one or more reference images, colors, padding, and trigger words in IndexedDB. Detect and switch between characters in the same frame.
- **Local Zero-Token Pre-Screening + 3×3 Grid Scan** — Select sharp frames using scene changes and Laplacian sharpness, or enable adaptive selection for multiple diverse candidates per shot. Toggle global 64-bit dHash deduplication and the optional 3×3 contact-sheet scan. The filter funnel shows counts from sampling through fine detection, including fine-detection requests.
- **Dual Extraction Modes & Crop-Only Captioning** — Extract using the character library or a text description. Optionally caption each crop independently in natural English or Danbooru-style tags to reduce cross-character caption leakage. Re-caption individual crops during review.
- **Resumable Review** — IndexedDB saves review sessions and periodic extraction checkpoints for crash recovery. Restore saved candidates from the restore bar, compare the source frame and crop side by side, and adjust the crop box interactively. Reassign roles or mark them **Uncertain**, check role reference thumbnails, and edit captions inline. Batch accept or reject filtered candidates, accept by confidence threshold, and use `Ctrl+Z` to undo up to 30 decisions, role changes, or caption edits in the active session.
- **Dataset Quality & Traceable Export** — Inspect concept counts, recommended `num_repeats`, and short-side resolution distribution in the scrolling Gallery. Scan saved crops across the current scope for dHash near-duplicates. Export paired PNG and UTF-8 TXT files with `metadata.jsonl` for provenance and `dataset_config.toml` for sd-scripts.
- **Desktop Decoding & Native HTTP (Tauri 2.0 + FFmpeg)** — Probes videos with `ffprobe` and routes through **Direct** (e.g. `MP4/WebM`), **Lossless Remux** (e.g. H.264 in `MKV/MOV/TS/FLV`), or **Preview Transcode + Source-File Lossless Crop** (e.g. 10-bit HEVC, AVI, ProRes). FFmpeg samples source frames sequentially at low resolution for extraction and reports live, cancellable preview-transcode progress. AI requests use native Rust HTTP to bypass browser CORS limits.

---

## Quick Start

- **Windows Desktop**: Launch `FrameSift.exe` (uses system WebView2 and auto-detects local `ffmpeg` / `ffprobe`).
- **Offline Single-File Web**: Open `dist/index.html` directly in Chrome/Edge (`file://`). Video playback, manual cropping, gallery, and ZIP/directory export work 100% offline; AI features connect directly to your configured vision model API.

---

## Workflow

1. **Manual Capture** — Open a local video, step frame by frame with `←` / `→`, toggle playback with `Space`, drag to crop (freeform or 8 aspect presets + padding), and press `S` to save. Use **AI Locate** to detect all enabled characters in the current frame.
2. **Character Library** — Open **AI Extract → Character Library** to create profiles with 1–N reference images, colors, crop hints, and optional dataset trigger prefixes.
3. **AI Extract & Review** — Choose **Character Library** or **Text Description** mode, then configure pre-screening and optional crop-only captioning. Filter by review status, role, confidence, or minimum crop side. Use `←/→` to navigate, `A` to accept, `D` to reject, and `E` to export a ZIP. Load the matching source video to re-crop in a restored session.
4. **Files & Export** — Choose an output folder in **Files** for direct export. When appending, export reuses the role directories tracked by the manifest, keeps distinct roles in separate folders, and avoids overwriting existing pairs. Desktop mode remembers the directory across restarts. For ZIP export, crops are grouped by source filename and 3-second time windows. Given at least 10 groups, export assigns each whole group to `train/` or `val/`. This keeps crops from the same group together, and the sd-scripts config points only to training folders.
5. **Gallery** — Filter saved crops by video or role, preview them, and jump back to the source frame. Use the quality overview and near-duplicate scan before exporting the current selection as a ZIP.

---

## Vision Model Configuration

- **OpenAI-Compatible**: Enter a base URL such as `https://api.openai.com/v1` (or a full `/chat/completions` endpoint), API key, and vision-capable model ID.
- **Gemini Native**: Enter a base URL such as `https://generativelanguage.googleapis.com/v1beta`, API key, and vision-capable model ID.
- Both protocols store their own independent settings locally (URL, key, model ID, upload max side, and extra prompt). Use **Test Connection** to verify reachability.
- Desktop mode sends requests via native Rust HTTP (no CORS restrictions). Standalone browser mode requires the endpoint to allow CORS (note that `file://` sends `Origin: null`).

---

## 2.0.0 · Gallery, review and dataset checks

- Windows tracks image identity separately from image and caption revisions. Refresh after editing TXT. Use the current list for context actions and the selection tray for cross-directory operations. Clear hidden folder picks before recycling. After recycling, `Ctrl+Z` points to Windows recovery.
- Drag a card handle to a folder, holding `Ctrl` to copy. Copy linked images and captions between Explorer and the gallery. Cut is internal. Select several linked images and press `F2` for a numbered rename preview. Inspect at actual size, zoom, pan, pin a comparison, expand the viewer or edit the caption.
- Manage private plans, duplicate or merge sources into fresh queues, archive, restore, relink and revisit folder exports. New decisions are `hold`, `retouch`, `recrop`, `retag` and `duplicate`. Only accepted items export. Review filters distinguish pending images from images outside the active queue.
- Run background checks for unpaired images or TXT, caption encoding, length and trigger words, decodability, format, alpha, dimensions and duplicates. Inspect candidate matches manually. Large galleries above 360 images use a windowed grid with disk thumbnails. Under Display, adjust density, theme, text size and sidebar width.
- Opt in to sharing ratings, groups, tags and favorites with a shared plan. Sync the desktop or reopen MCP sessions after changes to a shared manifest.

## 1.5.0 · Gallery organization and review

- On desktop, use checkboxes, `Ctrl` or `Shift` to select folders for review. Unlinking removes top-level shortcuts only. Recycling a folder includes **all** images, TXT files, subfolders and other contents. Check the inventory before confirming. Restore from the Windows Recycle Bin.
- Open the selection list to manage picks across directories. Delete applies to the current list only. Use the gallery clipboard (`Ctrl+C/X/V`), right-click or create a folder to organize picks. Copies and moves include paired TXT files. Conflicts are reported without overwriting. Local and project images support copying. Only external originals can be moved. Moving or renaming files can invalidate plans that reference the old paths.
- Use `Ctrl+Z` or history for the last 20 undoable operations in this session. Supported actions include unlinking, creating empty folders, copying, moving, renaming, metadata edits and local gallery removal. Restore recycled external items from Windows.
- Use `Alt+Left/Right` for history, `Alt+Up` for the parent, `F5` to refresh, Space to preview and arrow keys to browse. Adjust text and thumbnail sizes or collapse the sidebar. Right-click to set favorites, ratings, tags and groups. Search and filter by these attributes or the active review state. Each plan retains independent decisions.
- Create a plan from the selection or choose an existing private plan and append the picks. Link the exported folder directly from Review. Create a new shared copy when needed.

## 1.4.6 · Continuous scrolling and folder controls

- Gallery loads more cards as you approach the bottom. Keep dragging at the lower window edge to extend the rectangle across batches. Press `Esc` during a drag to cancel or release and press `Delete` to inspect the list.
- On Windows, use the new folder button in the sidebar or press `Ctrl+Shift+N`. Choose a parent and enter a name. Inside a linked folder the current directory is preselected. The new folder opens immediately. Empty directories appear in the sidebar. Move up a level or refresh the current subfolder.
- Use history or press `Ctrl+Z` in Gallery to undo creation of an empty folder. Undo refuses moved, replaced or nonempty folders. Removing a folder link keeps its files and can be undone from the notice.

## 1.4.5 · Drag selection and review plans from selected images

- Drag from a thumbnail or a gap between cards to select images. Move toward the top or bottom of the window to scroll. Release to finish selecting. A single click still opens a preview.
- Hold `Ctrl` while dragging to toggle items in the rectangle or `Shift` to add them. Press `Esc` during a drag to restore the previous selection or afterward to clear it. Selecting loaded items narrows a previous `Ctrl+A` selection to the loaded pages.
- Press `Delete` to check the list before confirming. Use `Ctrl+Z` in the local or project gallery during the current session to restore the latest batch. Restore linked files from the Windows Recycle Bin.
- On desktop, the plan button above the images starts a plan with just the selected images. To start with entire categories, check them in the sidebar and use the sidebar plan button. You can add other categories and folders in the plan dialog.

## 1.4.4 · Gallery selection and batch removal

Select image checkboxes and use `Shift` to extend a range. Loading more preserves selection. Select loaded items or use `Ctrl+A` for all pages in the current filter. The selection list retains picks across sources. Sidebar category checkboxes are for review plans.

Quick review, AI crop and gallery exports use the selected images when present. Press `Esc` to clear or `Delete` to inspect the confirmation list. Local gallery deletion and project index removal support batch undo in the current session history. Project images remain on disk. Windows linked folders send confirmed images to the system Recycle Bin and retain their matching TXT files. Browser folder links do not support disk deletion.

## 1.4.3 · Resume, revisit and share a review plan

Resume the latest plan from the review page. Edit a private plan to add video categories, change folders or rename it. Refresh to include newly available items. Matching images retain their marks. Search the thumbnail overview by filename, path or decision and click a crop preview to revisit the original.

On Windows, open **MCP 计划**, choose a workspace and create a shared copy. The private plan stays separate. The shared snapshot includes the selected gallery PNGs and available captions, references external images in place and carries over decisions and crop boxes. Keep `.framesift-plans/`, `image-review/` and the referenced sources. The handoff stays on the local computer.

Reconnect to `FrameSift.exe --mcp` over stdio for 38 tools. Initialize a selected folder using `workspace_paths` with `update: {}` if needed.

| Tool | Workflow |
| --- | --- |
| `plan_append` / `plan_remove_items` | Update a plan at the current revision with directories or row IDs. Removing rows keeps files. |
| `plan_validate` / `plan_relink` / `plan_archive` | Check references, relink by matching image version or change archive state. |
| `dataset_audit` / `dataset_duplicates` | Start an asynchronous dataset scan. |
| `task_status` / `audit_page` / `task_cancel` | Poll, inspect pages of issues or cancel on the same connection. |
| `caption_read` / `caption_update` / `gallery_metadata` | Read or update captions and inspect image properties using the current file ID. Shared labels are in `plan_status`. |
| `export_history` | List workspace review folder exports recorded since 2.0. |
| `library_catalog` | List image keys, current IDs and paired captions in `directory`. Accepts `offset` and `limit`. |
| `library_copy` | Copy a current `directory`, `key` and `id` pair to an existing `destination` without overwriting. |
| `plan_status` | Read decisions, crops and revision by `workspace` and `plan_id` without changing the active queue. |
| `gallery_sources` | List workspace categories and counts. Share a private gallery plan from the desktop first. |
| `plan_create` | Supply `workspace`, `name` and one or more of `source_ids`, `gallery_ids` and `directories`. The new queue starts pending. |
| `plan_list` | Inspect shared plans, counts and revisions in a workspace. |
| `plan_open` | Supply `workspace` and `plan_id`. Use the returned session and revision with the existing review tools. |
| `review_export_folder` | Supply `session`, the latest `revision`, an existing parent `directory` and a new folder `name`. Accepted items go into one folder with paired text for shared plans. |

Open a plan created by MCP from **MCP 计划 → 读取共享计划 → 接续审核**. After another client saves a decision, **同步进度** reloads the shared queue and clears local undo history. Create a fresh shared snapshot if linked inputs change.

## 1.4.2 · Review plans from video categories

1. In the Windows gallery sidebar, check one or more video categories and create a plan. The plan dialog also lets you combine categories with linked folders. Each category includes all its saved images, even when the original video is offline.
2. Name the plan and review the queue. Each plan saves its own decisions and crop boxes. Reopening a plan adds new images from its categories as pending. Keep the gallery items you want to review, since the plan references them.
3. Choose the parent directory and a new folder name. Export all accepted items together and open the finished folder. Gallery PNG names include the source and timestamp, with suffixes for collisions and matching TXT files when captions exist.
4. To reuse earlier quick review decisions, reopen the same gallery queue and select custom folder export. Uncheck that option for the original count-based routing. New plans have independent progress.

## 1.4.1 · Image locations, deletion and review sources

- Click a gallery preview to see its location. On Windows, FrameSift checks the export manifest and verifies PNG content before offering to copy the path or select the image in Explorer. The source video has its own shortcut when available. If a local gallery image has no known copy, search a folder for the same PNG or save and reveal a new copy.
- Local gallery deletion leaves exports and source videos untouched. Undo is available in the current session history. Removing a project entry keeps its file. In linked Windows folders, confirmed file deletion sends the image to the Recycle Bin and keeps the matching TXT. Unlinking a folder leaves all files in place.
- Select linked gallery folders and subfolders directly in a new review plan. For quick review, choose one or more video sources from the gallery picker on the review page.

## 1.4.0 · External datasets and review plans

### Review an existing dataset on Windows

1. Open **人工终审 → 新建 / 继续工作计划**. Name the plan, select one or more folders or paste their paths, then start. The queue includes images in subfolders. Overlapping selections count each path once. Copies with different paths keep separate decisions. No video or AI credentials are required.
2. Use `A` to accept, `D` to reject, the arrows to revisit images and a drag to crop. Expand the paired TXT to inspect it. Reopen the plan in the same workspace or local gallery to resume. A change to the path, size or modification time of the image or its paired text requires a fresh decision.
3. Choose an existing parent directory and enter a new folder name. **导出为一个文件夹** puts all accepted images in that folder regardless of count. Uncropped files and matching TXT files keep their bytes. Crops become PNGs. Name collisions get matching suffixes for the pair. Existing output folders are protected. Choose a destination outside the input tree to keep exported copies out of later scans.

### Gallery and independent AI cropping

- Search video sources and browse linked folders and subfolders. Desktop links survive restarts. Refresh a folder, reveal a file in Explorer or start a plan from the folder. Removing a link leaves the originals untouched. Project captures and crops have separate folder shortcuts. The local gallery uses application storage and provides an output folder shortcut. Browser folder links last for the current session.
- AI cropping accepts a filtered set, a single preview or accepted images. Starting a crop sends resized inputs and any selected references to the configured vision service. Results go to Gallery for optional review. Video extraction can also save successful crops directly when enabled.
- Quick review loads one image directory at a time. Disable directory grouping before reopening a legacy whole-folder or MCP queue. Quick review of external files, ZIPs and handoff projects retains the existing export thresholds.

## 1.3.0 · Shared image review over MCP

Run `FrameSift.exe --mcp` over stdio. Version 1.3.0 shipped with 16 tools. Reconnect after updating to refresh the tool list. The 11 new tools work alongside the existing export and workspace tools.

| Task | Tool and arguments |
| --- | --- |
| Inspect a video | `video_info` reads duration, FPS, rotated dimensions, codec, audio and the desktop playback strategy for a local `video`. |
| Sample the timeline | `preview_frames` takes `video`, `start` in seconds, `fps` (0.01–30) and `count` (1–12). Each timestamp is followed by a PNG thumbnail. |
| Save a shot | `capture_frame` writes to captures and Gallery in an existing `workspace`. Supply `video` and `time`, optionally `crop`, `label` and `caption`. |
| Find images | `gallery_list` filters by exact `source` filename and `label`, with `offset` and `limit` for paging. |
| Open a queue | `review_open` takes `workspace` and optionally `gallery_ids`. For external images, pass `inputs` containing one directory or a list of images and ZIPs instead of gallery IDs. Use absolute paths. Opening a queue replaces the connection's previous sessions. |
| Inspect and filter | `review_list` takes a group `session` and returns IDs, counts, revision and the next candidate. Filter by `status` (pending, accepted or rejected) and page with `offset` and `limit`. |
| Check a crop | `review_preview` returns source dimensions and a thumbnail for an `id`. Optional `crop` uses original pixels and top-left x, y, width and height. Keep animated images whole. |
| Decide | `review_decide` validates all 1–100 entries in `edits` before saving. Each includes `id`, `decision` (accepted, rejected or pending) and an optional `crop`. Omit the crop to preserve it or set `clear_crop` to true. |
| Correct decisions | `review_undo` reverses the last batch, up to 30 batches per session. After explicit confirmation, `review_reset` clears the open group's decisions and crops when `confirm_tag` matches its source tag. |
| Export | `review_export` takes an existing output `directory` and optional `tag`. Below 40 approvals it creates `request/tag/`. At 40 or more it creates `arch/tag.zip`. Existing results are preserved. |

Start with an existing workspace, or initialize a selected folder through `workspace_paths` with an empty `update` object. Use the group's `session` and latest `revision` for decisions, undo, reset and export. Reopen the same inputs after restarting. If another client changes the group, read its latest state before editing. In the desktop app, open the same workspace and source, then click **同步进度** to refresh decisions and clear local undo history. Reopen the workspace to load new Gallery files.

To migrate 1.2.0 decisions, first open the original workspace and group in the updated desktop app. Shared progress lives under `image-review/` in the project data folder. Standalone web and project-free reviews remain local to the browser. Playback and audio controls stay in the UI.

## 1.2.0 · Live capture and image review

- **Scrub and capture.** Hover over the timeline for a muted preview without moving the playhead. Drag the timeline for live previews, then release to resume the previous playback state. Set the scrub refresh limit from 1 to 30 FPS independently of playback speed. Each video starts muted. Remuxed and transcoded previews use the first audio track, encoded as AAC.
- **Press S during playback** to save the current selection or full frame to Gallery without pausing. Project captures go to `captures/`. Up to five captures can be in flight. A dashed outline shows the capture area during playback. The paused save workflow is unchanged.
- **Review a set.** Send the current Gallery selection to Image Review or open images, ZIPs or a folder. Grouped projects read `review/group/fst`, a tag TXT in the group directory, `import/active/tag` and `review/group/scd`. Drag to crop, click to clear, press A or D to accept or reject and use the arrows to revisit decisions. Use Ctrl+Z to undo up to 30 decisions or crop changes in the current group. Cancelling an import keeps the existing queue.
- **Resume after adding images.** Reopen a group through the same input in the same workspace. Decisions and crop boxes follow matching image content. When upgrading from a 1.2.0 development build, open the original set once before adding new images. Switching groups or reopening a set clears undo history.
- **Export accepted images with E.** Desktop writes images and a tag file to `request/tag/` below 40 approvals or `arch/tag.zip` at 40 and above. Existing results are protected. Web downloads a ZIP. Whole images retain their encoding and crops use PNG. Source files stay in place.
- **Workspace naming.** A project named Spring produces `Spring_0001.png`, `Spring_0002.png` and matching captions. Folder exports continue the manifest sequence. Project dataset ZIPs have their own counter, and numbering inside each ZIP or review group starts at 0001. Without a workspace, image review uses the tag as its prefix.

## 1.1.3 · Standalone MCP exports

- `crop_export_zip` takes `video`, `time`, `x`, `y`, `width`, `height`, `label`, `caption` and an absolute `zip_path` in an existing folder. Use source pixels after rotation. It creates only a new ZIP with the PNG, caption, `metadata.jsonl` and `dataset_config.toml`. No project is required. Existing archives are never overwritten. The result includes the absolute `archive` path, `pts` and `rect`.
- `open_containing_folder` takes the absolute `path` of an existing file. Pass the `archive` value from either export tool to open its folder in Windows Explorer. The file itself stays closed.

Restart the MCP connection after updating the executable to refresh the tool list.

## 1.1.2 · Desktop ZIP export

In Gallery and AI Extraction, exporting a ZIP from the local library opens **Save As**. With a project open, the archive goes directly to the project's ZIP folder. After saving, the notification shows the full file path and an **Open containing folder** button. Cancelling leaves the selection intact. The standalone web version uses browser downloads outside projects.

## 1.1.1 · Folder projects and local MCP

Drag from a fixed anchor, move inside the box or resize with eight handles. A dashed outline shows padding. Manual selections persist across frames by default and can be locked. Changing videos clears the selection.

In Files, select an empty folder, an existing media folder or a project. New projects in populated folders use a dedicated `.framesift/` subfolder. Empty folders and existing projects keep the original layout. Videos are not imported automatically. Manual captures, reviewed gallery images and role references live in `captures/`, `gallery/` and `references/`. The `sources/` folder records video origins without copying videos. Removing a gallery record keeps its original file. The local library remains available and review progress stays on this device per project. Browser projects require directory access.

Configure separate dataset, ZIP and cache destinations in Files. Defaults are `dataset/`, `exports/` and `cache/` under the project data folder. The desktop app and MCP share local preferences per project. Changes do not move prior files. Reload the video to use a new cache for transcoding and batch crops. MCP uses it for ZIP staging. Browsers manage their own cache and allow custom export folders. Check manifests for local source paths before sharing.

To use the desktop executable as a local stdio MCP server, set the command to its absolute path and arguments to `["--mcp"]`. FFmpeg and FFprobe must be discoverable. No window opens.

- `preview_frame` takes an absolute local `video` path and `time` in seconds. The calling vision model can inspect the returned frame, dimensions and PTS.
- `workspace_paths` inspects a `workspace`. Pass `update: {}` to initialize an existing media folder. Specify absolute existing directories as `dataset`, `exports` or `cache` in `update`, or pass `update: {"reset":"cache"}` to reset one destination.
- `crop_export` also takes an absolute `workspace` path (media folder or project), `x`, `y`, `width`, `height` in rotated source pixels from the top left, `label` and `caption`. Each call adds one gallery image, a dataset PNG/TXT pair, manifest and training configuration, plus a single-sample ZIP. Reopen an active desktop project to see external writes.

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

FrameSift uses the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE). Section 2 excludes Anthropic and related parties as defined there. Third-party components retain their own licenses.
