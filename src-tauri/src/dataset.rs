use crate::{
    library, plan, review_actions,
    review_inputs::{image, read_image, regular},
    review_state::digest,
    workspace,
};
use rmcp::schemars;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, LazyLock, Mutex,
    },
};
use tempfile::NamedTempFile;

#[derive(Deserialize, schemars::JsonSchema, Clone)]
#[schemars(crate = "rmcp::schemars")]
#[serde(deny_unknown_fields)]
pub struct Query {
    pub directory: PathBuf,
    pub key: String,
    pub id: String,
}

#[derive(Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(deny_unknown_fields)]
pub struct Update {
    pub file: Query,
    pub text: String,
}

fn caption(path: &Path) -> Result<Option<String>, String> {
    let txt = path.with_extension("txt");
    if !txt.try_exists().map_err(|e| e.to_string())? {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    regular(&txt)?
        .take(1048577)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() > 1048576 {
        return Err("TXT 超过 1 MiB".into());
    }
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|_| "TXT 不是 UTF-8".into())
}

#[tauri::command]
pub fn caption_read(file: Query) -> Result<Value, String> {
    let path = library::resolve(&file.directory, &file.key)?;
    plan::verify(&path, &file.id)?;
    Ok(json!({"text":caption(&path)?,"entry":plan::entry(file.directory,file.key)?}))
}

pub fn exclusive_caption(path: &Path) -> Result<(), String> {
    for ext in ["png", "jpg", "jpeg", "webp", "gif", "avif", "bmp"] {
        if path
            .extension()
            .is_some_and(|v| v.eq_ignore_ascii_case(ext))
        {
            continue;
        }
        if path
            .with_extension(ext)
            .try_exists()
            .map_err(|e| e.to_string())?
        {
            return Err(format!("多张图片共用同一 TXT：{}", path.display()));
        }
    }
    Ok(())
}

#[tauri::command]
pub fn caption_update(input: Update) -> Result<Value, String> {
    if input.text.len() > 1048576 || input.text.contains('\0') {
        return Err("请输入不超过 1 MiB 的 UTF-8 文本".into());
    }
    let file = input.file;
    let path = library::resolve(&file.directory, &file.key)?;
    crate::gallery_files::check_removable(&path)?;
    crate::organize::check_path(&path)?;
    exclusive_caption(&path)?;
    plan::verify(&path, &file.id)?;
    let old = caption(&path)?;
    let txt = path.with_extension("txt");
    let mut temp =
        NamedTempFile::new_in(path.parent().ok_or("无效目录")?).map_err(|e| e.to_string())?;
    temp.write_all(input.text.as_bytes())
        .and_then(|_| temp.as_file().sync_all())
        .map_err(|e| e.to_string())?;
    plan::verify(&path, &file.id)?;
    if old.is_some() {
        temp.persist(&txt)
    } else {
        temp.persist_noclobber(&txt)
    }
    .map_err(|e| e.to_string())?;
    Ok(json!({"entry":plan::entry(file.directory,file.key)?,"previous":old}))
}

#[derive(Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(deny_unknown_fields)]
pub struct Audit {
    directory: PathBuf,
    trigger: Option<String>,
    min_side: Option<u32>,
}

#[derive(Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(deny_unknown_fields)]
pub struct JobId {
    pub task: String,
}

#[derive(Serialize, Default)]
struct Report {
    total: usize,
    done: usize,
    counts: BTreeMap<String, usize>,
    rows: Vec<Value>,
    state: String,
    error: Option<String>,
}

impl Report {
    fn note(&mut self, kind: &str, key: &str, detail: &str) {
        *self.counts.entry(kind.into()).or_default() += 1;
        self.rows
            .push(json!({"kind":kind,"key":key,"detail":detail}));
    }
}
struct Job {
    report: Mutex<Report>,
    cancel: AtomicBool,
}
static JOBS: LazyLock<Mutex<BTreeMap<String, Arc<Job>>>> = LazyLock::new(Default::default);

fn get(id: &str) -> Result<Arc<Job>, String> {
    JOBS.lock()
        .map_err(|e| e.to_string())?
        .get(id)
        .cloned()
        .ok_or("任务不存在或已过期".into())
}

fn decode(bytes: &[u8], key: &str) -> Result<image::DynamicImage, String> {
    if key.to_lowercase().ends_with(".avif") {
        review_actions::decode(&crate::ffmpeg::decode_avif(bytes)?)
    } else {
        review_actions::decode(bytes)
    }
}

fn hash_image(img: &image::DynamicImage) -> u64 {
    let small = img
        .resize_exact(9, 8, image::imageops::FilterType::Triangle)
        .to_luma8();
    let mut hash = 0;
    for y in 0..8 {
        for x in 0..8 {
            hash = hash << 1 | u64::from(small[(x, y)][0] > small[(x + 1, y)][0]);
        }
    }
    hash
}

fn scan(input: Audit, job: &Job) -> Result<(), String> {
    let base = workspace::root(&input.directory)?;
    let mut files = library::scan(&input.directory)?;
    files.sort();
    let mut stems = HashMap::new();
    for key in files.iter().filter(|k| image(k)) {
        *stems
            .entry(key.rsplit_once('.').ok_or("无扩展名")?.0.to_lowercase())
            .or_insert(0usize) += 1;
    }
    job.report.lock().map_err(|e| e.to_string())?.total = files.len();
    let mut exact = HashMap::<String, String>::new();
    let mut buckets = HashMap::<(usize, u16), Vec<(u64, String)>>::new();
    for key in files {
        if job.cancel.load(Ordering::Relaxed) {
            break;
        }
        let stem = key.rsplit_once('.').ok_or("无扩展名")?.0.to_lowercase();
        let count = stems.get(&stem).copied().unwrap_or(0);
        let mut rows = Vec::<(&str, String)>::new();
        if !image(&key) {
            if count == 0 {
                rows.push(("孤立 TXT", String::new()))
            }
            if count > 1 {
                rows.push(("共用 TXT", format!("{count} 张图片")))
            }
        } else {
            let path = base.join(key.replace('/', std::path::MAIN_SEPARATOR_STR));
            match caption(&path) {
                Ok(None) => rows.push(("缺少 TXT", String::new())),
                Err(e) => rows.push(("标注异常", e)),
                Ok(Some(text)) => {
                    let len = text.trim().chars().count();
                    if len == 0 {
                        rows.push(("空标注", String::new()))
                    }
                    if len > 1000 || (1..5).contains(&len) {
                        rows.push(("标注长度", format!("{len} 字符")))
                    }
                    if let Some(word) = input.trigger.as_ref().filter(|w| !w.is_empty()) {
                        if !text.to_lowercase().contains(&word.to_lowercase()) {
                            rows.push(("缺触发词", word.clone()))
                        }
                    }
                }
            }
            let result = regular(&path)
                .and_then(|reader| read_image(reader, &key))
                .and_then(|bytes| {
                    let sum = digest(&bytes);
                    if let Some(earlier) = exact.get(&sum) {
                        rows.push(("完全重复", earlier.clone()));
                        return Ok(());
                    }
                    let img = decode(&bytes, &key)?;
                    exact.insert(sum, key.clone());
                    let (w, h) = (img.width(), img.height());
                    let dimensions = format!("{w} × {h}");
                    if w.min(h) < input.min_side.unwrap_or(512) {
                        rows.push(("分辨率低", dimensions.clone()))
                    }
                    if w.max(h) > w.min(h).saturating_mul(3) {
                        rows.push(("比例异常", dimensions))
                    }
                    if img.color().has_alpha() {
                        rows.push(("透明通道", String::new()))
                    }
                    if let Ok(fmt) = image::guess_format(&bytes) {
                        if image::ImageFormat::from_path(&key).ok() != Some(fmt) {
                            rows.push(("格式不符", format!("{fmt:?}")))
                        }
                    }
                    let hash = hash_image(&img);
                    // Five disjoint bands cover any Hamming distance up to four.
                    let bands = (0..5)
                        .map(|i| (i, ((hash >> (i * 13)) & 8191) as u16))
                        .collect::<Vec<_>>();
                    if let Some((_, other)) = bands
                        .iter()
                        .filter_map(|b| buckets.get(b))
                        .flatten()
                        .find(|(h, _)| (h ^ hash).count_ones() <= 4)
                    {
                        rows.push(("疑似重复", other.clone()));
                    }
                    for band in bands {
                        buckets.entry(band).or_default().push((hash, key.clone()));
                    }
                    Ok::<(), String>(())
                });
            if let Err(error) = result {
                rows.push(("解码失败", error))
            }
        }
        let mut report = job.report.lock().map_err(|e| e.to_string())?;
        for (kind, detail) in rows {
            report.note(kind, &key, &detail)
        }
        report.done += 1;
    }
    Ok(())
}

#[tauri::command]
pub fn dataset_audit(input: Audit) -> Result<String, String> {
    workspace::root(&input.directory)?;
    let id = uuid::Uuid::new_v4().to_string();
    let job = Arc::new(Job {
        report: Mutex::new(Report {
            state: "running".into(),
            ..Default::default()
        }),
        cancel: AtomicBool::new(false),
    });
    let mut jobs = JOBS.lock().map_err(|e| e.to_string())?;
    if jobs.len() >= 8 {
        let finished = jobs
            .iter()
            .find(|(_, job)| job.report.lock().is_ok_and(|r| r.state != "running"))
            .map(|(id, _)| id.clone())
            .ok_or("已有 8 项任务正在运行")?;
        jobs.remove(&finished);
    }
    jobs.insert(id.clone(), job.clone());
    std::thread::spawn(move || {
        let result = scan(input, &job);
        if let Ok(mut report) = job.report.lock() {
            report.error = result.err();
            report.state = if report.error.is_some() {
                "failed"
            } else if job.cancel.load(Ordering::Relaxed) {
                "cancelled"
            } else {
                "done"
            }
            .into();
        }
    });
    Ok(id)
}

#[tauri::command]
pub fn task_status(task: String) -> Result<Value, String> {
    let job = get(&task)?;
    let progress = job.report.lock().map_err(|e| e.to_string())?;
    Ok(
        json!({"state":progress.state,"error":progress.error,"counts":progress.counts,"total":progress.total,"done":progress.done}),
    )
}
#[derive(Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(deny_unknown_fields)]
pub struct Page {
    pub task: String,
    pub offset: Option<usize>,
    pub kind: Option<String>,
}

#[tauri::command]
pub fn audit_page(input: Page) -> Result<Value, String> {
    let job = get(&input.task)?;
    let report = job.report.lock().map_err(|e| e.to_string())?;
    let rows = report
        .rows
        .iter()
        .filter(|row| {
            input
                .kind
                .as_ref()
                .is_none_or(|s| s.is_empty() || row["kind"] == *s)
        })
        .collect::<Vec<_>>();
    let offset = input.offset.unwrap_or(0).min(rows.len());
    Ok(json!({"total":rows.len(),"rows":&rows[offset..(offset+100).min(rows.len())]}))
}
#[tauri::command]
pub fn cancel_task(task: String) -> Result<(), String> {
    let job = get(&task)?;
    job.cancel.store(true, Ordering::Relaxed);
    Ok(())
}

#[tauri::command]
pub async fn thumbnail(
    path: Query,
    cache: tauri::State<'_, ThumbCache>,
) -> Result<tauri::ipc::Response, String> {
    let dir = cache.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let file = library::resolve(&path.directory, &path.key)?;
        plan::verify(&file, &path.id)?;
        let key = plan::entry(path.directory, path.key.clone())?.version;
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let target = dir.join(format!("{key}.png"));
        if target.try_exists().map_err(|e| e.to_string())? {
            return Ok(tauri::ipc::Response::new(read_image(
                regular(&target)?,
                &key,
            )?));
        }
        let img = decode(&read_image(regular(&file)?, &path.key)?, &path.key)?;
        let bytes = review_actions::thumbnail(&img, 480)?;
        let mut tmp = NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
        tmp.write_all(&bytes).map_err(|e| e.to_string())?;
        tmp.persist(target).map_err(|e| e.to_string())?;
        Ok(tauri::ipc::Response::new(bytes))
    })
    .await
    .map_err(|e| e.to_string())?
}
pub struct ThumbCache(pub PathBuf);

pub fn metadata(file: Query) -> Result<Value, String> {
    let path = library::resolve(&file.directory, &file.key)?;
    plan::verify(&path, &file.id)?;
    let bytes = read_image(regular(&path)?, &file.key)?;
    let img = decode(&bytes, &file.key)?;
    Ok(
        json!({"width":img.width(),"height":img.height(),"bytes":bytes.len(),"alpha":img.color().has_alpha(),"caption_chars":caption(&path)?.map(|s|s.chars().count()),"entry":plan::entry(file.directory,file.key)?}),
    )
}

#[tauri::command]
pub fn dataset_entry(directory: PathBuf, key: String) -> Result<plan::Entry, String> {
    plan::entry(directory, key)
}

#[tauri::command]
pub fn dataset_reveal(directory: PathBuf, key: String) -> Result<(), String> {
    if !key.to_ascii_lowercase().ends_with(".txt") {
        return library::library_reveal(directory, key);
    }
    if !library::scan(&directory)?.contains(&key) {
        return Err("标注已移动，请重新检查".into());
    }
    let path = directory.join(key.replace('/', std::path::MAIN_SEPARATOR_STR));
    regular(&path)?;
    library::reveal(&path)
}
