//! Desktop host adapter for `opencode-feature-composer-input::prompt_stash`
//! (`features/composer-input`): the shared stash store on the OpenCode state root, the
//! composer draft capture/restore bridge, and the serialized worker queue behind its
//! push/pop/take/remove/refresh operations.

pub use opencode_feature_composer_input::prompt_stash::*;

use std::ops::ControlFlow;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime};

use opencode_kernel::{AppEnv, AppOverlays, Feature, KernelBuilder, OverlayRegistration, Slot};
use opencode_runtime::Entry;
use rune::{Key, KeyEvent, Mark, MarkRange, Tx};
use serde_json::Value;

use crate::keymap::Bind;
use crate::pickers::PickerHost as _;
use crate::{App, Route};

/// Overlay stack identifier for the prompt stash dialog (`opencode_kernel::OverlayStack`).
pub const OVERLAY_ID: &str = "dialog.stash";

/// The shared OpenCode state directory (`<XDG_STATE_HOME || home/.local/state>/opencode`),
/// where the prompt stash, prompt media and lock directories live. The desktop database stays
/// under `rune-opencode`.
pub fn state_dir() -> Option<PathBuf> {
    crate::dirs::opencode_state()
}

/// The shared prompt stash store when this run has an OpenCode state root.
pub fn store() -> Option<PromptStash> {
    state_dir().map(PromptStash::new)
}

type Job = Box<dyn FnOnce() + Send + 'static>;

/// Per-window prompt stash cache and worker queue, registered as [`STASH`].
#[derive(Default)]
pub(crate) struct ComposerStash {
    /// The file's valid entries, oldest first, as the shared stash last held them.
    pub(crate) entries: Vec<StashEntry>,
    /// Whether the initial load has settled (or there is no state root).
    pub(crate) loaded: bool,
    started: bool,
    dirty: Option<Arc<AtomicBool>>,
    watch: Option<Watch>,
    queue: Option<rune::task::Queue<Job>>,
    /// Prompt stash dialog state machine (`features/composer-input/src/prompt_stash/ui.rs`).
    pub(crate) ui: StashUi,
}

/// Kernel state slot holding the window's prompt stash cache and worker queue.
pub(crate) static STASH: Slot<ComposerStash> = Slot::new();

impl StashHost for App {
    fn stash_ui(&self) -> &StashUi {
        &self.kernel.slots.untracked(&STASH).ui
    }

    fn stash_ui_mut(&mut self) -> &mut StashUi {
        &mut self.kernel.slots.get_mut(&STASH).ui
    }

    fn stash_list(&mut self, _request: u64) {
        self.prompt_stash_refresh();
    }

    fn stash_select(&mut self, _request: u64, entry: StashEntry) {
        self.prompt_stash_take(entry);
    }

    fn stash_delete(&mut self, _request: u64, entry: StashEntry) {
        self.prompt_stash_remove(entry);
    }

    fn stash_dialog_changed(&mut self) {
        let open = self.kernel.slots.untracked(&STASH).ui.is_open();
        let present = self.kernel.overlays.contains(OVERLAY_ID);
        if open && !present {
            AppOverlays::on_overlay_opened(self, OVERLAY_ID, None);
        } else if !open && present {
            AppOverlays::on_overlay_closed(self, OVERLAY_ID);
        }
    }
}

#[allow(dead_code)]
impl App {
    /// The cached stash entries, oldest first (newest last, as the file stores them).
    pub(crate) fn prompt_stash_entries(&self) -> &[StashEntry] {
        &self.kernel.slots.untracked(&STASH).entries
    }

    pub(crate) fn prompt_stash_is_empty(&self) -> bool {
        self.kernel.slots.untracked(&STASH).entries.is_empty()
    }

    /// Whether the active composer holds a draft that `prompt.stash` can save.
    pub(crate) fn can_stash_prompt(&self) -> bool {
        self.has_composer()
            && self.queue_editing().is_none()
            && (!self.composer.text.trim().is_empty()
                || !self.composer_ext.attach.files.is_empty()
                || !self.composer_ext.attach.paths.is_empty()
                || !self.composer_ext.attach.context.is_empty()
                || !self.kernel.slots.get(&crate::quote::QUOTE).quotes().is_empty())
    }

    /// Opens the prompt stash dialog and asks the worker for the shared list.
    pub(crate) fn open_stash_dialog(&mut self, tx: &mut Tx) {
        tx.instant();
        let was_open = self.kernel.slots.untracked(&STASH).ui.is_open();
        if !was_open {
            self.close_picker(false);
            self.close_switcher(false);
            self.close_project_switcher(false);
            self.close_message_menu();
            self.composer.focused = false;
            let return_focus = tx.focused().map(str::to_owned);
            AppOverlays::on_overlay_opened(self, OVERLAY_ID, return_focus);
            let mut entries = self.kernel.slots.untracked(&STASH).entries.clone();
            entries.reverse();
            self.kernel.slots.get_mut(&STASH).ui.entries = entries;
        }
        dispatch(self, StashEvent::Open);
    }

    /// Starts the initial load and the shared-file watcher once per window.
    pub(crate) fn prompt_stash_watch(&mut self) -> bool {
        self.ensure_stash_started();
        self.kernel.slots.untracked(&STASH).watch.is_some()
    }

    /// Captures the active composer draft in the shape shared with the stash restore path.
    pub(crate) fn capture_stash_draft(&self) -> RestoredDraft {
        RestoredDraft {
            entry: Entry {
                text: self.composer.text.clone(),
                pills: self.composer.pills().map(|(range, id)| (range, id.to_owned())).collect(),
            },
            caret: self.composer.range().1,
            files: self.composer_ext.attach.files.clone(),
            paths: self.composer_ext.attach.paths.clone(),
            context: self.composer_ext.attach.context.clone(),
            quotes: self.kernel.slots.get(&crate::quote::QUOTE).quotes(),
            shell: self.kernel.slots.get(&crate::add_menu::ADD_MENU).shell(),
        }
    }

    /// Puts a restored draft in the composer, with its attachments, context, quotes and shell mode.
    pub(crate) fn apply_stash_draft(&mut self, draft: RestoredDraft) {
        let caret = draft.entry.text.floor_char_boundary(draft.caret.min(draft.entry.text.len()));
        self.composer.replace_text(draft.entry.text.clone());
        self.composer.set_marks(
            draft
                .entry
                .pills
                .iter()
                .map(|(range, id)| MarkRange::new(range.clone(), Mark::Pill(id.clone())))
                .collect(),
        );
        self.composer.set_caret(caret);
        crate::queue::QueueHost::set_composer_attachments(self, draft.files, draft.paths);
        crate::queue::QueueHost::set_composer_context(self, draft.context);
        crate::queue::QueueHost::set_composer_quotes(self, draft.quotes);
        crate::queue::QueueHost::sync_composer_shell(self, draft.shell);
        self.kernel.slots.get_mut(&crate::mentions::MENTIONS).invalidate_cache();
        if !session_view::style::touch_controls() {
            self.composer.focused = true;
        }
        self.suggest_edited();
        crate::plugin_host::services::composer_state::on_composer_edit(self);
    }

    /// Clears the composer after a successful stash (text, attachments, context, quotes, shell).
    pub(crate) fn clear_stash_draft(&mut self) {
        self.composer.clear();
        self.composer_ext.attach.files.clear();
        self.composer_ext.attach.paths.clear();
        self.composer_ext.attach.context.clear();
        let _ = self.kernel.slots.get_mut(&crate::quote::QUOTE).take();
        crate::queue::QueueHost::sync_composer_shell(self, false);
        self.kernel.slots.get_mut(&crate::mentions::MENTIONS).invalidate_cache();
        self.suggest_edited();
        crate::plugin_host::services::composer_state::on_composer_edit(self);
    }

    /// Saves the active composer draft on the stash worker. Clears the composer afterwards only
    /// when the same draft is still there; a failed save keeps it and toasts the error.
    pub(crate) fn prompt_stash_push(&mut self) {
        if self.queue_editing().is_some() {
            return;
        }
        let draft = self.capture_stash_draft();
        if draft.entry.text.trim().is_empty()
            && draft.files.is_empty()
            && draft.paths.is_empty()
            && draft.context.is_empty()
            && draft.quotes.is_empty()
        {
            return;
        }
        let prompt = encode(
            &draft.entry.text,
            &draft.entry.pills,
            &draft.files,
            &draft.paths,
            &draft.context,
            &draft.quotes,
            draft.shell,
        );
        let server = self.stash_server();
        let route = (*self.route).clone();
        let snapshot = draft;
        let Some(store) = store() else {
            let entries = self.stash_entries_with(prompt);
            self.mark_stash_loaded(entries);
            self.finish_stash_push(&route, &snapshot);
            return;
        };
        let deliverer = self.deliverer();
        let sent = self.enqueue_stash(move || {
            let result = store.push(prompt, &server);
            deliverer(Box::new(move |s: &mut App, _tx: &mut Tx| match result {
                Ok(pushed) => {
                    s.update_stash_entries(pushed.entries);
                    s.finish_stash_push(&route, &snapshot);
                }
                Err(error) => s.stash_save_failed(&error),
            }));
        });
        if !sent {
            self.stash_save_failed("its worker stopped");
        }
    }

    /// Takes the newest stash entry on the worker and restores it in place of the composer draft
    /// it was taken from. If the draft or route changed meanwhile, the entry goes back into the
    /// stash instead of overwriting newer input.
    pub(crate) fn prompt_stash_pop(&mut self) {
        if self.queue_editing().is_some() {
            return;
        }
        let draft = self.capture_stash_draft();
        let route = (*self.route).clone();
        let Some(store) = store() else {
            let popped = self.kernel.slots.get_mut(&STASH).entries.pop();
            let Some(entry) = popped else { return };
            let restored = prepare(&entry, None, system_time_from_ms(AppEnv::now_ms(self)));
            if self.stash_can_restore(&route, &draft) {
                self.apply_stash_draft(restored);
            } else {
                let server = self.stash_server();
                self.enqueue_stash_push_prompt(entry.prompt, server);
            }
            return;
        };
        let deliverer = self.deliverer();
        let job_store = store.clone();
        let sent = self.enqueue_stash(move || {
            let now = system_time_from_ms(crate::wall_ms());
            let outcome = job_store.pop().map(|(entry, entries)| {
                let restored = entry.as_ref().map(|entry| job_store.restore(entry, now));
                (entry, entries, restored)
            });
            deliverer(Box::new(move |s: &mut App, _tx: &mut Tx| match outcome {
                Ok((entry, entries, restored)) => {
                    s.update_stash_entries(entries);
                    if let Some(entry) = entry
                        && let Some(restored) = restored
                    {
                        if s.stash_can_restore(&route, &draft) {
                            s.apply_stash_draft(restored);
                        } else {
                            let server = s.stash_server();
                            s.enqueue_stash_push_prompt(entry.prompt, server);
                        }
                    }
                }
                Err(error) => s.stash_save_failed(&error),
            }));
        });
        if !sent {
            self.stash_save_failed("its worker stopped");
        }
    }

    /// Takes the chosen stash entry and puts it in the composer (or back on the stash if the
    /// composer changed while the request was in flight).
    pub(crate) fn prompt_stash_take(&mut self, entry: StashEntry) {
        self.take_stash_entry(entry, true);
    }

    /// Deletes the chosen stash entry without touching the composer.
    pub(crate) fn prompt_stash_remove(&mut self, entry: StashEntry) {
        self.take_stash_entry(entry, false);
    }

    /// Reloads the valid entries from the shared file on the worker without rewriting it.
    pub(crate) fn prompt_stash_refresh(&mut self) {
        let request = self.kernel.slots.untracked(&STASH).ui.list_request();
        let Some(store) = store() else {
            if let Some(request) = request {
                let entries = self.kernel.slots.untracked(&STASH).entries.clone();
                dispatch(self, StashEvent::Listed { request, entries });
            }
            return;
        };
        let deliverer = self.deliverer();
        let sent = self.enqueue_stash(move || {
            let entries = store.entries();
            deliverer(Box::new(move |s: &mut App, _tx: &mut Tx| {
                s.update_stash_entries(entries.clone());
                if let Some(request) = request {
                    dispatch(s, StashEvent::Listed { request, entries });
                }
            }));
        });
        if !sent {
            self.stash_load_failed("its worker stopped");
            if let Some(request) = request {
                dispatch(self, StashEvent::Failed { request });
            }
        }
    }

    fn take_stash_entry(&mut self, entry: StashEntry, restore: bool) {
        let request = self.stash_pending_request(restore);
        if restore && self.queue_editing().is_some() {
            if let Some(request) = request {
                dispatch(self, StashEvent::Failed { request });
            }
            return;
        }
        let draft = restore.then(|| self.capture_stash_draft());
        let route = (*self.route).clone();
        let Some(store) = store() else {
            let (taken, entries) = {
                let entries = &mut self.kernel.slots.get_mut(&STASH).entries;
                let taken = entries.iter().rposition(|candidate| candidate == &entry).map(|index| entries.remove(index));
                (taken, entries.clone())
            };
            if restore && let (Some(taken), Some(draft)) = (taken, draft.as_ref()) {
                let restored = prepare(&taken, None, system_time_from_ms(AppEnv::now_ms(self)));
                if self.stash_can_restore(&route, draft) {
                    self.apply_stash_draft(restored);
                } else {
                    let server = self.stash_server();
                    self.enqueue_stash_push_prompt(taken.prompt, server);
                }
            }
            if let Some(request) = request {
                self.stash_take_replied(restore, request, entries);
            }
            return;
        };
        let deliverer = self.deliverer();
        let job_store = store.clone();
        let sent = self.enqueue_stash(move || {
            let now = system_time_from_ms(crate::wall_ms());
            let outcome = job_store.take(&entry).map(|(taken, entries)| {
                let restored = if restore { taken.as_ref().map(|entry| job_store.restore(entry, now)) } else { None };
                (taken, entries, restored)
            });
            deliverer(Box::new(move |s: &mut App, _tx: &mut Tx| match outcome {
                Ok((taken, entries, restored)) => {
                    let next = entries.clone();
                    s.update_stash_entries(entries);
                    if restore
                        && let (Some(taken), Some(restored)) = (taken, restored)
                    {
                        if draft.as_ref().is_some_and(|draft| s.stash_can_restore(&route, draft)) {
                            s.apply_stash_draft(restored);
                        } else {
                            let server = s.stash_server();
                            s.enqueue_stash_push_prompt(taken.prompt, server);
                        }
                    }
                    if let Some(request) = request {
                        s.stash_take_replied(restore, request, next);
                    }
                }
                Err(error) => {
                    s.stash_save_failed(&error);
                    if let Some(request) = request {
                        dispatch(s, StashEvent::Failed { request });
                    }
                }
            }));
        });
        if !sent {
            self.stash_save_failed("its worker stopped");
            if let Some(request) = request {
                dispatch(self, StashEvent::Failed { request });
            }
        }
    }

    fn stash_pending_request(&self, select: bool) -> Option<u64> {
        let pending = self.kernel.slots.untracked(&STASH).ui.pending()?;
        match (pending, select) {
            (StashOp::Select { request, .. }, true) | (StashOp::Delete { request, .. }, false) => Some(*request),
            _ => None,
        }
    }

    fn stash_take_replied(&mut self, restore: bool, request: u64, entries: Vec<StashEntry>) {
        let event = if restore {
            StashEvent::Selected { request, entries }
        } else {
            StashEvent::Deleted { request, entries }
        };
        dispatch(self, event);
    }

    fn ensure_stash_started(&mut self) {
        if self.kernel.slots.untracked(&STASH).started {
            return;
        }
        let skip = crate::headless() && !crate::dirs::rooted();
        {
            let state = self.kernel.slots.get_mut(&STASH);
            state.started = true;
            if skip {
                state.loaded = true;
            }
        }
        if skip {
            return;
        }
        let Some(store) = store() else {
            self.kernel.slots.get_mut(&STASH).loaded = true;
            return;
        };
        let dirty = Arc::new(AtomicBool::new(false));
        let waker: rune::Waker = (*self.waker).clone().unwrap_or_else(|| Arc::new(|| {}));
        let watch = store.watch(dirty.clone(), waker);
        {
            let state = self.kernel.slots.get_mut(&STASH);
            state.dirty = Some(dirty);
            state.watch = watch;
        }
        self.start_stash_load();
    }

    fn start_stash_load(&mut self) {
        let Some(store) = store() else {
            self.kernel.slots.get_mut(&STASH).loaded = true;
            return;
        };
        let deliverer = self.deliverer();
        let sent = self.enqueue_stash(move || {
            let result = store.load();
            deliverer(Box::new(move |s: &mut App, _tx: &mut Tx| match result {
                Ok(entries) => s.mark_stash_loaded(entries),
                Err(error) => s.stash_load_failed(&error),
            }));
        });
        if !sent {
            self.stash_load_failed("its worker stopped");
        }
    }

    fn enqueue_stash_push_prompt(&mut self, prompt: Value, server: String) {
        let Some(store) = store() else {
            let entries = self.stash_entries_with(prompt);
            self.mark_stash_loaded(entries);
            return;
        };
        let deliverer = self.deliverer();
        let sent = self.enqueue_stash(move || {
            let result = store.push(prompt, &server);
            deliverer(Box::new(move |s: &mut App, _tx: &mut Tx| match result {
                Ok(pushed) => s.update_stash_entries(pushed.entries),
                Err(error) => s.stash_save_failed(&error),
            }));
        });
        if !sent {
            self.stash_save_failed("its worker stopped");
        }
    }

    fn stash_entries_with(&self, prompt: Value) -> Vec<StashEntry> {
        let mut entries = self.kernel.slots.untracked(&STASH).entries.clone();
        entries.push(StashEntry::new(prompt, timestamp_ms()));
        let excess = entries.len().saturating_sub(MAX_STASH_ENTRIES);
        if excess > 0 {
            entries.drain(..excess);
        }
        entries
    }

    fn finish_stash_push(&mut self, route: &Route, snapshot: &RestoredDraft) {
        if *self.route == *route && self.queue_editing().is_none() && same_draft(snapshot, &self.capture_stash_draft()) {
            self.clear_stash_draft();
        }
    }

    fn stash_can_restore(&self, route: &Route, draft: &RestoredDraft) -> bool {
        *self.route == *route && self.queue_editing().is_none() && same_draft(draft, &self.capture_stash_draft())
    }

    fn stash_server(&self) -> String {
        match &*self.source {
            crate::Source::Live { server, .. } => prompt_server(Some(&server.base)),
            crate::Source::Fixture => String::new(),
        }
    }

    fn mark_stash_loaded(&mut self, entries: Vec<StashEntry>) {
        let state = self.kernel.slots.get_mut(&STASH);
        state.entries = entries;
        state.loaded = true;
    }

    fn update_stash_entries(&mut self, entries: Vec<StashEntry>) {
        if self.kernel.slots.untracked(&STASH).entries == entries {
            return;
        }
        self.kernel.slots.get_mut(&STASH).entries = entries;
    }

    fn stash_queue(&mut self) -> rune::task::Queue<Job> {
        self.kernel
            .slots
            .get_mut(&STASH)
            .queue
            .get_or_insert_with(|| {
                rune::task::queue("prompt-stash", |job: Job| {
                    job();
                    ControlFlow::Continue(())
                })
            })
            .clone()
    }

    fn enqueue_stash(&mut self, job: impl FnOnce() + Send + 'static) -> bool {
        let queue = self.stash_queue();
        queue.send(Box::new(job)).is_ok()
    }

    fn stash_save_failed(&mut self, detail: &str) {
        crate::status_toast::fail(self, "Could not save the stash", detail);
    }

    fn stash_load_failed(&mut self, detail: &str) {
        crate::status_toast::fail(self, "Could not load the stash", detail);
    }
}

/// Polls the watcher's dirty flag; another terminal's change reloads the list off-thread.
pub(crate) fn poll(s: &mut App, _tx: &mut Tx) -> bool {
    s.ensure_stash_started();
    let dirty = s.kernel.slots.untracked(&STASH).dirty.clone();
    if let Some(dirty) = dirty
        && dirty.swap(false, Ordering::AcqRel)
    {
        if s.kernel.slots.untracked(&STASH).ui.is_open() {
            dispatch(s, StashEvent::Refresh);
        } else {
            s.prompt_stash_refresh();
        }
    }
    false
}

/// Key handler for the prompt stash dialog: arrows move, Enter restores, Delete confirms delete.
fn stash_key(s: &mut App, ev: &KeyEvent, tx: &mut Tx) -> bool {
    let (len, active) = {
        let ui: &StashUi = StashHost::stash_ui(s);
        if !ui.is_open() {
            return false;
        }
        (ui.entries.len(), ui.dialog.active())
    };
    let plain = !(ev.mods.shift || ev.mods.ctrl || ev.mods.cmd || ev.mods.alt);
    match ev.key {
        Key::Up | Key::Down if plain => {
            if len == 0 {
                return true;
            }
            let delta: i64 = if ev.key == Key::Down { 1 } else { -1 };
            let next = match active {
                Some(cur) => (cur as i64 + delta).rem_euclid(len as i64) as usize,
                None => if delta > 0 { 0 } else { len - 1 },
            };
            tx.instant();
            dispatch(s, StashEvent::Move(next));
            tx.scroll_into_view_in("stash-scroll", format!("stash-entry-{next}"));
            true
        }
        Key::Enter if plain => {
            if let Some(index) = active.or_else(|| (len > 0).then_some(0)) {
                tx.instant();
                dispatch(s, StashEvent::Select(index));
            }
            true
        }
        Key::Delete if plain => {
            if let Some(index) = active.or_else(|| (len > 0).then_some(0)) {
                tx.instant();
                dispatch(s, StashEvent::DeleteConfirm(index));
            }
            true
        }
        _ if Bind::StashDelete.matches_tx(ev, tx) => {
            if let Some(index) = active.or_else(|| (len > 0).then_some(0)) {
                tx.instant();
                dispatch(s, StashEvent::DeleteConfirm(index));
            }
            true
        }
        _ => false,
    }
}

/// Kernel feature registration for the prompt stash state slot, dialog overlay and poll.
pub struct StashFeature;

impl Feature<App> for StashFeature {
    fn id(&self) -> &'static str {
        "feature.composer_stash"
    }

    fn register(&self, builder: &mut KernelBuilder<App>) {
        builder.register_slot(&STASH);
        builder.register_overlay(
            OverlayRegistration::<App>::new(OVERLAY_ID)
                .with_render(crate::overlays::layer::DIALOG, |s, cx| {
                    let p = &crate::palette::pal(s.dark(cx));
                    view::<App>(s, p, cx)
                })
                .with_key(stash_key)
                .with_dismiss(|s, tx| {
                    tx.instant();
                    dispatch(s, StashEvent::Close);
                }),
        );
        builder
            .schedule(
                crate::tick::stage::DERIVE_COMPOSER,
                "composer_input.prompt_stash",
                |s, _, tx| poll(s, tx),
            )
            .after("composer_input.uploads");
    }
}

#[allow(dead_code)]
fn same_draft(a: &RestoredDraft, b: &RestoredDraft) -> bool {
    a.entry == b.entry
        && a.files == b.files
        && a.paths == b.paths
        && a.context == b.context
        && a.quotes == b.quotes
        && a.shell == b.shell
}

fn system_time_from_ms(ms: i64) -> SystemTime {
    SystemTime::UNIX_EPOCH + Duration::from_millis(ms.max(0) as u64)
}
