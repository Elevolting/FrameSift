use crate::{paths, workspace};
use rmcp::schemars;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;

pub fn digest(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(deny_unknown_fields)]
pub struct Rect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

impl Rect {
    pub fn check(&self, width: u32, height: u32) -> Result<(), String> {
        if self.width == 0
            || self.height == 0
            || self.x.checked_add(self.width).is_none_or(|v| v > width)
            || self.y.checked_add(self.height).is_none_or(|v| v > height)
        {
            return Err(format!("裁剪框超出原图 {width} × {height} 或面积为零"));
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "lowercase")]
pub enum Decision {
    Accepted,
    Rejected,
    Pending,
    Hold, Retouch, Recrop, Retag, Duplicate,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
pub struct Mark {
    pub decision: Decision,
    pub crop: Option<Rect>,
}

pub type Marks = BTreeMap<String, Option<Mark>>;

#[derive(Default, Deserialize, Serialize)]
pub struct Progress {
    pub revision: u64,
    pub marks: Marks,
    pub labels: BTreeMap<String, String>,
}

impl Progress {
    pub fn mark(&self, id: &str) -> Option<Mark> {
        self.marks.get(id).copied().flatten()
    }
}

#[derive(Deserialize)]
pub struct Change {
    pub revision: u64,
    pub marks: Marks,
    pub batch: String,
    pub label: String,
}

fn location(workspace: &Path, scope: &str) -> Result<PathBuf, String> {
    let data = paths::workspace_resolve(workspace.to_owned(), false)?;
    let base = workspace::root(&data)?;
    let directory = base.join("image-review");
    fs::create_dir_all(&directory).map_err(|e| format!("创建终审目录失败：{e}"))?;
    let parent = workspace::folder(&base, "image-review")?;
    let path = parent.join(format!("{}.json", digest(scope.as_bytes())));
    for file in [&path, &path.with_extension("lock")] {
        match file.symlink_metadata() {
            Ok(meta) if !meta.is_file() || meta.is_symlink() => {
                return Err(format!("终审记录必须为普通文件：{}", file.display()))
            }
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.to_string()),
            _ => {}
        }
    }
    Ok(path)
}

fn load(path: &Path) -> Result<Progress, String> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|e| format!("终审记录无效 {}：{e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Progress::default()),
        Err(e) => Err(format!("读取 {} 失败：{e}", path.display())),
    }
}

pub fn read(workspace: &Path, scope: &str) -> Result<Progress, String> {
    load(&location(workspace, scope)?)
}

pub fn check_revision(progress: &Progress, revision: u64) -> Result<(), String> {
    if progress.revision != revision {
        return Err(format!(
            "终审进度已更新（当前 {}，请求 {revision}），请同步进度或重新调用 review_list",
            progress.revision
        ));
    }
    Ok(())
}

pub fn write(workspace: &Path, scope: &str, change: Change) -> Result<u64, String> {
    let valid = |id: &str| id.len() == 64 && id.bytes().all(|c| c.is_ascii_hexdigit());
    if !valid(&change.batch)
        || change.marks.keys().any(|id| !valid(id))
        || change.label.chars().count() > 120
    {
        return Err("终审图片 ID、批次或标签无效".into());
    }
    let path = location(workspace, scope)?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path.with_extension("lock"))
        .map_err(|e| e.to_string())?;
    lock.try_lock()
        .map_err(|e| format!("另一进程正在保存终审，请稍后同步：{e}"))?;
    let mut progress = load(&path)?;
    check_revision(&progress, change.revision)?;
    progress.marks.extend(change.marks);
    progress.labels.insert(change.batch, change.label);
    progress.revision = progress.revision.checked_add(1).ok_or("终审版本号超限")?;
    let mut file =
        NamedTempFile::new_in(path.parent().ok_or("终审目录无效")?).map_err(|e| e.to_string())?;
    serde_json::to_writer(&mut file, &progress).map_err(|e| e.to_string())?;
    file.flush()
        .and_then(|_| file.as_file().sync_all())
        .map_err(|e| e.to_string())?;
    file.persist(path)
        .map_err(|e| format!("保存终审记录失败：{}", e.error))?;
    Ok(progress.revision)
}

#[tauri::command]
pub fn review_read(workspace: PathBuf, scope: String) -> Result<Progress, String> {
    read(&workspace, &scope)
}

#[tauri::command]
pub fn review_write(workspace: PathBuf, scope: String, change: Change) -> Result<u64, String> {
    write(&workspace, &scope, change)
}
