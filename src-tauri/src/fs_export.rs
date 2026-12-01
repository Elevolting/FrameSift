use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs::{self, File},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::ipc::{InvokeBody, Request};
use thiserror::Error;

static EXPORT_LOCK: Mutex<()> = Mutex::new(());
const PNG_MAGIC: &[u8] = b"\x89PNG\r\n\x1a\n";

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
    role: String,
    stem: String,
    caption: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FramePair {
    png_path: PathBuf,
    txt_path: PathBuf,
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
        .map_err(|source| io_error("列出角色目录", directory, source))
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

fn export(destination: Destination, png: &[u8]) -> Result<FramePair, ExportError> {
    if !png.starts_with(PNG_MAGIC) {
        return Err(ExportError::Invalid("待导出的图像缺少 PNG 文件签名".into()));
    }
    component(&destination.role, "角色目录")?;
    component(&destination.stem, "文件名")?;
    if !destination.directory.is_absolute() {
        return Err(ExportError::Invalid(format!(
            "导出目录「{}」须为绝对路径",
            destination.directory.display()
        )));
    }
    let _guard = EXPORT_LOCK
        .lock()
        .map_err(|_| ExportError::Invalid("导出目录写入锁已损坏".into()))?;
    let root = destination
        .directory
        .canonicalize()
        .map_err(|source| io_error("打开导出根目录", &destination.directory, source))?;
    let sub = root.join(&destination.role);
    match fs::create_dir(&sub) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(source) => return Err(io_error("创建角色目录", &sub, source)),
    }
    let directory = sub
        .canonicalize()
        .map_err(|source| io_error("打开角色目录", &sub, source))?;
    if directory.parent() != Some(root.as_path()) {
        return Err(ExportError::Invalid(format!(
            "角色目录「{}」解析到了导出目录之外",
            sub.display()
        )));
    }
    loop {
        let name = allocate(&destination.stem, &names(&directory)?);
        let png_path = directory.join(format!("{name}.png"));
        let txt_path = directory.join(format!("{name}.txt"));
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
            .write_all(destination.caption.as_bytes())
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
            png_path: destination
                .directory
                .join(&destination.role)
                .join(format!("{name}.png")),
            txt_path: destination
                .directory
                .join(&destination.role)
                .join(format!("{name}.txt")),
        });
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reserves_both_extensions_case_insensitively() {
        let occupied = HashSet::from(["frame.png".into(), "frame (1).txt".into()]);
        assert_eq!(allocate("Frame", &occupied), "Frame (2)");
        assert_eq!(allocate("Frame", &HashSet::new()), "Frame");
        assert!(component("..", "目录").is_err());
    }
}
