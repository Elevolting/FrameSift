use crate::{
    fs_export,
    gallery_files::{check_removable, recycle},
    library, plan,
    review_inputs::{image, regular},
    workspace,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::ipc::{InvokeBody, Request};
use tempfile::NamedTempFile;
use walkdir::WalkDir;

pub(crate) fn check_path(path: &Path) -> Result<(), String> {
    for dir in path.ancestors() {
        if dir
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(library::reserved)
            || dir.join("project.json").is_file()
                && path
                    .strip_prefix(dir)
                    .ok()
                    .and_then(|p| p.components().next())
                    .is_some_and(|part| {
                        ["captures", "gallery", "references", "sources"]
                            .iter()
                            .any(|name| part.as_os_str().eq_ignore_ascii_case(name))
                    })
        {
            return Err(format!("受保护的项目目录：{}", dir.display()));
        }
    }
    Ok(())
}

fn available(path: &Path) -> Result<(), String> {
    match path.symlink_metadata() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("检查 {} 失败：{e}", path.display())),
        Ok(_) => Err(format!("已存在，未覆盖：{}", path.display())),
    }
}

fn target(parent: &Path, name: &str) -> Result<PathBuf, String> {
    if fs_export::invalid_review_name(name) || name.trim() != name || library::reserved(name) {
        return Err(format!("名称无效：{name}"));
    }
    let dest = workspace::root(parent)?.join(name);
    check_path(&dest)?;
    available(&dest)?;
    Ok(dest)
}

fn image_target(parent: &Path, name: &str) -> Result<PathBuf, String> {
    if !image(name) {
        return Err("请保留原图扩展名".into());
    }
    let path = target(parent, name)?;
    available(&path.with_extension("txt"))?;
    Ok(path)
}

fn fingerprint(path: &Path) -> Result<Vec<u8>, String> {
    let mut f = regular(path)?;
    let mut h = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let n = f
            .read(&mut buf)
            .map_err(|e| format!("读取 {} 失败：{e}", path.display()))?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finalize().to_vec())
}

fn stage_new(mut input: impl Read, path: &Path) -> Result<NamedTempFile, String> {
    let mut temp =
        NamedTempFile::new_in(path.parent().ok_or("目标路径无效")?).map_err(|e| e.to_string())?;
    std::io::copy(&mut input, &mut temp)
        .map_err(|e| format!("复制 {} 失败：{e}", path.display()))?;
    temp.flush().map_err(|e| e.to_string())?;
    temp.as_file().sync_all().map_err(|e| e.to_string())?;
    Ok(temp)
}

#[cfg(windows)]
fn relocate(src: &Path, dst: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_COPY_ALLOWED};
    let wide = |p: &Path| p.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
    let (a, b) = (wide(src), wide(dst));
    // Both buffers include the terminating NUL. Never request REPLACE_EXISTING.
    if unsafe { MoveFileExW(a.as_ptr(), b.as_ptr(), MOVEFILE_COPY_ALLOWED) } == 0 {
        return Err(format!(
            "移动 {} 到 {} 失败：{}",
            src.display(),
            dst.display(),
            std::io::Error::last_os_error()
        ));
    }
    if src.try_exists().map_err(|e| e.to_string())? {
        return Err(format!("原文件仍在原处，请核对两处文件：{}", src.display()));
    }
    Ok(())
}

#[cfg(not(windows))]
fn relocate(_src: &Path, _dst: &Path) -> Result<(), String> {
    Err("移动仅支持 Windows 桌面版".into())
}

fn move_pair(src: &Path, dst: &Path, paired: bool) -> Result<(), String> {
    available(dst)?;
    available(&dst.with_extension("txt"))?;
    relocate(src, dst)?;
    if paired {
        if let Err(e) = relocate(&src.with_extension("txt"), &dst.with_extension("txt")) {
            relocate(dst, src).map_err(|r| format!("{e}。恢复图片失败：{r}"))?;
            return Err(e);
        }
    }
    Ok(())
}

fn copy_pair(input: impl Read, txt: Option<impl Read>, dst: &Path) -> Result<(), String> {
    let caption_path = dst.with_extension("txt");
    let png = stage_new(input, dst)?;
    let text = txt
        .map(|reader| stage_new(reader, &caption_path))
        .transpose()?;
    let file = png
        .persist_noclobber(dst)
        .map_err(|e| format!("未复制 {}：{e}", dst.display()))?;
    if let Some(text) = text {
        if let Err(e) = text.persist_noclobber(&caption_path) {
            let original = same_file::Handle::from_file(file).map_err(|err| err.to_string())?;
            let current = same_file::Handle::from_path(dst).map_err(|err| err.to_string())?;
            if original != current {
                return Err(format!(
                    "配对写入失败，目标已改变，请核对 {}：{e}",
                    dst.display()
                ));
            }
            fs::remove_file(dst)
                .map_err(|err| format!("写入 TXT 失败：{e}。撤回 {} 失败：{err}", dst.display()))?;
            return Err(format!("配对写入失败，已撤回图片：{e}"));
        }
    }
    Ok(())
}

#[derive(Deserialize, rmcp::schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(deny_unknown_fields)]
pub struct CopyInput {
    directory: PathBuf,
    key: String,
    id: String,
    destination: PathBuf,
}

fn source(item: &CopyInput) -> Result<PathBuf, String> {
    let src = library::resolve(&item.directory, &item.key)?;
    plan::verify(&src, &item.id)?;
    Ok(src)
}

fn copy_disk(src: &Path, dst: &Path) -> Result<(), String> {
    let txt = src.with_extension("txt");
    copy_pair(
        regular(src)?,
        if txt.try_exists().map_err(|e| e.to_string())? {
            Some(regular(&txt)?)
        } else {
            None
        },
        dst,
    )
}

pub fn copy_selected(item: CopyInput) -> Result<serde_json::Value, String> {
    let src = source(&item)?;
    let name = src
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("文件名无效")?;
    let dst = image_target(&item.destination, name)?;
    copy_disk(&src, &dst)?;
    Ok(
        serde_json::json!({"path":item.destination.join(name),"caption":dst.with_extension("txt").is_file()}),
    )
}

struct Change {
    origin: Option<PathBuf>,
    path: PathBuf,
    stamp: String,
    content: Vec<u8>,
    caption: Option<Vec<u8>>,
}
#[derive(Default)]
pub struct History(Mutex<HashMap<String, Change>>);

#[derive(Serialize)]
pub struct Receipt {
    token: String,
    id: String,
    entry: plan::Entry,
}
impl History {
    fn record(&self, origin: Option<PathBuf>, path: PathBuf) -> Result<Receipt, String> {
        let plain = plain_path(&path)?;
        let entry = plan::describe(
            &path,
            plain.parent().ok_or("目标路径无效")?.into(),
            plain
                .file_name()
                .and_then(|v| v.to_str())
                .ok_or("文件名无效")?
                .into(),
        )?;
        let (stamp, paired) = (entry.id.clone(), entry.caption);
        let change = Change {
            origin,
            content: fingerprint(&path)?,
            caption: if paired {
                Some(fingerprint(&path.with_extension("txt"))?)
            } else {
                None
            },
            path,
            stamp: stamp.clone(),
        };
        let token = uuid::Uuid::new_v4().to_string();
        self.0
            .lock()
            .map_err(|_| "无法保存撤销记录")?
            .insert(token.clone(), change);
        Ok(Receipt {
            token,
            id: stamp,
            entry,
        })
    }

    fn undo(&self, token: &str) -> Result<(), String> {
        let mut entries = self.0.lock().map_err(|_| "无法读取撤销记录")?;
        let change = entries.get(token).ok_or("撤销记录已失效")?;
        let path = &change.path;
        if path.canonicalize().map_err(|e| e.to_string())? != *path {
            return Err("文件路径已改变".into());
        }
        plan::verify(path, &change.stamp)?;
        if fingerprint(path)? != change.content
            || change
                .caption
                .as_ref()
                .is_some_and(|h| fingerprint(&path.with_extension("txt")).as_ref() != Ok(h))
        {
            return Err("目标图片或 TXT 已更改，无法撤销".into());
        }
        if let Some(origin) = &change.origin {
            let parent = origin.parent().ok_or("来源路径无效")?;
            if workspace::root(parent)? != parent {
                return Err("来源目录已改变".into());
            }
            move_pair(path, origin, change.caption.is_some())?;
        } else {
            let disk = plain_path(path)?;
            let mut paths = vec![disk.clone()];
            if change.caption.is_some() {
                paths.push(disk.with_extension("txt"))
            }
            recycle(&paths)?;
        }
        entries.remove(token);
        Ok(())
    }
}

fn plain_path(path: &Path) -> Result<PathBuf, String> {
    let name = path.to_str().ok_or("路径编码无效")?;
    let disk = PathBuf::from(name.strip_prefix(r"\\?\").unwrap_or(name));
    if !disk.is_absolute() || disk.canonicalize().map_err(|e| e.to_string())? != path {
        return Err("请使用本地磁盘路径".into());
    }
    Ok(disk)
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Copy,
    Move,
}

fn transfer(
    history: &History,
    item: CopyInput,
    name: String,
    action: Action,
) -> Result<Receipt, String> {
    let src = source(&item)?;
    let dst = image_target(&item.destination, &name)?;
    plain_path(&item.destination.canonicalize().map_err(|e| e.to_string())?)?;
    if src.extension() != dst.extension() {
        return Err("不能改变图片格式".into());
    }
    let origin = match action {
        Action::Copy => {
            copy_disk(&src, &dst)?;
            None
        }
        Action::Move => {
            check_removable(&src)?;
            check_path(&src)?;
            let paired = src
                .with_extension("txt")
                .try_exists()
                .map_err(|e| e.to_string())?;
            if paired {
                crate::dataset::exclusive_caption(&src)?;
            }
            move_pair(&src, &dst, paired)?;
            Some(src)
        }
    };
    history.record(origin, dst)
}

#[tauri::command]
pub async fn transfer_image(
    state: tauri::State<'_, History>,
    item: CopyInput,
    name: String,
    action: Action,
) -> Result<Receipt, String> {
    transfer(&state, item, name, action)
}

#[derive(Deserialize)]
struct Png {
    directory: PathBuf,
    name: String,
    caption: Option<String>,
}

#[tauri::command]
pub fn transfer_png(
    state: tauri::State<'_, History>,
    request: Request<'_>,
) -> Result<Receipt, String> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("缺少 PNG".into());
    };
    let split = data
        .iter()
        .position(|b| *b == b'\n')
        .ok_or("缺少保存位置")?;
    let header: Png = serde_json::from_slice(&data[..split]).map_err(|e| e.to_string())?;
    let png = &data[split + 1..];
    if !png.starts_with(b"\x89PNG\r\n\x1a\n") || !header.name.ends_with(".png") {
        return Err("PNG 数据无效".into());
    }
    let dst = image_target(&header.directory, &header.name)?;
    copy_pair(png, header.caption.as_deref().map(str::as_bytes), &dst)?;
    state.record(None, dst)
}

#[tauri::command]
pub fn forget_transfers(
    state: tauri::State<'_, History>,
    tokens: Vec<String>,
) -> Result<(), String> {
    let mut records = state.0.lock().map_err(|e| e.to_string())?;
    for token in tokens {
        records.remove(&token);
    }
    Ok(())
}

#[tauri::command]
pub async fn undo_transfer(state: tauri::State<'_, History>, token: String) -> Result<(), String> {
    state.undo(&token)
}

#[derive(Serialize, Deserialize, PartialEq)]
pub struct FolderInfo {
    path: PathBuf,
    files: usize,
    images: usize,
    captions: usize,
    folders: usize,
    stamp: String,
}

fn folder_info(path: PathBuf) -> Result<FolderInfo, String> {
    let root = workspace::root(&path)?;
    let disk = plain_path(&root)?;
    if disk != path || disk.parent().is_none() || path.file_name().is_none() {
        return Err(format!(
            "请选择本地普通文件夹，不能选择磁盘根目录或链接：{}",
            path.display()
        ));
    }
    check_path(&root)?;
    for var in [
        "SystemRoot",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramData",
        "USERPROFILE",
        "LOCALAPPDATA",
        "APPDATA",
    ] {
        if let Some(value) = std::env::var_os(var) {
            let protected = PathBuf::from(value);
            if protected.starts_with(&path)
                || (var != "USERPROFILE" && path.starts_with(&protected))
            {
                return Err(format!("不能操作系统或用户主目录：{}", path.display()));
            }
        }
    }
    let mut info = FolderInfo {
        path,
        files: 0,
        images: 0,
        captions: 0,
        folders: 0,
        stamp: String::new(),
    };
    let mut hash = Sha256::new();
    for row in WalkDir::new(&root).sort_by_file_name() {
        let entry = row.map_err(|e| format!("检查目录失败：{e}"))?;
        let key = entry.file_name().to_str().ok_or("文件名编码无效")?;
        if entry.file_type().is_symlink()
            || library::reserved(key)
            || key.eq_ignore_ascii_case("project.json")
            || key.eq_ignore_ascii_case("FrameSift.exe")
            || key.eq_ignore_ascii_case("image-review")
        {
            return Err(format!(
                "包含受保护的项目文件或链接：{}",
                entry.path().display()
            ));
        }
        let meta = entry.metadata().map_err(|e| e.to_string())?;
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if meta.file_attributes() & 0x400 != 0 {
                return Err(format!("包含链接：{}", entry.path().display()));
            }
        }
        hash.update(entry.path().as_os_str().as_encoded_bytes());
        hash.update(meta.len().to_le_bytes());
        hash.update(format!("{:?}", meta.modified().map_err(|e| e.to_string())?));
        if meta.is_dir() {
            info.folders += usize::from(entry.depth() > 0)
        } else {
            info.files += 1;
            info.images += usize::from(image(key));
            info.captions += usize::from(key.to_lowercase().ends_with(".txt"))
        }
    }
    info.stamp = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
    Ok(info)
}

#[tauri::command]
pub async fn inspect_folders(paths: Vec<PathBuf>) -> Result<Vec<FolderInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if paths.is_empty() {
            return Err("请选择文件夹".into());
        }
        let mut seen = HashSet::<PathBuf>::new();
        for path in &paths {
            if seen
                .iter()
                .any(|p| p.starts_with(path) || path.starts_with(p))
            {
                return Err("父目录已包含子目录，请只选择其中一级".into());
            }
            seen.insert(path.clone());
        }
        paths.into_iter().map(folder_info).collect()
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn recycle_folders(items: Vec<FolderInfo>) -> Result<(), String> {
    let paths = items.iter().map(|f| f.path.clone()).collect::<Vec<_>>();
    if inspect_folders(paths.clone()).await? != items {
        return Err("目录内容已变化，请重新核对后回收".into());
    }
    tauri::async_runtime::spawn_blocking(move || recycle(&paths))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn rename_folder(info: FolderInfo, name: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if folder_info(info.path.clone())? != info {
            return Err("目录已变化，请重新选择".into());
        }
        let dest = target(info.path.parent().ok_or("无效父目录")?, &name)?;
        relocate(&info.path, &dest)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn paired_moves_preserve_originals_on_conflict_and_check_undo() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path();
        let out = base.join("out");
        fs::create_dir(&out).unwrap();
        fs::write(base.join("a.png"), include_bytes!("../icons/icon.png")).unwrap();
        fs::write(base.join("a.txt"), "training").unwrap();
        let history = History::default();
        let make = || CopyInput {
            directory: base.into(),
            key: "a.png".into(),
            id: plan::entries_in(vec![base.into()]).unwrap()[0].id.clone(),
            destination: out.clone(),
        };
        fs::write(out.join("b.txt"), "existing").unwrap();
        assert!(transfer(&history, make(), "b.png".into(), Action::Move).is_err());
        assert!(base.join("a.png").exists());
        assert_eq!(fs::read(out.join("b.txt")).unwrap(), b"existing");
        let change = transfer(&history, make(), "c.png".into(), Action::Move).unwrap();
        assert_eq!(fs::read(out.join("c.txt")).unwrap(), b"training");
        history.undo(&change.token).unwrap();
        assert!(base.join("a.png").exists() && base.join("a.txt").exists());
        let copy = transfer(&history, make(), "copy.png".into(), Action::Copy).unwrap();
        fs::write(out.join("copy.txt"), "updated").unwrap();
        assert!(history.undo(&copy.token).is_err());
        assert!(out.join("copy.png").exists());
    }
}
