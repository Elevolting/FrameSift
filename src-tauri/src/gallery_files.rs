use crate::{
    library,
    review_inputs::{read_image, regular},
    review_state::digest,
    workspace,
};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
};
use tauri::ipc::{InvokeBody, Request};

#[derive(serde::Deserialize)]
struct Record {
    created_at: i64,
    file_name: String,
}

fn matches(directory: &Path, key: &str, size: u64, hash: &str) -> Result<bool, String> {
    if !key.to_lowercase().ends_with(".png") {
        return Ok(false);
    }
    if !directory
        .join(key)
        .try_exists()
        .map_err(|e| e.to_string())?
    {
        return Ok(false);
    }
    let path = library::resolve(directory, key)?;
    if fs::metadata(&path).map_err(|e| e.to_string())?.len() != size {
        return Ok(false);
    }
    Ok(digest(&read_image(regular(&path)?, key)?) == hash)
}

#[tauri::command]
pub(crate) fn gallery_matches(
    directory: PathBuf,
    key: String,
    size: u64,
    hash: String,
) -> Result<bool, String> {
    if !directory.is_absolute() {
        return Err("图片目录必须是绝对路径".into());
    }
    matches(&directory, &key, size, &hash)
}

fn lookup(
    directory: &Path,
    created: Option<i64>,
    size: u64,
    hash: &str,
) -> Result<Option<String>, String> {
    workspace::root(directory)?;
    if let Some(timestamp) = created {
        let manifest = directory.join("metadata.jsonl");
        if !manifest.try_exists().map_err(|e| e.to_string())? {
            return Ok(None);
        }
        let mut found = None;
        for line in BufReader::new(regular(&manifest)?).lines() {
            let line = line.map_err(|e| format!("读取导出清单失败：{e}"))?;
            if line.trim().is_empty() {
                continue;
            }
            let record: Record =
                serde_json::from_str(&line).map_err(|e| format!("导出清单无效：{e}"))?;
            if record.created_at == timestamp && matches(directory, &record.file_name, size, hash)?
            {
                found = Some(record.file_name);
            }
        }
        return Ok(found);
    }
    for key in library::scan(directory)? {
        if matches(directory, &key, size, hash)? {
            return Ok(Some(key));
        }
    }
    Ok(None)
}

#[tauri::command]
pub(crate) async fn gallery_find(
    directory: PathBuf,
    created: Option<i64>,
    size: u64,
    hash: String,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || lookup(&directory, created, size, &hash))
        .await
        .map_err(|e| format!("查找图片中断：{e}"))?
}

#[tauri::command]
pub(crate) fn gallery_save(request: Request<'_>) -> Result<String, String> {
    let InvokeBody::Raw(payload) = request.body() else {
        return Err("缺少图库 PNG 数据".into());
    };
    let split = payload
        .iter()
        .position(|b| *b == b'\n')
        .ok_or("缺少保存位置")?;
    let directory: PathBuf =
        serde_json::from_slice(&payload[..split]).map_err(|e| e.to_string())?;
    let png = &payload[split + 1..];
    if !png.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("保存的图片不是 PNG".into());
    }
    let base = workspace::root(&directory)?;
    let mut temp = tempfile::NamedTempFile::new_in(&base).map_err(|e| e.to_string())?;
    temp.write_all(png).map_err(|e| e.to_string())?;
    let stem = format!("FrameSift-{}", &digest(png)[..16]);
    let name = format!("{stem}.png");
    let target = base.join(&name);
    if target.try_exists().map_err(|e| e.to_string())? {
        if read_image(regular(&target)?, &name)? == png {
            return Ok(name);
        }
        return Err(format!("目标已有不同的同名图片：{name}"));
    }
    temp.persist_noclobber(target)
        .map_err(|e| format!("无法保存 {name}：{e}"))?;
    Ok(name)
}

#[tauri::command]
pub(crate) fn gallery_video(path: PathBuf) -> Result<(), String> {
    if !path.is_absolute() || !path.is_file() {
        return Err(format!("源视频已移动或不可用：{}", path.display()));
    }
    library::reveal(&path)
}

#[tauri::command]
pub(crate) fn gallery_recycle(directory: PathBuf, key: String, hash: String) -> Result<(), String> {
    let actual = library::resolve(&directory, &key)?;
    if digest(&read_image(regular(&actual)?, &key)?) != hash {
        return Err("图片内容已改变，请刷新后确认".into());
    }
    check_removable(&actual)?;
    recycle(&[directory.join(key.replace('/', std::path::MAIN_SEPARATOR_STR))])
}

pub(crate) fn check_removable(actual: &Path) -> Result<(), String> {
    if actual
        .components()
        .any(|part| part.as_os_str().eq_ignore_ascii_case(".framesift-plans"))
    {
        return Err("MCP 共享计划中的图片不能从外置图库删除".into());
    }
    let parent = actual.parent().ok_or("缺少图片目录")?;
    if let Some(base) = parent.parent() {
        if base.join("project.json").is_file()
            && ["gallery", "captures", "references"].iter().any(|p| {
                parent
                    .file_name()
                    .is_some_and(|name| name.eq_ignore_ascii_case(p))
            })
        {
            return Err("工作区管理的图片请使用「移出图库」，避免破坏项目索引".into());
        }
    }
    Ok(())
}

#[derive(serde::Deserialize)]
pub(crate) struct Selection {
    key: String,
    id: String,
}

#[tauri::command]
pub(crate) fn gallery_recycle_many(
    directory: PathBuf,
    items: Vec<Selection>,
) -> Result<(), String> {
    if items.is_empty() {
        return Err("未选择图片".into());
    }
    let mut paths = Vec::with_capacity(items.len());
    let mut seen = std::collections::HashSet::new();
    for item in items {
        let path = library::resolve(&directory, &item.key)?;
        check_removable(&path)?;
        crate::plan::verify(&path, &item.id)?;
        if !seen.insert(path) {
            return Err("存在重复路径，请重新选择".into());
        }
        paths.push(directory.join(item.key.replace('/', std::path::MAIN_SEPARATOR_STR)));
    }
    recycle(&paths)
}

#[cfg(windows)]
pub(crate) fn recycle(paths: &[PathBuf]) -> Result<(), String> {
    use windows::{
        core::{Result as WinResult, HSTRING},
        Win32::{
            System::Com::{
                CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
                COINIT_APARTMENTTHREADED,
            },
            UI::Shell::{
                FileOperation, IFileOperation, IShellItem, SHCreateItemFromParsingName,
                FOFX_RECYCLEONDELETE, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT,
                FOF_WANTNUKEWARNING,
            },
        },
    };
    if paths.iter().any(|path| !matches!(path.components().next(),Some(std::path::Component::Prefix(prefix)) if matches!(prefix.kind(),std::path::Prefix::Disk(_))))
    {
        return Err("仅支持本地磁盘回收站".into());
    }
    // Keep COM objects scoped to the initialized apartment and request recycling explicitly.
    let result = unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED)
            .ok()
            .map_err(|e| e.to_string())?;
        let task = (|| -> WinResult<bool> {
            let operation: IFileOperation =
                CoCreateInstance(&FileOperation, None, CLSCTX_INPROC_SERVER)?;
            operation.SetOperationFlags(
                FOFX_RECYCLEONDELETE
                    | FOF_ALLOWUNDO
                    | FOF_WANTNUKEWARNING
                    | FOF_NOCONFIRMATION
                    | FOF_SILENT
                    | FOF_NOERRORUI,
            )?;
            for path in paths {
                let item: IShellItem =
                    SHCreateItemFromParsingName(&HSTRING::from(path.as_os_str()), None)?;
                operation.DeleteItem(&item, None)?;
            }
            operation.PerformOperations()?;
            Ok(operation.GetAnyOperationsAborted()?.as_bool())
        })();
        CoUninitialize();
        task
    };
    if result.map_err(|e| format!("无法移入回收站：{e}"))? {
        return Err("回收操作中止，部分图片可能已移入回收站，请刷新目录核对".into());
    }
    for path in paths {
        if path.try_exists().map_err(|e| e.to_string())? {
            return Err(format!(
                "部分图片未回收，请刷新并检查文件是否被占用：{}",
                path.display()
            ));
        }
    }
    Ok(())
}

#[cfg(not(windows))]
pub(crate) fn recycle(_paths: &[PathBuf]) -> Result<(), String> {
    Err("回收站功能仅支持 Windows".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn batch_rejects_stale_selection_before_touching_other_images() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let png = include_bytes!("../icons/icon.png");
        for name in ["a.png", "b.png"] {
            fs::write(dir.join(name), png).unwrap();
        }
        let selection = crate::plan::entries_in(vec![dir.into()])
            .unwrap()
            .into_iter()
            .map(|entry| Selection {
                key: entry.key,
                id: entry.id,
            })
            .collect();
        fs::write(dir.join("b.png"), b"changed").unwrap();
        assert!(gallery_recycle_many(dir.into(), selection).is_err());
        assert!(dir.join("a.png").is_file());
        assert!(dir.join("b.png").is_file());
    }

    #[test]
    fn gallery_matches_content_and_timestamp_and_skips_missing_copies() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let data = include_bytes!("../icons/icon.png");
        fs::write(base.join("a.png"), data).unwrap();
        fs::write(base.join("metadata.jsonl"),"{\"created_at\":10,\"file_name\":\"a.png\"}\n{\"created_at\":10,\"file_name\":\"gone.png\"}\n").unwrap();
        let find = |created| lookup(base, created, data.len() as u64, &digest(data)).unwrap();
        assert_eq!(find(Some(10)).as_deref(), Some("a.png"));
        assert_eq!(find(Some(9)), None);
        assert_eq!(find(None).as_deref(), Some("a.png"));
        fs::write(base.join("a.png"), vec![0; data.len()]).unwrap();
        assert_eq!(find(Some(10)), None);
        assert!(gallery_recycle(base.into(), "a.png".into(), digest(data)).is_err());
        assert!(base.join("a.png").exists());
    }
}
