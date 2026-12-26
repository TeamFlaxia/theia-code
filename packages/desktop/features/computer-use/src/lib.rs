//! Computer-use foundation (`features/computer-use`, Lane B).
//!
//! This feature owns the explicit consent/capture/emergency-stop state machine, the object-safe
//! host boundary, the settings and emergency-stop UI, a live capture preview, the platform
//! capture/input backends, and the localhost MCP bridge (`bridge`) that exposes screenshot and
//! input tools to the agent while consent is active. Desktop wires it in
//! `apps/desktop/src/surfaces/computer_use.rs`;
//! browser (`wasm32`) and macOS builds exclude the feature entirely. Windows uses DXGI Desktop
//! Duplication / GDI and `SendInput`; Linux uses the Wayland xdg-desktop-portal `ScreenCast` +
//! `RemoteDesktop` session backed by `PipeWire` when the desktop session is Wayland, or X11
//! `XShmGetImage` / `XGetImage` with `XTest` on X11 sessions. Other
//! native targets compile the state machine and UI with an explicit unsupported backend.

#![cfg(not(any(target_arch = "wasm32", target_os = "macos")))]
#![cfg_attr(
    not(any(target_os = "windows", target_os = "linux")),
    forbid(unsafe_code)
)]

pub mod backend;
pub mod bridge;
pub mod machine;
pub mod ui;

use std::time::Duration;

use rune::Tx;
use serde::{Deserialize, Serialize};

use crate::backend::Backend;
use crate::bridge::{BridgeHandle, BridgeJob, BridgeJobKind, BridgeLifecycle, BridgeReply};
use crate::machine::{
    ComputerUseEffect, ComputerUseEvent, ComputerUseNotice, ComputerUsePhase, PanelEffect,
    PanelEvent, PanelPhase,
};

pub use backend::{CaptureMethod, CapturedFrame, InputAction, KeyCode, MouseButton};
pub use bridge::{BridgeLifecycle as Bridge, BridgeRegistration};
pub use machine::{
    ComputerUseEffect as Effect, ComputerUseEvent as Event, ComputerUseNotice as Notice,
    ComputerUsePhase as Phase, PanelEffect as PanelResult, PanelEvent as PanelInput,
    PanelPhase as Panel, step, step_panel,
};

/// MCP server name the localhost bridge registers under (`bridge::MCP_NAME`).
pub const BRIDGE_MCP_NAME: &str = bridge::MCP_NAME;
pub const OVERLAY_ID: &str = "dialog.computer_use";
pub const STOP_OVERLAY_ID: &str = "overlay.computer_use.stop";
pub const STORAGE_NS: &str = "plugin.computerUse";
pub const STORAGE_KEY: &str = "settings";

/// Native capture is throttled to 10 fps for the preview so polling stays cheap.
const CAPTURE_INTERVAL_MS: i64 = 100;
/// How long a bridge screenshot waits across frames for an asynchronous first frame.
const BRIDGE_FIRST_FRAME_WAIT: Duration = Duration::from_secs(1);

/// Persisted preferences, mirrored from the phase so the state machine remains the source of truth.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Prefs {
    pub enabled: bool,
    /// Consent is session-only and intentionally not persisted, so every start asks again.
    #[serde(skip)]
    pub consented: bool,
    pub emergency_stopped: bool,
}

impl Prefs {
    #[must_use]
    pub fn phase(&self) -> ComputerUsePhase {
        if self.emergency_stopped {
            ComputerUsePhase::EmergencyStopped
        } else if !self.enabled {
            ComputerUsePhase::Off
        } else if !self.consented {
            ComputerUsePhase::AwaitingConsent
        } else {
            ComputerUsePhase::Idle
        }
    }

    #[must_use]
    pub fn from_phase(phase: ComputerUsePhase) -> Self {
        Self {
            enabled: phase.is_enabled(),
            consented: phase.can_use_input(),
            emergency_stopped: phase == ComputerUsePhase::EmergencyStopped,
        }
    }
}

/// Per-window state stored in `opencode_kernel::StateSlots`.
pub struct ComputerUseState {
    pub phase: ComputerUsePhase,
    pub panel: PanelPhase,
    pub prefs: Prefs,
    pub preview: Option<rune::Pixels>,
    pub frame_width: u32,
    pub frame_height: u32,
    pub capture_method: Option<CaptureMethod>,
    pub frames_captured: u64,
    pub last_capture_ms: i64,
    pub last_frame_ms: i64,
    pub last_error: Option<String>,
    pub loaded: bool,
    pub backend: Backend,
    /// Localhost MCP bridge lifecycle (listener + registration), synced with `phase`.
    pub bridge: BridgeLifecycle,
    pub bridge_handle: Option<BridgeHandle>,
    pub bridge_rx: Option<std::sync::mpsc::Receiver<BridgeJob>>,
    pub bridge_pending: Option<BridgeJob>,
}

impl Default for ComputerUseState {
    fn default() -> Self {
        Self {
            phase: ComputerUsePhase::Off,
            panel: PanelPhase::Closed,
            prefs: Prefs::default(),
            preview: None,
            frame_width: 0,
            frame_height: 0,
            capture_method: None,
            frames_captured: 0,
            last_capture_ms: 0,
            last_frame_ms: 0,
            last_error: None,
            loaded: false,
            backend: Backend::default(),
            bridge: BridgeLifecycle::Stopped,
            bridge_handle: None,
            bridge_rx: None,
            bridge_pending: None,
        }
    }
}

/// Object-safe host boundary implemented by the desktop adapter
/// (`apps/desktop/src/surfaces/computer_use.rs`).
pub trait ComputerUseHost:
    opencode_kernel::AppEnv + opencode_kernel::AppFeedback + opencode_kernel::AppOverlays
{
    fn computer_use(&self) -> &ComputerUseState;
    fn computer_use_mut(&mut self) -> &mut ComputerUseState;
    fn read_json(&self, ns: &str, key: &str) -> Option<serde_json::Value>;
    fn write_json(&mut self, ns: &str, key: &str, value: &serde_json::Value);

    /// Registers the localhost bridge with the connected server (existing MCP add route).
    /// The desktop adapter runs the request off the UI thread; default is a no-op so hosts
    /// without a live server simply never register.
    fn bridge_register(&mut self, _url: &str, _token: &str, _directory: Option<&str>) {}

    /// Removes the bridge registration (existing MCP remove route). Default is a no-op.
    fn bridge_unregister(&mut self, _directory: Option<&str>) {}

    /// Project directory to scope the registration to, when the host has an active one.
    fn bridge_directory(&self) -> Option<String> {
        None
    }

    /// Whether the connected server sits on this machine, which the loopback endpoint needs.
    fn bridge_can_register(&self) -> BridgeRegistration {
        BridgeRegistration::NoLiveServer
    }
}

fn ensure_loaded(host: &mut dyn ComputerUseHost) {
    if host.computer_use().loaded {
        return;
    }
    let prefs = host
        .read_json(STORAGE_NS, STORAGE_KEY)
        .and_then(|value| serde_json::from_value::<Prefs>(value).ok())
        .unwrap_or_default();
    let phase = prefs.phase();
    let state = host.computer_use_mut();
    state.prefs = prefs;
    state.phase = phase;
    state.loaded = true;
}

fn persist(host: &mut dyn ComputerUseHost) {
    let phase = host.computer_use().phase;
    let prefs = Prefs::from_phase(phase);
    host.computer_use_mut().prefs = prefs.clone();
    if !host.persists() {
        return;
    }
    if let Ok(value) = serde_json::to_value(&prefs) {
        host.write_json(STORAGE_NS, STORAGE_KEY, &value);
    }
}

fn notice_text(notice: &ComputerUseNotice) -> (bool, &'static str, String) {
    match notice {
        ComputerUseNotice::Enabled => (
            false,
            "Computer use enabled",
            "Grant consent before screen capture or input begins.".to_owned(),
        ),
        ComputerUseNotice::Disabled => (false, "Computer use disabled", String::new()),
        ComputerUseNotice::ConsentGranted => (
            false,
            "Consent granted",
            "Computer use may now start a capture preview or send input.".to_owned(),
        ),
        ComputerUseNotice::ConsentDeclined => (false, "Consent declined", String::new()),
        ComputerUseNotice::ConsentRevoked => (
            false,
            "Consent revoked",
            "Capture and input are stopped until consent is granted again.".to_owned(),
        ),
        ComputerUseNotice::CaptureStarted => (false, "Capture preview started", String::new()),
        ComputerUseNotice::CaptureStopped => (false, "Capture preview stopped", String::new()),
        ComputerUseNotice::EmergencyStopped => (
            false,
            "Computer use stopped",
            "Capture and input were halted immediately. Reset the stop and grant consent to resume."
                .to_owned(),
        ),
        ComputerUseNotice::StopAlreadyLatched => (
            false,
            "Computer use is already stopped",
            "Reset the emergency stop before enabling computer use again.".to_owned(),
        ),
        ComputerUseNotice::StopReset => (
            false,
            "Emergency stop reset",
            "Grant consent again before capture or input can resume.".to_owned(),
        ),
        ComputerUseNotice::ResetRequiresConsent => (
            false,
            "Reset the emergency stop first",
            "Computer use stays halted until the stop is reset and consent is granted again.".to_owned(),
        ),
        ComputerUseNotice::CaptureFailed(error) => (true, "Computer use capture failed", error.clone()),
    }
}

fn apply_effects(
    host: &mut dyn ComputerUseHost,
    effects: Vec<ComputerUseEffect>,
    tx: &mut rune::Tx,
) -> bool {
    let mut redraw = false;
    for effect in effects {
        match effect {
            ComputerUseEffect::Persist => {
                persist(host);
                redraw = true;
            }
            ComputerUseEffect::StartCapture => {
                let state = host.computer_use_mut();
                state.backend.start_capture();
                state.last_capture_ms = 0;
                state.last_error = None;
                redraw = true;
            }
            ComputerUseEffect::StopCapture => {
                let state = host.computer_use_mut();
                state.backend.stop_capture();
                state.preview = None;
                state.frame_width = 0;
                state.frame_height = 0;
                state.capture_method = None;
                redraw = true;
            }
            ComputerUseEffect::ReleaseInput => {
                host.computer_use_mut().backend.release_input();
                redraw = true;
            }
            ComputerUseEffect::Notice(notice) => {
                let (failure, title, description) = notice_text(&notice);
                if failure {
                    host.toast_fail(title.to_owned(), description);
                } else {
                    host.toast_say(title.to_owned(), description);
                }
                redraw = true;
            }
            ComputerUseEffect::Refresh => {
                tx.instant();
                redraw = true;
            }
        }
    }
    if redraw {
        tx.instant();
    }
    sync_bridge(host);
    redraw
}

/// Delivers one bridge job outcome. A failed send means the caller already timed out or
/// disconnected, so there is no one left to deliver it to.
fn send_reply(
    reply: &std::sync::mpsc::Sender<Result<BridgeReply, String>>,
    result: Result<BridgeReply, String>,
) {
    drop(reply.send(result));
}

/// Unregisters (when registered) and stops the bridge listener, returning to `Stopped`.
fn shutdown_bridge(host: &mut dyn ComputerUseHost) {
    let (registered, directory) = match &host.computer_use().bridge {
        BridgeLifecycle::Running {
            registered,
            directory,
            ..
        } => (*registered, directory.clone()),
        BridgeLifecycle::Stopped => (false, None),
    };
    if registered {
        host.bridge_unregister(directory.as_deref());
    }
    let state = host.computer_use_mut();
    state.bridge = BridgeLifecycle::Stopped;
    state.bridge_rx = None;
    if let Some(job) = state.bridge_pending.take() {
        send_reply(&job.reply, Err("computer use stopped".to_owned()));
    }
    // A bridge screenshot/input job may have opened the platform session while Idle
    // (no capture preview running); Off/revoke must not leave it alive behind the scenes.
    state.backend.stop_capture();
    state.preview = None;
    state.frame_width = 0;
    state.frame_height = 0;
    state.capture_method = None;
    if let Some(handle) = state.bridge_handle.take() {
        handle.stop();
    }
}

fn registration_note(registration: BridgeRegistration) -> Option<String> {
    match registration {
        BridgeRegistration::Loopback => None,
        BridgeRegistration::NoLiveServer => Some(
            "Listening on this machine only, but not registered: no live server is connected."
                .to_owned(),
        ),
        BridgeRegistration::RemoteServer => Some(
            "Listening on this machine only, but not registered: the connected server is not on \
             this machine, so it cannot reach this desktop's display or input."
                .to_owned(),
        ),
    }
}

/// Starts the bridge (and registers it) exactly while the phase permits capture/input, moves
/// the registration when the host's project directory changes, and tears both down otherwise —
/// including Off, consent revoked or declined, and the emergency-stop latch.
fn sync_bridge(host: &mut dyn ComputerUseHost) {
    if !host.computer_use().phase.can_use_input() {
        if host.computer_use().bridge_handle.is_some()
            || !matches!(host.computer_use().bridge, BridgeLifecycle::Stopped)
        {
            shutdown_bridge(host);
        }
        return;
    }
    let directory = host.bridge_directory();
    let registration = host.bridge_can_register();
    if let BridgeLifecycle::Running {
        url,
        directory: current,
        registered,
        ..
    } = &host.computer_use().bridge
    {
        let (url, current, registered) = (url.clone(), current.clone(), *registered);
        if current == directory {
            // The server may only have connected after consent was granted, or may have
            // been replaced by a remote one since; re-evaluate registration, not just
            // the directory scope.
            let desired = registration == BridgeRegistration::Loopback
                && !url.is_empty()
                && host.computer_use().bridge_handle.is_some();
            if desired == registered {
                return;
            }
            if registered {
                host.bridge_unregister(current.as_deref());
            }
            if desired {
                let token = host
                    .computer_use()
                    .bridge_handle
                    .as_ref()
                    .map(|handle| handle.token().to_owned());
                if let Some(token) = token {
                    host.bridge_register(&url, &token, directory.as_deref());
                }
            }
            host.computer_use_mut().bridge = BridgeLifecycle::Running {
                url,
                directory,
                registered: desired,
                note: registration_note(registration),
            };
            return;
        }
        if registered {
            host.bridge_unregister(current.as_deref());
        }
        let now_registered = registration == BridgeRegistration::Loopback && !url.is_empty();
        if now_registered {
            let token = host
                .computer_use()
                .bridge_handle
                .as_ref()
                .map(|handle| handle.token().to_owned());
            if let Some(token) = token {
                host.bridge_register(&url, &token, directory.as_deref());
            }
        }
        host.computer_use_mut().bridge = BridgeLifecycle::Running {
            url,
            directory,
            registered: now_registered,
            note: registration_note(registration),
        };
        return;
    }
    let wake = host.waker();
    match BridgeHandle::start(wake) {
        Ok((handle, receiver)) => {
            let url = handle.url().to_owned();
            let token = handle.token().to_owned();
            let registered = registration == BridgeRegistration::Loopback;
            let state = host.computer_use_mut();
            state.bridge_handle = Some(handle);
            state.bridge_rx = Some(receiver);
            state.bridge = BridgeLifecycle::Running {
                url: url.clone(),
                directory: directory.clone(),
                registered,
                note: registration_note(registration),
            };
            if registered {
                host.bridge_register(&url, &token, directory.as_deref());
            }
        }
        Err(error) => {
            host.computer_use_mut().bridge = BridgeLifecycle::Running {
                url: String::new(),
                directory,
                registered: false,
                note: Some(error),
            };
        }
    }
}

/// Runs one queued bridge job on this (UI) thread. Consent is re-checked against the live
/// phase here, so a job queued just before revocation still cannot capture or send input.
fn execute_bridge_job(
    host: &mut dyn ComputerUseHost,
    kind: BridgeJobKind,
) -> Result<BridgeReply, String> {
    if !host.computer_use().phase.can_use_input() {
        return Err(
            "computer use requires local consent in this desktop's Computer use settings before \
             capture or input can run"
                .to_owned(),
        );
    }
    match kind {
        BridgeJobKind::Input(actions) => {
            for action in &actions {
                host.computer_use_mut().backend.send(action)?;
            }
            Ok(BridgeReply::Done)
        }
        BridgeJobKind::Release => {
            host.computer_use_mut().backend.release_input();
            Ok(BridgeReply::Done)
        }
        BridgeJobKind::Capture => Err("capture must run through the frame poll".to_owned()),
    }
}

/// Attempts one capture step for a bridge screenshot. Portal/Duplication backends deliver their
/// first frame asynchronously, so an empty capture stays pending over frames instead of sleeping
/// on the UI thread (which would block the emergency stop).
fn attempt_bridge_capture(
    host: &mut dyn ComputerUseHost,
    mut job: BridgeJob,
    tx: &mut rune::Tx,
) -> bool {
    if job.is_abandoned() {
        send_reply(
            &job.reply,
            Err("timed out waiting for the desktop to run the tool".to_owned()),
        );
        return true;
    }
    if !host.computer_use().phase.can_use_input() {
        send_reply(
            &job.reply,
            Err(
                "computer use requires local consent in this desktop's Computer use settings before \
                 capture or input can run"
                    .to_owned(),
            ),
        );
        return true;
    }
    match host.computer_use_mut().backend.capture() {
        Ok(Some(frame)) => {
            send_reply(&job.reply, Ok(BridgeReply::Frame(Box::new(frame))));
            true
        }
        Ok(None) => {
            job.shorten_deadline(BRIDGE_FIRST_FRAME_WAIT);
            if job.is_abandoned() {
                send_reply(&job.reply, Err("capture produced no frame".to_owned()));
                return true;
            }
            host.computer_use_mut().bridge_pending = Some(job);
            tx.instant();
            false
        }
        Err(error) => {
            send_reply(&job.reply, Err(error));
            true
        }
    }
}

/// Services at most one bridge job per frame, discarding expired/abandoned queues without running
/// them; returns true when a job reply was sent (or scheduled) and the window should redraw.
fn drain_bridge(host: &mut dyn ComputerUseHost, tx: &mut rune::Tx) -> bool {
    if let Some(job) = host.computer_use_mut().bridge_pending.take() {
        return attempt_bridge_capture(host, job, tx);
    }
    let job = host
        .computer_use_mut()
        .bridge_rx
        .as_ref()
        .and_then(|rx| rx.try_recv().ok());
    let Some(job) = job else {
        return false;
    };
    if job.is_abandoned() {
        send_reply(
            &job.reply,
            Err("timed out waiting for the desktop to run the tool".to_owned()),
        );
        return true;
    }
    if matches!(&job.kind, BridgeJobKind::Capture) {
        return attempt_bridge_capture(host, job, tx);
    }
    let BridgeJob { kind, reply, .. } = job;
    let result = execute_bridge_job(host, kind);
    send_reply(&reply, result);
    true
}

/// Applies one state-machine event and its effects; returns true when the window should redraw.
pub fn handle_event(host: &mut dyn ComputerUseHost, event: ComputerUseEvent, tx: &mut Tx) -> bool {
    ensure_loaded(host);
    let effects = step(&mut host.computer_use_mut().phase, event);
    apply_effects(host, effects, tx)
}

/// Opens the computer-use settings and consent panel.
pub fn open_panel(host: &mut dyn ComputerUseHost, tx: &mut rune::Tx) {
    ensure_loaded(host);
    let opened = matches!(
        step_panel(&mut host.computer_use_mut().panel, PanelEvent::Open),
        Some(PanelEffect::Opened)
    );
    if opened {
        host.on_overlay_opened(OVERLAY_ID, None);
        tx.instant();
    }
}

/// Closes the computer-use settings panel.
pub fn close_panel(host: &mut dyn ComputerUseHost, tx: &mut rune::Tx) {
    let closed = matches!(
        step_panel(&mut host.computer_use_mut().panel, PanelEvent::Close),
        Some(PanelEffect::Closed)
    );
    if closed {
        host.on_overlay_closed(OVERLAY_ID);
        tx.instant();
    }
}

pub fn toggle_enabled(host: &mut dyn ComputerUseHost, tx: &mut rune::Tx) -> bool {
    ensure_loaded(host);
    let event = match host.computer_use().phase {
        ComputerUsePhase::Off | ComputerUsePhase::EmergencyStopped => ComputerUseEvent::Enable,
        ComputerUsePhase::Idle
        | ComputerUsePhase::Capturing
        | ComputerUsePhase::AwaitingConsent => ComputerUseEvent::Disable,
    };
    handle_event(host, event, tx)
}

pub fn grant_consent(host: &mut dyn ComputerUseHost, tx: &mut rune::Tx) -> bool {
    handle_event(host, ComputerUseEvent::GrantConsent, tx)
}

pub fn decline_consent(host: &mut dyn ComputerUseHost, tx: &mut rune::Tx) -> bool {
    handle_event(host, ComputerUseEvent::DeclineConsent, tx)
}

pub fn revoke_consent(host: &mut dyn ComputerUseHost, tx: &mut rune::Tx) -> bool {
    handle_event(host, ComputerUseEvent::RevokeConsent, tx)
}

pub fn start_capture(host: &mut dyn ComputerUseHost, tx: &mut rune::Tx) -> bool {
    handle_event(host, ComputerUseEvent::StartCapture, tx)
}

pub fn stop_capture(host: &mut dyn ComputerUseHost, tx: &mut rune::Tx) -> bool {
    handle_event(host, ComputerUseEvent::StopCapture, tx)
}

pub fn toggle_capture(host: &mut dyn ComputerUseHost, tx: &mut rune::Tx) -> bool {
    ensure_loaded(host);
    let event = match host.computer_use().phase {
        ComputerUsePhase::Capturing => ComputerUseEvent::StopCapture,
        ComputerUsePhase::Idle => ComputerUseEvent::StartCapture,
        _ => return false,
    };
    handle_event(host, event, tx)
}

/// Halts capture and releases any held input immediately and latches the stopped phase.
pub fn emergency_stop(host: &mut dyn ComputerUseHost, tx: &mut rune::Tx) -> bool {
    ensure_loaded(host);
    let stopped = handle_event(host, ComputerUseEvent::EmergencyStop, tx);
    let closed = matches!(
        step_panel(&mut host.computer_use_mut().panel, PanelEvent::Close),
        Some(PanelEffect::Closed)
    );
    if closed {
        host.on_overlay_closed(OVERLAY_ID);
        tx.instant();
    }
    stopped
}

pub fn reset_emergency_stop(host: &mut dyn ComputerUseHost, tx: &mut rune::Tx) -> bool {
    handle_event(host, ComputerUseEvent::ResetEmergencyStop, tx)
}

/// Sends one synthetic input action, gated on explicit consent and an enabled phase.
///
/// # Errors
///
/// Returns an error when consent is not active, or when the platform backend
/// rejects the input action.
pub fn send_input(host: &mut dyn ComputerUseHost, action: &InputAction) -> Result<(), String> {
    ensure_loaded(host);
    if !host.computer_use().phase.can_use_input() {
        return Err(
            "computer use requires consent and must be enabled before sending input".to_owned(),
        );
    }
    host.computer_use_mut().backend.send(action)
}

/// Releases capture resources and held input when the window closes.
pub fn on_close(host: &mut dyn ComputerUseHost) {
    shutdown_bridge(host);
    let closed = matches!(
        step_panel(&mut host.computer_use_mut().panel, PanelEvent::Close),
        Some(PanelEffect::Closed)
    );
    if closed {
        host.on_overlay_closed(OVERLAY_ID);
    }
    let state = host.computer_use_mut();
    state.backend.stop_capture();
    state.preview = None;
    state.frame_width = 0;
    state.frame_height = 0;
    state.capture_method = None;
}

/// Non-generic per-frame poll wired into `opencode_kernel::Phase::Ingest`.
///
/// While capturing, throttled frames refresh the preview pixels; a capture failure returns the
/// machine to Idle and releases input. Returns `true` when the window should redraw.
pub fn poll(host: &mut dyn ComputerUseHost, tx: &mut rune::Tx) -> bool {
    ensure_loaded(host);
    sync_bridge(host);
    let drained = drain_bridge(host, tx);
    if host.computer_use().bridge_pending.is_some() {
        return drained;
    }
    let now = host.now_ms();
    let (phase, last) = {
        let state = host.computer_use();
        (state.phase, state.last_capture_ms)
    };
    if phase != ComputerUsePhase::Capturing || now.saturating_sub(last) < CAPTURE_INTERVAL_MS {
        return drained;
    }
    let result = host.computer_use_mut().backend.capture();
    match result {
        Ok(Some(frame)) => {
            let state = host.computer_use_mut();
            state.last_capture_ms = now;
            state.last_frame_ms = now;
            state.last_error = None;
            state.frame_width = frame.width;
            state.frame_height = frame.height;
            state.capture_method = Some(frame.method);
            state.frames_captured = state.frames_captured.wrapping_add(1);
            if let Some(preview) = &state.preview {
                preview.set(frame.width, frame.height, frame.rgba);
            } else {
                state.preview = Some(rune::Pixels::from_rgba(
                    frame.width,
                    frame.height,
                    frame.rgba,
                ));
            }
            tx.instant();
            true
        }
        Ok(None) => {
            host.computer_use_mut().last_capture_ms = now;
            drained
        }
        Err(error) => {
            {
                let state = host.computer_use_mut();
                state.last_capture_ms = now;
                state.last_error = Some(error.clone());
            }
            handle_event(host, ComputerUseEvent::CaptureFailed(error), tx) || drained
        }
    }
}
