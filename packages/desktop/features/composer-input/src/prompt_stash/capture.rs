//! Converts a desktop composer draft into the TUI `PromptInfo` JSON stored in the shared stash.

use std::ops::Range;
use std::path::Path;

use opencode_kit::client::{Mention, PathAttachment};
use opencode_kit::model::Attachment;
use opencode_kit::prompt::{inline_attachment_key, path_attachment_key};
use opencode_kit::quote::PromptComment;
use opencode_runtime::ContextFile;
use serde_json::{Map, Value};

use super::jsonl::StashEntry;
use super::media::file_url;
use super::restore::file_mention_json;

/// Encode the composer's visible draft as a stored stash prompt (`PromptInfo`), as the TUI does:
/// text and `@` pills become files, agents and skills; the desktop-only context and comments
/// travel under `desktop` and are restored when this app reads the entry back.
pub fn encode(
    text: &str,
    pills: &[(Range<usize>, String)],
    files: &[Attachment],
    paths: &[PathAttachment],
    context: &[ContextFile],
    quotes: &[PromptComment],
    shell: bool,
) -> Value {
    let mut out_files = Vec::new();
    for file in files {
        let key_id = format!("attachment:{}", inline_attachment_key(file));
        let uri = match &file.media {
            Some(hash) => format!("media:{hash}"),
            None => opencode_kit::client::data_url(&file.mime, &file.bytes),
        };
        let mentions: Vec<Option<Mention>> = mentions_for(text, pills, &key_id);
        if mentions.is_empty() {
            out_files.push(file_mention_json(&uri, &file.name, &file.mime, None));
        } else {
            for mention in mentions {
                out_files.push(file_mention_json(&uri, &file.name, &file.mime, mention.as_ref()));
            }
        }
    }
    for path in paths {
        let key_id = format!("attachment:{}", path_attachment_key(&path.path));
        let mut mentions = mentions_for(text, pills, &key_id);
        if mentions.is_empty() && !path.mentions.is_empty() {
            mentions = path.mentions.iter().cloned().map(Some).collect();
        }
        if mentions.is_empty() {
            mentions.push(None);
        }
        for mention in mentions {
            let uri = file_url(Path::new(&path.path));
            let mut value = file_mention_json(&uri, &path.name, &path.mime, mention.as_ref());
            if let Value::Object(map) = &mut value {
                map.insert("desktopPath".into(), Value::Bool(true));
                map.insert("path".into(), Value::String(path.path.clone()));
            }
            out_files.push(value);
        }
    }

    let mut agents = Vec::new();
    let mut skills = Vec::new();
    for (range, id) in pills {
        let Some((kind, name)) = id.split_once(':') else { continue };
        let Some(mention) = mention_for(text, range) else { continue };
        if kind == "agent" {
            agents.push(serde_json::json!({ "name": name, "mention": mention }));
        } else if kind == "skill" {
            skills.push(serde_json::json!({ "id": name, "name": name, "mention": mention }));
        }
    }

    let mut prompt = Map::new();
    prompt.insert("text".into(), Value::String(text.to_owned()));
    prompt.insert("files".into(), Value::Array(out_files));
    prompt.insert("agents".into(), Value::Array(agents));
    prompt.insert("skills".into(), Value::Array(skills));
    prompt.insert("pasted".into(), Value::Array(Vec::new()));
    if shell {
        prompt.insert("mode".into(), Value::String("shell".into()));
    }
    let path_mentions: Vec<Value> = paths
        .iter()
        .filter(|path| !path.mentions.is_empty())
        .map(|path| {
            serde_json::json!({
                "path": path.path,
                "mentions": path.mentions.iter().map(|m| {
                    serde_json::json!({ "start": m.start, "end": m.end, "text": m.text })
                }).collect::<Vec<_>>(),
            })
        })
        .collect();
    if !context.is_empty() || !quotes.is_empty() || !pills.is_empty() || !path_mentions.is_empty() {
        let mut desktop = Map::new();
        if !context.is_empty() {
            desktop.insert(
                "context".into(),
                Value::Array(
                    context
                        .iter()
                        .map(|item| serde_json::json!({ "path": item.path, "start": item.start, "end": item.end }))
                        .collect(),
                ),
            );
        }
        if !quotes.is_empty() {
            desktop.insert("quotes".into(), Value::Array(quotes.iter().map(PromptComment::json).collect()));
        }
        // Desktop-only pills (`file:`, `reference:`, `session:`, ...) and path attachment labels
        // that the TUI prompt schema cannot represent stay under `desktop` for this app to read back.
        if !pills.is_empty() {
            desktop.insert(
                "pills".into(),
                Value::Array(
                    pills
                        .iter()
                        .map(|(range, id)| serde_json::json!([range.start, range.end, id]))
                        .collect(),
                ),
            );
        }
        if !path_mentions.is_empty() {
            desktop.insert("pathMentions".into(), Value::Array(path_mentions));
        }
        prompt.insert("desktop".into(), Value::Object(desktop));
    }
    Value::Object(prompt)
}

/// Preview text and metadata for a stash entry: its first non-empty line trimmed and shortened.
pub fn preview(entry: &StashEntry) -> String {
    let line = entry.text().split('\n').next().unwrap_or_default().trim();
    let mut chars = line.chars();
    let mut out = String::new();
    for ch in chars.by_ref().take(50) {
        out.push(ch);
    }
    if chars.next().is_some() {
        out.push('…');
    }
    out
}

fn mentions_for(text: &str, pills: &[(Range<usize>, String)], key_id: &str) -> Vec<Option<Mention>> {
    pills
        .iter()
        .filter(|(_, id)| id == key_id)
        .filter_map(|(range, _)| mention_for(text, range))
        .map(Some)
        .collect()
}

fn mention_for(text: &str, range: &Range<usize>) -> Option<Mention> {
    if range.start >= range.end || range.end > text.len() {
        return None;
    }
    if !text.is_char_boundary(range.start) || !text.is_char_boundary(range.end) {
        return None;
    }
    let value = text.get(range.clone())?;
    Some(Mention {
        start: utf16_offset(text, range.start),
        end: utf16_offset(text, range.end),
        text: value.to_owned(),
    })
}

fn utf16_offset(text: &str, byte: usize) -> usize {
    text[..byte.min(text.len())].encode_utf16().count()
}
