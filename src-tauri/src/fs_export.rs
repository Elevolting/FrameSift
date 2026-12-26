use serde::{Deserialize, Serialize};
use std::{
    borrow::Cow,
    collections::{BTreeMap, HashMap, HashSet},
    fs::{self, File},
    io::{self, BufRead, BufReader, BufWriter, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::ipc::{InvokeBody, Request};
use tauri_plugin_dialog::DialogExt;
use tempfile::NamedTempFile;
use thiserror::Error;

static EXPORT_LOCK: Mutex<()> = Mutex::new(());
const PNG_MAGIC: &[u8] = b"\x89PNG\r\n\x1a\n";
const MANIFEST_NAME: &str = "metadata.jsonl";
const DATASET_CONFIG_NAME: &str = "dataset_config.toml";
const MAX_CONCEPT_REPEATS: usize = 10;

#[derive(Debug, Error)]
enum ExportError {
    #[error("{action}「{path}」失败：{source}")]
    Io {
        action: &'static str,
        path: PathBuf,
        source: io::Error,
    },
    #[error("导出元数据不是有效 JSON：{0}")]
    Json(#[from] serde_json::Error),
    #[error("{0}")]
    Invalid(String),
    #[error("{reason}；删除未完成文件失败：{cleanup}")]
    Cleanup {
        reason: Box<ExportError>,
        cleanup: Box<ExportError>,
    },
}

fn io_error(action: &'static str, path: &Path, source: io::Error) -> ExportError {
    ExportError::Io {
        action,
        path: path.to_owned(),
        source,
    }
}

#[derive(Deserialize)]
struct Destination {
    directory: PathBuf,
    prefix: Option<String>,
    #[serde(flatten)]
    frame: Frame,
    batch: Option<Batch>,
}

#[derive(Deserialize)]
struct Frame {
    role: String,
    stem: String,
    caption: String,
    manifest: Option<ManifestMetadata>,
}

#[derive(Deserialize)]
struct Batch {
    first_png_size: usize,
    frames: Vec<BatchFrame>,
}

#[derive(Deserialize)]
struct BatchFrame {
    #[serde(flatten)]
    frame: Frame,
    png_size: usize,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum CropPath {
    Canvas,
    Direct,
    Remux,
    Transcode,
}

#[derive(Deserialize, Serialize)]
struct ManifestMetadata {
    role: String,
    role_id: Option<String>,
    source_name: String,
    source_path: Option<String>,
    time: f64,
    pts: Option<f64>,
    width: u32,
    height: u32,
    original_box: Option<[f64; 4]>,
    final_box: Option<[f64; 4]>,
    crop_path: Option<CropPath>,
    edited: bool,
    uncertain: bool,
    created_at: i64,
}

#[derive(Serialize)]
struct ManifestLine<'a> {
    file_name: String,
    caption_file: String,
    caption: &'a str,
    #[serde(flatten)]
    metadata: &'a ManifestMetadata,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Split {
    Train,
    Val,
}

#[derive(Deserialize)]
struct ManifestRow<'a> {
    #[serde(borrow)]
    file_name: Cow<'a, str>,
    time: Option<f64>,
    role: String,
    role_id: Option<String>,
    split: Option<Split>,
}

#[derive(Clone, Eq, Hash, PartialEq)]
enum RoleKey {
    Id(String),
    Label(String),
}

#[derive(Default)]
struct Dataset {
    occupied: HashSet<String>,
    sequences: HashMap<String, u64>,
    claimed: HashSet<String>,
    roles: HashMap<RoleKey, String>,
    training: BTreeMap<String, HashMap<RoleKey, usize>>,
    validation: HashSet<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FramePair {
    pub(crate) png_path: PathBuf,
    txt_path: PathBuf,
}

pub(crate) fn invalid_review_name(name: &str) -> bool {
    component(name, "终审标签").is_err()
}

fn component(value: &str, label: &str) -> Result<(), ExportError> {
    let base = value
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    let device = matches!(
        base.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || ["COM", "LPT"].into_iter().any(|prefix| {
        base.strip_prefix(prefix).is_some_and(|suffix| {
            ["1", "2", "3", "4", "5", "6", "7", "8", "9", "¹", "²", "³"].contains(&suffix)
        })
    });
    if value.is_empty()
        || value.ends_with(['.', ' '])
        || device
        || value
            .chars()
            .any(|ch| ch.is_control() || r#"<>:"/\|?*"#.contains(ch))
    {
        return Err(ExportError::Invalid(format!(
            "导出{label}「{value}」不是有效文件名"
        )));
    }
    Ok(())
}

fn names(directory: &Path) -> Result<HashSet<String>, ExportError> {
    fs::read_dir(directory)
        .and_then(|entries| {
            entries
                .map(|entry| entry.map(|entry| entry.file_name().to_string_lossy().to_lowercase()))
                .collect()
        })
        .map_err(|source| io_error("列出导出目录", directory, source))
}

fn pair_name(stem: &str, suffix: usize) -> String {
    if suffix == 0 {
        stem.to_owned()
    } else {
        format!("{stem} ({suffix})")
    }
}

fn allocate(stem: &str, occupied: &HashSet<String>) -> String {
    (0..)
        .map(|suffix| pair_name(stem, suffix))
        .find(|name| {
            let name = name.to_lowercase();
            !occupied.contains(&format!("{name}.png")) && !occupied.contains(&format!("{name}.txt"))
        })
        .expect("a finite directory always has an unused suffix")
}

fn create(path: &Path) -> Result<Option<File>, ExportError> {
    match File::create_new(path) {
        Ok(file) => Ok(Some(file)),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(None),
        Err(error) => Err(io_error("创建导出文件", path, error)),
    }
}

fn rollback(path: &Path, reason: ExportError) -> ExportError {
    match fs::remove_file(path) {
        Ok(()) => reason,
        Err(source) => ExportError::Cleanup {
            reason: Box::new(reason),
            cleanup: Box::new(io_error("删除未完成的导出文件", path, source)),
        },
    }
}

fn role_key(id: &Option<String>, label: &str) -> RoleKey {
    match id {
        Some(id) => RoleKey::Id(id.clone()),
        None => RoleKey::Label(label.to_owned()),
    }
}

fn sequence(name: &str) -> Option<(String, u64)> {
    let (prefix, digits) = name.rsplit_once('_')?;
    if !(4..=12).contains(&digits.len())
        || (digits.len() > 4 && digits.starts_with('0'))
        || !digits.bytes().all(|c| c.is_ascii_digit())
    {
        return None;
    }
    Some((prefix.to_lowercase(), digits.parse().ok()?))
}

fn record_row(mut dataset: Dataset, row: ManifestRow<'_>) -> Dataset {
    if let Some((prefix, n)) = Path::new(row.file_name.as_ref())
        .file_stem().and_then(|s| s.to_str()).and_then(sequence)
    {
        // Older datasets use the source timestamp in microseconds as their suffix.
        let timestamp = n >= 100_000_000 && row.time.is_some_and(|t| (t * 1_000_000.0 - n as f64).abs() <= 0.5);
        if !timestamp {
            let last = dataset.sequences.entry(prefix).or_default();
            *last = (*last).max(n);
        }
    }
    let role = role_key(&row.role_id, &row.role);
    let folder = row
        .file_name
        .rsplit_once('/')
        .map_or("", |(folder, _)| folder);
    if !folder.is_empty() {
        let root_folder = folder.split('/').next().unwrap_or(folder);
        dataset.occupied.insert(root_folder.to_lowercase());
        if folder == root_folder && dataset.claimed.insert(root_folder.to_lowercase()) {
            dataset
                .roles
                .entry(role.clone())
                .or_insert_with(|| folder.to_owned());
        }
    }
    if matches!(row.split, Some(Split::Val)) {
        dataset.validation.insert(folder.to_lowercase());
    } else {
        *dataset
            .training
            .entry(folder.to_owned())
            .or_default()
            .entry(role)
            .or_insert(0) += 1;
    }
    dataset
}

fn role_folder(dataset: &Dataset, frame: &Frame, metadata: &ManifestMetadata) -> String {
    if let Some(folder) = dataset
        .roles
        .get(&role_key(&metadata.role_id, &metadata.role))
    {
        return folder.clone();
    }
    let mut folder = frame.role.clone();
    for suffix in 2.. {
        if !dataset.occupied.contains(&folder.to_lowercase()) {
            break;
        }
        folder = format!("{}_{suffix}", frame.role);
    }
    folder
}

fn build_dataset_config(dataset: &Dataset) -> Result<String, ExportError> {
    let general = "[general]\ncaption_extension = \".txt\"\nshuffle_caption = false\n";
    let eligible: Vec<_> = dataset
        .training
        .iter()
        .filter(|(folder, _)| !dataset.validation.contains(&folder.to_lowercase()))
        .collect();
    if eligible.is_empty() {
        return Ok(format!("datasets = []\n\n{general}"));
    }
    let mut counts = HashMap::new();
    for (_, roles) in &eligible {
        for (role, count) in *roles {
            *counts.entry(role).or_insert(0) += count;
        }
    }
    let max = counts.values().copied().max().unwrap_or(0);
    let mut config = format!("{general}\n[[datasets]]\n");
    for (folder, roles) in eligible {
        let directory = if folder.is_empty() {
            ".".to_owned()
        } else {
            format!("./{folder}")
        };
        let directory = serde_json::to_string(&directory)?.replace('\u{7f}', "\\u007f");
        let repeats = roles
            .keys()
            .map(|role| {
                ((max as f64 / counts[role] as f64).round() as usize).clamp(1, MAX_CONCEPT_REPEATS)
            })
            .min()
            .expect("each training folder has at least one role");
        config.push_str(&format!(
            "\n[[datasets.subsets]]\nimage_dir = {directory}\nnum_repeats = {repeats}\n"
        ));
    }
    Ok(config)
}

fn regular_file_exists(path: &Path) -> Result<bool, ExportError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() => Ok(true),
        Ok(_) => Err(ExportError::Invalid(format!(
            "导出文件「{}」须为普通文件",
            path.display()
        ))),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(source) => Err(io_error("读取导出文件属性", path, source)),
    }
}

fn stage_manifest(root: &Path, path: &Path) -> Result<(NamedTempFile, Dataset), ExportError> {
    let names = names(root)?;
    let mut staged =
        NamedTempFile::new_in(root).map_err(|source| io_error("准备导出清单", path, source))?;
    let mut dataset = Dataset::default();
    if regular_file_exists(path)? {
        let existing = File::open(path).map_err(|source| io_error("打开导出清单", path, source))?;
        let mut reader = BufReader::new(existing);
        let mut writer = BufWriter::new(&mut staged);
        let mut line = String::new();
        let mut index = 0;
        loop {
            line.clear();
            if reader
                .read_line(&mut line)
                .map_err(|source| io_error("读取导出清单", path, source))?
                == 0
            {
                break;
            }
            index += 1;
            if !line.trim().is_empty() {
                let row: ManifestRow<'_> = serde_json::from_str(&line).map_err(|error| {
                    ExportError::Invalid(format!(
                        "{MANIFEST_NAME} 第 {index} 行包含无效的导出记录：{error}"
                    ))
                })?;
                for part in row.file_name.split('/') {
                    component(part, "清单路径").map_err(|error| {
                        ExportError::Invalid(format!("{MANIFEST_NAME} 第 {index} 行：{error}"))
                    })?;
                }
                dataset = record_row(dataset, row);
            }
            writer
                .write_all(line.as_bytes())
                .map_err(|source| io_error("准备导出清单", path, source))?;
            if !line.ends_with('\n') {
                writer
                    .write_all(b"\n")
                    .map_err(|source| io_error("准备导出清单", path, source))?;
            }
        }
        writer
            .flush()
            .map_err(|source| io_error("准备导出清单", path, source))?;
    }
    dataset
        .roles
        .retain(|_, folder| !dataset.validation.contains(&folder.to_lowercase()));
    dataset.occupied.extend(names);
    dataset
        .occupied
        .extend([MANIFEST_NAME.to_owned(), DATASET_CONFIG_NAME.to_owned()]);
    Ok((staged, dataset))
}

fn persist_file(staged: NamedTempFile, path: &Path) -> Result<(), ExportError> {
    staged
        .as_file()
        .sync_all()
        .map_err(|source| io_error("同步导出文件", path, source))?;
    staged
        .persist(path)
        .map_err(|error| io_error("替换导出文件", path, error.error))?;
    Ok(())
}

fn write_pair(
    root: &Path,
    original_root: &Path,
    role: &str,
    frame: &Frame,
    png: &[u8],
    numbering: Option<(&str, u64)>,
) -> Result<FramePair, ExportError> {
    let sub = root.join(role);
    match fs::create_dir(&sub) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(source) => return Err(io_error("创建角色目录", &sub, source)),
    }
    let directory = sub
        .canonicalize()
        .map_err(|source| io_error("打开角色目录", &sub, source))?;
    if directory.parent() != Some(root)
        || frame.manifest.is_some()
            && !directory
                .file_name()
                .is_some_and(|name| name.to_string_lossy().to_lowercase() == role.to_lowercase())
    {
        return Err(ExportError::Invalid(format!(
            "角色目录「{}」解析到了意外位置「{}」",
            sub.display(),
            directory.display(),
        )));
    }
    // Reserve both files with create_new instead of rescanning the entire directory for each pair.
    let mut numbered = numbering.map(|(prefix, first)| (first..).map(move |n| format!("{prefix}_{n:04}")));
    loop {
        let name = match &mut numbered {
            None => allocate(&frame.stem, &names(&directory)?),
            Some(next) => next.next().ok_or_else(|| ExportError::Invalid("导出序号已用尽".into()))?,
        };
        let png_name = format!("{name}.png");
        let txt_name = format!("{name}.txt");
        let png_path = directory.join(&png_name);
        let txt_path = directory.join(&txt_name);
        let Some(mut text_file) = create(&txt_path)? else {
            continue;
        };
        let mut image_file = match create(&png_path) {
            Ok(Some(file)) => file,
            Ok(None) => {
                drop(text_file);
                fs::remove_file(&txt_path)
                    .map_err(|source| io_error("释放重名导出的 TXT 占位", &txt_path, source))?;
                continue;
            }
            Err(error) => {
                drop(text_file);
                return Err(rollback(&txt_path, error));
            }
        };
        let result = text_file
            .write_all(frame.caption.as_bytes())
            .map_err(|source| io_error("写入 UTF-8 标签", &txt_path, source))
            .and_then(|()| {
                image_file
                    .write_all(png)
                    .map_err(|source| io_error("写入 PNG", &png_path, source))
            });
        drop(text_file);
        drop(image_file);
        result.map_err(|error| rollback(&png_path, rollback(&txt_path, error)))?;
        return Ok(FramePair {
            png_path: original_root.join(role).join(png_name),
            txt_path: original_root.join(role).join(txt_name),
        });
    }
}

fn batch_frames<'a>(
    destination: &'a Destination,
    png: &'a [u8],
) -> Result<Vec<(&'a Frame, &'a [u8])>, ExportError> {
    let Some(batch) = &destination.batch else {
        return Ok(vec![(&destination.frame, png)]);
    };
    let invalid = || ExportError::Invalid("批量导出的 PNG 长度与请求不符".into());
    let mut remaining = png;
    let mut frames = Vec::with_capacity(batch.frames.len() + 1);
    let sizes = std::iter::once((&destination.frame, batch.first_png_size))
        .chain(batch.frames.iter().map(|item| (&item.frame, item.png_size)));
    for (frame, size) in sizes {
        let (image, rest) = remaining.split_at_checked(size).ok_or_else(invalid)?;
        if frame.manifest.is_none() {
            return Err(ExportError::Invalid(
                "批量导出必须提供每张 PNG 的清单信息".into(),
            ));
        }
        frames.push((frame, image));
        remaining = rest;
    }
    if !remaining.is_empty() {
        return Err(invalid());
    }
    Ok(frames)
}

fn rollback_pairs(pairs: &[FramePair], error: ExportError) -> ExportError {
    pairs.iter().rev().fold(error, |error, pair| {
        rollback(&pair.png_path, rollback(&pair.txt_path, error))
    })
}

fn export(destination: Destination, png: &[u8]) -> Result<FramePair, ExportError> {
    let frames = batch_frames(&destination, png)?;
    for (frame, png) in &frames {
        if !png.starts_with(PNG_MAGIC) {
            return Err(ExportError::Invalid("待导出的图像缺少 PNG 文件签名".into()));
        }
        component(&frame.role, "角色目录")?;
        component(&frame.stem, "文件名")?;
    }
    let original = &destination.directory;
    if !original.is_absolute() {
        return Err(ExportError::Invalid(format!(
            "导出目录「{}」须为绝对路径",
            original.display()
        )));
    }
    let _guard = EXPORT_LOCK
        .lock()
        .map_err(|_| ExportError::Invalid("导出目录写入锁已损坏".into()))?;
    let root = original
        .canonicalize()
        .map_err(|source| io_error("打开导出根目录", original, source))?;
    if destination.frame.manifest.is_none() {
        return write_pair(
            &root,
            original,
            &destination.frame.role,
            &destination.frame,
            png,
            None,
        );
    }

    if let Some(prefix) = &destination.prefix {
        component(prefix, "项目名称")?;
    }
    let manifest_path = root.join(MANIFEST_NAME);
    let config_path = root.join(DATASET_CONFIG_NAME);
    let has_config = regular_file_exists(&config_path)?;
    let (mut manifest, mut dataset) = stage_manifest(&root, &manifest_path)?;
    if has_config {
        let existing = fs::read_to_string(&config_path)
            .map_err(|e| io_error("读取训练配置", &config_path, e))?;
        if !manifest_path.is_file() || existing.replace("\r\n", "\n") != build_dataset_config(&dataset)? {
            return Err(ExportError::Invalid(format!(
                "已有自定义配置 {}，请另选训练集导出目录，未覆盖原文件", config_path.display()
            )));
        }
    }
    let mut pairs = Vec::with_capacity(frames.len());
    let mut pair_error = None;
    for (frame, png) in frames {
        let metadata = frame
            .manifest
            .as_ref()
            .expect("manifest was checked for each frame");
        let role = role_folder(&dataset, frame, metadata);
        let numbering = destination.prefix.as_deref().map(|prefix| {
            (prefix, dataset.sequences.get(&prefix.to_lowercase()).copied().unwrap_or(0) + 1)
        });
        let pair = match write_pair(&root, original, &role, frame, png, numbering) {
            Ok(pair) => pair,
            Err(error) if pairs.is_empty() => return Err(error),
            Err(error) => {
                pair_error = Some(error);
                break;
            }
        };
        let relative_path = |path: &Path| {
            format!(
                "{role}/{}",
                path.file_name()
                    .expect("generated filename")
                    .to_string_lossy()
            )
        };
        let entry = ManifestLine {
            file_name: relative_path(&pair.png_path),
            caption_file: relative_path(&pair.txt_path),
            caption: &frame.caption,
            metadata,
        };
        pairs.push(pair);
        let mut line =
            serde_json::to_vec(&entry).map_err(|error| rollback_pairs(&pairs, error.into()))?;
        line.push(b'\n');
        manifest.write_all(&line).map_err(|source| {
            rollback_pairs(&pairs, io_error("追加导出清单", &manifest_path, source))
        })?;
        dataset = record_row(
            dataset,
            ManifestRow {
                file_name: Cow::Borrowed(&entry.file_name),
                time: Some(metadata.time),
                role: metadata.role.clone(),
                role_id: metadata.role_id.clone(),
                split: None,
            },
        );
    }
    let config = (|| {
        let mut staged = NamedTempFile::new_in(&root)
            .map_err(|source| io_error("准备训练配置", &config_path, source))?;
        staged
            .write_all(build_dataset_config(&dataset)?.as_bytes())
            .map_err(|source| io_error("写入训练配置", &config_path, source))?;
        Ok(staged)
    })()
    .map_err(|error| rollback_pairs(&pairs, error))?;
    persist_file(manifest, &manifest_path).map_err(|error| rollback_pairs(&pairs, error))?;
    persist_file(config, &config_path).map_err(|error| {
        let detail = pair_error
            .as_ref()
            .map_or_else(|| error.to_string(), |pair| format!("{pair}；{error}"));
        ExportError::Invalid(format!("当前批次已写入 {} 对文件：{detail}", pairs.len()))
    })?;
    if let Some(error) = pair_error {
        return Err(ExportError::Invalid(format!(
            "当前批次已写入 {} 对文件：{error}",
            pairs.len()
        )));
    }
    Ok(pairs
        .into_iter()
        .next()
        .expect("an export request always contains one or more frames"))
}

pub(crate) fn export_local(request: serde_json::Value, png: &[u8]) -> Result<FramePair, String> {
    let destination = serde_json::from_value(request).map_err(|e| format!("导出参数无效：{e}"))?;
    export(destination, png).map_err(|e| e.to_string())
}

pub(crate) fn single_archive(cache: &Path, mut request: serde_json::Value, png: &[u8]) -> Result<Vec<u8>, Box<dyn std::error::Error>> {
    use zip::{ZipWriter, write::SimpleFileOptions, CompressionMethod};
    let stage = tempfile::Builder::new().prefix("framesift-zip-").tempdir_in(cache)?;
    request["directory"] = serde_json::json!(stage.path());
    let pair = export_local(request, png)?;
    let mut zip = ZipWriter::new(io::Cursor::new(Vec::new()));
    for path in [pair.png_path, pair.txt_path, stage.path().join(MANIFEST_NAME), stage.path().join(DATASET_CONFIG_NAME)] {
        let name = path.strip_prefix(stage.path())?.to_string_lossy().replace('\\', "/");
        zip.start_file(name, SimpleFileOptions::default().compression_method(CompressionMethod::Stored))?;
        io::copy(&mut File::open(path)?, &mut zip)?;
    }
    Ok(zip.finish()?.into_inner())
}

pub(crate) fn check_label(label: &str) -> Result<(), String> {
    component(label, "角色目录").map_err(|e| e.to_string())
}

fn parse_payload(payload: &[u8]) -> Result<(Destination, &[u8]), ExportError> {
    let invalid = || ExportError::Invalid("导出数据缺少有效的元数据长度或 PNG 字节".into());
    let size = payload
        .first_chunk::<4>()
        .copied()
        .map(u32::from_le_bytes)
        .ok_or_else(invalid)?;
    let (metadata, png) = payload[4..]
        .split_at_checked(size as usize)
        .ok_or_else(invalid)?;
    Ok((serde_json::from_slice(metadata)?, png))
}

#[tauri::command]
pub(crate) async fn export_frame_pair(request: Request<'_>) -> Result<FramePair, String> {
    let InvokeBody::Raw(payload) = request.body() else {
        return Err("PNG 导出命令需要二进制数据".into());
    };
    let payload = payload.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (destination, png) = parse_payload(&payload)?;
        export(destination, png)
    })
    .await
    .map_err(|error| format!("桌面导出任务中止：{error}"))?
    .map_err(|error: ExportError| error.to_string())
}

fn zip_parent(path: &Path) -> Result<&Path, ExportError> {
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("zip"))
    {
        return Err(ExportError::Invalid("请使用 .zip 文件扩展名".into()));
    }
    path.parent()
        .ok_or_else(|| ExportError::Invalid("ZIP 保存路径无效".into()))
}

pub(crate) fn new_zip_parent(path: &Path) -> Result<&Path, String> {
    let parent = zip_parent(path).map_err(|e| e.to_string())?;
    if !path.is_absolute() || !parent.is_dir() {
        return Err(format!(
            "请指定已有目录中的绝对 ZIP 路径：{}",
            path.display()
        ));
    }
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or("ZIP 文件名无效")?;
    component(name, " ZIP 文件").map_err(|e| e.to_string())?;
    if path
        .try_exists()
        .map_err(|e| format!("检查 {} 失败：{e}", path.display()))?
    {
        return Err(format!("ZIP 文件已存在，拒绝覆盖：{}", path.display()));
    }
    Ok(parent)
}

fn stage_zip(path: &Path, bytes: &[u8]) -> Result<NamedTempFile, ExportError> {
    let parent = zip_parent(path)?;
    let mut staged = NamedTempFile::new_in(parent)
        .map_err(|source| io_error("创建 ZIP 临时文件", path, source))?;
    staged
        .write_all(bytes)
        .map_err(|source| io_error("写入 ZIP", path, source))?;
    Ok(staged)
}

pub(crate) fn save_new_zip(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let staged = stage_zip(path, bytes).map_err(|e| e.to_string())?;
    staged
        .as_file()
        .sync_all()
        .map_err(|e| io_error("同步 ZIP", path, e).to_string())?;
    staged
        .persist_noclobber(path)
        .map_err(|e| io_error("保存新 ZIP", path, e.error).to_string())?;
    Ok(())
}

#[derive(Deserialize)]
struct ProjectZip {
    directory: PathBuf,
    prefix: String,
}

pub(crate) fn project_zip(directory: &Path, prefix: &str, bytes: &[u8]) -> Result<PathBuf, String> {
    component(prefix, "项目名称").map_err(|e| e.to_string())?;
    let root = crate::workspace::root(directory)?;
    let _guard = EXPORT_LOCK.lock().map_err(|e| e.to_string())?;
    let prefix_key = prefix.to_lowercase();
    let last = names(&root).map_err(|e| e.to_string())?.iter()
        .filter_map(|name| name.strip_suffix(".zip").and_then(sequence))
        .filter_map(|(key, n)| (key == prefix_key).then_some(n)).max().unwrap_or(0);
    let name = format!("{prefix}_{:04}.zip", last + 1);
    save_new_zip(&root.join(&name), bytes)?;
    Ok(directory.join(name))
}

#[tauri::command]
pub(crate) async fn save_project_zip(request: Request<'_>) -> Result<PathBuf, String> {
    let InvokeBody::Raw(payload) = request.body() else {
        return Err("缺少项目 ZIP 数据".into());
    };
    let split = payload.iter().position(|&b| b == b'\n').ok_or("缺少项目 ZIP 文件头")?;
    let target: ProjectZip = serde_json::from_slice(&payload[..split]).map_err(|e| e.to_string())?;
    let bytes = payload[split + 1..].to_vec();
    tauri::async_runtime::spawn_blocking(move || project_zip(&target.directory, &target.prefix, &bytes))
        .await.map_err(|e| e.to_string())?
}

fn write_zip(path: &Path, bytes: &[u8]) -> Result<(), ExportError> {
    persist_file(stage_zip(path, bytes)?, path)
}

#[tauri::command]
pub(crate) async fn save_zip_as(
    window: tauri::WebviewWindow,
    request: Request<'_>,
) -> Result<Option<PathBuf>, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("ZIP 导出命令需要二进制数据".into());
    };
    let bytes = bytes.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let selected = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title("另存为 ZIP")
            .set_file_name("FrameSift-dataset.zip")
            .add_filter("ZIP 压缩包", &["zip"])
            .blocking_save_file();
        let Some(file) = selected else {
            return Ok(None);
        };
        let path = file
            .into_path()
            .map_err(|error| format!("ZIP 保存路径无效：{error}"))?;
        write_zip(&path, &bytes).map_err(|error| error.to_string())?;
        Ok(Some(path))
    })
    .await
    .map_err(|error| format!("ZIP 导出任务中止：{error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn standalone_zip_never_replaces_a_file_created_after_validation() {
        let dir = tempfile::tempdir().unwrap();
        let zip = dir.path().join("独立导出.zip");
        assert_eq!(new_zip_parent(&zip).unwrap(), dir.path());
        assert!(new_zip_parent(Path::new("relative.zip")).is_err());
        assert!(new_zip_parent(&dir.path().join("other.txt")).is_err());
        assert!(new_zip_parent(&dir.path().join("missing/other.zip")).is_err());
        fs::write(&zip, "original").unwrap();
        assert!(new_zip_parent(&zip).is_err());
        assert!(save_new_zip(&zip, b"replacement").is_err());
        assert_eq!(fs::read(&zip).unwrap(), b"original");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn save_zip_preserves_other_files_and_replaces_selected_archive() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("导出 样本.ZIP");
        let other = dir.path().join("notes.txt");
        fs::write(&other, "keep").unwrap();
        let bytes = zip::ZipWriter::new(io::Cursor::new(Vec::new()))
            .finish()
            .unwrap()
            .into_inner();
        assert!(write_zip(&other, &bytes).is_err());
        assert_eq!(fs::read(&other).unwrap(), b"keep");
        fs::write(&path, "previous").unwrap();
        write_zip(&path, &bytes).unwrap();
        assert_eq!(fs::read(&path).unwrap(), bytes);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    const TEST_PNG: &[u8] = include_bytes!("../icons/icon.png");
    const TEST_CAPTION: &str = "角色, first line\nsecond line";

    fn destination(directory: &Path, manifest: Option<ManifestMetadata>) -> Destination {
        let mut request = serde_json::json!({
            "directory": directory,
            "role": "Role",
            "stem": "Frame",
            "caption": TEST_CAPTION,
        });
        if let Some(metadata) = manifest {
            request["manifest"] = serde_json::to_value(metadata).unwrap();
        }
        let metadata = serde_json::to_vec(&request).unwrap();
        let mut payload = u32::try_from(metadata.len())
            .unwrap()
            .to_le_bytes()
            .to_vec();
        payload.extend_from_slice(&metadata);
        payload.extend_from_slice(TEST_PNG);
        let (destination, png) = parse_payload(&payload).unwrap();
        assert_eq!(png, TEST_PNG);
        destination
    }

    fn manifest_metadata() -> ManifestMetadata {
        ManifestMetadata {
            role: "Role".into(),
            role_id: Some("role-1".into()),
            source_name: "来源.mp4".into(),
            source_path: None,
            time: 1.25,
            pts: Some(1.24),
            width: 320,
            height: 240,
            original_box: None,
            final_box: Some([10.0, 20.0, 30.0, 40.0]),
            crop_path: Some(CropPath::Direct),
            edited: true,
            uncertain: false,
            created_at: 1_800_000_000_000,
        }
    }

    #[test]
    fn reserves_both_extensions_case_insensitively() {
        let occupied = HashSet::from(["frame.png".into(), "frame (1).txt".into()]);
        assert_eq!(allocate("Frame", &occupied), "Frame (2)");
        assert_eq!(allocate("Frame", &HashSet::new()), "Frame");
        assert!(component("..", "目录").is_err());
    }

    #[test]
    fn exports_pairs_with_collision_suffixes_for_legacy_requests() {
        let root = tempfile::tempdir().unwrap();
        let role = root.path().join("Role");
        for stem in ["Frame", "Frame (1)", "Frame (2)"] {
            let pair = export(destination(root.path(), None), TEST_PNG).unwrap();
            assert_eq!(pair.png_path, role.join(format!("{stem}.png")));
            assert_eq!(pair.txt_path, role.join(format!("{stem}.txt")));
            assert_eq!(fs::read(&pair.png_path).unwrap(), TEST_PNG);
            assert_eq!(fs::read_to_string(&pair.txt_path).unwrap(), TEST_CAPTION);
        }
        assert!(!root.path().join(MANIFEST_NAME).exists());
    }

    #[test]
    fn legacy_timestamps_do_not_advance_project_numbers() {
        let root = tempfile::tempdir().unwrap();
        let mut metadata = manifest_metadata();
        metadata.time = 127.25;
        let mut legacy = destination(root.path(), Some(metadata));
        legacy.frame.stem = "来源_127250000".into();
        export(legacy, TEST_PNG).unwrap();
        let mut request = destination(root.path(), Some(manifest_metadata()));
        request.prefix = Some("来源".into());
        let pair = export(request, TEST_PNG).unwrap();
        assert!(pair.png_path.ends_with("来源_0001.png"));
    }

    #[test]
    fn project_exports_number_pairs_and_archives_without_clobbering() {
        let root = tempfile::tempdir().unwrap();
        assert_eq!(sequence("春日_测试_001000000"), None);
        assert_eq!(sequence("春日_测试_10000"), Some(("春日_测试".into(), 10000)));
        for n in [1, 3, 5] {
            let mut request = destination(root.path(), Some(manifest_metadata()));
            request.prefix = Some("春日_测试".into());
            let pair = export(request, TEST_PNG).unwrap();
            assert!(pair.png_path.ends_with(format!("春日_测试_{n:04}.png")));
            assert!(pair.txt_path.ends_with(format!("春日_测试_{n:04}.txt")));
            if n == 1 {
                fs::write(pair.txt_path.with_file_name("春日_测试_0002.txt"), "keep").unwrap();
                fs::write(pair.png_path.with_file_name("春日_测试_0004.png"), "keep").unwrap();
            }
            if n == 5 {
                assert!(!pair.txt_path.with_file_name("春日_测试_0004.txt").exists());
                assert_eq!(fs::read(pair.png_path.with_file_name("春日_测试_0004.png")).unwrap(), b"keep");
            }
        }
        for n in 1..=2 {
            let file = project_zip(root.path(), "春日_测试", b"zip").unwrap();
            assert!(file.ends_with(format!("春日_测试_{n:04}.zip")));
        }
        assert!(project_zip(root.path(), "../out", b"zip").is_err());
    }

    #[test]
    fn creates_and_appends_jsonl_using_allocated_pair_paths() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join(MANIFEST_NAME);
        export(
            destination(root.path(), Some(manifest_metadata())),
            TEST_PNG,
        )
        .unwrap();
        let first = fs::read_to_string(&path).unwrap();
        assert_eq!(first.lines().count(), 1);
        assert!(first.ends_with('\n'));

        fs::write(&path, first.trim_end_matches('\n')).unwrap();
        for _ in 0..2 {
            export(
                destination(root.path(), Some(manifest_metadata())),
                TEST_PNG,
            )
            .unwrap();
        }
        let manifest = fs::read_to_string(&path).unwrap();
        assert!(manifest.starts_with(&first));
        assert!(manifest.ends_with('\n'));
        let rows: Vec<serde_json::Value> = manifest
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(rows.len(), 3);
        for (row, stem) in rows.iter().zip(["Frame", "Frame (1)", "Frame (2)"]) {
            assert_eq!(row["file_name"], format!("Role/{stem}.png"));
            assert_eq!(row["caption_file"], format!("Role/{stem}.txt"));
            assert_eq!(row["caption"], TEST_CAPTION);
            assert_eq!(row["source_name"], "来源.mp4");
            assert_eq!(row["pts"], 1.24);
            assert_eq!(row["crop_path"], "direct");
        }
    }

    #[test]
    fn separates_same_name_roles_across_batches_and_rebalances_the_full_manifest() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path();
        let first = manifest_metadata();
        export(destination(path, Some(first)), TEST_PNG).unwrap();

        let mut second = manifest_metadata();
        second.role_id = Some("role-2".into());
        let request = serde_json::json!({
            "directory": path,
            "role": "Role",
            "stem": "Frame",
            "caption": TEST_CAPTION,
            "manifest": second,
            "batch": {
                "first_png_size": TEST_PNG.len(),
                "frames": [{
                    "role": "Role",
                    "stem": "Frame",
                    "caption": TEST_CAPTION,
                    "manifest": second,
                    "png_size": TEST_PNG.len(),
                }],
            },
        });
        let header = serde_json::to_vec(&request).unwrap();
        let mut payload = u32::try_from(header.len()).unwrap().to_le_bytes().to_vec();
        payload.extend_from_slice(&header);
        payload.extend_from_slice(TEST_PNG);
        payload.extend_from_slice(TEST_PNG);
        let (batch, png) = parse_payload(&payload).unwrap();
        assert_eq!(
            export(batch, png).unwrap().png_path,
            path.join("Role_2").join("Frame.png")
        );

        let mut renamed = manifest_metadata();
        renamed.role = "Renamed".into();
        let mut latest = destination(path, Some(renamed));
        latest.frame.role = "Renamed".into();
        assert_eq!(
            export(latest, TEST_PNG).unwrap().png_path,
            path.join("Role").join("Frame (1).png")
        );
        let manifest = fs::read_to_string(path.join(MANIFEST_NAME)).unwrap();
        let rows: Vec<_> = manifest
            .lines()
            .map(|line| serde_json::from_str::<ManifestRow<'_>>(line).unwrap())
            .collect();
        assert_eq!(
            rows.iter()
                .map(|row| row.file_name.as_ref())
                .collect::<Vec<_>>(),
            [
                "Role/Frame.png",
                "Role_2/Frame.png",
                "Role_2/Frame (1).png",
                "Role/Frame (1).png"
            ]
        );
        for row in rows {
            assert_eq!(
                fs::read(path.join(row.file_name.as_ref())).unwrap(),
                TEST_PNG
            );
        }
        let config = fs::read_to_string(path.join(DATASET_CONFIG_NAME)).unwrap();
        assert!(config.contains("image_dir = \"./Role\"\nnum_repeats = 1\n"));
        assert!(config.contains("image_dir = \"./Role_2\"\nnum_repeats = 1\n"));

        export(destination(path, Some(second)), TEST_PNG).unwrap();
        let config = fs::read_to_string(path.join(DATASET_CONFIG_NAME)).unwrap();
        assert!(config.contains("image_dir = \"./Role\"\nnum_repeats = 2\n"));
        assert!(config.contains("image_dir = \"./Role_2\"\nnum_repeats = 1\n"));
    }

    #[test]
    fn rolls_back_pair_when_manifest_cannot_be_replaced() {
        let root = tempfile::tempdir().unwrap();
        let manifest = root.path().join(MANIFEST_NAME);
        fs::create_dir(&manifest).unwrap();
        assert!(export(
            destination(root.path(), Some(manifest_metadata())),
            TEST_PNG
        )
        .is_err());
        assert!(manifest.is_dir());
        assert!(!root.path().join("Role").exists());
    }
}
