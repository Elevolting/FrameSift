use crate::{paths, review, review_state::digest, workspace};
use rmcp::schemars;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashSet},
    fs::File,
    io::Read,
    path::{Path, PathBuf},
};
use walkdir::WalkDir;
use zip::ZipArchive;

#[derive(Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(deny_unknown_fields)]
pub struct Open {
    /// Existing FrameSift project, or initialize one with workspace_paths first.
    pub workspace: PathBuf,
    /// One folder (including review/fst/scd projects) or a list of image and ZIP paths. Omit for Gallery.
    pub inputs: Option<Vec<PathBuf>>,
    /// Optional subset of Gallery entry IDs. Cannot be combined with inputs.
    pub gallery_ids: Option<Vec<String>>,
}

#[derive(Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
pub struct GalleryQuery {
    pub workspace: PathBuf,
    /// Exact role label.
    pub label: Option<String>,
    /// Exact source video filename.
    pub source: Option<String>,
    pub offset: Option<usize>,
    /// Page size, 1 to 100.
    pub limit: Option<usize>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Entry {
    pub id: String,
    pub file: String,
    label: String,
    pub caption: String,
    #[serde(default)]
    pub trigger: String,
    pub time: f64,
    width: u32,
    height: u32,
    created_at: u64,
    pub source: Source,
}
#[derive(Deserialize, Serialize)]
pub(crate) struct Source {
    pub id: String,
    pub name: String,
    pub kind: Option<String>,
}
#[derive(Deserialize)]
struct Gallery {
    gallery: Vec<Entry>,
}

pub(crate) fn gallery(base: &Path) -> Result<Vec<Entry>, String> {
    let data = crate::mcp::project(base)?;
    let mut doc: Gallery =
        serde_json::from_value(data).map_err(|e| format!("图库记录无效：{e}"))?;
    doc.gallery.sort_by_key(|e| std::cmp::Reverse(e.created_at));
    Ok(doc.gallery)
}

pub fn page(offset: Option<usize>, limit: Option<usize>) -> Result<(usize, usize), String> {
    let n = limit.unwrap_or(30);
    if !(1..=100).contains(&n) {
        return Err("limit 应为 1 至 100".into());
    }
    Ok((offset.unwrap_or(0), n))
}

pub fn gallery_list(query: GalleryQuery) -> Result<serde_json::Value, String> {
    let base = paths::workspace_resolve(query.workspace, false)?;
    let (offset, limit) = page(query.offset, query.limit)?;
    let rows: Vec<_> = gallery(&base)?
        .into_iter()
        .filter(|e| {
            query.label.as_ref().is_none_or(|v| v == &e.label)
                && query.source.as_ref().is_none_or(|v| v == &e.source.name)
        })
        .collect();
    let total = rows.len();
    let items: Vec<_> = rows.into_iter().skip(offset).take(limit).collect();
    Ok(serde_json::json!({"total":total,"offset":offset,"items":items}))
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Tier {
    Primary,
    Imported,
    Reserve,
}

pub struct Picture {
    pub id: String,
    pub name: String,
    pub tier: Tier,
    pub animated: bool,
    pub(crate) file: PathBuf,
    pub(crate) member: Option<usize>,
    pub(crate) planned: Option<crate::plan::Entry>,
}

pub struct Group {
    pub workspace: PathBuf,
    pub scope: String,
    pub tag: String,
    pub key: String,
    pub pictures: Vec<Picture>,
    pub duplicates: usize,
}

const IMAGE_LIMIT: u64 = 256 * 1024 * 1024;
pub(crate) fn read_image(reader: impl Read, name: &str) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    reader
        .take(IMAGE_LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("读取 {name} 失败：{e}"))?;
    if bytes.len() as u64 > IMAGE_LIMIT {
        return Err(format!("{name} 超出单图 256 MiB 限制"));
    }
    Ok(bytes)
}
pub(crate) fn regular(path: &Path) -> Result<File, String> {
    let meta = path
        .symlink_metadata()
        .map_err(|e| format!("{}：{e}", path.display()))?;
    if !meta.is_file() || meta.is_symlink() {
        return Err(format!("请指定普通文件：{}", path.display()));
    }
    File::open(path).map_err(|e| format!("打开 {} 失败：{e}", path.display()))
}
// Reuse one ZIP directory per operation, without keeping input files open between calls.
#[derive(Default)]
pub struct MediaReader(Option<(PathBuf, ZipArchive<File>)>);

impl MediaReader {
    pub fn bytes(&mut self, item: &Picture) -> Result<Vec<u8>, String> {
        if let Some(entry) = &item.planned {
            let path = crate::library::resolve(&entry.directory, &entry.key)?;
            crate::plan::verify(&path, &entry.id)?;
        }
        let bytes = if let Some(i) = item.member {
            if self.0.as_ref().is_none_or(|(path, _)| path != &item.file) {
                let archive = ZipArchive::new(regular(&item.file)?).map_err(|e| e.to_string())?;
                self.0 = Some((item.file.clone(), archive));
            }
            let (_, zip) = self.0.as_mut().ok_or("ZIP 未打开")?;
            let entry = zip.by_index(i).map_err(|e| e.to_string())?;
            read_image(entry, &item.name)?
        } else {
            read_image(regular(&item.file)?, &item.name)?
        };
        if let Some(entry) = &item.planned {
            let path = crate::library::resolve(&entry.directory, &entry.key)?;
            crate::plan::verify(&path, &entry.id)?;
        } else if digest(&bytes) != item.id {
            return Err(format!("{} 已变更，请重新打开队列", item.name));
        }
        Ok(bytes)
    }
}

impl Picture {
    pub fn extension(&self) -> String {
        extension(&self.name)
    }
}

fn extension(name: &str) -> String {
    name.rsplit_once('.')
        .map_or(String::new(), |(_, ext)| ext.to_ascii_lowercase())
}
pub(crate) fn image(name: &str) -> bool {
    matches!(
        extension(name).as_str(),
        "jpg" | "jpeg" | "png" | "bmp" | "webp" | "gif" | "avif"
    )
}
fn picture(
    path: &Path,
    member: Option<usize>,
    tier: Tier,
    name: String,
    bytes: Vec<u8>,
) -> Picture {
    let header = &bytes[..bytes.len().min(4096)];
    let animated = extension(&name) == "gif"
        || header
            .windows(4)
            .any(|c| matches!(c, b"ANIM" | b"acTL" | b"avis"));
    Picture {
        id: digest(&bytes),
        name,
        tier,
        animated,
        file: path.to_owned(),
        member,
        planned: None,
    }
}

fn expand(file: &Path, name: String, tier: Tier) -> Result<Vec<Picture>, String> {
    if image(&name) {
        let bytes = read_image(regular(file)?, &name)?;
        return Ok(vec![picture(file, None, tier, name, bytes)]);
    }
    let mut zip =
        ZipArchive::new(regular(file)?).map_err(|e| format!("打开压缩包 {name} 失败：{e}"))?;
    let mut pictures = Vec::new();
    for i in 0..zip.len() {
        let entry = zip
            .by_index(i)
            .map_err(|e| format!("{name} 第 {} 项：{e}", i + 1))?;
        if !entry.is_file()
            || entry.is_symlink()
            || entry.name().starts_with("__MACOSX/")
            || !image(entry.name())
        {
            continue;
        }
        if entry.enclosed_name().is_none() || entry.size() > IMAGE_LIMIT {
            return Err(format!("ZIP 条目路径或大小无效：{}", entry.name()));
        }
        let label = format!("{name}/{}", entry.name());
        let bytes = read_image(entry, &label)?;
        pictures.push(picture(file, Some(i), tier, label, bytes));
    }
    Ok(pictures)
}

fn sort_key(name: &str) -> String {
    let mut result = String::new();
    let mut chars = name.chars().peekable();
    while let Some(c) = chars.next() {
        if c.is_ascii_digit() {
            let mut digits = c.to_string();
            while chars.peek().is_some_and(char::is_ascii_digit) {
                digits.push(chars.next().unwrap());
            }
            let value = digits.trim_start_matches('0');
            result.push_str(&format!("{:08}{value}", value.len()));
        } else {
            result.extend(c.to_lowercase());
        }
    }
    result
}

fn scan(folder: &Path) -> Result<BTreeMap<String, Vec<Picture>>, String> {
    let mut grouped: BTreeMap<String, Vec<Picture>> = BTreeMap::new();
    let mut paths = Vec::new();
    let mut labels = BTreeMap::new();
    let mut project = false;
    for entry in WalkDir::new(folder)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| {
            !matches!(
                e.file_name().to_str(),
                Some(".framesift" | ".web-review" | "__MACOSX" | ".git" | ".framesift-plans")
            )
        })
    {
        let entry = entry.map_err(|e| e.to_string())?;
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry
            .path()
            .strip_prefix(folder)
            .map_err(|e| e.to_string())?;
        let name = path.to_string_lossy().replace('\\', "/");
        let parts: Vec<_> = name.split('/').collect();
        if let ["review", display, file] = parts.as_slice() {
            if extension(file) == "txt"
                && labels
                    .insert(display.to_string(), entry.path().to_owned())
                    .is_some()
            {
                return Err(format!("分组 {display} 有多个标签文件"));
            }
        }
        if matches!(
            parts.as_slice(),
            ["review", _, "fst" | "scd", ..] | ["import", "active", ..]
        ) {
            project = true;
        }
        if image(&name) || extension(&name) == "zip" {
            paths.push((entry.into_path(), name));
        }
    }
    for (file, name) in paths {
        let parts: Vec<_> = name.split('/').collect();
        let (tag, tier) = match parts.as_slice() {
            ["review", display, stage @ ("fst" | "scd"), ..] => {
                let label = labels
                    .get(*display)
                    .ok_or_else(|| format!("分组 {display} 缺少标签 TXT"))?;
                let mut tag = String::new();
                regular(label)?
                    .take(1024)
                    .read_to_string(&mut tag)
                    .map_err(|e| e.to_string())?;
                (
                    tag.trim_start_matches('\u{feff}').trim().to_owned(),
                    if *stage == "fst" {
                        Tier::Primary
                    } else {
                        Tier::Reserve
                    },
                )
            }
            ["import", "active", tag, _, ..] => (tag.to_string(), Tier::Imported),
            _ if project => continue,
            _ => ("my_set".into(), Tier::Imported),
        };
        review::validate_tag(&tag)?;
        grouped
            .entry(tag)
            .or_default()
            .extend(expand(&file, name, tier)?);
    }
    Ok(grouped)
}

pub fn collect(input: Open) -> Result<Vec<Group>, String> {
    let base = workspace::root(&paths::workspace_resolve(input.workspace.clone(), false)?)?;
    let label = if input.inputs.is_some() {
        "my_set"
    } else {
        "gallery"
    };
    let mut folder = String::new();
    let mut batches = BTreeMap::new();
    if let Some(files) = input.inputs {
        if input.gallery_ids.is_some() || files.is_empty() || files.iter().any(|p| !p.is_absolute())
        {
            return Err("inputs 需为非空绝对路径列表，不能与 gallery_ids 并用".into());
        }
        if files.len() == 1 && files[0].is_dir() {
            folder = files[0]
                .file_name()
                .ok_or("请选择具体图集文件夹")?
                .to_string_lossy()
                .into_owned();
            batches = scan(&files[0])?;
        } else {
            let mut batch = Vec::new();
            for path in files {
                let name = path
                    .file_name()
                    .ok_or("缺少文件名")?
                    .to_string_lossy()
                    .into_owned();
                if !image(&name) && extension(&name) != "zip" {
                    return Err(format!("请提供受支持的图片或 ZIP：{name}"));
                }
                batch.extend(expand(&path, name, Tier::Imported)?);
            }
            batches.insert(label.to_owned(), batch);
        }
    } else {
        let mut batch = Vec::new();
        let mut wanted = input
            .gallery_ids
            .map(|ids| ids.into_iter().collect::<HashSet<_>>());
        for row in gallery(&base)? {
            if wanted.as_mut().is_some_and(|ids| !ids.remove(&row.id)) {
                continue;
            }
            if !row.file.starts_with("captures/") && !row.file.starts_with("gallery/") {
                return Err("图库路径不合法".into());
            }
            let file = workspace::file(&base, &row.file)?;
            let name = format!("{}-{}.png", batch.len() + 1, row.label);
            batch.extend(expand(&file, name, Tier::Imported)?);
        }
        if wanted.is_some_and(|ids| !ids.is_empty()) {
            return Err("部分图库 ID 不存在，请刷新 gallery_list".into());
        }
        batches.insert(label.to_owned(), batch);
    }
    let mut groups = Vec::new();
    for (tag, mut pictures) in batches {
        if pictures.is_empty() {
            continue;
        }
        pictures.sort_by_cached_key(|p| (p.tier, sort_key(&p.name)));
        let total = pictures.len();
        let mut ids = std::collections::BTreeSet::new();
        pictures.retain(|p| ids.insert(p.id.clone()));
        let scope = serde_json::to_string(&(label, &folder, &tag)).map_err(|e| e.to_string())?;
        let key = digest(&serde_json::to_vec(&(&tag, ids)).map_err(|e| e.to_string())?);
        groups.push(Group {
            workspace: input.workspace.clone(),
            scope,
            tag,
            key,
            duplicates: total - pictures.len(),
            pictures,
        });
    }
    if groups.is_empty() {
        return Err("没有可审图片，请检查图集路径或图库筛选".into());
    }
    Ok(groups)
}
