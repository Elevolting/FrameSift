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

- **原视频像素级无损裁剪** — 逐帧定位、自由或 8 种常用比例预设拖框（支持外扩留白），直接从解码源帧输出整数像素 PNG，预览缩放不降低导出分辨率。
- **多角色库与同帧多人定位** — 基于 IndexedDB 持久化管理任意数量角色档案，每个角色可传 1–N 张任意角度/造型参考图（不限三视图）、独立色标、留白与触发词；支持单帧同时检出并切换微调多个角色。
- **本地零 Token 粗筛 + 3×3 拼图粗扫** — 集成场景变化分段、拉普拉斯方差清晰帧优选、64 位 dHash 相似帧去重与可选 3×3 编号宫格粗扫，先大幅筛掉重复/无关帧再精裁，显著节省视觉模型调用成本。
- **双模式 AI 提取** — 支持「按角色库提取」与无需参考图的「按文字描述提取」。
- **数据集开箱即用封装** — 支持状态、角色/目标、置信度、最小边长联动筛选与键盘极速审图（`←/→`、`A`、`D`、`E`）；导出按角色自动分子目录，同步产出同名 `.png` 与 UTF-8 `.txt` 打标文件（支持本地目录直写与 ZIP 打包）。
- **桌面全格式兼容与零 CORS（Tauri 2.0 + FFmpeg）** — 通过 `ffprobe` 自动分流：**原生直通**（`MP4/WebM`）、**无损换壳 Remux**（`MKV/MOV/TS/FLV` 内 H.264 零画质损失秒开）与 **预览转码 + 源片无损裁剪**（`10-bit H.265`、`AVI`、`ProRes` 等）；桌面端 AI 请求走原生 Rust HTTP，彻底绕开浏览器 CORS 限制。

---

## 快速上手

- **Windows 桌面版**：直接运行 `FrameSift.exe`（使用系统 WebView2，自动探测本机 `ffmpeg` / `ffprobe`）。
- **浏览器单文件版**：用 Chrome / Edge 直接打开 `dist/index.html`（`file://`）。视频播放、手动取图、图库和导出完全离线可用，仅在触发 AI 功能时直连你配置的视觉模型服务。

---

## 使用流程

1. **手动取图** — 打开本地视频，用 `←` / `→` 逐帧移动、`空格` 控制播放暂停；拖框选择自由或 8 种比例预设与外扩留白，按 `S` 保存 PNG。点击「AI 定位」可一次性标出当前帧内所有启用角色。
2. **角色库** — 在「AI 提取 → 角色库」新建角色，上传 1 张或多张参考图，配置色标、裁剪偏好与可选触发词。
3. **AI 提取与审核** — 选择「按角色库」或「按文字描述」模式，配置本地粗筛与 3×3 拼图粗扫后开始提取；在审核队列中用 `←/→` 切卡、`A` 接收、`D` 拒绝、`E` 导出 ZIP。
4. **文件与导出** — 在「文件」页选定保存目录后，可按角色子目录直写同名 `PNG + UTF-8 TXT`（自动 `(1)` / `(2)` 避让重名）；桌面版重启后自动记忆目录，免重复授权。
5. **图库** — 按视频或角色筛选已保存素材，放大预览并一键跳回源视频对应帧。

---

## 视觉模型连接

- **OpenAI 兼容**：填写 API 基地址（如 `https://api.openai.com/v1`，也支持完整 `/chat/completions` 地址）、API Key 与支持视觉输入的模型 ID。
- **Gemini 原生**：填写 API 基地址（如 `https://generativelanguage.googleapis.com/v1beta`）、API Key 与支持视觉输入的模型 ID。
- 两种协议独立保存配置（地址、Key、模型 ID、上传长边、额外提示），切换不丢失。可使用「测试连接」验证连通性。
- 桌面版通过原生 Rust HTTP 发起请求，无 CORS 限制；纯浏览器 `file://` 模式需服务端放行跨域请求（`Origin: null`）。

---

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

采用 MIT 许可证，详见 [LICENSE](LICENSE)。
