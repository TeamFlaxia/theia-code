//! Converts a stored TUI `PromptInfo` back into a desktop composer draft.

use std::ops::Range;
use std::path::Path;
use std::sync::Arc;
use std::time::SystemTime;

use opencode_kit::client::{Mention, PathAttachment};
use opencode_kit::model::Attachment;
use opencode_kit::prompt::{inline_attachment_key, path_attachment_key};
use opencode_kit::quote::PromptComment;
use opencode_runtime::{ContextFile, Entry};
use serde_json::Value;

use super::jsonl::StashEntry;

const MAX_RESTORE_BYTES: u64 = 20 * 1024 * 1024;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct RestoredDraft {
    pub entry: Entry,
    pub caret: usize,
    pub files: Vec<Attachment>,
    pub paths: Vec<PathAttachment>,
    pub context: Vec<ContextFile>,
    pub quotes: Vec<PromptComment>,
    pub shell: bool,
}

pub fn prepare(entry: &StashEntry, state: Option<&Path>, now: SystemTime) -> RestoredDraft {
    let prompt = &entry.prompt;
    let text = prompt.get("text").and_then(Value::as_str).unwrap_or_default().to_owned();
    let mut pills: Vec<(Range<usize>, String)> = Vec::new();
    let mut files: Vec<Attachment> = Vec::new();
    let mut paths: Vec<PathAttachment> = Vec::new();

    for agent in prompt.get("agents").and_then(Value::as_array).into_iter().flatten() {
        let Some(name) = agent.get("name").and_then(Value::as_str) else { continue };
        if let Some(range) = mention_range(&text, agent.get("mention")) {
            pills.push((range, format!("agent:{name}")));
        }
    }
    for skill in prompt.get("skills").and_then(Value::as_array).into_iter().flatten() {
        let Some(id) = skill.get("id").and_then(Value::as_str) else { continue };
        if let Some(range) = mention_range(&text, skill.get("mention")) {
            pills.push((range, format!("skill:{id}")));
        }
    }
    if let Some(list) = prompt.get("files").and_then(Value::as_array) {
        for file in list {
            let Some(uri) = file.get("uri").and_then(Value::as_str) else { continue };
            let name = file.get("name").and_then(Value::as_str).unwrap_or("attachment");
            let mime = file.get("mime").and_then(Value::as_str).unwrap_or("application/octet-stream");
            let mention = mention_range(&text, file.get("mention"));
            let mention_meta = mention_value(file);
            if file.get("desktopPath").and_then(Value::as_bool) == Some(true) {
                let Some(path) = file
                    .get("path")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .or_else(|| super::decode_file_uri(uri).and_then(|path| path.to_str().map(str::to_owned)))
                else { continue };
                add_path(&mut paths, &path, name, mime, mention_meta);
                let key = path_attachment_key(&path);
                push_pill(&mut pills, mention, format!("attachment:{key}"));
                continue;
            }
            if let Some(hash) = opencode_kit::model::media_hash(uri) {
                let mut att = Attachment { mime: mime.to_owned(), name: name.to_owned(), bytes: Arc::from([]), media: Some(hash.to_owned()) };
                let index = inline_index(&files, &att);
                if index.is_none() {
                    files.push(att.clone());
                    att = files.last().cloned().unwrap_or(att);
                }
                push_pill(&mut pills, mention, format!("attachment:{}", inline_attachment_key(&att)));
                continue;
            }
            if let Some(data) = uri.strip_prefix("data:") {
                let Some((meta, payload)) = data.split_once(',') else { continue };
                let Some(bytes) = opencode_kit::model::base64_decode(payload) else { continue };
                let data_mime = meta.strip_suffix(";base64").unwrap_or(meta);
                let att = Attachment {
                    mime: if data_mime.is_empty() { mime.to_owned() } else { data_mime.to_owned() },
                    name: name.to_owned(),
                    bytes: Arc::from(bytes),
                    media: None,
                };
                let att = dedup_inline(&mut files, att);
                push_pill(&mut pills, mention, format!("attachment:{}", inline_attachment_key(&att)));
                continue;
            }
            if uri.starts_with("file:") {
                if file.get("path").and_then(Value::as_str).is_none() {
                    let Some(path) = super::decode_file_uri(uri).and_then(|path| path.to_str().map(str::to_owned)) else { continue };
                    add_path(&mut paths, &path, name, mime, mention_meta);
                    let key = path_attachment_key(&path);
                    push_pill(&mut pills, mention, format!("attachment:{key}"));
                    continue;
                }
                let local = file
                    .get("path")
                    .and_then(Value::as_str)
                    .map(std::path::PathBuf::from)
                    .or_else(|| super::decode_file_uri(uri));
                let Some(local) = local else { continue };
                let inside_media = state.is_some_and(|state| local.parent() == Some(super::media::media_dir(state).as_path()));
                if inside_media {
                    super::media::touch_at(&local, now);
                }
                let is_dir = std::fs::metadata(&local).map(|m| m.is_dir()).unwrap_or(false);
                if is_dir {
                    let Some(path) = local.to_str() else { continue };
                    let dir_mime = if mime == "application/octet-stream" { "application/x-directory" } else { mime };
                    add_path(&mut paths, path, name, dir_mime, mention_meta);
                    let key = path_attachment_key(path);
                    push_pill(&mut pills, mention, format!("attachment:{key}"));
                    continue;
                }
                if let Some(att) = read_attachment(&local, name, mime) {
                    let att = dedup_inline(&mut files, att);
                    push_pill(&mut pills, mention, format!("attachment:{}", inline_attachment_key(&att)));
                }
            }
        }
    }

    let desktop = prompt.get("desktop");
    if let Some(desktop) = desktop {
        // Desktop path attachments can carry several mentions of the same path; the TUI schema
        // splits them across one file entry per mention, but an entry written by this app also
        // keeps the grouped `pathMentions` list so none are lost.
        if let Some(groups) = desktop.get("pathMentions").and_then(Value::as_array) {
            for group in groups {
                let Some(path) = group.get("path").and_then(Value::as_str) else { continue };
                let Some(mentions) = group.get("mentions").and_then(Value::as_array) else { continue };
                let index = match path_index(&paths, path) {
                    Some(index) => index,
                    None => {
                        paths.push(PathAttachment {
                            name: opencode_kit::path::basename(path).to_owned(),
                            mime: "application/octet-stream".into(),
                            path: path.to_owned(),
                            mentions: Vec::new(),
                        });
                        paths.len() - 1
                    }
                };
                for value in mentions {
                    let Some(mention) = parse_mention(value) else { continue };
                    if !paths[index].mentions.contains(&mention) {
                        paths[index].mentions.push(mention);
                    }
                }
            }
        }
        // Desktop pills (including `file:`, `reference:` and `session:` ids the TUI prompt
        // schema cannot express) are kept as exact byte ranges beside the derived TUI fields.
        if let Some(list) = desktop.get("pills").and_then(Value::as_array) {
            for value in list {
                let Some(pill) = parse_desktop_pill(&text, value) else { continue };
                pills.push(pill);
            }
        }
    }
    let quotes = desktop
        .and_then(|d| d.get("quotes"))
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(PromptComment::parse).collect())
        .unwrap_or_default();
    let context = desktop
        .and_then(|d| d.get("context"))
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|item| {
                    Some(ContextFile {
                        path: item.get("path")?.as_str()?.to_owned(),
                        start: item.get("start")?.as_u64()?.try_into().ok()?,
                        end: item.get("end")?.as_u64()?.try_into().ok()?,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let shell = prompt.get("mode").and_then(Value::as_str) == Some("shell");
    let mut entry = Entry { text: text.clone(), pills };
    entry.pills.sort_by_key(|(range, _)| (range.start, range.end));
    entry.pills.dedup();
    RestoredDraft {
        entry,
        caret: text.len(),
        files,
        paths,
        context,
        quotes,
        shell,
    }
}

fn mention_value(file: &Value) -> Option<Mention> {
    parse_mention(file.get("mention")?)
}

fn parse_mention(value: &Value) -> Option<Mention> {
    let mention = value.as_object()?;
    Some(Mention {
        start: mention.get("start")?.as_u64()?.try_into().ok()?,
        end: mention.get("end")?.as_u64()?.try_into().ok()?,
        text: mention.get("text")?.as_str()?.to_owned(),
    })
}

fn parse_desktop_pill(text: &str, value: &Value) -> Option<(Range<usize>, String)> {
    let (start, end, id) = match value {
        Value::Array(items) => (
            items.first()?.as_u64()?,
            items.get(1)?.as_u64()?,
            items.get(2)?.as_str()?,
        ),
        Value::Object(object) => (
            object.get("start")?.as_u64()?,
            object.get("end")?.as_u64()?,
            object.get("id").or_else(|| object.get("pill"))?.as_str()?,
        ),
        _ => return None,
    };
    let start = usize::try_from(start).ok()?;
    let end = usize::try_from(end).ok()?;
    if start >= end || end > text.len() || !text.is_char_boundary(start) || !text.is_char_boundary(end) {
        return None;
    }
    Some((start..end, id.to_owned()))
}

/// Adds `mention` to the path attachment `path`, creating it if this is its first mention, and
/// keeps every distinct mention rather than only the first.
fn add_path(paths: &mut Vec<PathAttachment>, path: &str, name: &str, mime: &str, mention: Option<Mention>) {
    let index = match path_index(paths, path) {
        Some(index) => index,
        None => {
            paths.push(PathAttachment {
                name: name.to_owned(),
                mime: mime.to_owned(),
                path: path.to_owned(),
                mentions: Vec::new(),
            });
            paths.len() - 1
        }
    };
    if let Some(mention) = mention && !paths[index].mentions.contains(&mention) {
        paths[index].mentions.push(mention);
    }
}

fn mention_range(text: &str, mention: Option<&Value>) -> Option<Range<usize>> {
    let mention = mention?.as_object()?;
    let text_out = mention.get("text")?.as_str()?;
    if text_out.is_empty() {
        return None;
    }
    let start = mention.get("start")?.as_u64()?;
    let end = mention.get("end")?.as_u64()?;
    let convert = |offset: u64| -> Option<usize> {
        let units = usize::try_from(offset).ok()?;
        utf16_to_byte(text, units)
    };
    if let (Some(s), Some(e)) = (convert(start), convert(end))
        && s < e
        && text.get(s..e) == Some(text_out)
    {
        return Some(s..e);
    }
    let s = usize::try_from(start).ok()?;
    let e = usize::try_from(end).ok()?;
    if s < e && e <= text.len() && text.is_char_boundary(s) && text.is_char_boundary(e) && text.get(s..e) == Some(text_out) {
        return Some(s..e);
    }
    let s = text.find(text_out)?;
    Some(s..s + text_out.len())
}

fn utf16_to_byte(text: &str, units: usize) -> Option<usize> {
    let mut count = 0usize;
    if units == 0 {
        return Some(0);
    }
    for (offset, ch) in text.char_indices() {
        if count == units {
            return Some(offset);
        }
        count += ch.len_utf16();
        if count > units {
            return None;
        }
    }
    (count == units).then_some(text.len())
}

fn push_pill(pills: &mut Vec<(Range<usize>, String)>, range: Option<Range<usize>>, id: String) {
    if let Some(range) = range {
        pills.push((range, id));
    }
}

fn path_index(paths: &[PathAttachment], path: &str) -> Option<usize> {
    paths.iter().position(|p| p.path == path)
}

fn inline_index(files: &[Attachment], candidate: &Attachment) -> Option<usize> {
    files.iter().position(|f| {
        f.mime == candidate.mime
            && f.name == candidate.name
            && f.media == candidate.media
            && f.bytes == candidate.bytes
    })
}

fn dedup_inline(files: &mut Vec<Attachment>, candidate: Attachment) -> Attachment {
    if let Some(index) = inline_index(files, &candidate) {
        return files[index].clone();
    }
    files.push(candidate.clone());
    candidate
}

fn read_attachment(local: &Path, name: &str, mime: &str) -> Option<Attachment> {
    let meta = std::fs::metadata(local).ok()?;
    if !meta.is_file() || meta.len() > MAX_RESTORE_BYTES {
        return None;
    }
    let bytes = std::fs::read(local).ok()?;
    let mime = if mime == "application/octet-stream" {
        mime_for_path(local).unwrap_or(mime).to_owned()
    } else {
        mime.to_owned()
    };
    Some(Attachment { mime, name: name.to_owned(), bytes: Arc::from(bytes), media: None })
}

fn mime_for_path(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "svg" => Some("image/svg+xml"),
        "avif" => Some("image/avif"),
        "mp4" => Some("video/mp4"),
        "mov" => Some("video/quicktime"),
        "m4v" => Some("video/x-m4v"),
        "webm" => Some("video/webm"),
        "mp3" => Some("audio/mpeg"),
        "wav" => Some("audio/wav"),
        "pdf" => Some("application/pdf"),
        "txt" => Some("text/plain"),
        _ => None,
    }
}

/// Convert the desktop prompt's captured file mention data into a TUI `FileInput` without an attachment.
pub fn file_mention_json(uri: &str, name: &str, mime: &str, mention: Option<&Mention>) -> Value {
    let mut file = serde_json::Map::new();
    file.insert("uri".into(), uri.into());
    file.insert("name".into(), name.into());
    file.insert("mime".into(), mime.into());
    if let Some(mention) = mention {
        file.insert("mention".into(), serde_json::json!({ "start": mention.start, "end": mention.end, "text": mention.text }));
    }
    Value::Object(file)
}

