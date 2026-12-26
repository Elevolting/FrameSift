use crate::{plan, review_inputs::image};
use std::path::PathBuf;

#[tauri::command]
pub fn import_paths(paths: Vec<PathBuf>) -> Result<Vec<plan::Entry>, String> {
    let mut files = Vec::new();
    for path in paths {
        let key = path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or("文件名无效")?;
        if key.to_lowercase().ends_with(".txt") {
            continue;
        }
        if !image(key) {
            return Err(format!("请只选择图片或配对 TXT：{}", path.display()));
        }
        let parent = path.parent().ok_or("缺少来源目录")?.to_owned();
        files.push(plan::entry(parent, key.to_owned())?);
    }
    if files.is_empty() {
        return Err("没有可粘贴的图片".into());
    }
    Ok(files)
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::{
        ffi::OsString,
        os::windows::ffi::{OsStrExt, OsStringExt},
        ptr,
    };
    use windows_sys::Win32::{
        Foundation::{GlobalFree, HWND},
        System::{DataExchange::*, Memory::*},
        UI::Shell::{DragQueryFileW, DROPFILES},
    };
    const FILES: u32 = 15;
    struct Clipboard;
    impl Drop for Clipboard {
        fn drop(&mut self) {
            unsafe {
                CloseClipboard();
            }
        }
    }
    fn open(hwnd: HWND) -> Result<Clipboard, String> {
        if unsafe { OpenClipboard(hwnd) } == 0 {
            return Err("剪贴板正在使用，请稍后重试".into());
        }
        Ok(Clipboard)
    }
    pub fn sequence() -> u32 {
        unsafe { GetClipboardSequenceNumber() }
    }
    pub fn read() -> Result<Vec<PathBuf>, String> {
        let _clip = open(ptr::null_mut())?;
        // The shell owns this handle until CloseClipboard. Read only CF_HDROP.
        unsafe {
            let h = GetClipboardData(FILES);
            if h.is_null() {
                return Err("请先在资源管理器复制图片".into());
            }
            decode_drop(h)
        }
    }

    unsafe fn decode_drop(
        h: windows_sys::Win32::Foundation::HANDLE,
    ) -> Result<Vec<PathBuf>, String> {
        unsafe {
            let count = DragQueryFileW(h, u32::MAX, ptr::null_mut(), 0);
            let mut paths = Vec::new();
            for i in 0..count {
                let len = DragQueryFileW(h, i, ptr::null_mut(), 0);
                let mut buf = vec![0u16; len as usize + 1];
                if len == 0 || DragQueryFileW(h, i, buf.as_mut_ptr(), len + 1) != len {
                    return Err("无法读取剪贴板路径".into());
                }
                paths.push(PathBuf::from(OsString::from_wide(&buf[..len as usize])));
            }
            Ok(paths)
        }
    }

    pub fn write(window: tauri::WebviewWindow, paths: Vec<PathBuf>) -> Result<u32, String> {
        let owner = window.hwnd().map_err(|e| e.to_string())?.0;
        let _clip = open(owner)?;
        let block = encode_drop(&paths)?;
        unsafe {
            if EmptyClipboard() == 0 || SetClipboardData(FILES, block).is_null() {
                GlobalFree(block);
                return Err("写入系统剪贴板失败".into());
            }
        }
        drop(_clip);
        Ok(sequence())
    }

    fn encode_drop(paths: &[PathBuf]) -> Result<windows_sys::Win32::Foundation::HGLOBAL, String> {
        let mut names = Vec::new();
        for path in paths {
            names.extend(path.as_os_str().encode_wide());
            names.push(0);
        }
        names.push(0);
        let header = std::mem::size_of::<DROPFILES>();
        // The system takes ownership only if SetClipboardData succeeds.
        unsafe {
            let block = GlobalAlloc(GMEM_MOVEABLE, header + names.len() * 2);
            if block.is_null() {
                return Err("无法分配剪贴板内存".into());
            }
            let data = GlobalLock(block).cast::<u8>();
            if data.is_null() {
                GlobalFree(block);
                return Err("无法锁定剪贴板数据".into());
            }
            ptr::write_unaligned(
                data.cast::<DROPFILES>(),
                DROPFILES {
                    pFiles: header as u32,
                    fWide: 1,
                    ..Default::default()
                },
            );
            ptr::copy_nonoverlapping(
                names.as_ptr().cast::<u8>(),
                data.add(header),
                names.len() * 2,
            );
            GlobalUnlock(block);
            Ok(block)
        }
    }

    #[test]
    fn shell_roundtrip_without_changing_clipboard() {
        let names = vec![
            PathBuf::from(r"D:\测试 1\α.png"),
            PathBuf::from(r"D:\测试 1\α.txt"),
            PathBuf::from(r"D:\目录\图二.jpg"),
        ];
        let data = encode_drop(&names).unwrap();
        // The test keeps ownership of the block instead of publishing to the OS.
        unsafe {
            let result = decode_drop(data);
            GlobalFree(data);
            assert_eq!(result.unwrap(), names);
        }
    }
}

#[tauri::command]
pub fn clipboard_sequence() -> u32 {
    #[cfg(windows)]
    {
        platform::sequence()
    }
    #[cfg(not(windows))]
    {
        0
    }
}

#[tauri::command]
pub fn clipboard_read() -> Result<Vec<plan::Entry>, String> {
    #[cfg(windows)]
    {
        import_paths(platform::read()?)
    }
    #[cfg(not(windows))]
    {
        Err("仅支持 Windows".into())
    }
}

#[tauri::command]
pub fn clipboard_write(
    window: tauri::WebviewWindow,
    files: Vec<plan::Entry>,
) -> Result<u32, String> {
    #[cfg(windows)]
    {
        if files.is_empty() {
            return Err("请选择图片".into());
        }
        let mut paths = Vec::new();
        for file in files {
            let src = crate::library::resolve(&file.directory, &file.key)?;
            plan::verify(&src, &file.id)?;
            let path = file.directory.join(file.key.replace('/', "\\"));
            if file.caption {
                paths.push(path.with_extension("txt"))
            }
            paths.push(path);
        }
        platform::write(window, paths)
    }
    #[cfg(not(windows))]
    {
        Err("仅支持 Windows".into())
    }
}
