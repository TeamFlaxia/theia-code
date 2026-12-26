//! Prompt stash dialog state machine and object-safe host boundary.
//!
//! The dialog shows the shared stash newest first, lets the user select an entry to take back
//! into the composer, and deletes an entry only after a second press on the same row confirms it.
//! Every asynchronous list/select/delete request carries a monotonically increasing serialized
//! request id; replies from older requests are ignored so stale worker results never replace a
//! newer list or finish the wrong row. `entries` is always kept newest first for display, while
//! [`StashEvent`] list replies take the store's oldest-first order and reverse it.

use super::jsonl::StashEntry;

/// A request emitted by the state machine for the host to carry out. Each carries a serialized
/// request id; replies use [`StashEvent::Listed`], [`StashEvent::Selected`],
/// [`StashEvent::Deleted`], or [`StashEvent::Failed`] with the same id.
#[derive(Clone, Debug, PartialEq)]
pub enum StashOp {
    /// Load the valid entries from the shared stash.
    List { request: u64 },
    /// Take `entry` out of the stash and restore it into the composer.
    Select { request: u64, entry: StashEntry },
    /// Delete `entry` from the shared stash without restoring it.
    Delete { request: u64, entry: StashEntry },
}

impl StashOp {
    pub fn request(&self) -> u64 {
        match self {
            StashOp::List { request } | StashOp::Select { request, .. } | StashOp::Delete { request, .. } => *request,
        }
    }
}

/// The dialog's explicit phase and highlighted/confirming row. Row indexes refer to
/// [`StashUi::entries`] in newest-first display order.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum StashDialog {
    #[default]
    Closed,
    /// The list is open; `active` is the highlighted row, or `None` while the list is empty.
    Open { active: Option<usize> },
    /// The list is open and a second delete press on `active` confirms deletion.
    DeleteConfirm { active: usize },
}

impl StashDialog {
    pub fn is_open(&self) -> bool {
        !matches!(self, StashDialog::Closed)
    }

    pub fn active(&self) -> Option<usize> {
        match self {
            StashDialog::Closed => None,
            StashDialog::Open { active } => *active,
            StashDialog::DeleteConfirm { active } => Some(*active),
        }
    }

    /// The row whose next delete press confirms deletion, when armed.
    pub fn confirming(&self) -> Option<usize> {
        match self {
            StashDialog::DeleteConfirm { active } => Some(*active),
            StashDialog::Closed | StashDialog::Open { .. } => None,
        }
    }
}

/// User actions and host replies that drive the stash dialog.
#[derive(Clone, Debug, PartialEq)]
pub enum StashEvent {
    /// Preload or reload the list without changing the open dialog or its confirmation.
    List,
    /// Open the dialog on the newest-first list (preserving the current highlight if already open)
    /// and issue a fresh list request.
    Open,
    /// Close the dialog, clearing its highlight and delete confirmation.
    Close,
    /// Explicitly refresh the shared stash; cancels any armed delete confirmation and issues a
    /// fresh list request.
    Refresh,
    /// Highlight row `index` (pointer or keyboard move); clears any delete confirmation.
    Move(usize),
    /// Activate row `index` (select/restore). Emits a select request and closes the dialog after
    /// the host reports success.
    Select(usize),
    /// Press delete on row `index`: the first press arms confirmation, the second on the same row
    /// issues a delete request.
    DeleteConfirm(usize),
    /// The host finished a list request. `entries` is in store order (oldest first).
    Listed { request: u64, entries: Vec<StashEntry> },
    /// The host took the selected entry. `entries` is in store order (oldest first).
    Selected { request: u64, entries: Vec<StashEntry> },
    /// The host deleted the confirmed entry. `entries` is in store order (oldest first).
    Deleted { request: u64, entries: Vec<StashEntry> },
    /// A list/select/delete request failed; clears its pending state without changing entries.
    Failed { request: u64 },
}

/// Overall prompt stash UI state.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct StashUi {
    pub dialog: StashDialog,
    /// Entries newest first, as shown in the dialog.
    pub entries: Vec<StashEntry>,
    next_request: u64,
    list_request: Option<u64>,
    pending: Option<StashOp>,
}

impl StashUi {
    /// The list is in its empty state (whether the dialog is open or closed).
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn is_open(&self) -> bool {
        self.dialog.is_open()
    }

    /// The highlighted entry, if any.
    pub fn active_entry(&self) -> Option<&StashEntry> {
        self.dialog.active().and_then(|index| self.entries.get(index))
    }

    /// The entry whose next delete press confirms deletion, if any.
    pub fn confirming_entry(&self) -> Option<&StashEntry> {
        self.dialog.confirming().and_then(|index| self.entries.get(index))
    }

    /// The latest list request awaiting its reply, if any.
    pub fn list_request(&self) -> Option<u64> {
        self.list_request
    }

    /// The in-flight select/delete operation, if any.
    pub fn pending(&self) -> Option<&StashOp> {
        self.pending.as_ref()
    }

    /// Whether a select or delete request is still waiting for its reply.
    pub fn is_pending(&self) -> bool {
        self.pending.is_some()
    }

    /// Steps an event through the state machine and returns the requests the host must run.
    pub fn step(&mut self, event: StashEvent) -> Vec<StashOp> {
        step(self, event)
    }

    fn next_id(&mut self) -> u64 {
        self.next_request = self.next_request.wrapping_add(1).max(1);
        self.next_request
    }

    fn request_list(&mut self) -> Vec<StashOp> {
        let request = self.next_id();
        self.list_request = Some(request);
        vec![StashOp::List { request }]
    }

    /// Adopt store-order entries into newest-first display order, clamping the highlight and
    /// clearing a stale delete confirmation.
    fn replace_entries(&mut self, mut entries: Vec<StashEntry>) {
        entries.reverse();
        let active = self.dialog.active();
        self.entries = entries;
        if self.dialog.is_open() {
            let len = self.entries.len();
            let active = if len == 0 { None } else { Some(active.unwrap_or(0).min(len - 1)) };
            self.dialog = StashDialog::Open { active };
        }
    }

    fn select(&mut self, index: usize) -> Vec<StashOp> {
        if !self.dialog.is_open() || self.pending.is_some() {
            return Vec::new();
        }
        let Some(entry) = self.entries.get(index).cloned() else { return Vec::new() };
        let request = self.next_id();
        let op = StashOp::Select { request, entry };
        self.pending = Some(op.clone());
        self.dialog = StashDialog::Open { active: Some(index) };
        vec![op]
    }

    fn delete_confirm(&mut self, index: usize) -> Vec<StashOp> {
        if !self.dialog.is_open() || index >= self.entries.len() {
            return Vec::new();
        }
        match self.dialog {
            StashDialog::Closed => Vec::new(),
            StashDialog::Open { .. } => {
                self.dialog = StashDialog::DeleteConfirm { active: index };
                Vec::new()
            }
            StashDialog::DeleteConfirm { active } if active != index => {
                self.dialog = StashDialog::DeleteConfirm { active: index };
                Vec::new()
            }
            StashDialog::DeleteConfirm { .. } => {
                if self.pending.is_some() {
                    return Vec::new();
                }
                let Some(entry) = self.entries.get(index).cloned() else { return Vec::new() };
                let request = self.next_id();
                let op = StashOp::Delete { request, entry };
                self.pending = Some(op.clone());
                self.dialog = StashDialog::Open { active: Some(index) };
                vec![op]
            }
        }
    }
}

/// Steps `state` through `event`, returning the serialized operations to run on the host.
pub fn step(state: &mut StashUi, event: StashEvent) -> Vec<StashOp> {
    match event {
        StashEvent::List => state.request_list(),
        StashEvent::Open => {
            if !state.dialog.is_open() {
                let active = (!state.entries.is_empty()).then_some(0);
                state.dialog = StashDialog::Open { active };
            }
            state.request_list()
        }
        StashEvent::Close => {
            state.dialog = StashDialog::Closed;
            Vec::new()
        }
        StashEvent::Refresh => {
            if let StashDialog::DeleteConfirm { active } = state.dialog {
                state.dialog = StashDialog::Open { active: Some(active) };
            }
            state.request_list()
        }
        StashEvent::Move(index) => {
            if state.dialog.is_open() && index < state.entries.len() {
                state.dialog = StashDialog::Open { active: Some(index) };
            }
            Vec::new()
        }
        StashEvent::Select(index) => state.select(index),
        StashEvent::DeleteConfirm(index) => state.delete_confirm(index),
        StashEvent::Listed { request, entries } => {
            if state.list_request == Some(request) {
                state.list_request = None;
                state.replace_entries(entries);
            }
            Vec::new()
        }
        StashEvent::Selected { request, entries } => {
            if matches!(state.pending, Some(StashOp::Select { request: pending, .. }) if pending == request) {
                state.pending = None;
                state.replace_entries(entries);
                if state.dialog.is_open() {
                    state.dialog = StashDialog::Closed;
                }
            }
            Vec::new()
        }
        StashEvent::Deleted { request, entries } => {
            if matches!(state.pending, Some(StashOp::Delete { request: pending, .. }) if pending == request) {
                state.pending = None;
                state.replace_entries(entries);
            }
            Vec::new()
        }
        StashEvent::Failed { request } => {
            if state.list_request == Some(request) {
                state.list_request = None;
            }
            if state.pending.as_ref().is_some_and(|op| op.request() == request) {
                state.pending = None;
            }
            Vec::new()
        }
    }
}

/// Object-safe host boundary for the stash dialog state machine.
pub trait StashHost {
    /// Read-only access to the stash UI state (must not dirty `Tracked` cells).
    fn stash_ui(&self) -> &StashUi;
    /// Mutable access to the stash UI state.
    fn stash_ui_mut(&mut self) -> &mut StashUi;

    /// Schedules a list/refresh request and answers with [`StashEvent::Listed`] or
    /// [`StashEvent::Failed`] carrying `request`.
    fn stash_list(&mut self, request: u64);
    /// Schedules restoring `entry` into the composer and answers with [`StashEvent::Selected`] or
    /// [`StashEvent::Failed`] carrying `request`.
    fn stash_select(&mut self, request: u64, entry: StashEntry);
    /// Schedules deleting `entry` and answers with [`StashEvent::Deleted`] or
    /// [`StashEvent::Failed`] carrying `request`.
    fn stash_delete(&mut self, request: u64, entry: StashEntry);

    /// Called after `step` handles an event, before emitted operations run, so the host can
    /// synchronize dialog open/closed state with its overlay stack.
    fn stash_dialog_changed(&mut self) {}

    /// Carries out one operation emitted by [`step`].
    fn execute_stash_op(&mut self, op: StashOp) {
        match op {
            StashOp::List { request } => self.stash_list(request),
            StashOp::Select { request, entry } => self.stash_select(request, entry),
            StashOp::Delete { request, entry } => self.stash_delete(request, entry),
        }
    }
}

/// Steps `event` against the host's state and hands each emitted operation to the host.
pub fn dispatch(host: &mut dyn StashHost, event: StashEvent) {
    let ops = step(host.stash_ui_mut(), event);
    host.stash_dialog_changed();
    for op in ops {
        host.execute_stash_op(op);
    }
}
