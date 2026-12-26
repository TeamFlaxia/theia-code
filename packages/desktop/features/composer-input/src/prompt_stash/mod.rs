//! Shared prompt stash store on the OpenCode state root (`<opencode state>/prompt-stash.jsonl`),
//! compatible with the TypeScript TUI (`packages/tui/src/prompt/stash.tsx`) and the Rust TUI
//! (`opencode-local/jsonl`): locked JSONL read/append/rewrite keeping the newest 50 entries,
//! prompt media persisted and pruned under `<opencode state>/prompt-media`, and a debounced watcher
//! for other terminals' changes.

pub mod capture;
pub mod jsonl;
pub mod lock;
pub mod media;
pub mod restore;
pub mod ui;
pub mod view;
pub mod watch;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::SystemTime;

use rune::Waker;
use serde_json::Value;

pub use capture::{encode, preview};
pub use jsonl::{MAX_STASH_ENTRIES, StashEntry, Update, parse_prompt, parse_stash};
pub use media::{keep_prompt, keep_prompt_at, media_dir, persist_prompt, prompt_server, prune, touch_at};
pub use restore::{RestoredDraft, file_mention_json, prepare};
pub use ui::{StashDialog, StashEvent, StashHost, StashOp, StashUi, dispatch, step};
pub use view::view;
pub use watch::Watch;

/// File name of the shared stash under the OpenCode state root.
pub const STASH_FILE: &str = "prompt-stash.jsonl";

/// The result of pushing a prompt: the stored entry, what the file then holds, and whether the
/// file was already at capacity (so older media may have become unreferenced).
#[derive(Clone, Debug, PartialEq)]
pub struct PushResult {
    pub entry: StashEntry,
    pub entries: Vec<StashEntry>,
    pub trimmed: bool,
}

/// A handle to the shared prompt stash in one OpenCode state directory. Operations block on the
/// shared file lock and belong on a worker thread, never the UI thread.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PromptStash {
    state: PathBuf,
}

impl PromptStash {
    pub fn new(state: impl Into<PathBuf>) -> Self {
        Self { state: state.into() }
    }

    pub fn state(&self) -> &Path {
        &self.state
    }

    pub fn file(&self) -> PathBuf {
        jsonl::stash_file(&self.state)
    }

    pub fn locks(&self) -> PathBuf {
        self.state.join("locks")
    }

    pub fn read_text(&self) -> String {
        jsonl::read_text(&self.state)
    }

    /// The valid entries the file currently holds, without taking the lock or rewriting it.
    pub fn entries(&self) -> Vec<StashEntry> {
        parse_stash(&self.read_text())
    }

    /// Load and heal the file under its lock (newest 50 normalized entries), then prune unreferenced
    /// prompt media that is past its grace window.
    pub fn load(&self) -> Result<Vec<StashEntry>, String> {
        self.load_at(rune::time::system_now())
    }

    pub fn load_at(&self, now: SystemTime) -> Result<Vec<StashEntry>, String> {
        let entries = jsonl::load(&self.state)?;
        drop(media::prune(&self.state, now));
        Ok(entries)
    }

    /// Timestamp a prompt with the current wall clock, persist its media, and push it onto the
    /// shared stash, pruning old media when the file was at capacity.
    pub fn push(&self, prompt: Value, server: &str) -> Result<PushResult, String> {
        self.push_at(prompt, server, timestamp_ms(), rune::time::system_now())
    }

    pub fn push_at(&self, mut prompt: Value, server: &str, timestamp_ms: u64, now: SystemTime) -> Result<PushResult, String> {
        media::persist_prompt(&mut prompt, &self.state, server);
        let entry = StashEntry::new(prompt, timestamp_ms);
        let (entries, trimmed) = jsonl::push(&self.state, entry.clone())?;
        if trimmed {
            drop(media::prune(&self.state, now));
        }
        Ok(PushResult { entry, entries, trimmed })
    }

    pub fn pop(&self) -> Result<(Option<StashEntry>, Vec<StashEntry>), String> {
        jsonl::pop(&self.state)
    }

    pub fn remove(&self, entry: &StashEntry) -> Result<(Option<StashEntry>, Vec<StashEntry>), String> {
        jsonl::take(&self.state, entry)
    }

    pub fn take(&self, entry: &StashEntry) -> Result<(Option<StashEntry>, Vec<StashEntry>), String> {
        jsonl::take(&self.state, entry)
    }

    /// Convert a stored entry back into a desktop draft, restarting the grace window of its kept media.
    pub fn restore(&self, entry: &StashEntry, now: SystemTime) -> RestoredDraft {
        media::keep_prompt_at(&entry.prompt, &self.state, now);
        restore::prepare(entry, Some(&self.state), now)
    }

    pub fn prune(&self, now: SystemTime) -> Result<(), String> {
        media::prune(&self.state, now)
    }

    /// Watch the shared stash file for another client's writes and wake `dirty`/`wake`.
    pub fn watch(&self, dirty: Arc<AtomicBool>, wake: Waker) -> Option<Watch> {
        watch::start(&self.state, STASH_FILE, dirty, wake)
    }
}

/// Decode a `file:` URI to a local path, as `pathFromFileURL` does for stored attachments.
pub fn decode_file_uri(uri: &str) -> Option<PathBuf> {
    media::path_from_file_url(uri)
}

pub fn timestamp_ms() -> u64 {
    rune::time::system_now().duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}
