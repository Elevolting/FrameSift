#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ffmpeg;
mod fs_export;
mod http;
mod mcp;
mod paths;
mod review;
mod review_state;
mod review_inputs;
mod review_actions;
mod workspace;
mod library;
mod gallery_folders;
mod organize;
mod dataset;
mod clipboard;
mod gallery_files;
mod plan;
mod shared_plan;

use tauri::{Manager, RunEvent};

fn main() {
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--mcp")) {
        if let Err(error) = mcp::serve() {
            eprintln!("FrameSift MCP: {error}");
            std::process::exit(1);
        }
        return;
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            app.manage(plan::Exports::default());
            app.manage(gallery_folders::Folders::default());
            app.manage(organize::History::default());
            app.manage(dataset::ThumbCache(app.path().app_cache_dir()?.join("thumbnails-v2")));
            app.manage(ffmpeg::VideoSession::new()?);
            app.manage(http::HttpState::new()?);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            ffmpeg::detect_ffmpeg,
            ffmpeg::prepare_video,
            ffmpeg::cancel_video_job,
            ffmpeg::sample_video_frames,
            ffmpeg::release_video,
            ffmpeg::crop_source_frame,
            ffmpeg::crop_source_frame_with_provenance,
            ffmpeg::crop_source_frames_batch,
            http::ai_http_post,
            http::cancel_ai_http_post,
            fs_export::export_frame_pair,
            fs_export::save_zip_as,
            fs_export::save_project_zip,
            review::export_review,
            review_state::review_read,
            review_state::review_write,
            paths::workspace_resolve,
            paths::workspace_paths,
            paths::workspace_destination,
            workspace::workspace_read,
            workspace::workspace_write,
            workspace::workspace_open,
            shared_plan::shared_begin,
            shared_plan::shared_publish,
            shared_plan::shared_list,
            shared_plan::shared_open,
            plan::plan_list,
            plan::refresh_entries,
            plan::plan_begin,
            plan::plan_append,
            plan::plan_cancel,
            plan::plan_export,
            library::library_list,
            dataset::dataset_entry,
            dataset::dataset_reveal,
            dataset::dataset_audit,
            dataset::task_status,
            dataset::audit_page,
            dataset::cancel_task,
            dataset::caption_read,
            dataset::caption_update,
            dataset::thumbnail,
            clipboard::clipboard_write,
            clipboard::clipboard_read,
            clipboard::clipboard_sequence,
            clipboard::import_paths,
            organize::transfer_image,
            organize::transfer_png,
            organize::undo_transfer,
            organize::forget_transfers,
            organize::inspect_folders,
            organize::recycle_folders,
            organize::rename_folder,
            gallery_folders::create_folder,
            gallery_folders::undo_folder,
            gallery_folders::forget_folder_undo,
            library::library_read,
            library::library_reveal,
            gallery_files::gallery_matches,
            gallery_files::gallery_find,
            gallery_files::gallery_save,
            gallery_files::gallery_video,
            gallery_files::gallery_recycle,
            gallery_files::gallery_recycle_many,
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
