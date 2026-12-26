use crate::{
    fs_export, library, review_actions,
    review_inputs::{image, read_image, regular},
    review_state::{digest, Rect},
    workspace,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

#[derive(Serialize, Deserialize, Clone)]
pub(crate) struct Entry {
    pub directory: PathBuf,
    pub key: String,
    pub id: String,
    pub caption: bool,
    #[serde(default)]
    pub asset: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub review: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct Approved {
    pub entry: Entry,
    pub crop: Option<Rect>,
}

fn stamp(path: &Path) -> Result<String, String> {
    let meta = path
        .symlink_metadata()
        .map_err(|e| format!("{}：{e}", path.display()))?;
    if !meta.is_file() || meta.is_symlink() {
        return Err(format!("不是普通文件：{}", path.display()));
    }
    let time = meta
        .modified()
        .map_err(|e| e.to_string())?
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?;
    Ok(format!("{}-{}", meta.len(), time.as_nanos()))
}

#[cfg(windows)]
fn file_key(path: &Path) -> Result<String, String> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let file = regular(path)?;
    let mut meta = BY_HANDLE_FILE_INFORMATION::default();
    // The file owns a live handle and meta is a writable, correctly sized buffer.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut meta) } == 0 {
        return Err(format!(
            "获取文件标识失败 {}：{}",
            path.display(),
            std::io::Error::last_os_error()
        ));
    }
    let created = meta.ftCreationTime;
    let key = format!(
        "{}:{}:{}:{}:{}",
        meta.dwVolumeSerialNumber,
        meta.nFileIndexHigh,
        meta.nFileIndexLow,
        created.dwHighDateTime,
        created.dwLowDateTime
    );
    if meta.nNumberOfLinks > 1 || (meta.nFileIndexHigh == 0 && meta.nFileIndexLow == 0) {
        return Ok(digest(format!("{key}:{}", path.display()).as_bytes()));
    }
    Ok(digest(key.as_bytes()))
}

#[cfg(not(windows))]
fn file_key(path: &Path) -> Result<String, String> {
    Ok(digest(path.as_os_str().as_encoded_bytes()))
}

pub(crate) fn describe(path: &Path, directory: PathBuf, key: String) -> Result<Entry, String> {
    let asset = file_key(path)?;
    let version = digest(format!("{asset}:{}", stamp(path)?).as_bytes());
    let (id, caption) = identity(path)?;
    Ok(Entry {
        directory,
        key,
        id,
        caption,
        asset,
        version,
        review: None,
    })
}

pub(crate) fn entry(directory: PathBuf, key: String) -> Result<Entry, String> {
    let path = library::resolve(&directory, &key)?;
    describe(&path, directory, key)
}

#[tauri::command]
pub(crate) async fn refresh_entries(files: Vec<Entry>) -> Result<Vec<Entry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        files
            .into_iter()
            .map(|f| {
                let mut current = entry(f.directory, f.key)?;
                if f.version.is_empty() && current.id != f.id {
                    return Err(format!("旧计划来源已变更，请重新关联：{}", current.key));
                }
                if f.version == current.version || f.id == current.id {
                    current.review = f.review.or(Some(f.id));
                }
                Ok(current)
            })
            .collect()
    })
    .await
    .map_err(|e| e.to_string())?
}

fn identity(path: &Path) -> Result<(String, bool), String> {
    identity_at(path, path)
}

pub(crate) fn identity_at(path: &Path, final_path: &Path) -> Result<(String, bool), String> {
    let txt = path.with_extension("txt");
    let caption = txt.try_exists().map_err(|e| e.to_string())?;
    let text = if caption { stamp(&txt)? } else { String::new() };
    let key = format!("{}\n{}\n{text}", final_path.display(), stamp(path)?);
    Ok((digest(key.as_bytes()), caption))
}

pub(crate) fn verify(path: &Path, expected: &str) -> Result<(), String> {
    if identity(path)?.0 != expected {
        return Err(format!(
            "图片或配对文本已变化，请重新打开计划：{}",
            path.display()
        ));
    }
    Ok(())
}

pub(crate) fn entries_in(directories: Vec<PathBuf>) -> Result<Vec<Entry>, String> {
    let mut seen = HashSet::new();
    let mut entries = Vec::new();
    for directory in directories {
        let keys = library::scan(&directory)?;
        entries.extend(entries_for(directory, keys, &mut seen)?);
    }
    Ok(entries)
}

pub(crate) fn entries_for(
    directory: PathBuf,
    mut keys: Vec<String>,
    seen: &mut HashSet<PathBuf>,
) -> Result<Vec<Entry>, String> {
    let mut entries = Vec::new();
    let base = workspace::root(&directory)?;
    keys.sort();
    for key in keys.into_iter().filter(|k| image(k)) {
        let path = base.join(key.replace('/', std::path::MAIN_SEPARATOR_STR));
        if !seen.insert(path.clone()) {
            continue;
        }
        entries.push(describe(&path, directory.clone(), key)?);
    }
    Ok(entries)
}

pub(crate) fn list(directories: Vec<PathBuf>) -> Result<Vec<Entry>, String> {
    let entries = entries_in(directories)?;
    if entries.is_empty() {
        return Err("选定目录中没有支持的图片".into());
    }
    Ok(entries)
}

#[tauri::command]
pub(crate) async fn plan_list(directories: Vec<PathBuf>) -> Result<Vec<Entry>, String> {
    tauri::async_runtime::spawn_blocking(move || list(directories))
        .await
        .map_err(|e| format!("计划读取中断：{e}"))?
}

fn write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    fs::File::create_new(path)
        .and_then(|mut f| f.write_all(bytes))
        .map_err(|e| format!("写入 {} 失败：{e}", path.display()))
}

pub(crate) struct Output {
    pub directory: PathBuf,
    pub target: PathBuf,
    pub temp: tempfile::TempDir,
    pub used: HashSet<String>,
}

pub(crate) fn begin(directory: PathBuf, name: String) -> Result<Output, String> {
    fs_export::check_label(&name)?;
    let base = workspace::root(&directory)?;
    let target = base.join(&name);
    if target.try_exists().map_err(|e| e.to_string())? {
        return Err(format!("目标已存在，请换一个文件夹名：{name}"));
    }
    let temp = tempfile::tempdir_in(&base).map_err(|e| e.to_string())?;
    Ok(Output {
        directory: directory.join(name),
        target,
        temp,
        used: HashSet::new(),
    })
}

fn allocate(used: &mut HashSet<String>, stem: &str) -> String {
    let mut unique = stem.to_string();
    let mut n = 1;
    while !used.insert(unique.to_lowercase()) {
        n += 1;
        unique = format!("{stem}_{n}");
    }
    unique
}

#[derive(Deserialize)]
pub(crate) struct Revision {
    pub workspace: PathBuf,
    pub scope: String,
    pub revision: u64,
}

pub(crate) fn export(
    output: Output,
    items: Vec<Approved>,
    check: Option<Revision>,
) -> Result<PathBuf, String> {
    let Output {
        directory,
        target,
        temp,
        mut used,
    } = output;
    if used.is_empty() && items.is_empty() {
        return Err("没有通过项".into());
    }
    for Approved { entry, crop } in items {
        let path = library::resolve(&entry.directory, &entry.key)?;
        verify(&path, &entry.id)?;
        let stem = path
            .file_stem()
            .and_then(|s| s.to_str())
            .ok_or("图片名无效")?;
        let ext = path
            .extension()
            .and_then(|s| s.to_str())
            .ok_or("图片格式无效")?;
        let unique = allocate(&mut used, stem);
        let bytes = read_image(regular(&path)?, &entry.key)?;
        let (data, suffix) = if let Some(rect) = crop {
            let decoded = if ext.eq_ignore_ascii_case("avif") {
                review_actions::decode(&crate::ffmpeg::decode_avif(&bytes)?)?
            } else {
                review_actions::decode(&bytes)?
            };
            (
                review_actions::png(&review_actions::crop(&decoded, rect)?)?,
                "png",
            )
        } else {
            (bytes, ext)
        };
        write(&temp.path().join(format!("{unique}.{suffix}")), &data)?;
        if entry.caption {
            let mut text = Vec::new();
            regular(&path.with_extension("txt"))?
                .take(1048577)
                .read_to_end(&mut text)
                .map_err(|e| e.to_string())?;
            if text.len() > 1048576 {
                return Err(format!("配对文本超过 1 MiB：{}", entry.key));
            }
            write(&temp.path().join(format!("{unique}.txt")), &text)?;
        }
        verify(&path, &entry.id)?;
    }
    if let Some(check) = &check {
        let current = crate::review_state::read(&check.workspace, &check.scope)?;
        crate::review_state::check_revision(&current, check.revision)?;
    }
    fs::rename(temp.path(), &target).map_err(|e| format!("写入 {} 失败：{e}", target.display()))?;
    if let Some(check) = check {
        let data = crate::paths::workspace_resolve(check.workspace, false)?;
        let base = workspace::root(&data)?;
        let history = workspace::folder(&base, "image-review")?
            .join(format!("export-{}.json", uuid::Uuid::new_v4()));
        let record = serde_json::json!({"scope":check.scope,"path":directory,"count":used.len(),"revision":check.revision,"time":std::time::SystemTime::now().duration_since(UNIX_EPOCH).map_err(|e|e.to_string())?.as_secs()});
        write(
            &history,
            &serde_json::to_vec(&record).map_err(|e| e.to_string())?,
        )
        .map_err(|e| format!("已完成导出，但保存记录失败：{e}"))?;
    }
    Ok(directory)
}

pub fn history(workspace: PathBuf) -> Result<serde_json::Value, String> {
    let data = crate::paths::workspace_resolve(workspace, false)?;
    let base = workspace::root(&data)?;
    let mut rows = Vec::<serde_json::Value>::new();
    if base.join("image-review").is_dir() {
        let dir = workspace::folder(&base, "image-review")?;
        for row in fs::read_dir(dir).map_err(|e| e.to_string())? {
            let row = row.map_err(|e| e.to_string())?;
            let name = row.file_name();
            let key = name.to_string_lossy();
            if key.starts_with("export-") && key.ends_with(".json") {
                rows.push(
                    serde_json::from_reader(regular(&row.path())?).map_err(|e| e.to_string())?,
                );
            }
        }
    }
    rows.sort_by_key(|r| std::cmp::Reverse(r["time"].as_u64()));
    Ok(serde_json::json!({"exports":rows}))
}

// Keep each in-flight export private until every selected image and sidecar is ready.
pub(crate) type Exports = std::sync::Mutex<std::collections::HashMap<String, Output>>;

#[tauri::command]
pub(crate) fn plan_begin(
    exports: tauri::State<'_, Exports>,
    directory: PathBuf,
    name: String,
) -> Result<String, String> {
    let output = begin(directory, name)?;
    let token = uuid::Uuid::new_v4().to_string();
    exports
        .lock()
        .map_err(|e| e.to_string())?
        .insert(token.clone(), output);
    Ok(token)
}

#[derive(Deserialize)]
struct Header {
    token: String,
    stem: String,
    caption: Option<String>,
}

pub(crate) fn append(
    output: &mut Output,
    stem: &str,
    caption: Option<&str>,
    bytes: &[u8],
) -> Result<String, String> {
    fs_export::check_label(stem)?;
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("图库图片不是 PNG".into());
    }
    let unique = allocate(&mut output.used, stem);
    write(&output.temp.path().join(format!("{unique}.png")), bytes)?;
    if let Some(text) = caption {
        write(
            &output.temp.path().join(format!("{unique}.txt")),
            text.as_bytes(),
        )?;
    }
    Ok(format!("{unique}.png"))
}

#[tauri::command]
pub(crate) fn plan_append(
    exports: tauri::State<'_, Exports>,
    request: tauri::ipc::Request<'_>,
) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
        return Err("缺少图库数据".into());
    };
    let end = data
        .iter()
        .position(|b| *b == b'\n')
        .ok_or("缺少导出标识")?;
    let header: Header = serde_json::from_slice(&data[..end]).map_err(|e| e.to_string())?;
    let mut active = exports.lock().map_err(|e| e.to_string())?;
    let output = active.get_mut(&header.token).ok_or("导出已结束")?;
    append(
        output,
        &header.stem,
        header.caption.as_deref(),
        &data[end + 1..],
    )
}

#[tauri::command]
pub(crate) fn plan_cancel(exports: tauri::State<'_, Exports>, token: String) -> Result<(), String> {
    exports.lock().map_err(|e| e.to_string())?.remove(&token);
    Ok(())
}

#[tauri::command]
pub(crate) async fn plan_export(
    exports: tauri::State<'_, Exports>,
    token: String,
    items: Vec<Approved>,
    check: Option<Revision>,
) -> Result<PathBuf, String> {
    let output = exports
        .lock()
        .map_err(|e| e.to_string())?
        .remove(&token)
        .ok_or("导出已结束")?;
    tauri::async_runtime::spawn_blocking(move || export(output, items, check))
        .await
        .map_err(|e| format!("计划导出中断：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn one_folder_preserves_pairs_crops_and_rejects_stale_inputs() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        for sub in ["一", "二"] {
            let folder = dir.join(sub);
            fs::create_dir(&folder).unwrap();
            fs::write(folder.join("a.png"), include_bytes!("../icons/icon.png")).unwrap();
            fs::write(folder.join("a.txt"), sub).unwrap();
        }
        let entries = list(vec![dir.into(), dir.join("一")]).unwrap();
        assert_eq!(entries.len(), 2);
        let selected = || {
            entries
                .iter()
                .enumerate()
                .map(|(i, e)| Approved {
                    entry: e.clone(),
                    crop: (i == 1).then_some(Rect {
                        x: 0,
                        y: 0,
                        width: 8,
                        height: 9,
                    }),
                })
                .collect()
        };
        let run = |name: &str| {
            begin(dir.into(), name.into()).and_then(|out| export(out, selected(), None))
        };
        let out = run("最终训练集").unwrap();
        assert_eq!(
            fs::read(out.join("a.png")).unwrap(),
            include_bytes!("../icons/icon.png")
        );
        assert_eq!(
            image::image_dimensions(out.join("a_2.png")).unwrap(),
            (8, 9)
        );
        assert_ne!(
            fs::read(out.join("a.txt")).unwrap(),
            fs::read(out.join("a_2.txt")).unwrap()
        );
        let mut mixed = begin(dir.into(), "混合终审".into()).unwrap();
        append(
            &mut mixed,
            "a",
            Some("tag"),
            include_bytes!("../icons/icon.png"),
        )
        .unwrap();
        assert!(!dir.join("混合终审").exists());
        let combined = export(mixed, selected(), None).unwrap();
        assert_eq!(fs::read_to_string(combined.join("a.txt")).unwrap(), "tag");
        assert!(combined.join("a_3.png").is_file());
        assert!(run("最终训练集").is_err());
        assert!(run("../越界").is_err());
        fs::write(dir.join("二/a.txt"), "changed").unwrap();
        assert!(run("未完成").is_err());
        assert!(!dir.join("未完成").exists());
    }
}
