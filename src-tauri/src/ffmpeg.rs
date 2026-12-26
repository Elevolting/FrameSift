use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, VecDeque},
    env,
    ffi::OsStr,
    fs,
    io::{self, BufRead, BufReader, Read},
    path::{Path, PathBuf},
    process::{Child, ChildStdout, Command, ExitStatus, Output, Stdio},
    sync::{Arc, Mutex, MutexGuard},
    thread,
    time::{Duration, Instant},
};
use tauri::{
    ipc::{Channel, JavaScriptChannelId},
    AppHandle, Manager, Webview,
};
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
    #[error("视频任务「{0}」已取消")]
    Cancelled(String),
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

fn version(path: &Path, job: Option<&VideoJob>) -> Result<String, VideoError> {
    let mut cmd = command(path);
    cmd.arg("-version");
    let stdout = match job {
        Some(job) => job_output(job, cmd, path, "版本探测")?,
        None => checked_output(cmd, path, "版本探测")?.stdout,
    };
    String::from_utf8_lossy(&stdout)
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(2))
        .map(str::to_owned)
        .ok_or_else(|| VideoError::Invalid(format!("「{}」未返回有效版本号", path.display())))
}

fn find_engine(directory: Option<&Path>, job: Option<&VideoJob>) -> Result<Engine, VideoError> {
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
            let version = version(&ffmpeg_path, job)?;
            self::version(&ffprobe_path, job)?;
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
        Ok(match find_engine(directory.as_deref(), None) {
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
    color_space: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    sample_aspect_ratio: Option<String>,
    avg_frame_rate: Option<String>,
    r_frame_rate: Option<String>,
    duration: Option<String>,
    start_time: Option<String>,
    disposition: Option<Disposition>,
    side_data_list: Option<Vec<SideData>>,
    tags: Option<StreamTags>,
}

#[derive(Deserialize)]
struct Disposition {
    attached_pic: u8,
}

#[derive(Deserialize)]
struct SideData {
    rotation: Option<i32>,
}

#[derive(Deserialize)]
struct StreamTags {
    rotate: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Metadata {
    width: u32,
    height: u32,
    fps: f64,
    has_audio: bool,
    #[serde(skip)]
    audio_codec: Option<String>,
    rotation: i32,
    start_time: f64,
    duration: f64,
    codec: String,
    pix_fmt: String,
    color_space: Option<String>,
    container: String,
    #[serde(skip)]
    stream: u32,
    #[serde(skip)]
    video_stream: usize,
    #[serde(skip)]
    display_size: Option<CropSize>,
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
    let audio = probe.streams.iter().find(|s| s.codec_type == "audio");
    let has_audio = audio.is_some();
    let audio_codec = audio.and_then(|s| s.codec_name.clone());
    let (video_stream, stream) = probe
        .streams
        .into_iter()
        .filter(|stream| stream.codec_type == "video")
        .enumerate()
        .find(|(_, stream)| {
            stream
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
        .or_else(|| stream.tags.as_ref()?.rotate.as_ref()?.parse().ok())
        .unwrap_or(0);
    let rotated = rotation.rem_euclid(180) == 90;
    let display_size = stream
        .sample_aspect_ratio
        .as_deref()
        .and_then(|sar| sar.split_once(':'))
        .and_then(|(numerator, denominator)| Some((number(numerator)?, number(denominator)?)))
        .filter(|(numerator, denominator)| {
            *numerator > 0.0 && *denominator > 0.0 && numerator != denominator
        })
        .map(|(numerator, denominator)| {
            let display_width = (f64::from(width) * numerator / denominator).round();
            if !(1.0..f64::from(u32::MAX)).contains(&display_width) {
                return Err(invalid("显示宽度"));
            }
            let display_width = display_width as u32;
            Ok(if rotated {
                CropSize {
                    width: height,
                    height: display_width,
                }
            } else {
                CropSize {
                    width: display_width,
                    height,
                }
            })
        })
        .transpose()?;
    let (width, height) = if rotated {
        (height, width)
    } else {
        (width, height)
    };
    let start_time = [
        stream.start_time.as_deref(),
        probe.format.start_time.as_deref(),
    ]
    .into_iter()
    .flatten()
    .find_map(number)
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
        has_audio,
        audio_codec,
        width,
        height,
        fps,
        rotation,
        start_time,
        duration,
        container: probe.format.format_name,
        stream: stream.index,
        video_stream,
        display_size,
        codec: stream.codec_name.ok_or_else(|| invalid("编码"))?,
        pix_fmt: stream.pix_fmt.ok_or_else(|| invalid("像素格式"))?,
        color_space: stream
            .color_space
            .filter(|value| !matches!(value.as_str(), "" | "unknown" | "unspecified" | "N/A")),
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
    let playable_audio = !metadata.has_audio
        || matches!(metadata.audio_codec.as_deref(), Some("aac" | "mp3" | "opus" | "vorbis"));
    match (compatible, direct && playable_audio) {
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
    #[serde(skip_serializing_if = "Option::is_none")]
    display_size: Option<CropSize>,
    #[serde(flatten)]
    metadata: Metadata,
}

struct ActiveVideo {
    original: PathBuf,
    strategy: Strategy,
    metadata: Metadata,
    playback_start: f64,
    engine: Engine,
    directory: TempDir,
}

struct Cache {
    directory: Option<TempDir>,
    videos: HashMap<String, ActiveVideo>,
    jobs: Vec<Arc<VideoJob>>,
    pending_cancellations: VecDeque<(String, Instant)>,
}

pub(crate) struct VideoSession(Mutex<Cache>);

struct VideoJob {
    id: Option<String>,
    state: Mutex<JobState>,
}

#[derive(Default)]
struct JobState {
    child: Option<Child>,
    partial_output: Option<PathBuf>,
    cancelled: bool,
    completed: bool,
}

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
            jobs: Vec::new(),
            pending_cancellations: VecDeque::new(),
        })))
    }

    fn cache(&self) -> Result<MutexGuard<'_, Cache>, VideoError> {
        self.0
            .lock()
            .map_err(|_| VideoError::Invalid("视频缓存会话锁已损坏".into()))
    }

    pub(crate) fn shutdown(&self) -> Result<(), VideoError> {
        let (directory, jobs) = {
            let mut cache = self.cache()?;
            cache.videos.clear();
            (cache.directory.take(), std::mem::take(&mut cache.jobs))
        };
        let mut errors = Vec::new();
        for job in jobs {
            if let Err(error) = stop_job(&job) {
                errors.push(error.to_string());
            }
        }
        if let Some(directory) = directory {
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

fn job_state(job: &VideoJob) -> Result<MutexGuard<'_, JobState>, VideoError> {
    job.state
        .lock()
        .map_err(|_| VideoError::Invalid(format!("视频任务「{}」的进程锁已损坏", job_name(job))))
}

fn job_name(job: &VideoJob) -> &str {
    job.id.as_deref().unwrap_or("预览")
}

fn active_job(job: &VideoJob) -> Result<MutexGuard<'_, JobState>, VideoError> {
    let state = job_state(job)?;
    if state.cancelled {
        return Err(VideoError::Cancelled(job_name(job).to_owned()));
    }
    Ok(state)
}

fn stop_child(child: &mut Child, path: &Path) -> Result<(), VideoError> {
    let failure = |source| io_error("停止视频进程", path, source);
    if child.try_wait().map_err(failure)?.is_none() {
        if let Err(error) = child.kill() {
            // The process may exit between the status check and the kill.
            if child.try_wait().map_err(failure)?.is_none() {
                return Err(failure(error));
            }
        }
        child.wait().map_err(failure)?;
    }
    Ok(())
}

fn stop_job(job: &VideoJob) -> Result<(), VideoError> {
    let mut state = job_state(job)?;
    if state.completed {
        return Ok(());
    }
    state.cancelled = true;
    if let Some(child) = &mut state.child {
        stop_child(child, Path::new(job_name(job)))?;
    }
    if let Some(path) = &state.partial_output {
        match fs::remove_file(path) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(io_error("删除未完成的预览", path, error)),
        }
        state.partial_output = None;
    }
    Ok(())
}

fn wait_job_process(job: &VideoJob, path: &Path) -> Result<ExitStatus, VideoError> {
    loop {
        let mut state = active_job(job)?;
        let child = state
            .child
            .as_mut()
            .expect("the job has a registered process");
        if let Some(status) = child
            .try_wait()
            .map_err(|error| io_error("读取视频进程退出状态", path, error))?
        {
            state.child = None;
            return Ok(status);
        }
        drop(state);
        thread::sleep(Duration::from_millis(10));
    }
}

fn drain_stderr(mut stderr: impl BufRead, mut on_line: impl FnMut(&str)) -> io::Result<Vec<u8>> {
    const LIMIT: usize = 16 * 1024;
    let mut tail = VecDeque::with_capacity(LIMIT);
    let mut line = Vec::new();
    loop {
        let chunk = stderr.fill_buf()?;
        if chunk.is_empty() {
            break;
        }
        let keep = chunk.len().min(LIMIT);
        let excess = (tail.len() + keep).saturating_sub(LIMIT);
        tail.drain(..excess);
        tail.extend(&chunk[chunk.len() - keep..]);
        for part in chunk.split_inclusive(|byte| *byte == b'\n') {
            let space = LIMIT - line.len();
            line.extend_from_slice(&part[..part.len().min(space)]);
            if part.ends_with(b"\n") {
                on_line(&String::from_utf8_lossy(&line));
                line.clear();
            }
        }
        let consumed = chunk.len();
        stderr.consume(consumed);
    }
    if !line.is_empty() {
        on_line(&String::from_utf8_lossy(&line));
    }
    Ok(tail.into())
}

fn run_job_process<T>(
    job: &VideoJob,
    mut command: Command,
    path: &Path,
    action: &'static str,
    read_stdout: impl FnOnce(ChildStdout) -> Result<T, VideoError>,
    on_stderr_line: impl FnMut(&str) + Send,
) -> Result<T, VideoError> {
    let program = PathBuf::from(command.get_program());
    let (stdout, stderr) = {
        let mut state = active_job(job)?;
        let mut child = command
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|source| io_error(action, &program, source))?;
        let stdout = child
            .stdout
            .take()
            .expect("the video process uses piped stdout");
        let stderr = child
            .stderr
            .take()
            .expect("the video process uses piped stderr");
        state.child = Some(child);
        (stdout, stderr)
    };
    let (output, detail) = thread::scope(|scope| {
        let drain = scope.spawn(move || drain_stderr(BufReader::new(stderr), on_stderr_line));
        let output = read_stdout(stdout);
        if output.is_err() {
            let mut state = job_state(job)?;
            let child = state
                .child
                .as_mut()
                .expect("the job has a registered process");
            stop_child(child, path)?;
        }
        let detail = drain
            .join()
            .map_err(|_| {
                VideoError::Invalid(format!(
                    "读取「{}」的进程错误输出时线程中止",
                    path.display()
                ))
            })?
            .map_err(|error| io_error("读取视频进程错误输出", path, error))?;
        Ok::<_, VideoError>((output, detail))
    })?;
    let status = wait_job_process(job, path)?;
    let output = output?;
    if !status.success() {
        return Err(VideoError::Process {
            program,
            path: path.to_owned(),
            action,
            status,
            detail: String::from_utf8_lossy(&detail).trim().to_owned(),
        });
    }
    Ok(output)
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, VideoError> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|error| format!("桌面解码任务中止：{error}"))?
        .map_err(|error| error.to_string())
}

async fn run_video_job<T: Send + 'static>(
    app: AppHandle,
    job_id: Option<String>,
    work: impl FnOnce(&AppHandle, &VideoJob) -> Result<T, VideoError> + Send + 'static,
) -> Result<T, String> {
    let job = (|| {
        let session = app.state::<VideoSession>();
        let mut cache = session.cache()?;
        if cache.directory.is_none() {
            return Err(VideoError::Invalid("视频缓存会话已关闭".into()));
        }
        if let Some(id) = &job_id {
            if id.is_empty() || cache.jobs.iter().any(|job| job.id.as_ref() == Some(id)) {
                return Err(VideoError::Invalid(format!(
                    "视频任务标识「{id}」为空或正在使用"
                )));
            }
            if let Some(index) = cache
                .pending_cancellations
                .iter()
                .position(|(pending, when)| {
                    pending == id && when.elapsed() < Duration::from_secs(30)
                })
            {
                cache.pending_cancellations.remove(index);
                return Err(VideoError::Cancelled(id.clone()));
            }
        }
        let job = Arc::new(VideoJob {
            id: job_id,
            state: Mutex::new(JobState::default()),
        });
        cache.jobs.push(Arc::clone(&job));
        Ok(job)
    })()
    .map_err(|error| error.to_string())?;
    blocking(move || {
        let result = work(&app, &job);
        let cleanup = if result.is_err() {
            stop_job(&job)
        } else {
            Ok(())
        };
        app.state::<VideoSession>()
            .cache()?
            .jobs
            .retain(|other| !Arc::ptr_eq(other, &job));
        match (result, cleanup) {
            (Err(error), Err(cleanup)) => Err(VideoError::Invalid(format!("{error}；{cleanup}"))),
            (result, _) => result,
        }
    })
    .await
}

#[tauri::command]
pub(crate) async fn cancel_video_job(app: AppHandle, job_id: String) -> Result<(), String> {
    blocking(move || {
        let session = app.state::<VideoSession>();
        let mut cache = session.cache()?;
        if let Some(job) = cache
            .jobs
            .iter()
            .find(|job| job.id.as_ref() == Some(&job_id))
            .cloned()
        {
            drop(cache);
            return stop_job(&job);
        }
        // A rapid cancellation can reach Tauri before its matching job.
        cache
            .pending_cancellations
            .retain(|(id, when)| id != &job_id && when.elapsed() < Duration::from_secs(30));
        if cache.pending_cancellations.len() == 128 {
            cache.pending_cancellations.pop_front();
        }
        cache
            .pending_cancellations
            .push_back((job_id, Instant::now()));
        Ok(())
    })
    .await
}

fn input_args(command: &mut Command, path: &Path) {
    command
        .args(["-protocol_whitelist", "file", "-i"])
        .arg(path);
}

fn job_output(
    job: &VideoJob,
    cmd: Command,
    path: &Path,
    action: &'static str,
) -> Result<Vec<u8>, VideoError> {
    run_job_process(
        job,
        cmd,
        path,
        action,
        |mut stdout| {
            let mut bytes = Vec::new();
            stdout
                .read_to_end(&mut bytes)
                .map_err(|error| io_error(action, path, error))?;
            Ok(bytes)
        },
        |_| {},
    )
}

fn probe_media(job: &VideoJob, engine: &Engine, path: &Path) -> Result<Metadata, VideoError> {
    let mut cmd = command(&engine.ffprobe_path);
    cmd.args([
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
    ]);
    input_args(&mut cmd, path);
    let probe = job_output(job, cmd, path, "视频探测")?;
    parse_probe(&probe, path)
}

fn progress_time_us(line: &str) -> Option<i64> {
    line.trim().strip_prefix("out_time_us=")?.parse().ok()
}

fn prepare_progress(
    progress: Option<&Channel<u8>>,
    percent: u8,
    path: &Path,
) -> Result<(), VideoError> {
    if let Some(progress) = progress {
        progress.send(percent).map_err(|error| {
            VideoError::Invalid(format!(
                "无法报告「{}」的视频准备进度（{percent}%）：{error}",
                path.display()
            ))
        })?;
    }
    Ok(())
}

fn read_prepare_progress(
    stdout: ChildStdout,
    progress: Option<&Channel<u8>>,
    metadata: &Metadata,
    path: &Path,
) -> Result<(), VideoError> {
    let mut previous = 0;
    for line in BufReader::new(stdout).lines() {
        let line = line.map_err(|error| io_error("读取 FFmpeg 准备进度", path, error))?;
        if let Some(time_us) = progress_time_us(&line) {
            let percent = (time_us as f64 / 10_000.0 / metadata.duration).clamp(0.0, 99.0) as u8;
            if percent > previous {
                prepare_progress(progress, percent, path)?;
                previous = percent;
            }
        }
    }
    Ok(())
}

fn prepare(
    app: &AppHandle,
    job: &VideoJob,
    path: PathBuf,
    ffmpeg_directory: Option<&Path>,
    cache_directory: Option<&Path>,
    progress: Channel<Strategy>,
    percent_progress: Option<Channel<u8>>,
) -> Result<PreparedVideo, VideoError> {
    if !path.is_absolute() || !path.is_file() {
        return Err(VideoError::Invalid(format!(
            "视频路径「{}」须指向现有本地文件",
            path.display()
        )));
    }
    let engine = find_engine(ffmpeg_directory, Some(job))?;
    let metadata = probe_media(job, &engine, &path)?;
    let strategy = strategy(&metadata, &path);
    progress.send(strategy).map_err(|error| {
        VideoError::Invalid(format!(
            "无法向播放器报告「{}」的解码策略：{error}",
            path.display()
        ))
    })?;
    prepare_progress(percent_progress.as_ref(), 0, &path)?;
    let session = app.state::<VideoSession>();
    let directory = {
        let cache = session.cache()?;
        let root = cache
            .directory
            .as_ref()
            .ok_or_else(|| VideoError::Invalid("视频缓存会话已关闭".into()))?
            .path();
        let root = cache_directory.unwrap_or(root);
        tempfile::Builder::new()
            .prefix("video-")
            .tempdir_in(root)
            .map_err(|source| io_error("创建视频缓存", root, source))?
    };
    let (playable, playback_start, display_size) = if strategy == Strategy::Direct {
        (path.clone(), metadata.start_time, metadata.display_size)
    } else {
        let output = directory.path().join("preview.mp4");
        active_job(job)?.partial_output = Some(output.clone());
        let mut cmd = command(&engine.ffmpeg_path);
        cmd.args([
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-progress",
            "pipe:1",
            "-nostats",
            "-stats_period",
            "0.25",
        ]);
        input_args(&mut cmd, &path);
        cmd.args(["-map", &format!("0:{}", metadata.stream)]);
        if metadata.has_audio {
            cmd.args(["-map", "0:a:0", "-c:a", "aac", "-ac", "2", "-b:a", "160k"]);
        }
        match strategy {
            Strategy::Remux => {
                cmd.args(["-c:v", "copy"]);
            }
            Strategy::Transcode => {
                let resize = match metadata.display_size {
                    Some(size) => format!(
                        "scale={}:{}",
                        size.width.next_multiple_of(2),
                        size.height.next_multiple_of(2)
                    ),
                    None => "pad=ceil(iw/2)*2:ceil(ih/2)*2".into(),
                };
                cmd.args([
                    "-vf",
                    &format!("{resize},setsar=1"),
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
        cmd.args(["-movflags", "+faststart", "-movie_timescale", "90000"])
            .arg(&output);
        run_job_process(
            job,
            cmd,
            &path,
            if strategy == Strategy::Remux {
                "无损换壳"
            } else {
                "预览转码"
            },
            |stdout| read_prepare_progress(stdout, percent_progress.as_ref(), &metadata, &path),
            |_| {},
        )?;
        let preview = probe_media(job, &engine, &output)?;
        let display_size = match strategy {
            Strategy::Remux => preview.display_size,
            _ => metadata.display_size.map(|_| CropSize {
                width: preview.width,
                height: preview.height,
            }),
        };
        (output, preview.start_time, display_size)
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
    let mut state = active_job(job)?;
    app.asset_protocol_scope()
        .allow_file(&playable)
        .map_err(|error| {
            VideoError::Invalid(format!(
                "无法开放「{}」给桌面播放器：{error}",
                playable.display()
            ))
        })?;
    prepare_progress(percent_progress.as_ref(), 100, &path)?;
    cache.videos.insert(
        id.clone(),
        ActiveVideo {
            original: path.clone(),
            metadata: metadata.clone(),
            playback_start,
            strategy,
            engine,
            directory,
        },
    );
    state.partial_output = None;
    state.completed = true;
    Ok(PreparedVideo {
        id,
        original_path: path,
        playable_path: playable,
        strategy,
        display_size,
        metadata,
    })
}

#[tauri::command]
pub(crate) async fn prepare_video(
    app: AppHandle,
    path: PathBuf,
    ffmpeg_directory: Option<PathBuf>,
    workspace: Option<PathBuf>,
    progress: Channel<Strategy>,
    job_id: Option<String>,
    percent_progress: Option<JavaScriptChannelId>,
    webview: Webview,
) -> Result<PreparedVideo, String> {
    let percent_progress = percent_progress.map(|id| id.channel_on(webview));
    run_video_job(app, job_id, move |app, job| {
        let cache = workspace.map(|dir| crate::paths::workspace_destination(dir, "cache".into()))
            .transpose().map_err(VideoError::Invalid)?;
        prepare(
            app,
            job,
            path,
            ffmpeg_directory.as_deref(),
            cache.as_deref(),
            progress,
            percent_progress,
        )
    })
    .await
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

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub(crate) struct Crop {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub(crate) struct CropSize {
    width: u32,
    height: u32,
}

fn map_crop(
    crop: Crop,
    display_size: Option<CropSize>,
    metadata: &Metadata,
) -> Result<Crop, VideoError> {
    let Some(display) = display_size else {
        return clamp_crop(crop, metadata.width, metadata.height);
    };
    if display.width == 0 || display.height == 0 || crop.width == 0 || crop.height == 0 {
        return Err(VideoError::Invalid(format!(
            "裁剪范围 {crop:?} 和显示尺寸 {display:?} 的宽高必须大于零"
        )));
    }
    let map_axis = |start: u32, length: u32, display: u32, source: u32| {
        let display = u64::from(display);
        let source = u64::from(source);
        let left = u64::from(start) * source / display;
        let right = (u64::from(start.saturating_add(length)) * source).div_ceil(display);
        (
            left.min(source - 1) as u32,
            (right - left).max(1).min(source) as u32,
        )
    };
    let (x, width) = map_axis(crop.x, crop.width, display.width, metadata.width);
    let (y, height) = map_axis(crop.y, crop.height, display.height, metadata.height);
    clamp_crop(
        Crop {
            x,
            y,
            width,
            height,
        },
        metadata.width,
        metadata.height,
    )
}

fn clamp_crop(crop: Crop, width: u32, height: u32) -> Result<Crop, VideoError> {
    if crop.width == 0 || crop.height == 0 || width == 0 || height == 0 {
        return Err(VideoError::Invalid(format!(
            "裁剪范围 {crop:?} 和源帧 {width} × {height} 的宽高必须大于零"
        )));
    }
    let x = crop.x.min(width - 1);
    let y = crop.y.min(height - 1);
    Ok(Crop {
        x,
        y,
        width: crop.width.min(width - x),
        height: crop.height.min(height - y),
    })
}

fn crop_frame_filter(seek_pts: f64) -> String {
    // Convert before cropping so odd coordinates preserve the decoded chroma alignment.
    format!(
        "trim=start={seek_pts:.6},showinfo=checksum=0,format=pix_fmts=rgb24|rgba|rgb48be|rgba64be"
    )
}

fn crop_region_filter(crop: Crop) -> String {
    let Crop {
        x,
        y,
        width,
        height,
    } = crop;
    format!("crop={width}:{height}:{x}:{y}:exact=1")
}

fn crop_filter(crop: Crop, seek_pts: f64) -> String {
    format!(
        "{},{}",
        crop_frame_filter(seek_pts),
        crop_region_filter(crop)
    )
}

fn batch_crop_filter(crops: &[Crop], stream: u32, seek_pts: f64) -> String {
    use std::fmt::Write as _;

    let mut graph = format!(
        "[0:{stream}]{},split={}",
        crop_frame_filter(seek_pts),
        crops.len()
    );
    for index in 0..crops.len() {
        write!(graph, "[s{index}]").expect("writing to a String cannot fail");
    }
    for (index, crop) in crops.iter().enumerate() {
        write!(graph, ";[s{index}]{}[o{index}]", crop_region_filter(*crop))
            .expect("writing to a String cannot fail");
    }
    graph
}

struct CropTiming {
    target_pts: f64,
    seek_pts: f64,
}

fn crop_timing(
    time: f64,
    metadata: &Metadata,
    strategy: Strategy,
    playback_start: f64,
    path: &Path,
) -> Result<CropTiming, VideoError> {
    let target_pts = (time - playback_start) + metadata.start_time;
    if !target_pts.is_finite()
        || time < 0.0
        || target_pts - metadata.start_time > metadata.duration + 0.01
    {
        return Err(VideoError::Invalid(format!(
            "「{}」的播放时间 {time} 秒对应源帧 PTS {target_pts} 秒，超出视频时长 {} 秒",
            path.display(),
            metadata.duration
        )));
    }
    let target_pts = target_pts.max(metadata.start_time);
    // Chromium timestamps use microseconds. MP4 preview timestamps can also round at 90 kHz.
    let tolerance = if strategy == Strategy::Direct {
        0.000_001
    } else {
        0.000_02
    };
    Ok(CropTiming {
        target_pts,
        seek_pts: target_pts - tolerance,
    })
}

fn decoded_pts(stderr: &str) -> Option<f64> {
    let lines = stderr
        .lines()
        .filter(|line| line.starts_with("[Parsed_showinfo_"));
    let time_base = lines.clone().find_map(showinfo_time_base)?;
    let ticks = lines
        .filter(|line| line.contains(" pts:"))
        .next()
        .and_then(showinfo_ticks)?;
    Some(ticks as f64 * time_base)
}

fn showinfo_time_base(line: &str) -> Option<f64> {
    let (_, value) = line.split_once("config in time_base: ")?;
    rate(value.split_once(',')?.0)
}

fn showinfo_ticks(line: &str) -> Option<i64> {
    let (_, pts) = line.split_once(" pts:")?;
    pts.split_whitespace().next()?.parse().ok()
}

fn can_seek_crop(container: &str) -> bool {
    // MPEG program and transport stream seeking can land on a dependent frame inside a GOP.
    !container
        .split(',')
        .any(|format| matches!(format, "mpeg" | "mpegts"))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CropResult {
    pts: f64,
    target_pts: f64,
    crop: Crop,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SourceFrameCropResult {
    #[serde(flatten)]
    provenance: CropResult,
    png: Vec<u8>,
}

pub(crate) struct LocalFrame {
    pub png: Vec<u8>,
    pub pts: f64,
    pub width: u32,
    pub height: u32,
    pub duration: f64,
    pub rotation: i32,
    pub rect: [u32; 4],
}

pub(crate) fn local_frame(
    path: &Path,
    time: f64,
    rect: Option<[u32; 4]>,
) -> Result<LocalFrame, String> {
    LocalVideo::open(path)?.frame(time, rect)
}

pub(crate) fn decode_avif(bytes: &[u8]) -> Result<Vec<u8>, String> {
    use std::io::Write;
    if bytes.get(4..8) != Some(b"ftyp") || !matches!(bytes.get(8..12), Some(b"avif" | b"avis")) {
        return Err("AVIF 文件头无效".into());
    }
    let engine = find_engine(None, None).map_err(|e| e.to_string())?;
    let mut temp = tempfile::Builder::new()
        .suffix(".avif")
        .tempfile()
        .map_err(|e| e.to_string())?;
    temp.write_all(bytes).map_err(|e| e.to_string())?;
    let mut cmd = command(&engine.ffmpeg_path);
    cmd.args(["-nostdin", "-v", "error", "-f", "mov"]);
    input_args(&mut cmd, temp.path());
    cmd.args([
        "-frames:v",
        "1",
        "-f",
        "image2pipe",
        "-c:v",
        "png",
        "pipe:1",
    ]);
    checked_output(cmd, temp.path(), "AVIF 解码")
        .map(|out| out.stdout)
        .map_err(|e| e.to_string())
}

pub(crate) struct LocalVideo(CropSource);

impl LocalVideo {
    pub fn open(path: &Path) -> Result<Self, String> {
        if !path.is_absolute() || !path.is_file() {
            return Err(format!("请选择存在的本地视频：{}", path.display()));
        }
        let engine = find_engine(None, None).map_err(|e| e.to_string())?;
        let job = VideoJob {
            id: None,
            state: Mutex::new(JobState::default()),
        };
        let metadata = probe_media(&job, &engine, path).map_err(|e| e.to_string())?;
        Ok(Self(CropSource {
            cache: None,
            path: path.to_owned(),
            ffmpeg_path: engine.ffmpeg_path,
            metadata,
            strategy: Strategy::Direct,
            playback_start: 0.0,
        }))
    }

    pub fn info(&self) -> Result<serde_json::Value, String> {
        let mut value = serde_json::to_value(&self.0.metadata).map_err(|e| e.to_string())?;
        value["strategy"] = serde_json::json!(strategy(&self.0.metadata, &self.0.path));
        value["audioCodec"] = serde_json::json!(self.0.metadata.audio_codec);
        Ok(value)
    }

    pub fn frame(&self, time: f64, rect: Option<[u32; 4]>) -> Result<LocalFrame, String> {
        let metadata = &self.0.metadata;
        let (width, height, duration, rotation) = (
            metadata.width,
            metadata.height,
            metadata.duration,
            metadata.rotation,
        );
        if !time.is_finite() || time < 0.0 || time >= duration {
            return Err(format!("时间 {time} 必须位于 [0, {duration}) 秒"));
        }
        let [x, y, w, h] = rect.unwrap_or([0, 0, width, height]);
        if w == 0
            || h == 0
            || u64::from(x) + u64::from(w) > u64::from(width)
            || u64::from(y) + u64::from(h) > u64::from(height)
        {
            return Err(format!("选框超出 {width} × {height} 的源帧"));
        }
        let frame = crop_source(
            &self.0,
            time,
            Crop {
                x,
                y,
                width: w,
                height: h,
            },
            None,
        )
        .map_err(|e| e.to_string())?;
        Ok(LocalFrame {
            png: frame.png,
            pts: frame.provenance.pts,
            width,
            height,
            duration,
            rotation,
            rect: [x, y, w, h],
        })
    }
}

struct CropSource {
    cache: Option<PathBuf>,
    path: PathBuf,
    ffmpeg_path: PathBuf,
    metadata: Metadata,
    strategy: Strategy,
    playback_start: f64,
}

fn crop_source_snapshot(video: &ActiveVideo) -> CropSource {
    CropSource {
        cache: Some(video.directory.path().to_owned()),
        path: video.original.clone(),
        ffmpeg_path: video.engine.ffmpeg_path.clone(),
        metadata: video.metadata.clone(),
        strategy: video.strategy,
        playback_start: video.playback_start,
    }
}

fn crop_source_by_id(app: &AppHandle, id: &str) -> Result<CropSource, VideoError> {
    let session = app.state::<VideoSession>();
    let cache = session.cache()?;
    cache
        .videos
        .get(id)
        .map(crop_source_snapshot)
        .ok_or_else(|| VideoError::Invalid(format!("源视频会话「{id}」已失效")))
}

fn crop_source_by_path(
    app: &AppHandle,
    path: &Path,
    id: Option<&str>,
) -> Result<CropSource, VideoError> {
    if let Some(id) = id {
        let video = crop_source_by_id(app, id)?;
        if video.path != path {
            return Err(VideoError::Invalid(format!(
                "源路径「{}」与视频会话「{id}」的路径「{}」不匹配",
                path.display(),
                video.path.display()
            )));
        }
        return Ok(video);
    }
    let session = app.state::<VideoSession>();
    let cache = session.cache()?;
    let mut matching = cache.videos.values().filter(|video| video.original == path);
    let video = matching
        .next()
        .ok_or_else(|| VideoError::Invalid(format!("「{}」没有活动源视频会话", path.display())))?;
    if matching.next().is_some() {
        return Err(VideoError::Invalid(format!(
            "「{}」有多个活动源视频会话，请指定视频会话标识",
            path.display()
        )));
    }
    Ok(crop_source_snapshot(video))
}

const SAMPLE_WIDTH: usize = 64;
const SAMPLE_HEIGHT: usize = 36;
const SAMPLE_BYTES: usize = SAMPLE_WIDTH * SAMPLE_HEIGHT * 3;
type SamplePixels = [u8; SAMPLE_BYTES];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FrameStats {
    time: f64,
    clarity: f64,
    hash: String,
    scene_colors: Vec<u8>,
}

#[derive(Serialize)]
pub(crate) struct SampleProgress {
    done: usize,
    total: usize,
}

fn luma(rgb: &[u8]) -> f64 {
    f64::from(rgb[0]) * 0.2126 + f64::from(rgb[1]) * 0.7152 + f64::from(rgb[2]) * 0.0722
}

fn sample_clarity(rgb: &SamplePixels) -> f64 {
    let mut gray = [0_f32; SAMPLE_WIDTH * SAMPLE_HEIGHT];
    for (value, pixel) in gray.iter_mut().zip(rgb.chunks_exact(3)) {
        *value = luma(pixel) as f32;
    }
    let mut sum = 0.0;
    let mut squares = 0.0;
    for y in 1..SAMPLE_HEIGHT - 1 {
        for x in 1..SAMPLE_WIDTH - 1 {
            let i = SAMPLE_WIDTH * y + x;
            let lap = f64::from(gray[i - 1])
                + f64::from(gray[i + 1])
                + f64::from(gray[i - SAMPLE_WIDTH])
                + f64::from(gray[i + SAMPLE_WIDTH])
                - 4.0 * f64::from(gray[i]);
            sum += lap;
            squares += lap * lap;
        }
    }
    let count = ((SAMPLE_WIDTH - 2) * (SAMPLE_HEIGHT - 2)) as f64;
    squares / count - (sum / count).powi(2)
}

fn downsample_frame(rgb: &SamplePixels, width: usize, height: usize) -> Vec<u8> {
    // Match video.ts using pixel-area weights and rounding once per output channel.
    let area = SAMPLE_WIDTH * SAMPLE_HEIGHT;
    let mut colors = Vec::with_capacity(width * height * 4);
    for y in 0..height {
        let (top, bottom) = (y * SAMPLE_HEIGHT, (y + 1) * SAMPLE_HEIGHT);
        for x in 0..width {
            let (left, right) = (x * SAMPLE_WIDTH, (x + 1) * SAMPLE_WIDTH);
            let mut sums = [0; 3];
            for sy in top / height..bottom.div_ceil(height) {
                let weight_y = bottom.min((sy + 1) * height) - top.max(sy * height);
                for sx in left / width..right.div_ceil(width) {
                    let weight_x = right.min((sx + 1) * width) - left.max(sx * width);
                    let index = 3 * (sy * SAMPLE_WIDTH + sx);
                    for (sum, value) in sums.iter_mut().zip(&rgb[index..index + 3]) {
                        *sum += usize::from(*value) * weight_x * weight_y;
                    }
                }
            }
            colors.extend(sums.map(|sum| ((sum + area / 2) / area) as u8));
            colors.push(255);
        }
    }
    colors
}

fn sample_hash(rgb: &SamplePixels) -> u64 {
    let colors = downsample_frame(rgb, 9, 8);
    let mut hash = 0_u64;
    for row in colors.chunks_exact(9 * 4) {
        for x in 0..8 {
            let index = 4 * x;
            hash = (hash << 1) | u64::from(luma(&row[index..]) > luma(&row[index + 4..]));
        }
    }
    hash
}

fn read_rgb_frame(reader: &mut impl Read, pixels: &mut SamplePixels) -> io::Result<bool> {
    // Peek one byte to separate a clean EOF from an incomplete RGB24 frame.
    loop {
        match reader.read(&mut pixels[..1]) {
            Ok(0) => return Ok(false),
            Ok(_) => return reader.read_exact(&mut pixels[1..]).map(|()| true),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }
}

fn sample_progress(
    progress: &Channel<SampleProgress>,
    done: usize,
    total: usize,
    path: &Path,
) -> Result<(), VideoError> {
    progress
        .send(SampleProgress { done, total })
        .map_err(|error| {
            VideoError::Invalid(format!(
                "无法报告「{}」的采样进度（{done}/{total}）：{error}",
                path.display()
            ))
        })
}

fn read_samples(
    job: &VideoJob,
    mut stdout: impl Read,
    progress: &Channel<SampleProgress>,
    total: usize,
    path: &Path,
) -> Result<Vec<FrameStats>, VideoError> {
    let mut samples = Vec::new();
    let mut pixels = [0; SAMPLE_BYTES];
    let mut reported = Instant::now();
    while read_rgb_frame(&mut stdout, &mut pixels)
        .map_err(|error| io_error("读取 64 × 36 RGB24 采样帧", path, error))?
    {
        drop(active_job(job)?);
        samples.push(FrameStats {
            time: 0.0,
            clarity: sample_clarity(&pixels),
            hash: format!("{:016x}", sample_hash(&pixels)),
            scene_colors: downsample_frame(&pixels, 12, 8),
        });
        if reported.elapsed() >= Duration::from_millis(150) {
            sample_progress(progress, samples.len(), total.max(samples.len()), path)?;
            reported = Instant::now();
        }
    }
    Ok(samples)
}

fn sample_source(
    source: &CropSource,
    job: &VideoJob,
    interval: f64,
    progress: Channel<SampleProgress>,
) -> Result<Vec<FrameStats>, VideoError> {
    let path = &source.path;
    let metadata = &source.metadata;
    let total = (metadata.duration / interval).ceil();
    if !interval.is_finite()
        || interval <= 0.0
        || total >= usize::MAX as f64
        || total > 9_007_199_254_740_991.0
    {
        return Err(VideoError::Invalid(format!(
            "「{}」的采样间隔 {interval} 秒或预计帧数 {total} 无效",
            path.display()
        )));
    }
    sample_progress(&progress, 0, total as usize, path)?;
    let start = metadata.start_time;
    // Keep the first decoded frame in each sampling interval and retain its original PTS.
    let filter = format!(
        "select='isnan(prev_selected_t)+gt(floor((t-({start}))/{interval}+1e-8),floor((prev_selected_t-({start}))/{interval}+1e-8))',scale=64:36:flags=bilinear,format=rgb24,showinfo=checksum=0"
    );
    let mut cmd = command(&source.ffmpeg_path);
    cmd.args(["-nostdin", "-v", "info", "-nostats", "-copyts"]);
    input_args(&mut cmd, path);
    cmd.args([
        "-map",
        &format!("0:v:{}", metadata.video_stream),
        "-an",
        "-sn",
        "-dn",
        "-vf",
        &filter,
        "-fps_mode",
        "passthrough",
        "-c:v",
        "rawvideo",
        "-threads:v",
        "1",
        "-f",
        "rawvideo",
        "pipe:1",
    ]);
    let mut timestamps = Vec::new();
    let mut time_base = None;
    let mut samples = run_job_process(
        job,
        cmd,
        path,
        "顺序采样",
        |stdout| read_samples(job, BufReader::new(stdout), &progress, total as usize, path),
        |line| {
            if line.starts_with("[Parsed_showinfo_") {
                if let Some(base) = showinfo_time_base(line) {
                    time_base = Some(base);
                } else if let (Some(ticks), Some(base)) = (showinfo_ticks(line), time_base) {
                    timestamps.push(ticks as f64 * base);
                }
            }
        },
    )?;
    if samples.is_empty() || samples.len() != timestamps.len() {
        return Err(VideoError::Invalid(format!(
            "「{}」的顺序采样返回 {} 个 RGB24 帧和 {} 个 PTS，无法配对",
            path.display(),
            samples.len(),
            timestamps.len()
        )));
    }
    for (sample, pts) in samples.iter_mut().zip(timestamps) {
        sample.time = (pts - start) + source.playback_start;
    }
    let mut state = active_job(job)?;
    sample_progress(&progress, samples.len(), samples.len(), path)?;
    state.completed = true;
    Ok(samples)
}

#[tauri::command]
pub(crate) async fn sample_video_frames(
    app: AppHandle,
    id: String,
    interval: f64,
    job_id: String,
    progress: Channel<SampleProgress>,
) -> Result<Vec<FrameStats>, String> {
    run_video_job(app, Some(job_id), move |app, job| {
        let source = crop_source_by_id(app, &id)?;
        sample_source(&source, job, interval, progress)
    })
    .await
}

fn crop_input(source: &CropSource, seek_pts: f64) -> Command {
    let mut cmd = command(&source.ffmpeg_path);
    cmd.args(["-nostdin", "-v", "info", "-copyts"]);
    if can_seek_crop(&source.metadata.container) {
        cmd.args([
            "-seek_timestamp",
            "1",
            "-noaccurate_seek",
            "-ss",
            &format!("{seek_pts:.6}"),
        ]);
    }
    input_args(&mut cmd, &source.path);
    cmd
}

fn crop_output_error(path: &Path, time: f64, timing: &CropTiming, detail: &str) -> VideoError {
    let CropTiming {
        target_pts,
        seek_pts,
    } = timing;
    VideoError::Invalid(format!(
        "FFmpeg 对「{}」裁剪失败（播放时间 {time:.6} 秒，目标 PTS {target_pts:.6} 秒，定位 PTS {seek_pts:.6} 秒）：{detail}",
        path.display()
    ))
}

const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";

fn crop_source(
    source: &CropSource,
    time: f64,
    crop: Crop,
    display_size: Option<CropSize>,
) -> Result<SourceFrameCropResult, VideoError> {
    let metadata = &source.metadata;
    let path = &source.path;
    let timing = crop_timing(time, metadata, source.strategy, source.playback_start, path)?;
    let crop = map_crop(crop, display_size, metadata)?;
    let filter = crop_filter(crop, timing.seek_pts);
    let mut cmd = crop_input(source, timing.seek_pts);
    cmd.args([
        "-map",
        &format!("0:{}", metadata.stream),
        "-frames:v",
        "1",
        "-vf",
        &filter,
        "-fps_mode",
        "passthrough",
        "-f",
        "image2pipe",
        "-c:v",
        "png",
        "pipe:1",
    ]);
    let output = checked_output(cmd, path, "源帧裁剪")?;
    if !output.stdout.starts_with(PNG_SIGNATURE) {
        return Err(crop_output_error(path, time, &timing, "未返回 PNG"));
    }
    let pts = decoded_pts(&String::from_utf8_lossy(&output.stderr))
        .ok_or_else(|| crop_output_error(path, time, &timing, "未返回首个解码帧的 PTS"))?;
    Ok(SourceFrameCropResult {
        png: output.stdout,
        provenance: CropResult {
            pts,
            target_pts: timing.target_pts,
            crop,
        },
    })
}

fn crop_source_batch(
    source: &CropSource,
    time: f64,
    rects: &[Crop],
    display_size: Option<CropSize>,
) -> Result<Vec<SourceFrameCropResult>, VideoError> {
    if let [crop] = rects {
        return Ok(vec![crop_source(source, time, *crop, display_size)?]);
    }
    let metadata = &source.metadata;
    let path = &source.path;
    let timing = crop_timing(time, metadata, source.strategy, source.playback_start, path)?;
    let crops = rects
        .iter()
        .map(|crop| map_crop(*crop, display_size, metadata))
        .collect::<Result<Vec<_>, _>>()?;
    let cache = source.cache.as_deref().ok_or_else(|| VideoError::Invalid("缺少批量裁剪缓存目录".into()))?;
    let directory = tempfile::Builder::new()
        .prefix("framesift-crop-")
        .tempdir_in(cache)
        .map_err(|error| io_error("创建批量裁剪缓存目录", cache, error))?;
    let outputs: Vec<_> = (0..crops.len())
        .map(|index| directory.path().join(format!("{index}.png")))
        .collect();
    let mut cmd = crop_input(source, timing.seek_pts);
    cmd.args([
        "-filter_complex",
        &batch_crop_filter(&crops, metadata.stream, timing.seek_pts),
    ]);
    for (index, output) in outputs.iter().enumerate() {
        cmd.args([
            "-map",
            &format!("[o{index}]"),
            "-frames:v",
            "1",
            "-fps_mode",
            "passthrough",
            "-c:v",
            "png",
            "-f",
            "image2",
            "-update",
            "1",
        ])
        .arg(output);
    }
    let output = checked_output(cmd, path, "批量源帧裁剪")?;
    let pts = decoded_pts(&String::from_utf8_lossy(&output.stderr))
        .ok_or_else(|| crop_output_error(path, time, &timing, "未返回首个解码帧的 PTS"))?;
    crops
        .into_iter()
        .zip(outputs)
        .enumerate()
        .map(|(index, (crop, output))| {
            let png =
                fs::read(&output).map_err(|error| io_error("读取批量裁剪 PNG", &output, error))?;
            if !png.starts_with(PNG_SIGNATURE) {
                return Err(crop_output_error(
                    path,
                    time,
                    &timing,
                    &format!("第 {} 个裁剪框未返回 PNG", index + 1),
                ));
            }
            Ok(SourceFrameCropResult {
                png,
                provenance: CropResult {
                    pts,
                    target_pts: timing.target_pts,
                    crop,
                },
            })
        })
        .collect()
}

#[tauri::command]
pub(crate) async fn crop_source_frame(
    app: AppHandle,
    id: String,
    time: f64,
    crop: Crop,
    display_size: Option<CropSize>,
) -> Result<tauri::ipc::Response, String> {
    blocking(move || {
        let source = crop_source_by_id(&app, &id)?;
        crop_source(&source, time, crop, display_size)
            .map(|result| tauri::ipc::Response::new(result.png))
    })
    .await
}

#[tauri::command]
pub(crate) async fn crop_source_frame_with_provenance(
    app: AppHandle,
    id: String,
    time: f64,
    crop: Crop,
    display_size: Option<CropSize>,
) -> Result<tauri::ipc::Response, String> {
    blocking(move || {
        let source = crop_source_by_id(&app, &id)?;
        let SourceFrameCropResult { png, provenance } =
            crop_source(&source, time, crop, display_size)?;
        let header = serde_json::to_vec(&provenance)
            .map_err(|error| VideoError::Invalid(format!("无法编码源帧裁剪信息：{error}")))?;
        let length = u32::try_from(header.len())
            .map_err(|error| VideoError::Invalid(format!("源帧裁剪信息超出长度限制：{error}")))?;
        let mut response = Vec::with_capacity(4 + header.len() + png.len());
        response.extend(length.to_le_bytes());
        response.extend(header);
        response.extend(png);
        Ok(tauri::ipc::Response::new(response))
    })
    .await
}

#[tauri::command]
pub(crate) async fn crop_source_frames_batch(
    app: AppHandle,
    source_path: PathBuf,
    time: f64,
    rects: Vec<Crop>,
    id: Option<String>,
    display_size: Option<CropSize>,
) -> Result<Vec<SourceFrameCropResult>, String> {
    if rects.is_empty() {
        return Ok(Vec::new());
    }
    blocking(move || {
        let source = crop_source_by_path(&app, &source_path, id.as_deref())?;
        crop_source_batch(&source, time, &rects, display_size)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    const PROBE: &[u8] = br#"{"format":{"format_name":"mov,mp4,m4a,3gp,3g2,mj2","duration":"3.20","start_time":"0.25"},
        "streams":[{"index":0,"codec_type":"audio","codec_name":"aac"},{"index":1,"codec_type":"video","disposition":{"attached_pic":1}},
        {"index":2,"codec_type":"video","codec_name":"h264","pix_fmt":"yuv420p","width":640,"height":360,
          "avg_frame_rate":"30000/1001","r_frame_rate":"30/1","start_time":"0.50","color_space":"bt709","ignored":true}]}"#;

    const ROTATED_PROBE: &[u8] = br#"{"format":{"format_name":"mov,mp4","duration":"5.2","start_time":"1.25"},
        "streams":[{"index":0,"codec_type":"video","codec_name":"hevc","pix_fmt":"yuv420p10le","width":641,"height":359,
          "avg_frame_rate":"24000/1001","r_frame_rate":"24000/1001","start_time":"2.25","duration":"3.5",
          "color_space":"bt2020nc","tags":{"rotate":"180"},"side_data_list":[{}, {"rotation":-90}]}]}"#;

    #[test]
    fn maps_anamorphic_display_edges_to_source_pixels() {
        let probe = br#"{"format":{"format_name":"mov,mp4","duration":"2"},
            "streams":[{"index":0,"codec_type":"video","codec_name":"h264","pix_fmt":"yuv420p",
              "width":720,"height":576,"sample_aspect_ratio":"64:45","avg_frame_rate":"25/1"}]}"#;
        let metadata = parse_probe(probe, Path::new("anamorphic.mp4")).unwrap();
        let display = CropSize {
            width: 1024,
            height: 576,
        };
        assert_eq!(metadata.display_size, Some(display));
        let right_half = Crop {
            x: 512,
            y: 0,
            width: 512,
            height: 576,
        };
        assert_eq!(
            map_crop(right_half, Some(display), &metadata).unwrap(),
            Crop {
                x: 360,
                y: 0,
                width: 360,
                height: 576
            }
        );
        let right_edge = Crop {
            x: 900,
            y: 12,
            width: 200,
            height: 20,
        };
        assert_eq!(
            map_crop(right_edge, Some(display), &metadata).unwrap(),
            Crop {
                x: 632,
                y: 12,
                width: 88,
                height: 20
            }
        );
        assert_eq!(map_crop(right_half, None, &metadata).unwrap().x, 512);
    }

    #[test]
    fn computes_sample_clarity_hash_and_scene_colors() {
        let mut frame = [0; SAMPLE_BYTES];
        for (i, pixel) in frame.chunks_exact_mut(3).enumerate() {
            let x = (i % SAMPLE_WIDTH) as u8;
            pixel.fill(200 - 2 * x);
        }
        assert_eq!(sample_clarity(&frame), 0.0);
        assert_eq!(sample_hash(&frame), u64::MAX);
        let colors = downsample_frame(&frame, 12, 8);
        assert_eq!(colors.len(), 12 * 8 * 4);
        for row in colors.chunks_exact(12 * 4) {
            assert_eq!(&row[..4], &[196, 196, 196, 255]);
            assert_eq!(&row[44..], &[78, 78, 78, 255]);
        }
        for (i, pixel) in frame.chunks_exact_mut(3).enumerate() {
            pixel.fill(if i % 2 == 0 { 0 } else { 255 });
        }
        assert_eq!(sample_clarity(&frame), 260_100.0);
        for pixel in frame.chunks_exact_mut(3) {
            pixel.copy_from_slice(&[13, 51, 203]);
        }
        assert_eq!(sample_hash(&frame), 0);
        assert!(downsample_frame(&frame, 12, 8)
            .chunks_exact(4)
            .all(|pixel| pixel == [13, 51, 203, 255]));
    }

    #[test]
    fn distinguishes_complete_frames_clean_eof_and_truncated_frames() {
        let mut frame = [0; SAMPLE_BYTES];
        let input = [83; SAMPLE_BYTES];
        let mut reader = io::Cursor::new(input);
        assert!(read_rgb_frame(&mut reader, &mut frame).unwrap());
        assert_eq!(frame, input);
        assert!(!read_rgb_frame(&mut reader, &mut frame).unwrap());
        let mut truncated = io::Cursor::new(&input[..SAMPLE_BYTES - 1]);
        assert_eq!(
            read_rgb_frame(&mut truncated, &mut frame)
                .unwrap_err()
                .kind(),
            io::ErrorKind::UnexpectedEof
        );
    }

    #[test]
    fn parses_ffmpeg_progress_in_microseconds() {
        assert_eq!(progress_time_us("out_time_us=1456000\r\n"), Some(1_456_000));
        assert_eq!(progress_time_us("out_time_us=-2000"), Some(-2000));
        assert_eq!(progress_time_us("out_time_us=N/A"), None);
        assert_eq!(progress_time_us("out_time_ms=1456000"), None);
        assert_eq!(progress_time_us("progress=end"), None);
    }

    #[test]
    fn parses_motion_stream_and_fractional_rate() {
        let metadata = parse_probe(PROBE, Path::new("test.mp4")).unwrap();
        assert_eq!(
            (metadata.width, metadata.height, metadata.stream),
            (640, 360, 2)
        );
        assert!(metadata.has_audio);
        assert_eq!(metadata.video_stream, 1);
        assert_eq!(
            (metadata.fps, metadata.duration, metadata.start_time),
            (30000.0 / 1001.0, 3.2, 0.5)
        );
        assert_eq!(
            (
                metadata.codec.as_str(),
                metadata.pix_fmt.as_str(),
                metadata.color_space.as_deref(),
                metadata.rotation
            ),
            ("h264", "yuv420p", Some("bt709"), 0)
        );
        assert!(parse_probe(b"{}", Path::new("broken.mkv")).is_err());
    }

    #[test]
    fn parses_rotated_ten_bit_cfr_and_exports_stream_metadata() {
        let metadata = parse_probe(ROTATED_PROBE, Path::new("rotated.mov")).unwrap();
        assert_eq!(
            (metadata.width, metadata.height, metadata.rotation),
            (359, 641, -90)
        );
        assert_eq!(
            (metadata.start_time, metadata.duration, metadata.fps),
            (2.25, 3.5, 24000.0 / 1001.0)
        );
        let json = serde_json::to_value(&metadata).unwrap();
        assert_eq!(json["startTime"], 2.25);
        assert_eq!(json["rotation"], -90);
        assert_eq!(json["pixFmt"], "yuv420p10le");
        assert_eq!(json["colorSpace"], "bt2020nc");
        assert!(json.get("stream").is_none());
    }

    #[test]
    fn uses_nominal_rate_and_container_start_if_stream_values_are_unavailable() {
        let probe = br#"{"format":{"format_name":"matroska","duration":"2.0","start_time":"-0.125"},
            "streams":[{"index":0,"codec_type":"video","codec_name":"h264","pix_fmt":"yuv420p","width":640,"height":360,
            "avg_frame_rate":"0/0","r_frame_rate":"25/1","start_time":"N/A","color_space":"unknown","tags":{"rotate":"180"}}]}"#;
        let metadata = parse_probe(probe, Path::new("legacy.mkv")).unwrap();
        assert_eq!(
            (metadata.width, metadata.height, metadata.rotation),
            (640, 360, 180)
        );
        assert_eq!(
            (metadata.start_time, metadata.fps, metadata.color_space),
            (-0.125, 25.0, None)
        );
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
    fn keeps_odd_crop_coordinates_and_clamps_to_rotated_source_bounds() {
        let metadata = parse_probe(ROTATED_PROBE, Path::new("rotated.mov")).unwrap();
        let odd = Crop {
            x: 3,
            y: 5,
            width: 71,
            height: 89,
        };
        assert_eq!(
            clamp_crop(odd, metadata.width, metadata.height).unwrap(),
            odd
        );
        assert!(crop_filter(odd, 2.25).ends_with(",crop=71:89:3:5:exact=1"));
        let clipped = clamp_crop(
            Crop {
                x: 356,
                y: 636,
                width: u32::MAX,
                height: u32::MAX,
            },
            metadata.width,
            metadata.height,
        )
        .unwrap();
        assert_eq!(
            clipped,
            Crop {
                x: 356,
                y: 636,
                width: 3,
                height: 5
            }
        );
        let corner = clamp_crop(
            Crop {
                x: u32::MAX,
                y: u32::MAX,
                ..odd
            },
            metadata.width,
            metadata.height,
        )
        .unwrap();
        assert_eq!(
            corner,
            Crop {
                x: 358,
                y: 640,
                width: 1,
                height: 1
            }
        );
        assert!(clamp_crop(Crop { width: 0, ..odd }, 640, 360).is_err());
        assert!(clamp_crop(odd, 640, 0).is_err());
    }

    #[test]
    fn builds_two_crop_outputs_with_odd_coordinates() {
        let crops = [
            Crop {
                x: 3,
                y: 5,
                width: 71,
                height: 89,
            },
            Crop {
                x: 17,
                y: 21,
                width: 101,
                height: 63,
            },
        ];
        assert_eq!(
            batch_crop_filter(&crops, 2, 2.25),
            "[0:2]trim=start=2.250000,showinfo=checksum=0,format=pix_fmts=rgb24|rgba|rgb48be|rgba64be,split=2[s0][s1];\
             [s0]crop=71:89:3:5:exact=1[o0];[s1]crop=101:63:17:21:exact=1[o1]"
        );
    }

    #[test]
    fn builds_three_crop_outputs_using_rotated_source_bounds() {
        let metadata = parse_probe(ROTATED_PROBE, Path::new("rotated.mov")).unwrap();
        let crops = [
            Crop {
                x: 5,
                y: 7,
                width: 31,
                height: 49,
            },
            Crop {
                x: 356,
                y: 636,
                width: 9,
                height: 11,
            },
            Crop {
                x: 640,
                y: 400,
                width: 7,
                height: 15,
            },
        ]
        .map(|crop| clamp_crop(crop, metadata.width, metadata.height).unwrap());
        assert_eq!(
            batch_crop_filter(&crops, metadata.stream, 2.249980),
            "[0:0]trim=start=2.249980,showinfo=checksum=0,format=pix_fmts=rgb24|rgba|rgb48be|rgba64be,split=3[s0][s1][s2];\
             [s0]crop=31:49:5:7:exact=1[o0];[s1]crop=3:5:356:636:exact=1[o1];[s2]crop=1:15:358:400:exact=1[o2]"
        );
    }

    #[test]
    fn maps_each_playback_timeline_to_absolute_source_pts() {
        let path = Path::new("test.mp4");
        let metadata = parse_probe(PROBE, path).unwrap();
        for (strategy, playback_start, time, seek) in [
            (Strategy::Direct, 0.5, 1.75, "1.749999"),
            (Strategy::Remux, 0.25, 1.5, "1.749980"),
            (Strategy::Transcode, 0.0, 1.25, "1.749980"),
        ] {
            let timing = crop_timing(time, &metadata, strategy, playback_start, path).unwrap();
            assert_eq!(timing.target_pts, 1.75);
            assert_eq!(format!("{:.6}", timing.seek_pts), seek);
        }
        let first = crop_timing(0.0, &metadata, Strategy::Direct, 0.5, path).unwrap();
        assert_eq!(first.target_pts, 0.5);
        assert!(crop_timing(f64::NAN, &metadata, Strategy::Direct, 0.5, path).is_err());
        assert!(crop_timing(4.0, &metadata, Strategy::Direct, 0.5, path).is_err());
        let negative = Metadata {
            start_time: -0.125,
            ..metadata
        };
        let first = crop_timing(0.0, &negative, Strategy::Transcode, 0.0, path).unwrap();
        assert_eq!(first.target_pts, -0.125);
        assert_eq!(format!("{:.6}", first.seek_pts), "-0.125020");
    }

    #[test]
    fn reads_first_decoded_pts_from_integer_ticks() {
        let stderr = "[Parsed_showinfo_1 @ 0x1] config in time_base: 1/90000, frame_rate: 0/0\n\
            [Parsed_showinfo_1 @ 0x1] n: 0 pts: 111111111 pts_time:1234.57\n\
            [Parsed_showinfo_1 @ 0x1] n: 1 pts: 111115000 pts_time:1234.61";
        assert!((decoded_pts(stderr).unwrap() - 111111111.0 / 90000.0).abs() < 1e-12);
        assert_eq!(
            decoded_pts("[Parsed_showinfo_1 @ 0x1] n: 0 pts: NOPTS"),
            None
        );
    }

    #[test]
    fn decodes_mpeg_streams_from_the_start_to_preserve_gop_dependencies() {
        assert!(!can_seek_crop("mpeg"));
        assert!(!can_seek_crop("mpegts"));
        assert!(can_seek_crop("mov,mp4"));
        assert!(can_seek_crop("matroska,webm"));
    }
}
