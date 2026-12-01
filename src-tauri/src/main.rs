#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ffmpeg;
mod fs_export;
mod http;

use tauri::{Manager, RunEvent};

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            app.manage(ffmpeg::VideoSession::new()?);
            app.manage(http::HttpState::new()?);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            ffmpeg::detect_ffmpeg,
            ffmpeg::prepare_video,
            ffmpeg::release_video,
            ffmpeg::crop_source_frame,
            http::ai_http_post,
            http::cancel_ai_http_post,
            fs_export::export_frame_pair,
        ])
        .build(tauri::generate_context!())
        .expect("FrameSift could not start the desktop application")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                if let Err(error) = app.state::<ffmpeg::VideoSession>().shutdown() {
                    eprintln!("FrameSift video cache cleanup failed: {error}");
                }
            }
        });
}
