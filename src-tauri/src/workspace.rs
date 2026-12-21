use serde::Deserialize;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::ipc::{InvokeBody, Request, Response};
use tempfile::NamedTempFile;

const FOLDERS: [&str; 6] = [
    "sources",
    "references",
    "captures",
    "gallery",
    "dataset",
    "exports",
];
static LOCK: Mutex<()> = Mutex::new(());

pub(crate) fn root(path: &Path) -> Result<PathBuf, String> {
    if !path.is_absolute() || !path.is_dir() {
        return Err(format!("工作目录不可用：{}", path.display()));
    }
    path.canonicalize().map_err(|e| e.to_string())
}

pub(crate) fn folder(base: &Path, name: &str) -> Result<PathBuf, String> {
    let path = base.join(name);
    let actual = path
        .canonicalize()
        .map_err(|e| format!("{}: {e}", path.display()))?;
    if actual != path || !actual.is_dir() {
        return Err(format!("工作区子目录无效或为链接：{}", path.display()));
    }
    Ok(actual)
}

pub(crate) fn file(base: &Path, key: &str) -> Result<PathBuf, String> {
    let path = if let Some(stem) = key.strip_suffix(".zip").filter(|s| !s.contains('/')) {
        if !(32..=80).contains(&stem.len()) || !stem.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-') {
            return Err("ZIP 文件名无效".into());
        }
        base.join(key)
    } else if key == "project.json" {
        base.join(key)
    } else {
        let (dir, name) = key.split_once('/').ok_or("项目路径不合法")?;
        let (stem, ext) = name.split_once('.').ok_or("文件名无效")?;
        if !matches!(
            (dir, ext),
            ("sources", "json")
                | ("captures" | "gallery", "png")
                | ("references", "jpg" | "webp" | "png" | "bin")
                | ("exports", "zip")
        ) || stem.len() < 32
            || stem.len() > 80
            || !stem.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
        {
            return Err("工作区文件路径或类型不允许".into());
        }
        folder(base, dir)?.join(name)
    };
    match path.symlink_metadata() {
        Ok(meta) if !meta.is_file() || meta.is_symlink() => Err("项目文件不能是链接或目录".into()),
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(path),
    }
}

pub(crate) fn workspace_init(directory: PathBuf) -> Result<(), String> {
    let base = root(&directory)?;
    if fs::read_dir(&base)
        .map_err(|e| e.to_string())?
        .next()
        .is_some()
    {
        return Err("工作区内部数据目录已被占用，未覆盖任何文件".into());
    }
    for name in FOLDERS {
        fs::create_dir(base.join(name)).map_err(|e| format!("创建 {name} 失败：{e}"))?;
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn workspace_open(directory: PathBuf, child: String) -> Result<(), String> {
    let base = root(&directory)?;
    let path = if child.is_empty() {
        base
    } else if FOLDERS.contains(&child.as_str()) {
        folder(&base, &child)?
    } else {
        return Err("无效子目录".into());
    };
    std::process::Command::new("explorer.exe")
        .arg(std::path::absolute(directory.join(child)).map_err(|e| e.to_string())?)
        .spawn()
        .map_err(|e| format!("打开 {} 失败：{e}", path.display()))?;
    Ok(())
}

#[tauri::command]
pub(crate) async fn workspace_read(directory: PathBuf, key: String) -> Result<Response, String> {
    let base = root(&directory)?;
    if key == "project.json" {
        for name in ["sources", "captures", "gallery", "references"] {
            folder(&base, name)?;
        }
    }
    let path = file(&base, &key)?;
    fs::read(path)
        .map(Response::new)
        .map_err(|e| format!("无法读取 {key}：{e}"))
}

#[derive(Deserialize)]
struct Target {
    directory: PathBuf,
    key: String,
    revision: Option<String>,
}

pub(crate) fn save(
    directory: &Path,
    key: String,
    bytes: &[u8],
    revision: Option<String>,
) -> Result<(), String> {
    write(
        Target {
            directory: directory.to_owned(),
            key,
            revision,
        },
        bytes,
    )
}

fn write(target: Target, bytes: &[u8]) -> Result<(), String> {
    let _lock = LOCK.lock().map_err(|e| e.to_string())?;
    let base = root(&target.directory)?;
    let path = file(&base, &target.key)?;
    let mut tmp =
        NamedTempFile::new_in(path.parent().ok_or("缺少父目录")?).map_err(|e| e.to_string())?;
    tmp.write_all(bytes).map_err(|e| e.to_string())?;
    tmp.as_file().sync_all().map_err(|e| e.to_string())?;
    if let Some(rev) = target.revision {
        if target.key != "project.json" {
            return Err("只能更新项目索引".into());
        }
        let old: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
        if old["format"] != "FrameSift/1" || old["revision"] != rev {
            return Err("项目已改变，请重新打开工作区".into());
        }
        tmp.persist(path).map_err(|e| e.to_string())?;
    } else {
        tmp.persist_noclobber(path).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn workspace_write(request: Request<'_>) -> Result<(), String> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("缺少工作区数据".into());
    };
    let data = data.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let end = data
            .iter()
            .position(|&b| b == 10)
            .ok_or("缺少工作区文件头")?;
        let target: Target = serde_json::from_slice(&data[..end]).map_err(|e| e.to_string())?;
        write(target, &data[end + 1..])
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_files_are_confined_and_versioned() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().to_owned();
        workspace_init(dir.clone()).unwrap();
        assert!(workspace_init(dir.clone()).is_err());
        let target = |key: &str, revision: Option<&str>| Target {
            directory: dir.clone(),
            key: key.into(),
            revision: revision.map(String::from),
        };
        let data = br#"{"format":"FrameSift/1","revision":"one"}"#;
        write(target("project.json", None), data).unwrap();
        assert!(write(target("project.json", None), data).is_err());
        assert!(write(target("project.json", Some("old")), data).is_err());
        assert!(write(target("gallery/../project.json", None), data).is_err());
        let key = "captures/12345678-1234-1234-1234-123456789abc.png";
        write(target(key, None), b"frame").unwrap();
        assert!(write(target(key, None), b"overwrite").is_err());
        assert_eq!(fs::read(dir.join(key)).unwrap(), b"frame");
        write(target("project.json", Some("one")), b"{}").unwrap();
        assert_eq!(fs::read(dir.join("project.json")).unwrap(), b"{}");
    }
}
