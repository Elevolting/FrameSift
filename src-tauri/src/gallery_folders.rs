use crate::{fs_export, library, workspace};
use same_file::Handle;
use std::{collections::HashMap, fs, path::PathBuf, sync::Mutex};

#[derive(Default)]
pub(crate) struct Folders(Mutex<HashMap<String, (PathBuf, Handle)>>);

impl Folders {
    fn create(&self, directory: PathBuf, name: String) -> Result<String, String> {
        if name.trim() != name || fs_export::invalid_review_name(&name) || library::reserved(&name)
        {
            return Err("请输入有效的单层文件夹名称，不能使用保留名或路径分隔符。".into());
        }
        let path = workspace::root(&directory)?.join(name);
        let mut history = self.0.lock().map_err(|_| "无法获取新建文件夹记录")?;
        fs::create_dir(&path).map_err(|e| format!("新建 {} 失败：{e}", path.display()))?;
        let handle = Handle::from_path(&path)
            .map_err(|e| format!("已创建 {}，无法记录撤销信息：{e}", path.display()))?;
        let token = uuid::Uuid::new_v4().to_string();
        history.insert(token.clone(), (path, handle));
        Ok(token)
    }

    fn undo(&self, token: &str) -> Result<(), String> {
        let mut history = self.0.lock().map_err(|_| "无法获取新建文件夹记录")?;
        let (path, original) = history.get(token).ok_or("找不到这次新建记录")?;
        let current = Handle::from_path(path)
            .map_err(|e| format!("无法确认原文件夹 {}：{e}", path.display()))?;
        if &current != original || workspace::root(path)? != *path {
            return Err(format!(
                "文件夹已移动或被替换，无法撤销：{}",
                path.display()
            ));
        }
        // Never recurse. The filesystem rejects a folder that now contains any entry.
        fs::remove_dir(path)
            .map_err(|e| format!("只能撤销新建的空文件夹 {}：{e}", path.display()))?;
        history.remove(token);
        Ok(())
    }
}

#[tauri::command]
pub(crate) fn create_folder(
    state: tauri::State<'_, Folders>,
    directory: PathBuf,
    name: String,
) -> Result<String, String> {
    state.create(directory, name)
}

#[tauri::command]
pub(crate) fn undo_folder(state: tauri::State<'_, Folders>, token: String) -> Result<(), String> {
    state.undo(&token)
}

#[tauri::command]
pub(crate) fn forget_folder_undo(
    state: tauri::State<'_, Folders>,
    token: String,
) -> Result<(), String> {
    state
        .0
        .lock()
        .map_err(|_| "无法获取新建文件夹记录")?
        .remove(&token);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_undo_the_original_empty_directory() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let folders = Folders::default();
        for invalid in ["", "..", "../a", "a/b", "NUL", ".GIT", "a."] {
            assert!(folders.create(root.into(), invalid.into()).is_err());
        }
        let token = folders.create(root.into(), "样图".into()).unwrap();
        let path = root.join("样图");
        assert!(folders.create(root.into(), "样图".into()).is_err());
        fs::write(path.join("x.txt"), "data").unwrap();
        assert!(folders.undo(&token).is_err());
        assert_eq!(fs::read(path.join("x.txt")).unwrap(), b"data");
        fs::rename(&path, root.join("original")).unwrap();
        fs::create_dir(&path).unwrap();
        assert!(folders.undo(&token).is_err());
        assert!(path.is_dir());
        let empty = folders.create(root.into(), "空目录".into()).unwrap();
        folders.undo(&empty).unwrap();
        assert!(!root.join("空目录").exists());
        assert!(folders.undo(&empty).is_err());
    }
}
