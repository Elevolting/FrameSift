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
pub struct Label {
    star: bool,
    rating: u8,
    tags: String,
    group: String,
}

#[derive(Serialize, Deserialize)]
pub struct Document {
    #[serde(default)]
    labels: BTreeMap<String, Label>,
    #[serde(default)]
    archived: bool,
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
    labels: BTreeMap<String, Label>,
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
                asset: String::new(),
                version: String::new(),
                review: None,
            },
        });
    }
    for entry in linked {
        let path = library::resolve(&entry.directory, &entry.key)?;
        plan::verify(&path, &entry.id)?;
        rows.push(Row {
            id: entry.review.clone().unwrap_or_else(|| entry.id.clone()),
            entry,
        });
    }
    let doc = Document {
        id,
        name,
        rows,
        archived: false,
        labels,
    };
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
    labels: Option<BTreeMap<String, Label>>,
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
    publish(
        output,
        id,
        name,
        local,
        linked,
        labels.unwrap_or_default(),
        Some((&workspace, change)),
    )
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
    let doc = load(&workspace::root(&store(&workspace)?)?, &id)?;
    if doc.archived {
        return Err("共享计划已归档，请先恢复".into());
    }
    Ok(doc)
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
        let mut pending = 0;
        for row in &doc.rows {
            match progress.mark(&row.id).map(|m| m.decision) {
                Some(Decision::Accepted) => accepted += 1,
                Some(Decision::Rejected) => rejected += 1,
                None | Some(Decision::Pending) => pending += 1,
                _ => {}
            }
        }
        let total = doc.rows.len();
        plans.push(json!({"plan_id":id,"name":doc.name,"total":total,"accepted":accepted,"rejected":rejected,"pending":pending,"flagged":total-accepted-rejected-pending,"archived":doc.archived,"revision":progress.revision}));
    }
    Ok(json!({"plans":plans}))
}

pub fn status(input: Open) -> Result<Value, String> {
    let doc = shared_open(input.workspace.clone(), input.plan_id)?;
    let progress = review_state::read(&input.workspace, &format!("plan:{}", doc.id))?;
    let rows = doc.rows.into_iter().map(|row| {
        let mark = progress.mark(&row.id);
        json!({"labels":doc.labels.get(&row.id),"id":row.id,"entry":row.entry,"decision":mark.map(|m|m.decision).unwrap_or(Decision::Pending),"crop":mark.and_then(|m|m.crop)})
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
    let doc = publish(output, id, input.name, local, linked, BTreeMap::new(), None)?;
    Ok(json!({"plan_id":doc.id,"name":doc.name,"total":doc.rows.len()}))
}

#[derive(Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(deny_unknown_fields)]
pub struct EditPlan {
    workspace: PathBuf,
    plan_id: String,
    revision: u64,
    pub directories: Option<Vec<PathBuf>>,
    pub ids: Option<Vec<String>>,
    pub archived: Option<bool>,
}

pub enum Edit {
    Append,
    Remove,
    Archive,
    Relink,
}

pub fn modify(input: EditPlan, action: Edit) -> Result<Value, String> {
    let base = workspace::root(&store(&input.workspace)?)?;
    checked_id(&input.plan_id)?;
    let dir = workspace::folder(&base, &input.plan_id)?;
    let lock_path = dir.join("edit.lock");
    if lock_path.is_symlink() {
        return Err("计划锁不能是链接".into());
    }
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(lock_path)
        .map_err(|e| e.to_string())?;
    lock.try_lock()
        .map_err(|e| format!("另一端正在更新计划：{e}"))?;
    let mut doc = load(&base, &input.plan_id)?;
    if doc.archived && !matches!(action, Edit::Archive) {
        return Err("请先恢复计划".into());
    }
    let scope = format!("plan:{}", doc.id);
    let progress = review_state::read(&input.workspace, &scope)?;
    review_state::check_revision(&progress, input.revision)?;
    match action {
        Edit::Append => {
            let mut seen = doc
                .rows
                .iter()
                .map(|row| row.entry.id.clone())
                .collect::<HashSet<_>>();
            let mut paths = doc
                .rows
                .iter()
                .map(|row| row.entry.directory.join(&row.entry.key))
                .collect::<HashSet<_>>();
            for entry in plan::list(input.directories.ok_or("请提供 directories")?)? {
                if paths.insert(entry.directory.join(&entry.key)) && seen.insert(entry.id.clone()) {
                    doc.rows.push(Row {
                        id: entry.id.clone(),
                        entry,
                    });
                }
            }
        }
        Edit::Relink => {
            let files = plan::list(input.directories.ok_or("请提供 directories")?)?;
            let candidates = files
                .into_iter()
                .map(|e| (e.version.clone(), e))
                .collect::<BTreeMap<_, _>>();
            for row in &mut doc.rows {
                if let Some(new) = candidates.get(&row.entry.version) {
                    row.entry = new.clone();
                }
            }
        }
        Edit::Remove => {
            let mut ids = input
                .ids
                .ok_or("请提供 ids")?
                .into_iter()
                .collect::<HashSet<_>>();
            if ids.is_empty() {
                return Err("未选择图片".into());
            }
            doc.rows.retain(|row| !ids.remove(&row.id));
            if !ids.is_empty() {
                return Err("存在未知图片 ID，未保存".into());
            }
        }
        Edit::Archive => doc.archived = input.archived.ok_or("请明确 archived")?,
    }
    validate(&doc)?;
    let mut temp = tempfile::NamedTempFile::new_in(&dir).map_err(|e| e.to_string())?;
    serde_json::to_writer(&mut temp, &doc).map_err(|e| e.to_string())?;
    temp.as_file().sync_all().map_err(|e| e.to_string())?;
    let batch = digest(scope.as_bytes());
    let label = progress
        .labels
        .get(&batch)
        .cloned()
        .unwrap_or_else(|| doc.name.clone());
    let revision = review_state::write(
        &input.workspace,
        &scope,
        review_state::Change {
            revision: input.revision,
            marks: Default::default(),
            batch,
            label,
        },
    )?;
    temp.persist(dir.join("plan.json"))
        .map_err(|e| format!("计划清单未保存，版本已更新，请重新读取：{e}"))?;
    Ok(
        json!({"plan_id":doc.id,"revision":revision,"total":doc.rows.len(),"archived":doc.archived,"reopen":true}),
    )
}

pub fn validate_files(input: Open) -> Result<Value, String> {
    let doc = shared_open(input.workspace, input.plan_id)?;
    let mut errors = Vec::new();
    for row in &doc.rows {
        if let Err(e) = library::resolve(&row.entry.directory, &row.entry.key)
            .and_then(|p| plan::verify(&p, &row.entry.id))
        {
            errors.push(json!({"id":row.id,"key":row.entry.key,"problem":e}));
        }
    }
    Ok(json!({"total":doc.rows.len(),"invalid":errors}))
}

pub fn check_queue(group: &Group) -> Result<(), String> {
    if let Some(id) = group.scope.strip_prefix("plan:") {
        let doc = shared_open(group.workspace.clone(), id.to_owned())?;
        if group.pictures.len() != doc.rows.len()
            || group
                .pictures
                .iter()
                .zip(&doc.rows)
                .any(|(p, r)| p.id != r.id || p.planned.as_ref().is_none_or(|e| e.id != r.entry.id))
        {
            return Err("共享计划清单已更改，请重新执行 plan_open".into());
        }
    }
    Ok(())
}
