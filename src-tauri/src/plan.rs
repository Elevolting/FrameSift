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
    directory: PathBuf,
    key: String,
    id: String,
    caption: bool,
}

#[derive(Deserialize)]
pub(crate) struct Approved {
    entry: Entry,
    crop: Option<Rect>,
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

fn identity(path: &Path) -> Result<(String, bool), String> {
    let txt = path.with_extension("txt");
    let caption = txt.try_exists().map_err(|e| e.to_string())?;
    let text = if caption { stamp(&txt)? } else { String::new() };
    let key = format!("{}\n{}\n{text}", path.display(), stamp(path)?);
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

fn list(directories: Vec<PathBuf>) -> Result<Vec<Entry>, String> {
    let mut seen = HashSet::new();
    let mut entries = Vec::new();
    for directory in directories {
        let base = workspace::root(&directory)?;
        let mut keys = library::scan(&directory)?;
        keys.sort();
        for key in keys.into_iter().filter(|k| image(k)) {
            let path = base.join(key.replace('/', std::path::MAIN_SEPARATOR_STR));
            if !seen.insert(path.clone()) {
                continue;
            }
            let (id, caption) = identity(&path)?;
            entries.push(Entry {
                directory: directory.clone(),
                key,
                id,
                caption,
            });
        }
    }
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

fn export(directory: PathBuf, name: String, items: Vec<Approved>) -> Result<PathBuf, String> {
    fs_export::check_label(&name)?;
    if items.is_empty() {
        return Err("没有通过项".into());
    }
    let base = workspace::root(&directory)?;
    let target = base.join(&name);
    if target.try_exists().map_err(|e| e.to_string())? {
        return Err(format!("目标已存在，请换一个文件夹名：{name}"));
    }
    let temp = tempfile::tempdir_in(&base).map_err(|e| e.to_string())?;
    let mut used = HashSet::new();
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
        let mut unique = stem.to_string();
        let mut n = 1;
        while !used.insert(unique.to_lowercase()) {
            n += 1;
            unique = format!("{stem}_{n}");
        }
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
    fs::rename(temp.path(), &target).map_err(|e| format!("写入 {} 失败：{e}", target.display()))?;
    Ok(directory.join(name))
}

#[tauri::command]
pub(crate) async fn plan_export(
    directory: PathBuf,
    name: String,
    items: Vec<Approved>,
) -> Result<PathBuf, String> {
    tauri::async_runtime::spawn_blocking(move || export(directory, name, items))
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
        let run = |name: &str| export(dir.into(), name.into(), selected());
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
        assert!(run("最终训练集").is_err());
        assert!(run("../越界").is_err());
        fs::write(dir.join("二/a.txt"), "changed").unwrap();
        assert!(run("未完成").is_err());
        assert!(!dir.join("未完成").exists());
    }
}
