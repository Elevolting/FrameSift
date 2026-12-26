use crate::review;
use crate::review_inputs::{self, Group, MediaReader, Open, Picture, Tier};
use crate::review_state::{self as state, Change, Decision, Mark, Marks, Progress, Rect};
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader};
use rmcp::schemars;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{Cursor, Write},
    path::PathBuf,
    sync::{Arc, Mutex},
};
use uuid::Uuid;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

#[derive(Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(deny_unknown_fields)]
pub struct List {
    /// Group session returned by review_open.
    session: String,
    /// Omit to include all. Use rejected for a second pass.
    status: Option<Decision>,
    offset: Option<usize>,
    /// Page size, 1 to 100.
    limit: Option<usize>,
}
#[derive(Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(deny_unknown_fields)]
pub struct Preview {
    session: String,
    /// Content ID returned by review_list.
    id: String,
    /// Preview long side, 64 to 2048 px. Defaults to 1024.
    max_side: Option<u32>,
    /// Optional crop to inspect in original, orientation-corrected pixels.
    crop: Option<Rect>,
}
#[derive(Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(deny_unknown_fields)]
struct Edit {
    id: String,
    decision: Decision,
    /// Pixel rectangle, top left origin. Omit to preserve an existing crop.
    crop: Option<Rect>,
    /// True discards a previous crop and keeps the whole image.
    clear_crop: Option<bool>,
}
#[derive(Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(deny_unknown_fields)]
pub struct Decide {
    session: String,
    /// Current revision returned by review_open, review_list or last mutation.
    revision: u64,
    /// One to 100 distinct image decisions, saved together.
    edits: Vec<Edit>,
}
#[derive(Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(deny_unknown_fields)]
pub struct Undo {
    session: String,
    revision: u64,
}
#[derive(Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(deny_unknown_fields)]
pub struct Reset {
    session: String,
    revision: u64,
    /// Explicit confirmation. Must exactly match the group's source tag.
    confirm_tag: String,
}
#[derive(Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(deny_unknown_fields)]
pub struct Export {
    session: String,
    revision: u64,
    /// Existing absolute output root for request/ or arch/.
    directory: PathBuf,
    /// Override the export label without changing the source group.
    tag: Option<String>,
}

#[derive(Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(deny_unknown_fields)]
pub struct FolderExport {
    session: String,
    revision: u64,
    /// Existing parent directory. The named child must not exist.
    directory: PathBuf,
    name: String,
}

struct Session {
    group: Group,
    undo: Vec<Marks>,
    last_revision: u64,
}

#[derive(Default, Clone)]
pub struct Sessions(Arc<Mutex<HashMap<String, Session>>>);

pub fn decode(bytes: &[u8]) -> Result<DynamicImage, String> {
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| e.to_string())?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(32768);
    limits.max_image_height = Some(32768);
    reader.limits(limits);
    let mut decoder = reader
        .into_decoder()
        .map_err(|e| format!("图片解码失败：{e}"))?;
    if decoder.total_bytes() > 512 * 1024 * 1024 {
        return Err("解码后单图超过 512 MiB".into());
    }
    let orientation = decoder.orientation().map_err(|e| e.to_string())?;
    let mut image = DynamicImage::from_decoder(decoder).map_err(|e| e.to_string())?;
    image.apply_orientation(orientation);
    Ok(image)
}

pub fn png(image: &DynamicImage) -> Result<Vec<u8>, String> {
    let mut out = Cursor::new(Vec::new());
    image
        .write_to(&mut out, ImageFormat::Png)
        .map_err(|e| e.to_string())?;
    Ok(out.into_inner())
}

pub fn thumbnail(image: &DynamicImage, side: u32) -> Result<Vec<u8>, String> {
    if image.height().max(image.width()) > side {
        png(&image.thumbnail(side, side))
    } else {
        png(image)
    }
}

fn decoded(item: &Picture, bytes: &[u8]) -> Result<DynamicImage, String> {
    if item.extension() == "avif" {
        decode(&crate::ffmpeg::decode_avif(bytes)?)
    } else {
        decode(bytes)
    }
}

pub(crate) fn crop(image: &DynamicImage, rect: Rect) -> Result<DynamicImage, String> {
    rect.check(image.width(), image.height())?;
    Ok(image.crop_imm(rect.x, rect.y, rect.width, rect.height))
}

fn status(progress: &Progress, item: &Picture) -> Decision {
    progress
        .mark(&item.id)
        .map_or(Decision::Pending, |mark| mark.decision)
}
fn describe(progress: &Progress, item: &Picture) -> Value {
    json!({"id":item.id,"name":item.name,"tier":item.tier,"animated":item.animated,
        "status":status(progress,item),"crop":progress.mark(&item.id).and_then(|mark|mark.crop)})
}
fn summary(session: &str, group: &Group, progress: &Progress) -> Value {
    let count = |decision| {
        group
            .pictures
            .iter()
            .filter(|item| status(progress, item) == decision)
            .count()
    };
    let accepted = count(Decision::Accepted);
    let rejected = count(Decision::Rejected);
    let next = group
        .pictures
        .iter()
        .find(|item| status(progress, item) == Decision::Pending);
    let optional = accepted >= review::TARGET && next.is_some_and(|p| p.tier == Tier::Reserve);
    json!({"session":session,"tag":group.tag,"export_tag":label(group,progress),"revision":progress.revision,
        "total":group.pictures.len(),"duplicates":group.duplicates,"accepted":accepted,"rejected":rejected,
        "pending":count(Decision::Pending),"flagged":group.pictures.len()-accepted-rejected-count(Decision::Pending),"reserve_optional":optional,
        "next":next.map(|item|describe(progress,item))})
}

fn label<'a>(group: &'a Group, progress: &'a Progress) -> &'a str {
    progress
        .labels
        .get(&group.key)
        .filter(|v| !v.is_empty())
        .unwrap_or(&group.tag)
}

fn lookup<'a>(group: &'a Group, id: &str) -> Result<&'a Picture, String> {
    group
        .pictures
        .iter()
        .find(|p| p.id == id)
        .ok_or_else(|| format!("图片 ID 不属于当前分组：{id}"))
}

fn save(group: &Group, progress: &mut Progress, marks: Marks) -> Result<(), String> {
    let change = Change {
        revision: progress.revision,
        marks: marks.clone(),
        batch: group.key.clone(),
        label: label(group, progress).to_owned(),
    };
    progress.revision = state::write(&group.workspace, &group.scope, change)?;
    progress.marks.extend(marks);
    Ok(())
}

impl Sessions {
    pub fn open(&self, input: Open) -> Result<Value, String> {
        self.replace(review_inputs::collect(input)?)
    }

    pub fn open_plan(&self, input: crate::shared_plan::Open) -> Result<Value, String> {
        self.replace(vec![crate::shared_plan::group(input)?])
    }

    fn replace(&self, queue: Vec<Group>) -> Result<Value, String> {
        let mut sessions = HashMap::new();
        let mut groups = Vec::new();
        for group in queue {
            let id = Uuid::new_v4().to_string();
            let progress = state::read(&group.workspace, &group.scope)?;
            groups.push(summary(&id, &group, &progress));
            sessions.insert(
                id,
                Session {
                    group,
                    undo: Vec::new(),
                    last_revision: progress.revision,
                },
            );
        }
        *self.0.lock().map_err(|e| e.to_string())? = sessions;
        Ok(json!({"groups":groups}))
    }

    fn access<T>(
        &self,
        id: &str,
        action: impl FnOnce(&mut Session, Progress) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut sessions = self.0.lock().map_err(|e| e.to_string())?;
        let session = sessions
            .get_mut(id)
            .ok_or("审核会话已失效，请重新调用 review_open")?;
        crate::shared_plan::check_queue(&session.group)?;
        let p = state::read(&session.group.workspace, &session.group.scope)?;
        if p.revision != session.last_revision {
            session.undo.clear();
        }
        session.last_revision = p.revision;
        action(session, p)
    }

    pub fn list(&self, query: List) -> Result<Value, String> {
        self.access(&query.session, |s, p| {
            let (offset, limit) = review_inputs::page(query.offset, query.limit)?;
            let rows: Vec<_> = s
                .group
                .pictures
                .iter()
                .filter(|item| query.status.is_none_or(|v| status(&p, item) == v))
                .collect();
            let total = rows.len();
            let items: Vec<_> = rows
                .into_iter()
                .skip(offset)
                .take(limit)
                .map(|i| describe(&p, i))
                .collect();
            let mut result = summary(&query.session, &s.group, &p);
            result["items"] = json!(items);
            result["filtered_total"] = json!(total);
            result["offset"] = json!(offset);
            result["undo_available"] = json!(s.undo.len());
            Ok(result)
        })
    }

    pub fn preview(&self, request: Preview) -> Result<(Value, Vec<u8>), String> {
        self.access(&request.session,|s,p|{
            let side=request.max_side.unwrap_or(1024);
            if !(64..=2048).contains(&side){return Err("max_side 应为 64 至 2048".into());}
            let item=lookup(&s.group,&request.id)?;
            let image=decoded(item,&MediaReader::default().bytes(item)?)?;
            let meta=json!({"item":describe(&p,item),"width":image.width(),"height":image.height(),
                "preview_crop":request.crop,"revision":p.revision});
            let view=if let Some(rect)=request.crop{crop(&image,rect)?}else{image};
            Ok((meta,thumbnail(&view,side)?))
        })
    }

    pub fn decide(&self, request: Decide) -> Result<Value, String> {
        self.access(&request.session, |s, mut p| {
            state::check_revision(&p, request.revision)?;
            if !(1..=100).contains(&request.edits.len()) {
                return Err("每次提交 1 至 100 张图片".into());
            }
            let mut updates = Marks::new();
            let mut before = Marks::new();
            let mut media = MediaReader::default();
            for edit in request.edits {
                let item = lookup(&s.group, &edit.id)?;
                let prior = p.mark(&edit.id);
                if before.insert(edit.id.clone(), prior).is_some() {
                    return Err("一次请求不能重复判定同一图片".into());
                }
                let rect = if edit.clear_crop == Some(true) {
                    if edit.crop.is_some() {
                        return Err("不能同时指定 crop 和 clear_crop".into());
                    }
                    None
                } else {
                    edit.crop.or_else(|| prior.and_then(|m| m.crop))
                };
                if item.animated && rect.is_some() {
                    return Err("动图必须整张保留".into());
                }
                let bytes = media.bytes(item)?;
                if rect.is_some() || edit.decision == Decision::Accepted {
                    let image = decoded(item, &bytes)?;
                    if let Some(r) = rect {
                        r.check(image.width(), image.height())?;
                    }
                }
                updates.insert(
                    edit.id,
                    Some(Mark {
                        decision: edit.decision,
                        crop: rect,
                    }),
                );
            }
            save(&s.group, &mut p, updates)?;
            s.last_revision = p.revision;
            s.undo.push(before);
            if s.undo.len() > 30 {
                s.undo.remove(0);
            }
            Ok(summary(&request.session, &s.group, &p))
        })
    }

    pub fn undo(&self, request: Undo) -> Result<Value, String> {
        self.access(&request.session, |s, mut p| {
            state::check_revision(&p, request.revision)?;
            let before = s.undo.last().ok_or("本会话没有可撤销的判定")?.clone();
            save(&s.group, &mut p, before)?;
            s.last_revision = p.revision;
            s.undo.pop();
            Ok(summary(&request.session, &s.group, &p))
        })
    }

    pub fn reset(&self, request: Reset) -> Result<Value, String> {
        self.access(&request.session, |s, mut p| {
            state::check_revision(&p, request.revision)?;
            if request.confirm_tag != s.group.tag {
                return Err("确认标签与当前组不匹配".into());
            }
            let updates = s
                .group
                .pictures
                .iter()
                .map(|item| (item.id.clone(), None))
                .collect();
            p.labels.remove(&s.group.key);
            save(&s.group, &mut p, updates)?;
            s.last_revision = p.revision;
            s.undo.clear();
            Ok(summary(&request.session, &s.group, &p))
        })
    }

    pub fn export_folder(&self, request: FolderExport) -> Result<Value, String> {
        use crate::plan::{self, Approved, Revision};
        self.access(&request.session, |s, p| {
            state::check_revision(&p, request.revision)?;
            let mut items = Vec::new();
            let mut output = plan::begin(request.directory, request.name)?;
            let mut reader = MediaReader::default();
            let mut count = 0;
            for item in &s.group.pictures {
                if status(&p,item) != Decision::Accepted {continue;}
                let rect = p.mark(&item.id).and_then(|m|m.crop);
                if item.animated && rect.is_some() { return Err("动图不能裁剪".into()); }
                count += 1;
                if let Some(entry) = &item.planned {
                    items.push(Approved {entry:entry.clone(),crop:rect});
                } else {
                    let bytes=reader.bytes(item)?;
                    let stem=format!("FrameSift_{count:04}");
                    let (data,ext)=if let Some(rect)=rect {
                        (png(&crop(&decoded(item,&bytes)?,rect)?)?,"png".to_owned())
                    } else {(bytes,item.extension())};
                    std::fs::write(output.temp.path().join(format!("{stem}.{ext}")),data).map_err(|e|e.to_string())?;
                    output.used.insert(stem.to_lowercase());
                    if item.member.is_none() {
                        let txt=item.file.with_extension("txt");
                        if txt.try_exists().map_err(|e|e.to_string())? {
                            let mut file=review_inputs::regular(&txt)?;
                            let mut dest=std::fs::File::create_new(output.temp.path().join(format!("{stem}.txt"))).map_err(|e|e.to_string())?;
                            std::io::copy(&mut file,&mut dest).map_err(|e|e.to_string())?;
                        }
                    }
                }
            }
            let check=Revision{workspace:s.group.workspace.clone(),scope:s.group.scope.clone(),revision:p.revision};
            let path=plan::export(output,items,Some(check))?;
            Ok(json!({"count":count,"path":path,"revision":p.revision}))
        })
    }

    pub fn export(&self, request: Export) -> Result<Value, String> {
        self.access(&request.session, |s, p| {
            state::check_revision(&p, request.revision)?;
            let tag = request
                .tag
                .unwrap_or_else(|| label(&s.group, &p).to_owned());
            review::validate_tag(&tag)?;
            let prefix = crate::mcp::project_prefix(&s.group.workspace)?;
            let mut writer = ZipWriter::new(review::stage(&request.directory)?);
            let options =
                SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
            let mut count = 0;
            let mut media = MediaReader::default();
            for item in &s.group.pictures {
                if status(&p, item) != Decision::Accepted {
                    continue;
                }
                let bytes = media.bytes(item)?;
                let (out, ext) = if let Some(rect) = p.mark(&item.id).and_then(|mark| mark.crop) {
                    if item.animated {
                        return Err("动图不能裁剪".into());
                    }
                    (
                        png(&crop(&decoded(item, &bytes)?, rect)?)?,
                        "png".to_owned(),
                    )
                } else {
                    (bytes, item.extension())
                };
                count += 1;
                let name = format!("{prefix}_{count:04}.{ext}");
                writer
                    .start_file(name, options)
                    .map_err(|e| e.to_string())?;
                writer.write_all(&out).map_err(|e| e.to_string())?;
            }
            if count == 0 {
                return Err("没有通过图可导出".into());
            }
            writer
                .start_file(format!("{tag}.txt"), options)
                .map_err(|e| e.to_string())?;
            writer
                .write_all(tag.as_bytes())
                .map_err(|e| e.to_string())?;
            let zip = writer.finish().map_err(|e| e.to_string())?;
            state::check_revision(
                &state::read(&s.group.workspace, &s.group.scope)?,
                request.revision,
            )?;
            let output = review::commit(
                review::Output {
                    directory: request.directory,
                    tag: tag.clone(),
                    prefix,
                },
                zip,
            )?;
            Ok(json!({"path":output,"count":count,"tag":tag,"revision":p.revision}))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn disk_progress_rejects_stale_decisions_and_changed_sources() {
        let project = tempfile::tempdir().unwrap();
        let workspace = project.path().to_owned();
        crate::paths::workspace_resolve(workspace.clone(), true).unwrap();
        let input = workspace.join("photo.png");
        fs::write(&input, include_bytes!("../icons/icon.png")).unwrap();
        let open = || Open {
            workspace: workspace.clone(),
            inputs: Some(vec![input.clone()]),
            gallery_ids: None,
        };
        let first = Sessions::default();
        let second = Sessions::default();
        let a = first.open(open()).unwrap();
        let b = second.open(open()).unwrap();
        let sa = a["groups"][0]["session"].as_str().unwrap().to_owned();
        let sb = b["groups"][0]["session"].as_str().unwrap().to_owned();
        let id = a["groups"][0]["next"]["id"].as_str().unwrap().to_owned();
        let edit = || Edit {
            id: id.clone(),
            decision: Decision::Accepted,
            crop: Some(Rect {
                x: 1,
                y: 2,
                width: 8,
                height: 9,
            }),
            clear_crop: None,
        };
        let decide = |session: String| Decide {
            session,
            revision: 0,
            edits: vec![edit()],
        };
        first.decide(decide(sa.clone())).unwrap();
        assert!(second.decide(decide(sb.clone())).is_err());
        let rows = second
            .list(List {
                session: sb,
                status: Some(Decision::Accepted),
                offset: None,
                limit: None,
            })
            .unwrap();
        assert_eq!(rows["items"][0]["crop"]["height"], 9);
        assert_eq!(rows["revision"], 1);
        fs::write(&input, b"changed").unwrap();
        let dest = tempfile::tempdir().unwrap();
        assert!(first
            .export(Export {
                session: sa.clone(),
                revision: 1,
                directory: dest.path().to_owned(),
                tag: None
            })
            .is_err());
        assert_eq!(fs::read_dir(dest.path()).unwrap().count(), 0);
        assert_eq!(
            first
                .undo(Undo {
                    session: sa,
                    revision: 1
                })
                .unwrap()["pending"],
            1
        );
    }

    #[test]
    fn imported_duplicates_keep_the_primary_slot() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path();
        fs::create_dir_all(root.join("review/group/fst")).unwrap();
        fs::create_dir_all(root.join("import/active/spring")).unwrap();
        fs::write(root.join("review/group/spring.txt"), b"spring").unwrap();
        let bytes = include_bytes!("../icons/icon.png");
        fs::write(root.join("review/group/fst/sample.png"), bytes).unwrap();
        fs::write(root.join("import/active/spring/copy.png"), bytes).unwrap();
        crate::paths::workspace_resolve(root.to_owned(), true).unwrap();
        let groups = review_inputs::collect(Open {
            workspace: root.to_owned(),
            inputs: Some(vec![root.to_owned()]),
            gallery_ids: None,
        })
        .unwrap();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].duplicates, 1);
        assert!(groups[0].pictures[0].tier == Tier::Primary);
    }
}
