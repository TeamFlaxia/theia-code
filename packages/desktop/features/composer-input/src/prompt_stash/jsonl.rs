//! Tolerant JSONL store for `<opencode state>/prompt-stash.jsonl`, byte-compatible with
//! `packages/tui/src/prompt/stash.ts` and `opencode-local/jsonl`'s stash functions.

use std::path::{Path, PathBuf};

use serde_json::{Number, Value, json};

use super::lock;

pub const MAX_STASH_ENTRIES: usize = 50;

#[derive(Clone, Debug, PartialEq)]
pub struct StashEntry {
    pub prompt: Value,
    /// JSON number, kept verbatim so rewrite serialization matches the TUI's `JSON.stringify`.
    pub timestamp: Value,
}

impl StashEntry {
    pub fn new(prompt: Value, timestamp_ms: u64) -> Self {
        Self { prompt, timestamp: json!(timestamp_ms) }
    }

    pub fn json(&self) -> Value {
        json!({ "prompt": self.prompt, "timestamp": self.timestamp })
    }

    pub fn text(&self) -> &str {
        self.prompt.get("text").and_then(Value::as_str).unwrap_or_default()
    }

    pub fn timestamp_ms(&self) -> Option<f64> {
        self.timestamp.as_f64()
    }

    pub fn from_value(v: &Value) -> Option<Self> {
        let object = v.as_object()?;
        let prompt = parse_prompt(object.get("prompt")?.clone())?;
        let timestamp = object.get("timestamp")?;
        if !timestamp.is_number() {
            return None;
        }
        Some(Self { prompt, timestamp: timestamp.clone() })
    }
}

pub fn parse_prompt(mut prompt: Value) -> Option<Value> {
    let object = prompt.as_object_mut()?;
    if !object.get("text").is_some_and(Value::is_string) || !object.get("pasted").is_some_and(Value::is_array) {
        return None;
    }
    match object.get_mut("files") {
        None => {}
        // `null?.map` is `undefined`, which JSON leaves out.
        Some(Value::Null) => {
            object.remove("files");
        }
        Some(Value::Array(files)) => {
            for file in files.iter_mut() {
                if !server_file(file)? {
                    continue;
                }
                let file = file.as_object_mut()?;
                if file.get("server").is_none_or(Value::is_null) {
                    file.insert("server".into(), Value::String(String::new()));
                }
            }
        }
        Some(_) => return None,
    }
    Some(prompt)
}

/// `isServerFile` from the TUI prompt schema: `file:` URI, no local `path`, and not a `@` mention.
pub fn server_file(file: &Value) -> Option<bool> {
    let object = file.as_object()?;
    let uri = object.get("uri")?.as_str()?;
    if !uri.starts_with("file:") {
        return Some(false);
    }
    if object.get("path").is_some_and(Value::is_truthy) {
        return Some(false);
    }
    match object.get("mention") {
        None | Some(Value::Null) => Some(true),
        Some(Value::Object(m)) => Some(!m.get("text")?.as_str()?.starts_with('@')),
        Some(_) => None,
    }
}

trait Truthy {
    fn is_truthy(&self) -> bool;
}

impl Truthy for Value {
    fn is_truthy(&self) -> bool {
        match self {
            Value::Null => false,
            Value::Bool(b) => *b,
            Value::Number(n) => n.as_f64() != Some(0.0),
            Value::String(s) => !s.is_empty(),
            Value::Array(_) | Value::Object(_) => true,
        }
    }
}

pub fn parse_stash(text: &str) -> Vec<StashEntry> {
    let mut entries: Vec<StashEntry> = text
        .split('\n')
        .filter(|line| !line.is_empty())
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter_map(|v| StashEntry::from_value(&v))
        .collect();
    if entries.len() > MAX_STASH_ENTRIES {
        let start = entries.len() - MAX_STASH_ENTRIES;
        entries.drain(..start);
    }
    entries
}

pub fn body(entries: &[StashEntry]) -> String {
    let mut text = String::new();
    for entry in entries {
        stringify(&entry.json(), &mut text);
        text.push('\n');
    }
    text
}

/// `JSON.stringify(value)` with JavaScript number formatting and insertion key order.
pub fn stringify(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(value) => out.push_str(if *value { "true" } else { "false" }),
        Value::Number(number) => out.push_str(&number_text(number)),
        Value::String(text) => out.push_str(&serde_json::to_string(text).unwrap_or_default()),
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                stringify(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            for (index, (key, item)) in map.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key).unwrap_or_default());
                out.push(':');
                stringify(item, out);
            }
            out.push('}');
        }
    }
}

// `Number.prototype.toString` for finite numbers, matching `opencode-local`'s
// `jsonc::stringify`: serde's `1.0` and JavaScript's `1` serialize the same.
fn number_text(number: &Number) -> String {
    if let Some(value) = number.as_i64() {
        return value.to_string();
    }
    if let Some(value) = number.as_u64() {
        return value.to_string();
    }
    let value = number.as_f64().unwrap_or(0.0);
    if value == 0.0 {
        return "0".to_string();
    }
    let scientific = format!("{:e}", value.abs());
    let (mantissa, exponent) = scientific.split_once('e').unwrap_or((&scientific, "0"));
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let k = digits.len() as i32;
    let n = exponent.parse::<i32>().unwrap_or(0) + 1;
    let sign = if value < 0.0 { "-" } else { "" };
    let body = if k <= n && n <= 21 {
        digits + &"0".repeat((n - k) as usize)
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{}", "0".repeat((-n) as usize), digits)
    } else {
        let exp = n - 1;
        let exp = if exp >= 0 { format!("+{exp}") } else { exp.to_string() };
        if k == 1 { format!("{digits}e{exp}") } else { format!("{}.{}e{exp}", &digits[..1], &digits[1..]) }
    };
    format!("{sign}{body}")
}

pub fn holds(text: &str, entries: &[StashEntry]) -> bool {
    text == body(entries)
}

pub fn same(a: &StashEntry, b: &StashEntry) -> bool {
    json_equal(&a.prompt, &b.prompt) && number_equal(&a.timestamp, &b.timestamp)
}

fn json_equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len()
                && x.iter().all(|(key, value)| y.get(key).is_some_and(|other| json_equal(value, other)))
        }
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y.iter()).all(|(a, b)| json_equal(a, b))
        }
        (Value::Number(x), Value::Number(y)) => {
            number_equal(&Value::Number(x.clone()), &Value::Number(y.clone()))
        }
        _ => a == b,
    }
}

fn number_equal(a: &Value, b: &Value) -> bool {
    match (a.as_f64(), b.as_f64()) {
        (Some(x), Some(y)) => x == y,
        _ => a == b,
    }
}

pub fn stash_file(state: &Path) -> PathBuf {
    state.join("prompt-stash.jsonl")
}

pub fn path_text(state: &Path) -> String {
    stash_file(state).to_string_lossy().into_owned()
}

/// Text used by a missing file or failed lock, matching the TUI's fallback parse. Bytes are decoded
/// lossily and kept verbatim (`readFile(..., "utf8")`), including any trailing newline.
pub fn read_text(state: &Path) -> String {
    let path = stash_file(state);
    let bytes = std::fs::read(&path).unwrap_or_default();
    String::from_utf8_lossy(&bytes).into_owned()
}

pub struct Update<T> {
    pub value: T,
    pub entries: Vec<StashEntry>,
}

#[cfg(not(target_arch = "wasm32"))]
mod disk {
    use std::fs::{self, File, OpenOptions};
    use std::io::{self, Read, Seek, SeekFrom, Write};

    use super::*;

    fn append_bytes(state: &Path, bytes: &[u8]) -> Result<(), String> {
        let path = stash_file(state);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("create {}: {e}", parent.display()))?;
        }
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .map_err(|e| format!("open {}: {e}", path.display()))?;
        file.write_all(bytes).map_err(|e| format!("append {}: {e}", path.display()))?;
        file.flush().map_err(|e| format!("flush {}: {e}", path.display()))?;
        Ok(())
    }

    fn append_text(state: &Path, text: &str) -> Result<(), String> {
        append_bytes(state, text.as_bytes())
    }

    fn write_synced(path: &Path, bytes: &[u8]) -> Result<(), String> {
        let mut file = File::create(path).map_err(|e| format!("create {}: {e}", path.display()))?;
        file.write_all(bytes).map_err(|e| format!("write {}: {e}", path.display()))?;
        file.sync_all().map_err(|e| format!("sync {}: {e}", path.display()))?;
        Ok(())
    }

    fn replace_file(from: &Path, to: &Path) -> io::Result<()> {
        #[cfg(windows)]
        {
            for attempt in 0..20 {
                match fs::rename(from, to) {
                    Ok(()) => return Ok(()),
                    Err(err)
                        if attempt < 20
                            && (err.kind() == io::ErrorKind::PermissionDenied
                                || matches!(err.raw_os_error(), Some(5 | 32 | 33))) =>
                    {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    Err(err) => return Err(err),
                }
            }
        }
        fs::rename(from, to)
    }

    /// Rewrite the file atomically when its normalized text changes. The caller holds the shared
    /// lock; an older unlocked TUI append on the old inode is preserved after the rename, and a
    /// rewrite that loses a race against another writer retries from fresh bytes.
    fn rewrite<F>(state: &Path, mut edit: F) -> Result<(String, Vec<StashEntry>), String>
    where
        F: FnMut(Vec<StashEntry>) -> (Vec<StashEntry>, bool),
    {
        let path = stash_file(state);
        for _ in 0..5 {
            let mut old = match File::open(&path) {
                Ok(file) => Some(file),
                Err(err) if err.kind() == io::ErrorKind::NotFound => None,
                Err(err) => return Err(format!("open {}: {err}", path.display())),
            };
            let mut original = Vec::new();
            if let Some(file) = old.as_mut() {
                file.read_to_end(&mut original).map_err(|e| format!("read {}: {e}", path.display()))?;
            }
            let text = String::from_utf8_lossy(&original).into_owned();
            let entries = parse_stash(&text);
            let (mut next, _) = edit(entries);
            if next.len() > MAX_STASH_ENTRIES {
                let excess = next.len() - MAX_STASH_ENTRIES;
                next.drain(..excess);
            }
            let new_text = body(&next);
            if new_text == text {
                return Ok((text, parse_stash(&new_text)));
            }
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).map_err(|e| format!("create {}: {e}", parent.display()))?;
            }
            let tmp = path.with_extension(format!(
                "{}.{}.tmp",
                path.extension().and_then(|s| s.to_str()).unwrap_or("jsonl"),
                super::lock::temp_suffix()
            ));
            if let Err(err) = write_synced(&tmp, new_text.as_bytes()) {
                drop(fs::remove_file(&tmp));
                return Err(err);
            }
            let unchanged = match fs::read(&path) {
                Ok(current) => current == original,
                Err(err) if err.kind() == io::ErrorKind::NotFound => old.is_none(),
                Err(err) => {
                    drop(fs::remove_file(&tmp));
                    return Err(format!("read {}: {err}", path.display()));
                }
            };
            if !unchanged {
                drop(fs::remove_file(&tmp));
                continue;
            }
            if let Err(err) = replace_file(&tmp, &path) {
                drop(fs::remove_file(&tmp));
                return Err(format!("rename {}: {err}", path.display()));
            }
            // Keep bytes a concurrent unlocked append placed on the old inode after the check.
            if let Some(file) = old.as_mut() {
                let original_len = original.len() as u64;
                if file.seek(SeekFrom::Start(original_len)).is_ok() {
                    let mut late = Vec::new();
                    if let Err(err) = file.read_to_end(&mut late) {
                        return Err(format!("read late {}: {err}", path.display()));
                    }
                    if !late.is_empty() {
                        append_bytes(state, &late)?;
                    }
                }
            }
            let final_text = read_text(state);
            return Ok((final_text.clone(), parse_stash(&final_text)));
        }
        Err(format!("rewrite {}: concurrent changes did not settle", path.display()))
    }

    pub fn update<T, F>(state: &Path, edit: F) -> Result<Update<T>, String>
    where
        F: FnMut(Vec<StashEntry>) -> (T, Vec<StashEntry>, bool),
    {
        lock::with_lock(state, &stash_file(state), || update_locked(state, edit))
    }

    fn update_locked<T, F>(state: &Path, mut edit: F) -> Result<Update<T>, String>
    where
        F: FnMut(Vec<StashEntry>) -> (T, Vec<StashEntry>, bool),
    {
        let mut captured = None;
        let (_, entries) = rewrite(state, |entries| {
            let (value, next, _) = edit(entries);
            captured = Some(value);
            (next, false)
        })?;
        let Some(value) = captured else {
            return Err("prompt stash edit did not produce a value".to_owned());
        };
        Ok(Update { value, entries })
    }

    /// Load and heal the file, keeping the newest 50 normalized entries.
    pub fn load(state: &Path) -> Result<Vec<StashEntry>, String> {
        update(state, |entries| ((), entries, false)).map(|u| u.entries)
    }

    /// Push an entry, appending when the file is already exactly normalized below the limit, else
    /// rewriting. Returns `(entries, trimmed)` where `trimmed` means the file was at capacity.
    pub fn push(state: &Path, entry: StashEntry) -> Result<(Vec<StashEntry>, bool), String> {
        lock::with_lock(state, &stash_file(state), || {
            let path = stash_file(state);
            let text = match fs::read(&path) {
                Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
                Err(err) if err.kind() == io::ErrorKind::NotFound => String::new(),
                Err(err) => return Err(format!("read {}: {err}", path.display())),
            };
            let entries = parse_stash(&text);
            let trimmed = entries.len() == MAX_STASH_ENTRIES;
            if !trimmed && holds(&text, &entries) {
                let mut line = String::new();
                stringify(&entry.json(), &mut line);
                line.push('\n');
                append_text(state, &line)?;
                let final_text = read_text(state);
                return Ok((parse_stash(&final_text), false));
            }
            let template = entry.clone();
            let update = update_locked(state, move |mut entries| {
                entries.push(template.clone());
                if entries.len() > MAX_STASH_ENTRIES {
                    let excess = entries.len() - MAX_STASH_ENTRIES;
                    entries.drain(..excess);
                }
                ((), entries, true)
            })?;
            Ok((update.entries, trimmed))
        })
    }

    /// Remove the newest entry equal to `entry`, returning it with the updated list.
    pub fn take(state: &Path, entry: &StashEntry) -> Result<(Option<StashEntry>, Vec<StashEntry>), String> {
        let result = update(state, |mut entries| {
            let found = entries.iter().rposition(|candidate| same(candidate, entry)).map(|index| entries.remove(index));
            (found, entries, false)
        })?;
        Ok((result.value, result.entries))
    }

    pub fn pop(state: &Path) -> Result<(Option<StashEntry>, Vec<StashEntry>), String> {
        let result = update(state, |mut entries| {
            let found = entries.pop();
            (found, entries, false)
        })?;
        Ok((result.value, result.entries))
    }

    pub fn remove(state: &Path, entry: &StashEntry) -> Result<(Option<StashEntry>, Vec<StashEntry>), String> {
        take(state, entry)
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub use disk::{load, pop, push, remove, take, update};
