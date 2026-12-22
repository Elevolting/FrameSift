<p align="center">
  <img src="assets/framesift.svg" width="76" height="76" alt="FrameSift Logo" />
</p>

<h1 align="center">FrameSift</h1>

<p align="center">
  本地优先的 AI 视频逐帧提取、多角色精准裁剪与训练数据集制作工作台。<br/>
  同时提供 Windows 原生桌面版（Tauri 2.0 + FFmpeg）与离线单文件网页版。
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

---

## 核心特性

- **原视频像素级无损裁剪** — 逐帧定位，自由拖框或使用 8 种比例预设与外扩留白，直接从解码帧导出整数像素 PNG。桌面端结合像素宽高比（SAR）将预览裁框映射到旋转后的源帧像素，并记录实际解码帧的显示时间戳（PTS）、原始裁框与最终裁框。桌面 `transcode` 路径下，同一帧的多个检测框共用一次源帧解码。
- **多角色库与同帧多人定位** — 在 IndexedDB 保存角色档案，每个角色可配置一张或多张参考图、色标、留白与触发词。支持同帧检出并切换多个角色。
- **本地零 Token 粗筛 + 3×3 拼图粗扫** — 结合分镜变化和拉普拉斯清晰度选帧，也可启用自适应选帧，在每个镜头内保留多个有差异的候选。全局 64 位 dHash 去重和 3×3 拼图粗扫都可开关。筛选漏斗展示从采样到精识别各环节的计数，包括精识别请求数。
- **双模式 AI 提取与裁后独立打标** — 支持按角色库或纯文字描述提取。可对单张裁剪图独立生成英文自然语言描述或 Danbooru 风格标签，减少不同角色之间的描述串扰。审核时也可对单张裁剪图重打标。
- **可恢复的审核会话** — IndexedDB 保存审核会话，并在提取期间定期写入检查点，供崩溃后恢复。可通过恢复栏继续审核已保存的候选，并排比对原始帧与裁剪图，交互调整裁框。可就地改派角色、标记「身份不确定」、查看角色参考缩略图和编辑标签。支持批量接收或拒绝筛选结果，也可按置信度阈值批量接收；当前会话内可用 `Ctrl+Z` 撤销最多 30 步审核决定、角色调整或标签修改。
- **数据集质量与可追溯导出** — 分页图库展示各角色样本数、建议 `num_repeats` 与短边分辨率分布，并可在当前范围扫描裁剪图之间的 dHash 近重复。导出配对的 PNG 和 UTF-8 TXT，同时生成记录来源的 `metadata.jsonl` 与供 sd-scripts 使用的 `dataset_config.toml`。
- **桌面解码与原生 HTTP（Tauri 2.0 + FFmpeg）** — 通过 `ffprobe` 自动选择原生直通（如 `MP4/WebM`）、无损换壳（如 `MKV/MOV/TS/FLV` 中的 H.264）或预览转码加源片无损裁剪（如 10 位 HEVC、AVI、ProRes）。提取时由 FFmpeg 顺序低分辨率采样源帧，预览转码显示实时进度并支持取消。AI 请求走原生 Rust HTTP，绕开浏览器的 CORS 限制。

---

## 快速上手

- **Windows 桌面版**：直接运行 `FrameSift.exe`（使用系统 WebView2，自动探测本机 `ffmpeg` / `ffprobe`）。
- **浏览器单文件版**：用 Chrome / Edge 直接打开 `dist/index.html`（`file://`）。视频播放、手动取图、图库和导出完全离线可用，仅在触发 AI 功能时直连你配置的视觉模型服务。

---

## 使用流程

1. **手动取图** — 打开本地视频，用 `←` / `→` 逐帧移动、`空格` 控制播放暂停；拖框选择自由或 8 种比例预设与外扩留白，按 `S` 保存 PNG。点击「AI 定位」可一次性标出当前帧内所有启用角色。
2. **角色库** — 在「AI 提取 → 角色库」新建角色，上传 1 张或多张参考图，配置色标、裁剪偏好与可选触发词。
3. **AI 提取与审核** — 选择「按角色库」或「按文字描述」模式，配置粗筛与可选的裁后独立打标。按审核状态、角色、置信度或最小边长筛选候选，用 `←/→` 切卡、`A` 接收、`D` 拒绝、`E` 导出 ZIP。恢复会话后，载入匹配的原视频即可重新裁剪。
4. **文件与导出** — 在「文件」页选定目录后即可直写导出。追加导出时沿用清单记录的角色子目录，为不同角色分配独立目录，并避免覆盖已有文件对。桌面版跨重启记忆目录。ZIP 导出按源视频文件名和 3 秒时间窗分组，至少有 10 组时整组分入 `train/` 或 `val/`，同组裁剪图不会跨集合，sd-scripts 配置只引用训练目录。
5. **图库** — 按视频或角色筛选裁剪图，放大预览并跳回源帧。可先查看质量概览和扫描近重复，再将当前筛选结果导出为 ZIP。

---

## 视觉模型连接

- **OpenAI 兼容**：填写 API 基地址（如 `https://api.openai.com/v1`，也支持完整 `/chat/completions` 地址）、API Key 与支持视觉输入的模型 ID。
- **Gemini 原生**：填写 API 基地址（如 `https://generativelanguage.googleapis.com/v1beta`）、API Key 与支持视觉输入的模型 ID。
- 两种协议独立保存配置（地址、Key、模型 ID、上传长边、额外提示），切换不丢失。可使用「测试连接」验证连通性。
- 桌面版通过原生 Rust HTTP 发起请求，无 CORS 限制；纯浏览器 `file://` 模式需服务端放行跨域请求（`Origin: null`）。

---

## 1.1.3 · MCP 独立导出

- `crop_export_zip` 接收 `video`、`time`、`x`、`y`、`width`、`height`、`label`、`caption` 和 `zip_path`。坐标按旋转后的源帧像素填写。将 `zip_path` 设为已有目录下的新 ZIP 文件绝对路径，即可直接导出，无需创建项目。同名文件不会被覆盖。压缩包内含 PNG、配对 TXT、`metadata.jsonl` 和 `dataset_config.toml`，返回值包含完整路径 `archive`、时间戳 `pts` 和裁剪范围 `rect`。
- `open_containing_folder` 接收已有文件的绝对路径 `path`。将任一导出工具返回的 `archive` 传给它，即可在 Windows 资源管理器中打开所在文件夹，文件本身保持关闭。

更新程序后，重新连接 MCP 即可刷新工具列表。

## 1.1.2 · 桌面版 ZIP 导出

在「图库」或「AI 提取」中导出 ZIP 时，未打开项目会弹出系统「另存为」窗口，打开项目后则直接写入该项目的 ZIP 导出目录。保存成功后，通知会显示完整文件路径，点击「打开所在文件夹」即可查看。取消另存为会保留当前选择。独立网页版在未打开项目时仍使用浏览器下载。

## 1.1.1 · 项目工作区与本地 MCP

手动取图时按下鼠标固定起点，拖动框内移动，拖动八个控制点缩放。虚线表示外扩后的输出范围。切帧默认保留手动框，可锁定位置和尺寸。换视频会清框。

在「文件 → 选择工作区」选择空目录、已有素材目录或原项目。空目录直接存放项目数据，非空素材目录使用独立的 `.framesift/` 子目录，已有项目沿用原结构。选择目录不会自动导入视频。手动取图存入 `captures/`，AI 审核后存入图库的原图写入 `gallery/`，角色参考图写入 `references/`。`sources/` 记录来源，不复制视频。项目索引自动保存，移出图库不删除原文件。原本机图库仍可切回，审核进度按项目留在本机。浏览器端需支持目录读写并授予权限。

在「文件 → 目录设置」分别选择训练集、ZIP 和工作区缓存目录，默认位于项目数据目录下的 `dataset/`、`exports/` 和 `cache/`。桌面版和 MCP 按项目共用本机设置。更改路径不迁移已有文件。新缓存用于重新载入后的视频转码、批量裁剪及 MCP 打包。网页版可改两个导出位置，视频缓存由浏览器管理。清单可能含本机源路径，分享前请检查。

桌面版可作为 stdio MCP 服务器运行。将客户端命令设为 FrameSift.exe 的绝对路径，参数为 `["--mcp"]`，无需打开窗口。确保 FFmpeg 与 FFprobe 在 PATH 或自动探测目录中。

- `preview_frame` 接受本机视频绝对路径 `video` 和秒数 `time`，返回画面、尺寸和实际 PTS。调用方的视觉模型可据此选框。
- `workspace_paths` 传入 `workspace` 查看当前目录。传入 `update: {}` 可初始化已有素材目录。可在 `update` 中指定 `dataset`、`exports`、`cache` 为已存在目录的绝对路径，或用 `update: {"reset":"cache"}` 单独恢复默认缓存目录。
- `crop_export` 增加 `workspace`（素材目录或项目的绝对路径）、`x`、`y`、`width`、`height`（旋转后的源帧像素，左上角为原点）、`label` 和 `caption`。每次调用新增一条图库记录、一对 PNG/TXT、训练清单和配置，以及本次样本的 ZIP。若桌面端已打开该项目，请重新打开以载入外部写入。

## 开发与构建

### 网页单文件版

需要 **Node.js 22.12+** 与 **npm**：

```sh
npm ci
npx tsc --noEmit
npm run build
```

构建产物为离线单文件 `dist/index.html`，本地调试可运行 `npm run dev`。

### Windows 桌面版（Tauri 2.0）

构建需要 **Rust MSVC 工具链**、**Visual Studio C++ Build Tools**、**WebView2** 及 **FFmpeg / FFprobe**（自动从 `PATH` 与常见路径探测，也可在「设置 → 桌面解码引擎」手动指定）：

```sh
npm ci
npm run tauri:dev
cargo test --manifest-path src-tauri/Cargo.toml
npm run tauri:build
```

发布产物为 `src-tauri/target/release/FrameSift.exe`。

---

## 项目结构

| 路径 | 职责 |
| --- | --- |
| `assets/` | 原创矢量 SVG Logo 与多尺寸应用图标 |
| `src/brand/`、`src/styles/` | 内联 SVG 图标集与编辑风设计变量 |
| `src/core/` | 严格类型、持久化、视频解码、裁剪数学、视觉协议、运行时桥接与导出 |
| `src/ui/` | 手动取图、角色库、AI 提取与审核、图库、文件与设置页面 |
| `src/main.ts` | 应用初始化、导航、通知与作用域快捷键 |
| `src-tauri/` | Tauri 2.0 桌面壳、FFmpeg/FFprobe 三级管道、原生 HTTP 与目录直写 |
| `vite.config.ts` | 单文件生产打包配置 |

---

## 许可证

FrameSift 采用 [MIT + NO CLAUDE 许可证（MITNC-1.0）](LICENSE)。第 2 条列明了不获授权的 Anthropic 及相关主体。第三方组件沿用各自的许可证。
