use serde::Deserialize;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use tauri::ipc::{InvokeBody, Request};
use tempfile::NamedTempFile;
use zip::ZipArchive;

pub(crate) const TARGET: usize = 40;

#[derive(Deserialize)]
pub(crate) struct Output {
    pub directory: PathBuf,
    pub tag: String,
    pub prefix: String,
}

fn destination(root: &Path, child: &str) -> Result<PathBuf, String> {
    if !root.is_absolute() || !root.is_dir() {
        return Err(format!("请先选择输出目录：{}", root.display()));
    }
    let path = root.join(child);
    fs::create_dir_all(&path).map_err(|e| format!("创建 {} 失败：{e}", path.display()))?;
    let parent = root.canonicalize().map_err(|e| e.to_string())?;
    if path.canonicalize().map_err(|e| e.to_string())? != parent.join(child) {
        return Err(format!("输出目录不能重定向：{}", path.display()));
    }
    Ok(path)
}

fn save(output: Output, data: &[u8]) -> Result<PathBuf, String> {
    let mut temp = stage(&output.directory)?;
    temp.write_all(data)
        .map_err(|e| format!("暂存终审文件失败：{e}"))?;
    commit(output, temp)
}

pub(crate) fn stage(directory: &Path) -> Result<NamedTempFile, String> {
    if !directory.is_absolute() || !directory.is_dir() {
        return Err(format!(
            "请指定已存在的绝对输出目录：{}",
            directory.display()
        ));
    }
    NamedTempFile::new_in(directory).map_err(|e| format!("创建终审临时文件失败：{e}"))
}

pub(crate) fn validate_tag(tag: &str) -> Result<(), String> {
    if tag.len() > 120
        || !tag.starts_with(|c: char| c.is_ascii_alphanumeric())
        || !tag
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_-()".contains(c))
        || crate::fs_export::invalid_review_name(tag)
    {
        return Err(format!("终审标签无效：{tag}"));
    }
    Ok(())
}

pub(crate) fn commit(output: Output, mut temp: NamedTempFile) -> Result<PathBuf, String> {
    let Output {
        directory,
        tag,
        prefix,
    } = output;
    crate::fs_export::check_label(&prefix)?;
    validate_tag(&tag)?;
    temp.as_file().sync_all().map_err(|e| e.to_string())?;
    let mut archive = ZipArchive::new(temp.as_file_mut()).map_err(|e| e.to_string())?;
    if archive.len() < 2 {
        return Err("导出至少需要一张图片和标签文本".into());
    }
    let last = archive.len() - 1;
    let mut count = 0;
    let mut can_caption = false;
    for i in 0..=last {
        let file = archive.by_index(i).map_err(|e| e.to_string())?;
        let valid = if i == last {
            file.name() == format!("{tag}.txt") && count > 0
        } else if can_caption && file.name() == format!("{prefix}_{count:04}.txt") {
            can_caption = false;
            !file.name().eq_ignore_ascii_case(&format!("{tag}.txt"))
        } else {
            count += 1;
            can_caption = true;
            file.name().rsplit_once('.').is_some_and(|(stem, ext)| {
                stem == format!("{prefix}_{count:04}")
                    && matches!(
                        ext,
                        "jpg" | "jpeg" | "png" | "webp" | "gif" | "bmp" | "avif"
                    )
            })
        };
        if !valid || !file.is_file() || file.compression() != zip::CompressionMethod::Stored {
            return Err(format!("终审输出条目无效：{}", file.name()));
        }
    }
    if count >= TARGET {
        let path = destination(&directory, "arch")?.join(format!("{tag}.zip"));
        drop(archive);
        temp.persist_noclobber(&path).map_err(|e| {
            format!(
                "写入 {} 失败，已有成果不会覆盖：{}",
                path.display(),
                e.error
            )
        })?;
        return Ok(path);
    }
    let parent = destination(&directory, "request")?;
    let path = parent.join(&tag);
    let temp = tempfile::tempdir_in(parent).map_err(|e| e.to_string())?;
    for i in 0..=last {
        let mut file = archive.by_index(i).map_err(|e| e.to_string())?;
        let mut image = fs::File::create_new(temp.path().join(file.name()))
            .map_err(|e| format!("创建 {} 失败：{e}", file.name()))?;
        io::copy(&mut file, &mut image).map_err(|e| format!("写入 {} 失败：{e}", file.name()))?;
    }
    if path.try_exists().map_err(|e| e.to_string())? {
        return Err(format!(
            "成果已存在，请更改标签或输出目录：{}",
            path.display()
        ));
    }
    fs::rename(temp.path(), &path).map_err(|e| format!("写入 {} 失败：{e}", path.display()))?;
    Ok(path)
}

#[tauri::command]
pub(crate) async fn export_review(request: Request<'_>) -> Result<PathBuf, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("缺少终审数据".into());
    };
    let split = bytes
        .iter()
        .position(|b| *b == b'\n')
        .ok_or("缺少终审路径")?;
    let output: Output = serde_json::from_slice(&bytes[..split]).map_err(|e| e.to_string())?;
    let data = bytes[split + 1..].to_vec();
    tauri::async_runtime::spawn_blocking(move || save(output, &data))
        .await
        .map_err(|e| format!("终审导出中断：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use zip::write::SimpleFileOptions;

    #[test]
    fn review_routes_at_forty_and_preserves_existing_files() {
        let root = tempfile::tempdir().unwrap();
        let output = || Output {
            directory: root.path().into(),
            tag: "demo_shapes".into(),
            prefix: "测试项目".into(),
        };
        for count in [2, 39, 40, 41] {
            let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
            let opts =
                SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
            for n in 1..=count {
                zip.start_file(format!("测试项目_{n:04}.png"), opts)
                    .unwrap();
                zip.write_all(include_bytes!("../icons/icon.png")).unwrap();
                if n % 2 == 0 {
                    zip.start_file(format!("测试项目_{n:04}.txt"), opts).unwrap();
                    zip.write_all(b"caption").unwrap();
                }
            }
            zip.start_file("demo_shapes.txt", opts).unwrap();
            zip.write_all(b"demo_shapes").unwrap();
            let bytes = zip.finish().unwrap().into_inner();
            let dir = tempfile::tempdir_in(root.path()).unwrap();
            let target = || Output {
                directory: dir.path().into(),
                ..output()
            };
            let path = save(target(), &bytes).unwrap();
            if count < 40 {
                assert!(path.ends_with("request/demo_shapes"));
                assert_eq!(fs::read_dir(&path).unwrap().count(), count + count / 2 + 1);
            } else {
                assert!(path.ends_with("arch/demo_shapes.zip"));
                assert_eq!(fs::read(&path).unwrap(), bytes);
            }
            assert!(save(target(), &bytes).is_err());
        }
    }
}
