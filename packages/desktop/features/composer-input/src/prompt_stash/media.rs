//! Prompt media files under `<state>/prompt-media`, compatible with `packages/tui/src/prompt/media.ts`:
//! image/video `data:` attachments become `file://` URIs with a `path`, named by their sha256 hex,
//! and unreferenced files older than 24 h are pruned.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde_json::Value;
use sha2::{Digest, Sha256};

use super::jsonl::server_file;

const MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);

pub fn media_dir(state: &Path) -> PathBuf {
    state.join("prompt-media")
}

/// `promptServer`: the identity history and the stash record a server's files under: its URL's origin,
/// or "" when the URL has none or does not parse.
pub fn prompt_server(url: Option<&str>) -> String {
    url.and_then(|url| url::Url::parse(url).ok()).map(|url| url.origin().ascii_serialization()).unwrap_or_default()
}

pub fn persist_prompt(prompt: &mut Value, state: &Path, server: &str) {
    let directory = media_dir(state);
    let Some(files) = prompt.get_mut("files").and_then(Value::as_array_mut) else { return };
    for file in files.iter_mut() {
        if server_file(file) == Some(true) {
            if file.get("server").is_none_or(Value::is_null) {
                file["server"] = Value::String(server.to_owned());
            }
            continue;
        }
        let Some(uri) = file.get("uri").and_then(Value::as_str) else { continue };
        let Some((mime, data)) = parse_media(uri) else { continue };
        let Some(bytes) = opencode_kit::model::base64_decode(data) else { continue };
        let extension = kept_video_extension(mime);
        let existing = file.get("path");
        let gone = existing.and_then(Value::as_str).is_some_and(|path| {
            Path::new(path).parent() == Some(directory.as_path()) && !Path::new(path).exists()
        });
        let local = match existing {
            Some(Value::String(path)) if !gone => Some(PathBuf::from(path)),
            Some(Value::String(_) | Value::Null) | None => write_media(state, &bytes, &extension),
            // A path of another JSON type is kept as it is, like a non-string path.
            Some(_) => None,
        };
        let Some(local) = local.filter(|local| !local.as_os_str().is_empty()) else { continue };
        file["uri"] = Value::String(file_url(&local));
        file["path"] = Value::String(local.to_string_lossy().into_owned());
    }
}

fn parse_media(uri: &str) -> Option<(&str, &str)> {
    let rest = uri.strip_prefix("data:")?;
    let end = rest.find([';', ','])?;
    let mime = &rest[..end];
    if !(mime.starts_with("video/") || mime.starts_with("image/")) || mime.len() <= 6 {
        return None;
    }
    let data = rest[end..].strip_prefix(";base64,")?;
    Some((mime, data))
}

fn media_path(state: &Path, bytes: &[u8], extension: &str) -> PathBuf {
    let digest = Sha256::digest(bytes);
    let hash: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    media_dir(state).join(format!("{hash}{extension}"))
}

fn kept_video_extension(mime: &str) -> String {
    let mime = mime.to_ascii_lowercase();
    match mime.as_str() {
        "image/avif" => ".avif".into(),
        "image/gif" => ".gif".into(),
        "image/jpeg" => ".jpeg".into(),
        "video/x-m4v" => ".m4v".into(),
        "video/quicktime" => ".mov".into(),
        "video/mp4" => ".mp4".into(),
        "image/png" => ".png".into(),
        "image/svg+xml" => ".svg".into(),
        "image/webp" => ".webp".into(),
        other => {
            let subtype = other.split('/').nth(1).unwrap_or("");
            let clean: String = subtype
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '+' | '-'))
                .collect();
            format!(".{clean}")
        }
    }
}

fn write_media(state: &Path, bytes: &[u8], extension: &str) -> Option<PathBuf> {
    let dir = media_dir(state);
    let local = media_path(state, bytes, extension);
    if local.exists() {
        touch(&local);
        return Some(local);
    }
    if let Err(err) = fs::create_dir_all(&dir) {
        return failed(&dir, &err);
    }
    let tmp = dir.join(format!(
        "{}.{}.{}.tmp",
        local.file_name()?.to_string_lossy(),
        std::process::id(),
        super::lock::temp_suffix()
    ));
    if let Err(err) = fs::write(&tmp, bytes) {
        drop(fs::remove_file(&tmp));
        return failed(&tmp, &err);
    }
    match fs::rename(&tmp, &local) {
        Ok(()) => Some(local),
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists || local.exists() => {
            drop(fs::remove_file(&tmp));
            touch(&local);
            Some(local)
        }
        Err(err) => {
            drop(fs::remove_file(&tmp));
            failed(&local, &err)
        }
    }
}

fn failed<T>(path: &Path, err: &std::io::Error) -> Option<T> {
    let _ = (path, err);
    None
}

pub fn touch(path: &Path) {
    touch_at(path, rune::time::system_now());
}

pub fn touch_at(path: &Path, now: SystemTime) {
    if let Ok(file) = fs::OpenOptions::new().write(true).open(path) {
        drop(file.set_modified(now));
    }
}

pub fn keep_prompt(prompt: &Value, state: &Path) {
    keep_prompt_at(prompt, state, rune::time::system_now());
}

pub fn keep_prompt_at(prompt: &Value, state: &Path, now: SystemTime) {
    let files = prompt.get("files").and_then(Value::as_array);
    let Some(files) = files else { return };
    let dir = media_dir(state);
    for file in files {
        let Some(local) = file.get("path").and_then(Value::as_str).map(PathBuf::from) else { continue };
        if local.parent() == Some(dir.as_path()) {
            touch_at(&local, now);
        }
    }
}

pub fn prune(state: &Path, now: SystemTime) -> Result<(), String> {
    let dir = media_dir(state);
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(_) => return Ok(()),
    };
    let names: Vec<ManyPath> = entries.flatten().map(|entry| ManyPath::from(&entry)).collect();
    if names.is_empty() {
        return Ok(());
    }
    let Some(history) = read_referenced(state, "prompt-history.jsonl") else { return Ok(()) };
    let Some(stash) = read_referenced(state, "prompt-stash.jsonl") else { return Ok(()) };
    for ManyPath { name, path } in names {
        if history.contains(&name) || stash.contains(&name) {
            continue;
        }
        let Ok(meta) = fs::metadata(&path) else { continue };
        if !meta.is_file() {
            continue;
        }
        let Ok(modified) = meta.modified() else { continue };
        let age = now.duration_since(modified).unwrap_or(Duration::ZERO);
        if age < MAX_AGE {
            continue;
        }
        drop(fs::remove_file(&path));
    }
    Ok(())
}

struct ManyPath {
    name: String,
    path: PathBuf,
}

impl From<&std::fs::DirEntry> for ManyPath {
    fn from(entry: &std::fs::DirEntry) -> Self {
        Self { name: entry.file_name().to_string_lossy().into_owned(), path: entry.path() }
    }
}

fn read_referenced(state: &Path, filename: &str) -> Option<String> {
    let path = state.join(filename);
    match fs::read_to_string(&path) {
        Ok(text) => Some(text),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Some(String::new()),
        Err(_) => None,
    }
}

pub fn file_url(path: &Path) -> String {
    match url::Url::from_file_path(path) {
        Ok(url) => url.to_string(),
        Err(()) => format!("file://{}", path.to_string_lossy().replace('\\', "/")),
    }
}

pub fn path_from_file_url(uri: &str) -> Option<PathBuf> {
    url::Url::parse(uri).ok()?.to_file_path().ok()
}
