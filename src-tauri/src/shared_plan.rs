use crate::{
    library, paths,
    plan::{self, Entry, Output},
    review_inputs::{self, Group, Picture, Tier},
    review_state::{self, digest, Decision},
    workspace,
};
use rmcp::schemars;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    io::Read,
    path::{Path, PathBuf},
};
use uuid::Uuid;

const STORE: &str = ".framesift-plans";

#[derive(Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(deny_unknown_fields)]
pub struct Workspace {
    pub workspace: PathBuf,
}

#[derive(Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(deny_unknown_fields)]
pub struct Open {
    pub workspace: PathBuf,
    pub plan_id: String,
}

#[derive(Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(deny_unknown_fields)]
pub struct Create {
    pub workspace: PathBuf,
    pub name: String,
    /// Exact source IDs from gallery_sources. Selected gallery PNGs are copied into the local plan.
    pub source_ids: Option<Vec<String>>,
    /// Exact entry IDs from gallery_list.
    pub gallery_ids: Option<Vec<String>>,
    /// Absolute folders. Images stay in place, including their paired TXT.
    pub directories: Option<Vec<PathBuf>>,
}

#[derive(Serialize, Deserialize)]
pub struct Row {
    id: String,
    entry: Entry,
}
#[derive(Serialize, Deserialize)]
pub struct Document {
    id: String,
    name: String,
    rows: Vec<Row>,
}

#[derive(Deserialize)]
pub struct Copied {
    id: String,
    key: String,
}

fn checked_id(id: &str) -> Result<(), String> {
    if Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id) {
        Ok(())
    } else {
        Err("无效计划 ID".into())
    }
}

fn store(workspace: &Path) -> Result<PathBuf, String> {
    let data = paths::workspace_resolve(workspace.to_owned(), false)?;
    let root = workspace::root(&data)?;
    let folder = root.join(STORE);
    fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    workspace::folder(&root, STORE)?;
    Ok(data.join(STORE))
}

fn start(workspace: &Path, id: &str) -> Result<Output, String> {
    checked_id(id)?;
    plan::begin(store(workspace)?, id.to_owned())
}

fn validate(doc: &Document) -> Result<(), String> {
    checked_id(&doc.id)?;
    if doc.name.trim().is_empty() || doc.name.chars().count() > 90 || doc.rows.is_empty() {
        return Err("计划需提供 1–90 字名称和至少一张图片".into());
    }
    let mut seen = HashSet::new();
    for row in &doc.rows {
        if row.id.len() != 64
            || !row.id.bytes().all(|c| c.is_ascii_hexdigit())
            || !seen.insert(&row.id)
        {
            return Err("计划图片 ID 无效或重复".into());
        }
    }
    Ok(())
}

fn publish(
    output: Output,
    id: String,
    name: String,
    local: Vec<Copied>,
    linked: Vec<Entry>,
    seed: Option<(&Path, review_state::Change)>,
) -> Result<Document, String> {
    let mut rows = Vec::new();
    for item in local {
        if !item.key.ends_with(".png") || item.key.contains(['/', '\\', ':']) {
            return Err("图库文件名无效".into());
        }
        let file = library::resolve(output.temp.path(), &item.key)?;
        let (stamp, caption) = plan::identity_at(&file, &output.target.join(&item.key))?;
        rows.push(Row {
            id: item.id,
            entry: Entry {
                directory: output.directory.clone(),
                key: item.key,
                id: stamp,
                caption,
            },
        });
    }
    for entry in linked {
        let path = library::resolve(&entry.directory, &entry.key)?;
        plan::verify(&path, &entry.id)?;
        rows.push(Row {
            id: entry.id.clone(),
            entry,
        });
    }
    let doc = Document { id, name, rows };
    validate(&doc)?;
    let file =
        fs::File::create_new(output.temp.path().join("plan.json")).map_err(|e| e.to_string())?;
    serde_json::to_writer(&file, &doc).map_err(|e| e.to_string())?;
    drop(file);
    if let Some((workspace, change)) = seed {
        let scope = format!("plan:{}", doc.id);
        let ids = doc.rows.iter().map(|r| &r.id).collect::<HashSet<_>>();
        if change.revision != 0
            || change.batch != digest(scope.as_bytes())
            || change.marks.keys().any(|id| !ids.contains(id))
        {
            return Err("共享判定与计划内容不一致".into());
        }
        review_state::write(workspace, &scope, change)?;
    }
    fs::rename(output.temp.path(), &output.target).map_err(|e| format!("发布本地计划失败：{e}"))?;
    Ok(doc)
}

#[tauri::command]
pub fn shared_begin(
    exports: tauri::State<'_, plan::Exports>,
    workspace: PathBuf,
    id: String,
) -> Result<String, String> {
    checked_id(&id)?;
    paths::workspace_resolve(workspace.clone(), true)?;
    plan::plan_begin(exports, store(&workspace)?, id)
}

#[tauri::command]
pub fn shared_publish(
    exports: tauri::State<'_, plan::Exports>,
    workspace: PathBuf,
    token: String,
    id: String,
    name: String,
    local: Vec<Copied>,
    linked: Vec<Entry>,
    change: review_state::Change,
) -> Result<Document, String> {
    checked_id(&id)?;
    let output = exports
        .lock()
        .map_err(|e| e.to_string())?
        .remove(&token)
        .ok_or("共享操作已结束")?;
    if output.directory != store(&workspace)?.join(&id) {
        return Err("计划工作区不匹配".into());
    }
    publish(output, id, name, local, linked, Some((&workspace, change)))
}

fn load(base: &Path, id: &str) -> Result<Document, String> {
    checked_id(id)?;
    let dir = workspace::folder(base, id)?;
    let file = review_inputs::regular(&dir.join("plan.json"))?;
    let doc: Document = serde_json::from_reader(std::io::BufReader::new(file))
        .map_err(|e| format!("读取计划 {id} 失败：{e}"))?;
    if doc.id != id {
        return Err("计划 ID 与目录不符".into());
    }
    validate(&doc)?;
    Ok(doc)
}

#[tauri::command]
pub fn shared_open(workspace: PathBuf, id: String) -> Result<Document, String> {
    load(&workspace::root(&store(&workspace)?)?, &id)
}

#[tauri::command]
pub fn shared_list(workspace: PathBuf) -> Result<Value, String> {
    let base = workspace::root(&store(&workspace)?)?;
    let mut plans = Vec::new();
    for file in fs::read_dir(&base).map_err(|e| e.to_string())? {
        let id = file
            .map_err(|e| e.to_string())?
            .file_name()
            .to_string_lossy()
            .to_string();
        if checked_id(&id).is_err() {
            continue;
        }
        let doc = load(&base, &id)?;
        let progress = review_state::read(&workspace, &format!("plan:{id}"))?;
        let mut accepted = 0;
        let mut rejected = 0;
        for row in &doc.rows {
            match progress.mark(&row.id).map(|m| m.decision) {
                Some(Decision::Accepted) => accepted += 1,
                Some(Decision::Rejected) => rejected += 1,
                _ => {}
            }
        }
        let total = doc.rows.len();
        plans.push(json!({"plan_id":id,"name":doc.name,"total":total,"accepted":accepted,"rejected":rejected,"pending":total-accepted-rejected,"revision":progress.revision}));
    }
    Ok(json!({"plans":plans}))
}

pub fn status(input: Open) -> Result<Value,String> {
    let doc = shared_open(input.workspace.clone(),input.plan_id)?;
    let progress = review_state::read(&input.workspace, &format!("plan:{}",doc.id))?;
    let rows = doc.rows.into_iter().map(|row| {
        let mark = progress.mark(&row.id);
        json!({"id":row.id,"entry":row.entry,"decision":mark.map(|m|m.decision).unwrap_or(Decision::Pending),"crop":mark.and_then(|m|m.crop)})
    }).collect::<Vec<_>>();
    Ok(json!({"plan_id":doc.id,"name":doc.name,"revision":progress.revision,"items":rows}))
}

pub fn group(input: Open) -> Result<Group, String> {
    let doc = shared_open(input.workspace.clone(), input.plan_id)?;
    let scope = format!("plan:{}", doc.id);
    let mut pictures = Vec::new();
    for Row { id, entry } in doc.rows {
        let file = library::resolve(&entry.directory, &entry.key)?;
        plan::verify(&file, &entry.id)?;
        let mut header = Vec::new();
        review_inputs::regular(&file)?
            .take(4096)
            .read_to_end(&mut header)
            .map_err(|e| e.to_string())?;
        let animated = entry.key.to_lowercase().ends_with(".gif")
            || header
                .windows(4)
                .any(|c| matches!(c, b"ANIM" | b"acTL" | b"avis"));
        pictures.push(Picture {
            id,
            name: entry.key.clone(),
            tier: Tier::Imported,
            animated,
            file,
            member: None,
            planned: Some(entry),
        });
    }
    Ok(Group {
        workspace: input.workspace,
        tag: doc.name,
        key: digest(scope.as_bytes()),
        scope,
        pictures,
        duplicates: 0,
    })
}

fn source_key(entry: &review_inputs::Entry) -> String {
    if entry.source.kind.as_deref() == Some("image") {
        "images".into()
    } else {
        entry.source.id.clone()
    }
}

pub fn sources(input: Workspace) -> Result<Value, String> {
    let data = paths::workspace_resolve(input.workspace, false)?;
    let mut groups = BTreeMap::new();
    for row in review_inputs::gallery(&data)? {
        let key = source_key(&row);
        let name = if key == "images" {
            "图片裁剪".into()
        } else {
            row.source.name
        };
        groups.entry(key).or_insert((name, 0)).1 += 1;
    }
    let sources: Vec<_> = groups
        .into_iter()
        .map(|(id, (name, count))| json!({"source_id":id,"name":name,"count":count}))
        .collect();
    Ok(json!({"sources":sources}))
}

pub fn create(input: Create) -> Result<Value, String> {
    let id = Uuid::new_v4().to_string();
    let mut wanted: HashSet<_> = input.gallery_ids.unwrap_or_default().into_iter().collect();
    let sources: HashSet<_> = input.source_ids.unwrap_or_default().into_iter().collect();
    let mut found = HashSet::new();
    let directories = input.directories.unwrap_or_default();
    let linked = if directories.is_empty() {
        vec![]
    } else {
        plan::list(directories)?
    };
    let mut output = start(&input.workspace, &id)?;
    let base = workspace::root(&paths::workspace_resolve(input.workspace, false)?)?;
    let mut local = Vec::new();
    for row in review_inputs::gallery(&base)? {
        let source = source_key(&row);
        let chosen = wanted.remove(&row.id);
        if sources.contains(&source) {
            found.insert(source);
        } else if !chosen {
            continue;
        }
        if !row.file.starts_with("captures/") && !row.file.starts_with("gallery/") {
            return Err("图库文件类型无效".into());
        }
        let file = workspace::file(&base, &row.file)?;
        let bytes = review_inputs::read_image(review_inputs::regular(&file)?, &row.file)?;
        let stem = Path::new(&row.source.name)
            .file_stem()
            .and_then(|v| v.to_str())
            .unwrap_or("image");
        let title = format!(
            "{}_{:09}",
            stem.chars().take(74).collect::<String>(),
            (row.time * 1_000_000.0).round() as u64
        );
        let caption = [row.trigger.trim().trim_end_matches(','), row.caption.trim()]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(", ");
        let key = plan::append(
            &mut output,
            &title,
            (!caption.is_empty()).then_some(caption.as_str()),
            &bytes,
        )?;
        local.push(Copied {
            id: digest(row.id.as_bytes()),
            key,
        });
    }
    if !wanted.is_empty() || found != sources {
        return Err("存在未匹配的图库记录或分类 ID，请刷新清单".into());
    }
    let doc = publish(output, id, input.name, local, linked, None)?;
    Ok(json!({"plan_id":doc.id,"name":doc.name,"total":doc.rows.len()}))
}
