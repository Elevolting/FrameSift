use crate::{
    ffmpeg::{local_frame, LocalFrame},
    fs_export, paths, workspace,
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

fn project(path: &Path) -> Result<Value, String> {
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
    workspace::workspace_open(parent.to_owned(), String::new())?;
    Ok(json!({"directory":parent}))
}

fn capture(
    Capture {
        crop: input,
        workspace,
    }: Capture,
) -> Result<Value, String> {
    let Sample {
        frame,
        name,
        bbox,
        now,
        mut destination,
    } = sample(&input)?;
    let [_, _, w, h] = frame.rect;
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
    let file = format!("gallery/{id}.png");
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
    let project = if workspace.ends_with(".framesift") { workspace.parent().ok_or("缺少工作区")? } else { &workspace };
    let prefix = project.file_name().and_then(|s| s.to_str()).unwrap_or("FrameSift");
    destination["prefix"] = json!(prefix);
    destination["directory"] = json!(output.dataset);
    let pair = fs_export::export_local(destination.clone(), &frame.png)
        .map_err(|e| format!("已存入图库 {id}，训练集写入失败：{e}"))?;
    destination["prefix"] = Value::Null;
    destination["stem"] = json!(pair.png_path.file_stem().ok_or("缺少文件名")?.to_string_lossy());
    let zip = fs_export::single_archive(&output.cache, destination, &frame.png)
        .map_err(|e| format!("已写入图库和训练集，打包失败：{e}"))?;
    let archive = fs_export::project_zip(&output.exports, prefix, &zip)
        .map_err(|e| format!("已写入图库和训练集，ZIP 写入失败：{e}"))?;
    Ok(
        json!({"workspace":workspace,"data":path,"image":path.join(file),"dataset":pair,"archive":archive,"cache":output.cache,"pts":frame.pts,"rect":frame.rect}),
    )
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

#[derive(Clone)]
struct FrameSift {
    tool_router: ToolRouter<Self>,
}

#[tool_router]
impl FrameSift {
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
                tool_router: FrameSift::tool_router(),
            }
            .serve(rmcp::transport::stdio())
            .await?;
            server.waiting().await?;
            Ok(())
        })
}
