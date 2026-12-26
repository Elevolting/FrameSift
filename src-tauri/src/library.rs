use crate::{
    review_inputs::{image, read_image, regular},
    workspace,
};
use std::path::{Component, Path, PathBuf};
use tauri::ipc::Response;
use walkdir::WalkDir;

pub(crate) fn reserved(name: &str) -> bool {
    [
        ".framesift",
        ".web-review",
        "__MACOSX",
        ".git",
        ".framesift-plans",
    ]
    .iter()
    .any(|key| name.eq_ignore_ascii_case(key))
}

pub(crate) fn scan(directory: &Path) -> Result<Vec<String>, String> {
    Ok(scan_tree(directory)?.0)
}

fn scan_tree(directory: &Path) -> Result<(Vec<String>, Vec<String>), String> {
    let mut folders = Vec::new();
    let base = workspace::root(directory)?;
    let mut files = Vec::new();
    for entry in WalkDir::new(&base).into_iter().filter_entry(|entry| {
        entry.depth() == 0 || !entry.file_name().to_str().is_some_and(reserved)
    }) {
        let entry = entry.map_err(|e| format!("扫描 {} 失败：{e}", directory.display()))?;
        if entry.depth() == 0 || entry.file_type().is_symlink() {
            continue;
        }
        let key = entry
            .path()
            .strip_prefix(&base)
            .map_err(|e| e.to_string())?
            .to_str()
            .ok_or("文件名编码无效")?
            .replace('\\', "/");
        if entry.file_type().is_dir() {
            folders.push(key);
        } else if entry.file_type().is_file()
            && (image(&key) || key.to_ascii_lowercase().ends_with(".txt"))
        {
            files.push(key);
        }
    }
    Ok((files, folders))
}

#[derive(serde::Serialize)]
pub(crate) struct Listing {
    files: Vec<crate::plan::Entry>,
    folders: Vec<String>,
}

#[tauri::command]
pub(crate) async fn library_list(directory: PathBuf) -> Result<Listing, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (keys, folders) = scan_tree(&directory)?;
        let files =
            crate::plan::entries_for(directory, keys, &mut std::collections::HashSet::new())?;
        Ok(Listing { files, folders })
    })
    .await
    .map_err(|e| format!("扫描中断：{e}"))?
}

pub(crate) fn resolve(directory: &Path, key: &str) -> Result<PathBuf, String> {
    let base = workspace::root(directory)?;
    if !image(key)
        || key.contains(':')
        || Path::new(key)
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err(format!("图库图片路径无效：{key}"));
    }
    let file = base.join(key.replace('/', std::path::MAIN_SEPARATOR_STR));
    if file.canonicalize().map_err(|e| format!("{key}：{e}"))? != file || !file.is_file() {
        return Err(format!("图片已移动或为链接：{key}"));
    }
    Ok(file)
}

#[tauri::command]
pub(crate) async fn library_read(
    directory: PathBuf,
    key: String,
    caption: bool,
    expected: Option<String>,
) -> Result<Response, String> {
    let path = resolve(&directory, &key)?;
    if let Some(id) = expected {
        crate::plan::verify(&path, &id)?;
    }
    if caption {
        let text = path.with_extension("txt");
        let mut file = regular(&text)?;
        let mut bytes = Vec::new();
        use std::io::Read;
        file.by_ref()
            .take(1048577)
            .read_to_end(&mut bytes)
            .map_err(|e| format!("{key}：{e}"))?;
        if bytes.len() > 1048576 {
            return Err(format!("{key} 配对文本超过 1 MiB"));
        }
        return Ok(Response::new(bytes));
    }
    Ok(Response::new(read_image(regular(&path)?, &key)?))
}

#[tauri::command]
pub(crate) fn library_reveal(directory: PathBuf, key: String) -> Result<(), String> {
    resolve(&directory, &key)?;
    reveal(&directory.join(key.replace('/', std::path::MAIN_SEPARATOR_STR)))
}

#[cfg(windows)]
pub(crate) fn reveal(path: &Path) -> Result<(), String> {
    use std::{
        os::windows::ffi::OsStrExt,
        ptr::{null, null_mut},
    };
    use windows_sys::Win32::{
        System::Com::{CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED},
        UI::Shell::{SHOpenFolderAndSelectItems, SHParseDisplayName},
    };
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut pidl = null_mut();
    // The UTF-16 buffer outlives both calls. The shell owns no PIDL after this block.
    let result = unsafe {
        let init = CoInitializeEx(null(), COINIT_APARTMENTTHREADED as u32);
        if init < 0 {
            return Err(format!("初始化资源管理器失败：{init:#x}"));
        }
        let parsed = SHParseDisplayName(wide.as_ptr(), null_mut(), &mut pidl, 0, null_mut());
        let status = if parsed < 0 {
            parsed
        } else {
            let opened = SHOpenFolderAndSelectItems(pidl, 0, null(), 0);
            CoTaskMemFree(pidl.cast());
            opened
        };
        CoUninitialize();
        status
    };
    if result < 0 {
        return Err(format!("无法定位 {}：{result:#x}", path.display()));
    }
    Ok(())
}

#[cfg(not(windows))]
pub(crate) fn reveal(path: &Path) -> Result<(), String> {
    Err(format!("仅支持 Windows 资源管理器定位：{}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scan_only_regular_images_and_text_inside_folder() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for sub in ["素材", ".framesift"] {
            std::fs::create_dir(root.join(sub)).unwrap();
            std::fs::write(
                root.join(sub).join("A.PNG"),
                include_bytes!("../icons/icon.png"),
            )
            .unwrap();
        }
        std::fs::write(root.join("素材/A.txt"), "sample").unwrap();
        std::fs::write(root.join("other.json"), "{}").unwrap();
        let mut files = scan(root).unwrap();
        files.sort();
        assert_eq!(files, ["素材/A.PNG", "素材/A.txt"]);
        assert!(resolve(root, "素材/A.PNG").is_ok());
        for key in [
            "../素材/A.PNG",
            "素材/A.txt",
            "素材/A.PNG:ads.png",
            "C:/other.png",
        ] {
            assert!(resolve(root, key).is_err());
        }
    }
}
