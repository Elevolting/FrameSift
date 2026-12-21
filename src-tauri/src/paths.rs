use crate::workspace::{file, folder, root, workspace_init};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;
use uuid::Uuid;

const PRIVATE: &str = ".framesift";

fn is_project(dir: &Path) -> Result<bool, String> {
    if dir.join("project.json").is_dir() {
        return Ok(false);
    }
    let index = file(dir, "project.json")?;
    if !index.try_exists().map_err(|e| e.to_string())? {
        return Ok(false);
    }
    let bytes = fs::read(&index).map_err(|e| format!("读取 {} 失败：{e}", index.display()))?;
    Ok(serde_json::from_slice::<serde_json::Value>(&bytes)
        .is_ok_and(|v| v["format"] == "FrameSift/1"))
}

// The selected source directory can also contain unrelated files named project.json or dataset.
#[tauri::command]
pub(crate) fn workspace_resolve(directory: PathBuf, create: bool) -> Result<PathBuf, String> {
    let base = root(&directory)?;
    if is_project(&base)? {
        return Ok(directory);
    }
    if base.join(PRIVATE).try_exists().map_err(|e| e.to_string())? {
        let child = folder(&base, PRIVATE)?;
        if !is_project(&child)? {
            return Err(
                "已有 .framesift 未包含有效索引，已保留原目录。请检查或选择其他工作区".into(),
            );
        }
        return Ok(directory.join(PRIVATE));
    }
    if !create {
        return Err("未找到 FrameSift 项目，请使用「选择工作区」初始化".into());
    }
    let occupied = fs::read_dir(&base)
        .map_err(|e| e.to_string())?
        .next()
        .is_some();
    let data = if occupied {
        fs::create_dir(base.join(PRIVATE)).map_err(|e| format!("创建 .framesift 失败：{e}"))?;
        directory.join(PRIVATE)
    } else {
        directory
    };
    workspace_init(data.clone())?;
    let doc = serde_json::json!({"format":"FrameSift/1","id":Uuid::new_v4().to_string(),
        "revision":Uuid::new_v4().to_string(),"roles":[],"sources":[],"gallery":[]});
    crate::workspace::save(
        &data,
        "project.json".into(),
        doc.to_string().as_bytes(),
        None,
    )?;
    Ok(data)
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub(crate) struct Paths {
    pub dataset: PathBuf,
    pub exports: PathBuf,
    pub cache: PathBuf,
}

#[derive(Serialize, Deserialize)]
struct Preferences {
    base: PathBuf,
    paths: Paths,
}

#[derive(Deserialize, rmcp::schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(deny_unknown_fields)]
pub(crate) struct Update {
    /// Absolute paths to existing directories. Omit a field to leave it unchanged.
    pub dataset: Option<PathBuf>,
    pub exports: Option<PathBuf>,
    pub cache: Option<PathBuf>,
    /// Reset one destination to its managed default without moving any files.
    pub reset: Option<String>,
}

fn defaults(dir: &Path) -> Paths {
    Paths {
        dataset: dir.join("dataset"),
        exports: dir.join("exports"),
        cache: dir.join("cache"),
    }
}

fn config_path(base: &Path) -> Result<PathBuf, String> {
    let doc: serde_json::Value =
        serde_json::from_slice(&fs::read(file(base, "project.json")?).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
    let id =
        Uuid::parse_str(doc["id"].as_str().ok_or("缺少工作区 ID")?).map_err(|e| e.to_string())?;
    let local = std::env::var_os("LOCALAPPDATA").ok_or("未找到 LOCALAPPDATA")?;
    Ok(PathBuf::from(local)
        .join("FrameSift")
        .join("paths")
        .join(format!("{id}.json")))
}

fn writable(path: &Path) -> Result<(), String> {
    root(path)?;
    NamedTempFile::new_in(path)
        .map_err(|e| format!("无法写入 {}：{e}", path.display()))?
        .close()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn workspace_paths(directory: PathBuf, update: Option<Update>) -> Result<Paths, String> {
    let base = root(&directory)?;
    let config = config_path(&base)?;
    let mut paths = defaults(&directory);
    if config.try_exists().map_err(|e| e.to_string())? {
        let saved: Preferences =
            serde_json::from_slice(&fs::read(&config).map_err(|e| e.to_string())?)
                .map_err(|e| format!("目录配置损坏 {}：{e}", config.display()))?;
        if saved.base == base {
            paths = saved.paths;
        }
    }
    if let Some(changes) = update {
        let standard = defaults(&directory);
        match changes.reset.as_deref() {
            Some("dataset") => paths.dataset = standard.dataset,
            Some("exports") => paths.exports = standard.exports,
            Some("cache") => paths.cache = standard.cache,
            Some(_) => return Err("reset 只能是 dataset、exports 或 cache".into()),
            None => {}
        }
        for (slot, new) in [
            (&mut paths.dataset, changes.dataset),
            (&mut paths.exports, changes.exports),
            (&mut paths.cache, changes.cache),
        ] {
            if let Some(dir) = new {
                writable(&dir)?;
                *slot = dir;
            }
        }
        let parent = config.parent().ok_or("缺少本机配置目录")?;
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        let mut temp = NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
        let data = Preferences {
            base: base.clone(),
            paths: paths.clone(),
        };
        temp.write_all(&serde_json::to_vec_pretty(&data).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        temp.persist(config).map_err(|e| e.to_string())?;
    }
    Ok(paths)
}

pub(crate) fn ensure(data: &Path, path: &Path, name: &str) -> Result<(), String> {
    if path == data.join(name) {
        let base = root(data)?;
        if !base.join(name).try_exists().map_err(|e| e.to_string())? {
            fs::create_dir(base.join(name)).map_err(|e| format!("创建 {name} 失败：{e}"))?;
        }
        folder(&base, name)?;
    }
    writable(path)
}

#[tauri::command]
pub(crate) fn workspace_destination(directory: PathBuf, name: String) -> Result<PathBuf, String> {
    let paths = workspace_paths(directory.clone(), None)?;
    let path = match name.as_str() {
        "dataset" => paths.dataset,
        "exports" => paths.exports,
        "cache" => paths.cache,
        _ => return Err("工作区目录类型无效".into()),
    };
    ensure(&directory, &path, &name)?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn existing_media_and_foreign_project_are_untouched() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().to_owned();
        fs::write(dir.join("project.json"), b"other").unwrap();
        fs::create_dir(dir.join("dataset")).unwrap();
        let data = workspace_resolve(dir.clone(), true).unwrap();
        assert_eq!(data, dir.join(PRIVATE));
        assert_eq!(workspace_resolve(dir.clone(), false).unwrap(), data);
        assert_eq!(fs::read(dir.join("project.json")).unwrap(), b"other");
        assert_eq!(fs::read_dir(dir.join("dataset")).unwrap().count(), 0);
        assert_eq!(
            workspace_destination(data.clone(), "cache".into()).unwrap(),
            data.join("cache")
        );
    }
}
