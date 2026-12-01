use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    env,
    ffi::OsStr,
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
    process::{Child, Command, Output, Stdio},
    sync::{Arc, Mutex, MutexGuard},
    thread,
    time::Duration,
};
use tauri::{ipc::Channel, AppHandle, Manager};
use tempfile::TempDir;
use thiserror::Error;

#[derive(Debug, Error)]
pub(crate) enum VideoError {
    #[error("{action}「{path}」失败：{source}")]
    Io {
        action: &'static str,
        path: PathBuf,
        source: io::Error,
    },
    #[error("{program} 对「{path}」执行{action}失败（{status}）：{detail}")]
    Process {
        program: PathBuf,
        path: PathBuf,
        action: &'static str,
        status: std::process::ExitStatus,
        detail: String,
    },
    #[error("无法解析 FFprobe 对「{path}」的输出：{source}")]
    Probe {
        path: PathBuf,
        source: serde_json::Error,
    },
    #[error("{0}")]
    Invalid(String),
}

fn io_error(action: &'static str, path: &Path, source: io::Error) -> VideoError {
    VideoError::Io {
        action,
        path: path.to_owned(),
        source,
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Engine {
    ffmpeg_path: PathBuf,
    ffprobe_path: PathBuf,
    version: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Detection {
    available: bool,
    ffmpeg_path: Option<PathBuf>,
    ffprobe_path: Option<PathBuf>,
    version: Option<String>,
    detail: Option<String>,
}

fn command(path: &Path) -> Command {
    let mut command = Command::new(path);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

fn checked_output(
    mut command: Command,
    path: &Path,
    action: &'static str,
) -> Result<Output, VideoError> {
    let program = PathBuf::from(command.get_program());
    let output = command
        .output()
        .map_err(|source| io_error(action, &program, source))?;
    if !output.status.success() {
        return Err(VideoError::Process {
            program,
            path: path.to_owned(),
            action,
            status: output.status,
            detail: String::from_utf8_lossy(&output.stderr).trim().to_owned(),
        });
    }
    Ok(output)
}

fn version(path: &Path) -> Result<String, VideoError> {
    let mut cmd = command(path);
    cmd.arg("-version");
    let output = checked_output(cmd, path, "版本探测")?;
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(2))
        .map(str::to_owned)
        .ok_or_else(|| VideoError::Invalid(format!("「{}」未返回有效版本号", path.display())))
}

fn find_engine(directory: Option<&Path>) -> Result<Engine, VideoError> {
    let exe = |name: &str| format!("{name}{}", env::consts::EXE_SUFFIX);
    let mut candidates = Vec::new();
    if let Some(custom) = directory {
        if !custom.is_absolute() || !custom.is_dir() {
            return Err(VideoError::Invalid(format!(
                "FFmpeg 目录「{}」须为现有的绝对路径；可清空以自动探测",
                custom.display()
            )));
        }
        candidates.push(custom.to_owned());
        candidates.push(custom.join("bin"));
    }
    candidates.extend(
        env::var_os("PATH")
            .iter()
            .flat_map(env::split_paths)
            .filter(|path| path.is_absolute()),
    );
    #[cfg(windows)]
    {
        let root = Path::new(r"C:\ffmpeg");
        candidates.extend([
            root.join("bin"),
            PathBuf::from(r"C:\Program Files\FFmpeg\bin"),
            PathBuf::from(r"C:\tools\ffmpeg\bin"),
        ]);
        match fs::read_dir(root) {
            Ok(entries) => {
                let mut builds = entries
                    .map(|entry| entry.map(|entry| entry.path().join("bin")))
                    .collect::<io::Result<Vec<_>>>()
                    .map_err(|source| io_error("扫描 FFmpeg 安装目录", root, source))?;
                builds.sort_unstable_by(|a, b| b.cmp(a));
                candidates.extend(builds);
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(io_error("扫描 FFmpeg 安装目录", root, error)),
        }
    }
    let candidates_with_tools = candidates
        .iter()
        .map(|dir| (dir.join(exe("ffmpeg")), dir.join(exe("ffprobe"))));
    for (ffmpeg_path, ffprobe_path) in candidates_with_tools {
        if ffmpeg_path.is_file() && ffprobe_path.is_file() {
            let version = version(&ffmpeg_path)?;
            self::version(&ffprobe_path)?;
            return Ok(Engine {
                ffmpeg_path,
                ffprobe_path,
                version,
            });
        }
    }
    Err(VideoError::Invalid(format!("未找到同目录内可运行的 FFmpeg 与 FFprobe（检查了自定义目录、PATH 和常见安装路径；自定义目录：{}）",
        directory.map_or_else(|| "未设置".into(), |path| path.display().to_string()))))
}

#[tauri::command]
pub(crate) async fn detect_ffmpeg(directory: Option<PathBuf>) -> Result<Detection, String> {
    blocking(move || {
        Ok(match find_engine(directory.as_deref()) {
            Ok(engine) => Detection {
                available: true,
                ffmpeg_path: Some(engine.ffmpeg_path),
                ffprobe_path: Some(engine.ffprobe_path),
                version: Some(engine.version),
                detail: None,
            },
            Err(error) => Detection {
                available: false,
                ffmpeg_path: None,
                ffprobe_path: None,
                version: None,
                detail: Some(error.to_string()),
            },
        })
    })
    .await
}

#[derive(Deserialize)]
struct Probe {
    format: Format,
    streams: Vec<Stream>,
}

#[derive(Deserialize)]
struct Format {
    format_name: String,
    duration: Option<String>,
    start_time: Option<String>,
}

#[derive(Deserialize)]
struct Stream {
    index: u32,
    codec_type: String,
    codec_name: Option<String>,
    pix_fmt: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    avg_frame_rate: Option<String>,
    r_frame_rate: Option<String>,
    duration: Option<String>,
    start_time: Option<String>,
    disposition: Option<Disposition>,
    side_data_list: Option<Vec<SideData>>,
}

#[derive(Deserialize)]
struct Disposition {
    attached_pic: u8,
}

#[derive(Deserialize)]
struct SideData {
    rotation: Option<i32>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Metadata {
    width: u32,
    height: u32,
    fps: f64,
    duration: f64,
    codec: String,
    pix_fmt: String,
    container: String,
    #[serde(skip)]
    stream: u32,
    #[serde(skip)]
    start_offset: f64,
}

fn number(text: &str) -> Option<f64> {
    text.parse::<f64>().ok().filter(|value| value.is_finite())
}

fn rate(text: &str) -> Option<f64> {
    let (a, b) = text.split_once('/')?;
    let value = number(a)? / number(b)?;
    (value.is_finite() && value > 0.0).then_some(value)
}

fn parse_probe(json: &[u8], path: &Path) -> Result<Metadata, VideoError> {
    let probe: Probe = serde_json::from_slice(json).map_err(|source| VideoError::Probe {
        path: path.to_owned(),
        source,
    })?;
    let invalid = |field: &str| {
        VideoError::Invalid(format!("FFprobe 未提供「{}」的有效{field}", path.display()))
    };
    let stream = probe
        .streams
        .into_iter()
        .find(|stream| {
            stream.codec_type == "video"
                && stream
                    .disposition
                    .as_ref()
                    .is_none_or(|item| item.attached_pic == 0)
        })
        .ok_or_else(|| invalid("视频流"))?;
    let width = stream
        .width
        .filter(|value| *value > 0)
        .ok_or_else(|| invalid("宽度"))?;
    let height = stream
        .height
        .filter(|value| *value > 0)
        .ok_or_else(|| invalid("高度"))?;
    let rotation = stream
        .side_data_list
        .iter()
        .flatten()
        .find_map(|data| data.rotation)
        .unwrap_or(0);
    let (width, height) = if rotation.rem_euclid(180) == 90 {
        (height, width)
    } else {
        (width, height)
    };
    let start = probe
        .format
        .start_time
        .as_deref()
        .and_then(number)
        .unwrap_or(0.0);
    let duration = [stream.duration.as_deref(), probe.format.duration.as_deref()]
        .into_iter()
        .flatten()
        .filter_map(number)
        .find(|value| *value > 0.0)
        .ok_or_else(|| invalid("时长"))?;
    let fps = [
        stream.avg_frame_rate.as_deref(),
        stream.r_frame_rate.as_deref(),
    ]
    .into_iter()
    .flatten()
    .find_map(rate)
    .ok_or_else(|| invalid("帧率"))?;
    Ok(Metadata {
        width,
        height,
        fps,
        duration,
        container: probe.format.format_name,
        stream: stream.index,
        codec: stream.codec_name.ok_or_else(|| invalid("编码"))?,
        pix_fmt: stream.pix_fmt.ok_or_else(|| invalid("像素格式"))?,
        start_offset: stream
            .start_time
            .as_deref()
            .and_then(number)
            .map_or(0.0, |time| time - start),
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Strategy {
    Direct,
    Remux,
    Transcode,
}

fn strategy(metadata: &Metadata, path: &Path) -> Strategy {
    let compatible = match metadata.codec.as_str() {
        "h264" => matches!(metadata.pix_fmt.as_str(), "yuv420p" | "yuvj420p"),
        "vp9" | "av1" => matches!(
            metadata.pix_fmt.as_str(),
            "yuv420p"
                | "yuvj420p"
                | "yuv422p"
                | "yuvj422p"
                | "yuv444p"
                | "yuvj444p"
                | "gbrp"
                | "gray"
        ),
        _ => false,
    };
    let extension = path
        .extension()
        .and_then(OsStr::to_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    let direct = match extension.as_str() {
        "mp4" | "m4v" => metadata.container.split(',').any(|name| name == "mp4"),
        "webm" => metadata.container.split(',').any(|name| name == "webm"),
        _ => false,
    };
    match (compatible, direct) {
        (true, true) => Strategy::Direct,
        (true, false) => Strategy::Remux,
        (false, _) => Strategy::Transcode,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PreparedVideo {
    id: String,
    original_path: PathBuf,
    playable_path: PathBuf,
    strategy: Strategy,
    #[serde(flatten)]
    metadata: Metadata,
}

struct ActiveVideo {
    original: PathBuf,
    strategy: Strategy,
    metadata: Metadata,
    engine: Engine,
    directory: TempDir,
}

struct Cache {
    directory: Option<TempDir>,
    videos: HashMap<String, ActiveVideo>,
    conversions: HashMap<PathBuf, Arc<Mutex<Child>>>,
}

pub(crate) struct VideoSession(Mutex<Cache>);

impl VideoSession {
    pub(crate) fn new() -> Result<Self, VideoError> {
        let root = env::temp_dir().join("framesift-cache");
        fs::create_dir_all(&root).map_err(|source| io_error("创建视频缓存目录", &root, source))?;
        let directory = tempfile::Builder::new()
            .prefix("session-")
            .tempdir_in(&root)
            .map_err(|source| io_error("创建视频缓存会话", &root, source))?;
        Ok(Self(Mutex::new(Cache {
            directory: Some(directory),
            videos: HashMap::new(),
            conversions: HashMap::new(),
        })))
    }

    fn cache(&self) -> Result<MutexGuard<'_, Cache>, VideoError> {
        self.0
            .lock()
            .map_err(|_| VideoError::Invalid("视频缓存会话锁已损坏".into()))
    }

    pub(crate) fn shutdown(&self) -> Result<(), VideoError> {
        let mut cache = self.cache()?;
        let mut errors = Vec::new();
        for (output, conversion) in std::mem::take(&mut cache.conversions) {
            if let Err(error) = stop_conversion(&conversion, &output) {
                errors.push(error.to_string());
            }
        }
        cache.videos.clear();
        if let Some(directory) = cache.directory.take() {
            let path = directory.path().to_owned();
            if let Err(source) = directory.close() {
                errors.push(io_error("清理视频缓存会话", &path, source).to_string());
            }
        }
        if !errors.is_empty() {
            return Err(VideoError::Invalid(errors.join("；")));
        }
        Ok(())
    }
}

fn lock_conversion<'a>(
    conversion: &'a Mutex<Child>,
    output: &Path,
) -> Result<MutexGuard<'a, Child>, VideoError> {
    conversion
        .lock()
        .map_err(|_| VideoError::Invalid(format!("「{}」的预览进程锁已损坏", output.display())))
}

fn stop_conversion(conversion: &Mutex<Child>, output: &Path) -> Result<(), VideoError> {
    let mut child = lock_conversion(conversion, output)?;
    let failure = |source| io_error("停止预览进程", output, source);
    if child.try_wait().map_err(failure)?.is_none() {
        if let Err(error) = child.kill() {
            // FFmpeg may have exited between the status check and the kill.
            if child.try_wait().map_err(failure)?.is_none() {
                return Err(failure(error));
            }
        }
        child.wait().map_err(failure)?;
    }
    Ok(())
}

fn write_preview(
    session: &VideoSession,
    mut command: Command,
    original: &Path,
    output: &Path,
    action: &'static str,
) -> Result<(), VideoError> {
    let program = PathBuf::from(command.get_program());
    let (conversion, mut stderr) = {
        let mut cache = session.cache()?;
        if cache.directory.is_none() {
            return Err(VideoError::Invalid("视频缓存会话已关闭".into()));
        }
        let mut child = command
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|source| io_error(action, &program, source))?;
        let stderr = child
            .stderr
            .take()
            .expect("the preview process uses piped stderr");
        let conversion = Arc::new(Mutex::new(child));
        cache
            .conversions
            .insert(output.to_owned(), Arc::clone(&conversion));
        (conversion, stderr)
    };
    let mut detail = Vec::new();
    if let Err(source) = stderr.read_to_end(&mut detail) {
        stop_conversion(&conversion, output)?;
        session.cache()?.conversions.remove(output);
        return Err(io_error("读取预览进程错误输出", output, source));
    }
    let status = loop {
        let status = lock_conversion(&conversion, output)?
            .try_wait()
            .map_err(|source| io_error("读取预览进程退出状态", output, source))?;
        if let Some(status) = status {
            break status;
        }
        // Release the child lock between polls so shutdown can terminate it.
        thread::sleep(Duration::from_millis(10));
    };
    session.cache()?.conversions.remove(output);
    if !status.success() {
        return Err(VideoError::Process {
            program,
            path: original.to_owned(),
            action,
            status,
            detail: String::from_utf8_lossy(&detail).trim().to_owned(),
        });
    }
    Ok(())
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, VideoError> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|error| format!("桌面解码任务中止：{error}"))?
        .map_err(|error| error.to_string())
}

fn input_args(command: &mut Command, path: &Path) {
    command
        .args(["-protocol_whitelist", "file", "-i"])
        .arg(path);
}

fn prepare(
    app: &AppHandle,
    path: PathBuf,
    ffmpeg_directory: Option<&Path>,
    progress: Channel<Strategy>,
) -> Result<PreparedVideo, VideoError> {
    if !path.is_absolute() || !path.is_file() {
        return Err(VideoError::Invalid(format!(
            "视频路径「{}」须指向现有本地文件",
            path.display()
        )));
    }
    let engine = find_engine(ffmpeg_directory)?;
    let mut cmd = command(&engine.ffprobe_path);
    cmd.args([
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
    ]);
    input_args(&mut cmd, &path);
    let probe = checked_output(cmd, &path, "视频探测")?;
    let metadata = parse_probe(&probe.stdout, &path)?;
    let strategy = strategy(&metadata, &path);
    progress.send(strategy).map_err(|error| {
        VideoError::Invalid(format!(
            "无法向播放器报告「{}」的解码策略：{error}",
            path.display()
        ))
    })?;
    let session = app.state::<VideoSession>();
    let directory = {
        let cache = session.cache()?;
        let root = cache
            .directory
            .as_ref()
            .ok_or_else(|| VideoError::Invalid("视频缓存会话已关闭".into()))?
            .path();
        tempfile::Builder::new()
            .prefix("video-")
            .tempdir_in(root)
            .map_err(|source| io_error("创建视频缓存", root, source))?
    };
    let playable = if strategy == Strategy::Direct {
        path.clone()
    } else {
        let output = directory.path().join("preview.mp4");
        let mut cmd = command(&engine.ffmpeg_path);
        cmd.args(["-nostdin", "-v", "error", "-y"]);
        input_args(&mut cmd, &path);
        cmd.args(["-map", &format!("0:{}", metadata.stream), "-an"]);
        match strategy {
            Strategy::Remux => {
                cmd.args(["-c:v", "copy"]);
            }
            Strategy::Transcode => {
                cmd.args([
                    "-vf",
                    "setpts=PTS-STARTPTS,pad=ceil(iw/2)*2:ceil(ih/2)*2,setsar=1",
                    "-fps_mode",
                    "passthrough",
                    "-enc_time_base",
                    "1:90000",
                    "-c:v",
                    "libx264",
                    "-pix_fmt",
                    "yuv420p",
                    "-preset",
                    "veryfast",
                    "-crf",
                    "18",
                    "-g",
                    "24",
                ]);
            }
            Strategy::Direct => unreachable!("direct video requires no preview conversion"),
        }
        cmd.args(["-movflags", "+faststart"]).arg(&output);
        write_preview(
            &session,
            cmd,
            &path,
            &output,
            if strategy == Strategy::Remux {
                "无损换壳"
            } else {
                "预览转码"
            },
        )?;
        output
    };
    let id = directory
        .path()
        .file_name()
        .ok_or_else(|| VideoError::Invalid("视频缓存缺少会话标识".into()))?
        .to_string_lossy()
        .into_owned();
    let mut cache = session.cache()?;
    if cache.directory.is_none() {
        return Err(VideoError::Invalid("视频缓存会话已关闭".into()));
    }
    app.asset_protocol_scope()
        .allow_file(&playable)
        .map_err(|error| {
            VideoError::Invalid(format!(
                "无法开放「{}」给桌面播放器：{error}",
                playable.display()
            ))
        })?;
    cache.videos.insert(
        id.clone(),
        ActiveVideo {
            original: path.clone(),
            metadata: metadata.clone(),
            strategy,
            engine,
            directory,
        },
    );
    Ok(PreparedVideo {
        id,
        original_path: path,
        playable_path: playable,
        strategy,
        metadata,
    })
}

#[tauri::command]
pub(crate) async fn prepare_video(
    app: AppHandle,
    path: PathBuf,
    ffmpeg_directory: Option<PathBuf>,
    progress: Channel<Strategy>,
) -> Result<PreparedVideo, String> {
    blocking(move || prepare(&app, path, ffmpeg_directory.as_deref(), progress)).await
}

#[tauri::command]
pub(crate) async fn release_video(app: AppHandle, id: String) -> Result<(), String> {
    blocking(move || {
        let session = app.state::<VideoSession>();
        let mut cache = session.cache()?;
        let video = cache
            .videos
            .remove(&id)
            .ok_or_else(|| VideoError::Invalid(format!("视频会话「{id}」已失效")))?;
        let path = video.directory.path().to_owned();
        video
            .directory
            .close()
            .map_err(|source| io_error("清理视频缓存", &path, source))
    })
    .await
}

#[derive(Clone, Copy, Deserialize)]
pub(crate) struct Crop {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
}

fn crop_filter(crop: Crop, width: u32, height: u32) -> Result<String, VideoError> {
    let Crop {
        x,
        y,
        width: w,
        height: h,
    } = crop;
    if w == 0
        || h == 0
        || x.checked_add(w).is_none_or(|right| right > width)
        || y.checked_add(h).is_none_or(|bottom| bottom > height)
    {
        return Err(VideoError::Invalid(format!(
            "裁剪范围（x={x}, y={y}, w={w}, h={h}）超出源帧 {width} × {height}"
        )));
    }
    Ok(format!("crop={w}:{h}:{x}:{y}:exact=1"))
}

fn crop_source(app: &AppHandle, id: &str, time: f64, crop: Crop) -> Result<Vec<u8>, VideoError> {
    let (path, engine, metadata, strategy) = {
        let session = app.state::<VideoSession>();
        let cache = session.cache()?;
        let video = cache
            .videos
            .get(id)
            .ok_or_else(|| VideoError::Invalid(format!("源视频会话「{id}」已失效")))?;
        (
            video.original.clone(),
            video.engine.clone(),
            video.metadata.clone(),
            video.strategy,
        )
    };
    if !time.is_finite() || time < 0.0 || time > metadata.duration + 0.01 {
        return Err(VideoError::Invalid(format!(
            "「{}」的裁剪时间 {time} 秒超出视频时长 {} 秒",
            path.display(),
            metadata.duration
        )));
    }
    let filter = crop_filter(crop, metadata.width, metadata.height)?;
    // Convert before cropping so odd coordinates preserve the decoded chroma alignment.
    let filter = format!("format=pix_fmts=rgb24|rgba|rgb48be|rgba64be,{filter}");
    let offset = if strategy == Strategy::Transcode {
        metadata.start_offset
    } else {
        0.0
    };
    // WebView timestamps can round a frame PTS upward by a fraction of a millisecond.
    let seek = format!("{:.6}", (time + offset - 0.0005).max(0.0));
    let mut cmd = command(&engine.ffmpeg_path);
    cmd.args(["-nostdin", "-v", "error", "-ss", &seek]);
    input_args(&mut cmd, &path);
    cmd.args([
        "-map",
        &format!("0:{}", metadata.stream),
        "-frames:v",
        "1",
        "-vf",
        &filter,
        "-f",
        "image2pipe",
        "-c:v",
        "png",
        "pipe:1",
    ]);
    let output = checked_output(cmd, &path, "源帧裁剪")?;
    if !output.stdout.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err(VideoError::Invalid(format!(
            "FFmpeg 未从「{}」的 {time:.6} 秒返回 PNG",
            path.display()
        )));
    }
    Ok(output.stdout)
}

#[tauri::command]
pub(crate) async fn crop_source_frame(
    app: AppHandle,
    id: String,
    time: f64,
    crop: Crop,
) -> Result<tauri::ipc::Response, String> {
    blocking(move || crop_source(&app, &id, time, crop).map(tauri::ipc::Response::new)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    const PROBE: &[u8] = br#"{"format":{"format_name":"mov,mp4,m4a,3gp,3g2,mj2","duration":"3.20","start_time":"0.25"},
        "streams":[{"index":0,"codec_type":"audio"},{"index":1,"codec_type":"video","disposition":{"attached_pic":1}},
        {"index":2,"codec_type":"video","codec_name":"h264","pix_fmt":"yuv420p","width":640,"height":360,
          "avg_frame_rate":"30000/1001","r_frame_rate":"30/1","start_time":"0.50","ignored":true}]}"#;

    #[test]
    fn parses_motion_stream_and_fractional_rate() {
        let metadata = parse_probe(PROBE, Path::new("test.mp4")).unwrap();
        assert_eq!(
            (metadata.width, metadata.height, metadata.stream),
            (640, 360, 2)
        );
        assert_eq!(
            (metadata.fps, metadata.duration, metadata.start_offset),
            (30000.0 / 1001.0, 3.2, 0.25)
        );
        assert_eq!(
            (metadata.codec.as_str(), metadata.pix_fmt.as_str()),
            ("h264", "yuv420p")
        );
        assert!(parse_probe(b"{}", Path::new("broken.mkv")).is_err());
    }

    #[test]
    fn routes_the_three_video_strategies() {
        let mut metadata = parse_probe(PROBE, Path::new("test.mp4")).unwrap();
        assert_eq!(strategy(&metadata, Path::new("clip.M4V")), Strategy::Direct);
        metadata.container = "matroska,webm".into();
        assert_eq!(strategy(&metadata, Path::new("clip.mkv")), Strategy::Remux);
        metadata.codec = "hevc".into();
        metadata.pix_fmt = "yuv420p10le".into();
        assert_eq!(
            strategy(&metadata, Path::new("clip.mkv")),
            Strategy::Transcode
        );
        metadata.codec = "av1".into();
        assert_eq!(
            strategy(&metadata, Path::new("clip.webm")),
            Strategy::Transcode
        );
        metadata.pix_fmt = "yuv420p".into();
        assert_eq!(
            strategy(&metadata, Path::new("clip.webm")),
            Strategy::Direct
        );
    }

    #[test]
    fn keeps_odd_crop_coordinates_and_checks_bounds() {
        assert_eq!(
            crop_filter(
                Crop {
                    x: 3,
                    y: 5,
                    width: 71,
                    height: 89
                },
                640,
                360
            )
            .unwrap(),
            "crop=71:89:3:5:exact=1"
        );
        assert!(crop_filter(
            Crop {
                x: u32::MAX,
                y: 5,
                width: 71,
                height: 89
            },
            640,
            360
        )
        .is_err());
        assert!(crop_filter(
            Crop {
                x: 0,
                y: 0,
                width: 0,
                height: 24
            },
            640,
            360
        )
        .is_err());
    }
}
