use crate::{
    ffmpeg::{local_frame, LocalFrame},
    fs_export, paths, review_actions as review, review_inputs,
    review_state::Rect,
    workspace, shared_plan,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use rmcp::{
    handler::server::{router::tool::ToolRouter, wrapper::Parameters},
    model::{CallToolResult, ContentBlock, ServerCapabilities, ServerConfig},
    schemars, tool, tool_router, ErrorData, ServerHandler, ServiceExt,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

#[derive(Deserialize, schemars::JsonSchema)]
struct Preview {
    /// Absolute local video path.
    video: PathBuf,
    /// Seconds from the first video frame.
    time: f64,
}

#[derive(Deserialize, schemars::JsonSchema)]
struct Capture {
    #[serde(flatten)]
    crop: Crop,
    /// Absolute project or media folder. Existing media stays intact; new indexes in populated folders use .framesift/.
    workspace: PathBuf,
}

#[derive(Deserialize, schemars::JsonSchema)]
struct ZipCapture {
    #[serde(flatten)]
    crop: Crop,
    /// Absolute path for a new .zip file in an existing directory.
    zip_path: PathBuf,
}

#[derive(Deserialize, schemars::JsonSchema)]
struct Reveal {
    /// Absolute path to an existing local file, such as the archive returned by crop_export_zip.
    path: PathBuf,
}

#[derive(Deserialize, schemars::JsonSchema)]
struct Crop {
    /// Absolute local video path.
    video: PathBuf,
    /// Seconds from the first video frame.
    time: f64,
    /// Source pixels measured from the top left after rotation.
    x: u32,
    y: u32,
    width: u32,
    height: u32,
    /// Character or subject name, used as a folder name.
    label: String,
    /// Training caption for the paired UTF-8 text file.
    caption: String,
}

pub(crate) fn project(path: &Path) -> Result<Value, String> {
    let base = workspace::root(path)?;
    let index = workspace::file(&base, "project.json")?;
    for name in ["gallery", "sources", "captures", "references"] {
        workspace::folder(&base, name)?;
    }
    let doc: Value = serde_json::from_slice(&fs::read(index).map_err(|e| e.to_string())?)
        .map_err(|e| format!("project.json 无效：{e}"))?;
    if doc["format"] != "FrameSift/1"
        || !["sources", "roles", "gallery"]
            .iter()
            .all(|k| doc[k].is_array())
        || !["id", "revision"]
            .iter()
            .all(|k| doc[k].as_str().is_some_and(|s| Uuid::parse_str(s).is_ok()))
    {
        return Err("目录中没有兼容的 FrameSift 项目".into());
    }
    Ok(doc)
}

struct Sample {
    frame: LocalFrame,
    name: String,
    bbox: [f64; 4],
    now: u64,
    destination: Value,
}

fn sample(input: &Crop) -> Result<Sample, String> {
    fs_export::check_label(&input.label)?;
    if input.caption.trim().is_empty() || input.label.trim().is_empty() {
        return Err("标签和描述不能为空".into());
    }
    let frame = local_frame(
        &input.video,
        input.time,
        Some([input.x, input.y, input.width, input.height]),
    )?;
    describe_frame(input, frame)
}

fn describe_frame(input: &Crop, frame: LocalFrame) -> Result<Sample, String> {
    let name = input
        .video
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("视频文件名无效")?;
    let [x, y, w, h] = frame.rect;
    let norm = |n: u32, total: u32| 1000.0 * f64::from(n) / f64::from(total);
    let bbox = [
        norm(y, frame.height),
        norm(x, frame.width),
        norm(y + h, frame.height),
        norm(x + w, frame.width),
    ];
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as u64;
    let destination = json!({"role":input.label,"stem":format!("frame_{now}"),
        "caption":input.caption,"manifest":{"role":input.label,"role_id":null,"source_name":name,"source_path":input.video,
        "time":input.time,"pts":frame.pts,"width":w,"height":h,"original_box":bbox,"final_box":bbox,
        "crop_path":"direct","edited":false,"uncertain":false,"created_at":now}});
    Ok(Sample {
        frame,
        name: name.to_owned(),
        bbox,
        now,
        destination,
    })
}

fn export_zip(ZipCapture { crop, zip_path }: ZipCapture) -> Result<Value, String> {
    let parent = fs_export::new_zip_parent(&zip_path)?;
    let Sample {
        frame, destination, ..
    } = sample(&crop)?;
    let bytes = fs_export::single_archive(parent, destination, &frame.png)
        .map_err(|e| format!("打包 {} 失败：{e}", zip_path.display()))?;
    fs_export::save_new_zip(&zip_path, &bytes)?;
    Ok(json!({"archive":zip_path,"pts":frame.pts,"rect":frame.rect}))
}

fn open_folder(path: &Path) -> Result<Value, String> {
    if !path.is_absolute() || !path.is_file() {
        return Err(format!(
            "请选择已存在的文件并提供绝对路径：{}",
            path.display()
        ));
    }
    let parent = path.parent().ok_or("缺少文件所在目录")?;
    crate::library::reveal(path)?;
    Ok(json!({"directory":parent}))
}

fn capture(
    Capture {
        crop: input,
        workspace,
    }: Capture,
) -> Result<Value, String> {
    let sample = sample(&input)?;
    if !workspace.is_absolute() {
        return Err("工作区必须是绝对路径".into());
    }
    if !workspace.try_exists().map_err(|e| e.to_string())? {
        fs::create_dir(&workspace).map_err(|e| format!("创建工作区失败：{e}"))?;
    }
    let data = paths::workspace_resolve(workspace.clone(), true)?;
    let path = &data;
    let output = paths::workspace_paths(data.clone(), None)?;
    paths::ensure(path, &output.dataset, "dataset")?;
    paths::ensure(path, &output.exports, "exports")?;
    paths::ensure(path, &output.cache, "cache")?;
    let (id, file) = store_sample(path, &input, &sample, "gallery")?;
    let Sample {
        frame,
        mut destination,
        ..
    } = sample;
    let prefix = project_prefix(&workspace)?;
    destination["prefix"] = json!(prefix);
    destination["directory"] = json!(output.dataset);
    let pair = fs_export::export_local(destination.clone(), &frame.png)
        .map_err(|e| format!("已存入图库 {id}，训练集写入失败：{e}"))?;
    destination["prefix"] = Value::Null;
    destination["stem"] = json!(pair
        .png_path
        .file_stem()
        .ok_or("缺少文件名")?
        .to_string_lossy());
    let zip = fs_export::single_archive(&output.cache, destination, &frame.png)
        .map_err(|e| format!("已写入图库和训练集，打包失败：{e}"))?;
    let archive = fs_export::project_zip(&output.exports, &prefix, &zip)
        .map_err(|e| format!("已写入图库和训练集，ZIP 写入失败：{e}"))?;
    Ok(
        json!({"workspace":workspace,"data":path,"image":path.join(file),"dataset":pair,"archive":archive,"cache":output.cache,"pts":frame.pts,"rect":frame.rect}),
    )
}

pub(crate) fn project_prefix(workspace: &Path) -> Result<String, String> {
    let project = if workspace.ends_with(".framesift") {
        workspace.parent().ok_or("缺少工作区")?
    } else {
        workspace
    };
    let prefix = project
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("FrameSift");
    Ok(prefix
        .chars()
        .take(74)
        .collect::<String>()
        .trim_end_matches(['.', ' '])
        .to_owned())
}

fn store_sample(
    path: &Path,
    input: &Crop,
    sample: &Sample,
    folder: &str,
) -> Result<(String, String), String> {
    let Sample {
        frame,
        name,
        bbox,
        now,
        ..
    } = sample;
    let [_, _, w, h] = frame.rect;
    let mut doc = project(path)?;
    let rev = doc["revision"].as_str().ok_or("缺少项目版本")?.to_owned();
    let id = Uuid::new_v4().to_string();
    let source_id = json!(["desktop", input.video]).to_string();
    let source = json!({"id":source_id,"name":name,"duration":frame.duration,"width":frame.width,"height":frame.height});
    let sources = doc["sources"].as_array_mut().ok_or("缺少视频列表")?;
    if !sources.iter().any(|s| s["id"] == source_id) {
        let key = format!("sources/{id}.json");
        workspace::save(path, key.clone(), source.to_string().as_bytes(), None)?;
        let mut record = source.clone();
        record["file"] = json!(key);
        sources.push(record);
    }
    let file = format!("{folder}/{id}.png");
    workspace::save(path, file.clone(), &frame.png, None)?;
    doc["gallery"].as_array_mut().ok_or("缺少图库")?.push(json!({
        "id":id,"file":file,"source":source,"time":input.time,"width":w,"height":h,
        "roleId":null,"label":input.label,"color":"#8842fd","trigger":"","caption":input.caption,"createdAt":now,
        "provenance":{"sourcePath":input.video,"pts":frame.pts,"rotation":frame.rotation,"cropPath":"direct","originalBox":bbox,"finalBox":bbox}
    }));
    doc["revision"] = json!(Uuid::new_v4().to_string());
    workspace::save(
        path,
        "project.json".into(),
        serde_json::to_vec_pretty(&doc)
            .map_err(|e| e.to_string())?
            .as_slice(),
        Some(rev),
    )?;
    Ok((id, file))
}

#[derive(Deserialize, schemars::JsonSchema)]
struct DirectoryRequest {
    /// Absolute path to an existing source folder or project.
    workspace: PathBuf,
    /// Supply to initialize or update settings. Omit to inspect an existing project.
    update: Option<paths::Update>,
}

fn directories(request: DirectoryRequest) -> Result<Value, String> {
    let data = paths::workspace_resolve(request.workspace.clone(), request.update.is_some())?;
    let output = paths::workspace_paths(data.clone(), request.update)?;
    Ok(json!({"workspace":request.workspace,"data":data,"paths":output}))
}

#[derive(Deserialize, schemars::JsonSchema)]
struct Video {
    video: PathBuf,
}

#[derive(Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct Strip {
    video: PathBuf,
    /// First frame in seconds from video start.
    start: f64,
    /// Preview sampling frequency, 0.01 to 30 images per second.
    fps: f64,
    /// Number of thumbnails, 1 to 12.
    count: u32,
}

#[derive(Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct Shot {
    workspace: PathBuf,
    video: PathBuf,
    time: f64,
    /// Omit for a full frame. Coordinates are rotated source pixels.
    crop: Option<Rect>,
    label: Option<String>,
    caption: Option<String>,
}

fn save_shot(shot: Shot) -> Result<Value, String> {
    let data = paths::workspace_resolve(shot.workspace, false)?;
    let rect = shot.crop.map(|r| [r.x, r.y, r.width, r.height]);
    let frame = local_frame(&shot.video, shot.time, rect)?;
    let [x, y, width, height] = frame.rect;
    let input = Crop {
        video: shot.video,
        time: shot.time,
        x,
        y,
        width,
        height,
        label: shot.label.unwrap_or_else(|| "手动裁剪".into()),
        caption: shot.caption.unwrap_or_default(),
    };
    fs_export::check_label(&input.label)?;
    let sample = describe_frame(&input, frame)?;
    let (id, file) = store_sample(&data, &input, &sample, "captures")?;
    Ok(
        json!({"id":id,"image":data.join(file),"rect":sample.frame.rect,"pts":sample.frame.pts,"time":input.time}),
    )
}

fn sample_strip(input: Strip) -> Result<Vec<(Value, Vec<u8>)>, String> {
    if !(1..=12).contains(&input.count)
        || !(0.01..=30.0).contains(&input.fps)
        || !input.start.is_finite()
        || input.start < 0.0
    {
        return Err("start 必须非负，fps 为 0.01 至 30，count 为 1 至 12".into());
    }
    let source = crate::ffmpeg::LocalVideo::open(&input.video)?;
    (0..input.count).map(|i|{
        let time=input.start+f64::from(i)/input.fps;
        let frame=source.frame(time,None)?;
        let meta=json!({"index":i,"time":time,"pts":frame.pts,"width":frame.width,"height":frame.height});
        let png=review::thumbnail(&review::decode(&frame.png)?,480)?;
        Ok((meta,png))
    }).collect()
}

fn reply(result: Result<Value, String>) -> Result<CallToolResult, ErrorData> {
    match result {
        Ok(v) => Ok(CallToolResult::success(vec![ContentBlock::json(v)?])),
        Err(e) => Ok(CallToolResult::error(vec![ContentBlock::text(e)])),
    }
}

fn pictures(result: Result<Vec<(Value, Vec<u8>)>, String>) -> Result<CallToolResult, ErrorData> {
    let rows = match result {
        Ok(v) => v,
        Err(e) => return reply(Err(e)),
    };
    let mut blocks = Vec::new();
    for (meta, bytes) in rows {
        blocks.push(ContentBlock::json(meta)?);
        blocks.push(ContentBlock::image(STANDARD.encode(bytes), "image/png"));
    }
    Ok(CallToolResult::success(blocks))
}

#[derive(Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(deny_unknown_fields)]
struct DirectoryQuery {
    directory: PathBuf,
    offset: Option<usize>,
    limit: Option<usize>,
}

#[derive(Clone)]
struct FrameSift {
    reviews: review::Sessions,
    tool_router: ToolRouter<Self>,
}

#[tool_router]
impl FrameSift {
    #[tool(description = "Append image directories to a shared plan at revision. Reopen the plan afterwards.")]
    async fn plan_append(&self, Parameters(input): Parameters<shared_plan::EditPlan>) -> Result<CallToolResult, ErrorData> {
        reply(shared_plan::modify(input,shared_plan::Edit::Append))
    }

    #[tool(description = "Remove selected ids from the shared plan at revision. No disk deletion. Reopen afterwards.")]
    async fn plan_remove_items(&self, Parameters(input): Parameters<shared_plan::EditPlan>) -> Result<CallToolResult, ErrorData> {
        reply(shared_plan::modify(input,shared_plan::Edit::Remove))
    }

    #[tool(description = "Set archived true or false using the current revision. Original files are preserved.")]
    async fn plan_archive(&self, Parameters(input): Parameters<shared_plan::EditPlan>) -> Result<CallToolResult, ErrorData> {
        reply(shared_plan::modify(input,shared_plan::Edit::Archive))
    }

    #[tool(description = "Relink matching unchanged images under directories by file identity and version. Reopen afterwards.")]
    async fn plan_relink(&self, Parameters(input): Parameters<shared_plan::EditPlan>) -> Result<CallToolResult, ErrorData> {
        reply(shared_plan::modify(input,shared_plan::Edit::Relink))
    }

    #[tool(description = "Report unavailable or changed images and paired captions in the plan.")]
    async fn plan_validate(&self, Parameters(input): Parameters<shared_plan::Open>) -> Result<CallToolResult, ErrorData> {
        reply(shared_plan::validate_files(input))
    }

    #[tool(description = "Start a local quality check with optional min_side and trigger. Poll task_status on this connection.")]
    async fn dataset_audit(&self, Parameters(input): Parameters<crate::dataset::Audit>) -> Result<CallToolResult, ErrorData> {
        reply(crate::dataset::dataset_audit(input).map(|task|json!({"task":task})))
    }

    #[tool(description = "Start a duplicate and integrity scan. Request audit_page with kind 完全重复 or 疑似重复.")]
    async fn dataset_duplicates(&self, Parameters(input): Parameters<crate::dataset::Audit>) -> Result<CallToolResult, ErrorData> {
        reply(crate::dataset::dataset_audit(input).map(|task|json!({"task":task,"kinds":["完全重复","疑似重复"]})))
    }

    #[tool(description = "Poll progress and issue counts of a dataset audit on this connection.")]
    async fn task_status(&self, Parameters(input): Parameters<crate::dataset::JobId>) -> Result<CallToolResult, ErrorData> {
        reply(crate::dataset::task_status(input.task))
    }

    #[tool(description = "Cancel a running audit on this connection.")]
    async fn task_cancel(&self, Parameters(input): Parameters<crate::dataset::JobId>) -> Result<CallToolResult, ErrorData> {
        reply(crate::dataset::cancel_task(input.task).map(|_|json!({"requested":true})))
    }

    #[tool(description = "Read up to 100 issues by task, offset and optional kind.")]
    async fn audit_page(&self, Parameters(input): Parameters<crate::dataset::Page>) -> Result<CallToolResult, ErrorData> {
        reply(crate::dataset::audit_page(input))
    }

    #[tool(description = "Read UTF-8 TXT for a current directory/key/id from library_catalog.")]
    async fn caption_read(&self, Parameters(input): Parameters<crate::dataset::Query>) -> Result<CallToolResult, ErrorData> {
        reply(crate::dataset::caption_read(input))
    }

    #[tool(description = "Write text atomically for file {directory,key,id}. Obtain a fresh ID after writing.")]
    async fn caption_update(&self, Parameters(input): Parameters<crate::dataset::Update>) -> Result<CallToolResult, ErrorData> {
        reply(crate::dataset::caption_update(input))
    }

    #[tool(description = "List recorded 2.0 folder exports for a shared workspace.")]
    async fn export_history(&self, Parameters(input): Parameters<shared_plan::Workspace>) -> Result<CallToolResult, ErrorData> {
        reply(crate::plan::history(input.workspace))
    }

    #[tool(description = "Read image dimensions, file identities and paired caption metadata from a current catalog file.")]
    async fn gallery_metadata(&self, Parameters(input): Parameters<crate::dataset::Query>) -> Result<CallToolResult, ErrorData> {
        reply(crate::dataset::metadata(input))
    }

    #[tool(
        description = "Read duration, FPS, display dimensions, rotation, codec, audio presence and desktop playback strategy without saving frames."
    )]
    async fn video_info(
        &self,
        Parameters(input): Parameters<Video>,
    ) -> Result<CallToolResult, ErrorData> {
        reply(crate::ffmpeg::LocalVideo::open(&input.video).and_then(|v| v.info()))
    }

    #[tool(
        description = "Save a full video frame or pixel crop into an existing project's captures and Gallery only. No training export. Reopen desktop workspace to see new entries."
    )]
    async fn capture_frame(
        &self,
        Parameters(input): Parameters<Shot>,
    ) -> Result<CallToolResult, ErrorData> {
        reply(save_shot(input))
    }

    #[tool(description = "List an explicit local image folder with relative keys, paired TXT flags and current IDs for library_copy. Default page 100, maximum 500.")]
    async fn library_catalog(&self, Parameters(input): Parameters<DirectoryQuery>) -> Result<CallToolResult, ErrorData> {
        let offset = input.offset.unwrap_or(0);
        let limit = input.limit.unwrap_or(100);
        if !(1..=500).contains(&limit) {return reply(Err("limit 应为 1 到 500".into()))}
        reply(crate::plan::entries_in(vec![input.directory]).map(|items| {
            let total = items.len();
            let files = items.into_iter().skip(offset).take(limit).collect::<Vec<_>>();
            json!({"total":total,"offset":offset,"files":files})
        }))
    }

    #[tool(description = "Copy a single current library_catalog item and its matching TXT to an existing destination directory. Rejects stale IDs and collisions. Keeps the originals.")]
    async fn library_copy(&self, Parameters(input): Parameters<crate::organize::CopyInput>) -> Result<CallToolResult, ErrorData> {
        reply(crate::organize::copy_selected(input))
    }

    #[tool(description = "Read shared plan decisions, crops, file identities and revision without changing the current review queue.")]
    async fn plan_status(&self, Parameters(input): Parameters<shared_plan::Open>) -> Result<CallToolResult, ErrorData> {
        reply(shared_plan::status(input))
    }

    #[tool(description = "List source categories in a FrameSift workspace with IDs and counts. Use source_id in plan_create. Desktop-only galleries must explicitly share a plan first.")]
    async fn gallery_sources(&self, Parameters(input): Parameters<shared_plan::Workspace>) -> Result<CallToolResult, ErrorData> {
        reply(shared_plan::sources(input))
    }

    #[tool(description = "Create a shared review plan in a workspace from selected source_ids, gallery_ids and/or image directories. Copies selected gallery images and references external files. No decisions are made.")]
    async fn plan_create(&self, Parameters(input): Parameters<shared_plan::Create>) -> Result<CallToolResult, ErrorData> {
        reply(shared_plan::create(input))
    }

    #[tool(description = "List shared review plans and progress in one selected workspace. Never enumerates private desktop storage.")]
    async fn plan_list(&self, Parameters(input): Parameters<shared_plan::Workspace>) -> Result<CallToolResult, ErrorData> {
        reply(shared_plan::shared_list(input.workspace))
    }

    #[tool(description = "Open a shared plan by workspace and plan_id. Replaces the current queue. Use groups[0].session with review_list, review_preview, review_decide, review_undo and review_export_folder.")]
    async fn plan_open(&self, Parameters(input): Parameters<shared_plan::Open>) -> Result<CallToolResult, ErrorData> {
        reply(self.reviews.open_plan(input))
    }

    #[tool(description = "Export accepted pictures and available paired TXT into one new named folder, regardless of count. Use session and latest revision. Never overwrites.")]
    async fn review_export_folder(&self, Parameters(input): Parameters<review::FolderExport>) -> Result<CallToolResult, ErrorData> {
        reply(self.reviews.export_folder(input))
    }

    #[tool(
        description = "List saved Gallery entries with source times, labels and IDs. Pass selected IDs to review_open."
    )]
    async fn gallery_list(
        &self,
        Parameters(input): Parameters<review_inputs::GalleryQuery>,
    ) -> Result<CallToolResult, ErrorData> {
        reply(review_inputs::gallery_list(input))
    }

    #[tool(
        description = "Open a new image review queue in a workspace. Replaces this connection's queue. Returns one session per group. Reopen the same inputs after restart to resume. Omit inputs for workspace Gallery."
    )]
    async fn review_open(
        &self,
        Parameters(input): Parameters<review_inputs::Open>,
    ) -> Result<CallToolResult, ErrorData> {
        reply(self.reviews.open(input))
    }

    #[tool(
        description = "Read current counts, revision, next candidate and a page of images. Filter rejected for a second pass. Reserve is optional once 40 pass."
    )]
    async fn review_list(
        &self,
        Parameters(input): Parameters<review::List>,
    ) -> Result<CallToolResult, ErrorData> {
        reply(self.reviews.list(input))
    }

    #[tool(
        description = "Save reviewed decisions or crops as one atomic batch. Use the latest revision and IDs from review_list. Never guesses approvals."
    )]
    async fn review_decide(
        &self,
        Parameters(input): Parameters<review::Decide>,
    ) -> Result<CallToolResult, ErrorData> {
        reply(self.reviews.decide(input))
    }

    #[tool(
        description = "Undo the last review_decide batch in this session, up to 30 batches. Reopening or external changes clear undo history."
    )]
    async fn review_undo(
        &self,
        Parameters(input): Parameters<review::Undo>,
    ) -> Result<CallToolResult, ErrorData> {
        reply(self.reviews.undo(input))
    }

    #[tool(
        description = "Only after explicit user confirmation, clear marks and crops for this open group. Requires current revision and exact source tag. Preserves originals and exports."
    )]
    async fn review_reset(
        &self,
        Parameters(input): Parameters<review::Reset>,
    ) -> Result<CallToolResult, ErrorData> {
        reply(self.reviews.reset(input))
    }

    #[tool(
        description = "Export only accepted images and one tag file into a new request/tag folder below 40 approvals or arch/tag.zip from 40. Never overwrite."
    )]
    async fn review_export(
        &self,
        Parameters(input): Parameters<review::Export>,
    ) -> Result<CallToolResult, ErrorData> {
        reply(self.reviews.export(input))
    }

    #[tool(
        description = "Preview a short timeline as alternating timestamps and muted PNG thumbnails. No files are saved."
    )]
    async fn preview_frames(
        &self,
        Parameters(input): Parameters<Strip>,
    ) -> Result<CallToolResult, ErrorData> {
        pictures(sample_strip(input))
    }

    #[tool(
        description = "View an image or proposed crop before deciding. Returns original pixel dimensions, saved decision, crop, revision and scaled PNG."
    )]
    async fn review_preview(
        &self,
        Parameters(input): Parameters<review::Preview>,
    ) -> Result<CallToolResult, ErrorData> {
        pictures(self.reviews.preview(input).map(|row| vec![row]))
    }

    #[tool(
        description = "Export one source-pixel crop directly to a new absolute zip_path without a project. Includes PNG, caption, metadata.jsonl and dataset_config.toml. Never overwrites. Returns archive, pts and rect."
    )]
    async fn crop_export_zip(
        &self,
        Parameters(input): Parameters<ZipCapture>,
    ) -> Result<CallToolResult, ErrorData> {
        match export_zip(input) {
            Ok(info) => Ok(CallToolResult::success(vec![ContentBlock::json(info)?])),
            Err(e) => Ok(CallToolResult::error(vec![ContentBlock::text(e)])),
        }
    }

    #[tool(
        description = "Open the containing folder of an existing local file in Windows Explorer, only when requested by the user. Pass its absolute path. Does not launch the file."
    )]
    async fn open_containing_folder(
        &self,
        Parameters(input): Parameters<Reveal>,
    ) -> Result<CallToolResult, ErrorData> {
        match open_folder(&input.path) {
            Ok(info) => Ok(CallToolResult::success(vec![ContentBlock::json(info)?])),
            Err(e) => Ok(CallToolResult::error(vec![ContentBlock::text(e)])),
        }
    }

    #[tool(
        description = "Inspect a project or configure local dataset, exports (ZIP) and cache folders. Pass update={} to initialize an existing media directory. Use update.reset to reset one folder. Never moves prior files."
    )]
    async fn workspace_paths(
        &self,
        Parameters(request): Parameters<DirectoryRequest>,
    ) -> Result<CallToolResult, ErrorData> {
        match directories(request) {
            Ok(info) => Ok(CallToolResult::success(vec![ContentBlock::json(info)?])),
            Err(e) => Ok(CallToolResult::error(vec![ContentBlock::text(e)])),
        }
    }
    #[tool(
        description = "Read one local video frame without opening the desktop UI. Inspect it before selecting a crop in source pixels."
    )]
    async fn preview_frame(
        &self,
        Parameters(input): Parameters<Preview>,
    ) -> Result<CallToolResult, ErrorData> {
        match local_frame(&input.video, input.time, None) {
            Ok(LocalFrame {
                png,
                width,
                height,
                pts,
                duration,
                ..
            }) => Ok(CallToolResult::success(vec![
                ContentBlock::json(
                    json!({"width":width,"height":height,"pts":pts,"duration":duration}),
                )?,
                ContentBlock::image(STANDARD.encode(png), "image/png"),
            ])),
            Err(e) => Ok(CallToolResult::error(vec![ContentBlock::text(e)])),
        }
    }

    #[tool(
        description = "Save one source-pixel crop in a local FrameSift project and export a PNG/TXT pair, metadata.jsonl, sd-scripts TOML and a single-sample ZIP. Each call adds a new item."
    )]
    async fn crop_export(
        &self,
        Parameters(input): Parameters<Capture>,
    ) -> Result<CallToolResult, ErrorData> {
        match capture(input) {
            Ok(result) => Ok(CallToolResult::success(vec![ContentBlock::json(result)?])),
            Err(e) => Ok(CallToolResult::error(vec![ContentBlock::text(e)])),
        }
    }
}

#[rmcp::tool_handler(router = self.tool_router)]
impl ServerHandler for FrameSift {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(rmcp::model::Implementation::new("framesift", env!("CARGO_PKG_VERSION")))
            .with_instructions("Use only user-selected local media, project folders and export paths. Coordinates are source pixels.")
    }
}

pub fn serve() -> Result<(), Box<dyn std::error::Error>> {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(async {
            let server = FrameSift {
                reviews: review::Sessions::default(),
                tool_router: FrameSift::tool_router(),
            }
            .serve(rmcp::transport::stdio())
            .await?;
            server.waiting().await?;
            Ok(())
        })
}
