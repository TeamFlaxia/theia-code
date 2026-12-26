//! Wayland xdg-desktop-portal ScreenCast + RemoteDesktop backend.
//!
//! A worker thread owns the portal D-Bus session, a PipeWire ScreenCast stream, and input
//! notifications. Starting the capture spawns that worker so the consent dialog never blocks the
//! desktop UI thread; capture polls publish frames and portal errors through [`Shared`].

#![allow(unsafe_code)]

use std::collections::HashMap;
use std::os::fd::OwnedFd;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use rune_dbus::{
    Connection, Error as DbusError, MatchRule, ObjectPath, SubscriptionId, Value, VarDict, Wakeup,
};

use super::keys::{evdev_button, key_to_keysym, text_keysym};
use super::pipewire::PipeWireSession;
use super::{CapturedFrame, InputAction, KeyCode};
use crate::backend::MAX_WHEEL_STEPS;

const DEST: &str = "org.freedesktop.portal.Desktop";
const PATH: &str = "/org/freedesktop/portal/desktop";
const SCREENCAST: &str = "org.freedesktop.portal.ScreenCast";
const REMOTE_DESKTOP: &str = "org.freedesktop.portal.RemoteDesktop";
const REQUEST: &str = "org.freedesktop.portal.Request";
const SESSION: &str = "org.freedesktop.portal.Session";
const RPC_TIMEOUT: Duration = Duration::from_secs(10);
const CONSENT_TIMEOUT: Duration = Duration::from_secs(300);
const NOTIFY_TIMEOUT: Duration = Duration::from_secs(2);
const CLOSE_TIMEOUT: Duration = Duration::from_secs(1);

const DEVICE_KEYBOARD: u32 = 1;
const DEVICE_POINTER: u32 = 2;
const REQUEST_TYPES_MONITOR: u32 = 1;
const CURSOR_MODE_HIDDEN: u32 = 1;
const CURSOR_MODE_EMBEDDED: u32 = 2;

static NEXT_TOKEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn next_token(prefix: &str) -> String {
    let n = NEXT_TOKEN.fetch_add(1, Ordering::Relaxed);
    format!("theiacode_cu_{prefix}_{n}")
}

fn request_path(unique_name: &str, token: &str) -> Option<String> {
    let sender = unique_name.trim_start_matches(':').replace('.', "_");
    let valid = |part: &str| {
        !part.is_empty() && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    };
    if !valid(&sender) || !valid(token) {
        return None;
    }
    Some(format!("{PATH}/request/{sender}/{token}"))
}

struct StopToken {
    stopped: AtomicBool,
    wake: Wakeup,
}

impl StopToken {
    fn new() -> Result<Self, String> {
        Ok(Self {
            stopped: AtomicBool::new(false),
            wake: Wakeup::new()
                .map_err(|e| format!("failed to create portal cancel event: {e}"))?,
        })
    }

    fn cancel(&self) {
        self.stopped.store(true, Ordering::Release);
        self.wake.wake();
    }

    fn is_cancelled(&self) -> bool {
        self.stopped.load(Ordering::Acquire)
    }

    fn as_fd(&self) -> std::os::fd::BorrowedFd<'_> {
        self.wake.as_fd()
    }
}

#[derive(Clone)]
pub(super) struct Ready {
    pub(super) conn: Connection,
    pub(super) session: ObjectPath,
    pub(super) stream_node: u32,
    pub(super) logical_width: i32,
    pub(super) logical_height: i32,
    pub(super) devices: u32,
}

struct SharedInner {
    ready: Option<Ready>,
    latest: Option<CapturedFrame>,
    frame_size: Option<(u32, u32)>,
    error: Option<String>,
}

pub(super) struct Shared {
    inner: Mutex<SharedInner>,
}

impl Shared {
    fn new() -> Self {
        Self {
            inner: Mutex::new(SharedInner {
                ready: None,
                latest: None,
                frame_size: None,
                error: None,
            }),
        }
    }

    fn set_ready(&self, ready: Ready) {
        lock(&self.inner).ready = Some(ready);
    }

    pub(super) fn publish_frame(&self, frame: CapturedFrame) {
        let mut inner = lock(&self.inner);
        inner.frame_size = Some((frame.width, frame.height));
        if let Some(ready) = &mut inner.ready
            && (ready.logical_width <= 0 || ready.logical_height <= 0)
        {
            ready.logical_width = frame.width as i32;
            ready.logical_height = frame.height as i32;
        }
        inner.latest = Some(frame);
    }

    fn set_error(&self, error: String) {
        let mut inner = lock(&self.inner);
        if inner.error.is_none() {
            inner.error = Some(error);
        }
    }

    fn take_capture(&self) -> Result<Option<CapturedFrame>, String> {
        let mut inner = lock(&self.inner);
        if let Some(error) = inner.error.take() {
            return Err(error);
        }
        Ok(inner.latest.take())
    }

    fn ready_and_frame(&self) -> Option<(Ready, Option<(u32, u32)>)> {
        let inner = lock(&self.inner);
        Some((inner.ready.clone()?, inner.frame_size))
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

enum Failure {
    Cancelled,
    Failed(String),
}

impl Failure {
    fn message(self) -> Option<String> {
        match self {
            Self::Cancelled => None,
            Self::Failed(message) => Some(message),
        }
    }
}

fn map_dbus_error(error: DbusError) -> Failure {
    match error {
        DbusError::Cancelled => Failure::Cancelled,
        DbusError::TimedOut => Failure::Failed("xdg-desktop-portal request timed out.".to_owned()),
        other if other.is_service_unavailable() => Failure::Failed(format!(
            "xdg-desktop-portal ScreenCast/RemoteDesktop is not available on this desktop: {other}"
        )),
        other => Failure::Failed(format!("xdg-desktop-portal request failed: {other}")),
    }
}

fn map_input_error(error: DbusError) -> String {
    format!("xdg-desktop-portal RemoteDesktop input failed: {error}")
}

fn close_request(conn: &Connection, request: &str) {
    drop(conn.call::<_, ()>(
        Some(DEST),
        request,
        Some(REQUEST),
        "Close",
        &(),
        CLOSE_TIMEOUT,
    ));
}

fn close_session(conn: &Connection, session: &ObjectPath) {
    drop(conn.call::<_, ()>(
        Some(DEST),
        session.as_str(),
        Some(SESSION),
        "Close",
        &(),
        CLOSE_TIMEOUT,
    ));
}

fn response_rule(request: &str) -> MatchRule {
    MatchRule::signal()
        .sender(DEST)
        .path(request)
        .interface(REQUEST)
        .member("Response")
}

fn portal_request<B: rune_dbus::EncodeBody>(
    conn: &Connection,
    stop: &StopToken,
    interface: &str,
    token: &str,
    method: &str,
    body: &B,
) -> Result<(u32, VarDict), Failure> {
    if stop.is_cancelled() {
        return Err(Failure::Cancelled);
    }
    let unique = conn
        .unique_name()
        .ok_or_else(|| Failure::Failed("D-Bus connection has no unique name.".to_owned()))?;
    let mut request = request_path(unique, token)
        .ok_or_else(|| Failure::Failed("failed to build the portal request path.".to_owned()))?;
    let mut sub = conn
        .subscribe(response_rule(&request), RPC_TIMEOUT)
        .map_err(map_dbus_error)?;
    let handle: ObjectPath = match conn.call_with_options(
        Some(DEST),
        PATH,
        Some(interface),
        method,
        body,
        RPC_TIMEOUT,
        Some(stop.as_fd()),
        false,
    ) {
        Ok(handle) => handle,
        Err(error) => {
            conn.unsubscribe(sub);
            close_request(conn, &request);
            return Err(map_dbus_error(error));
        }
    };
    if handle.as_str() != request {
        conn.unsubscribe(sub);
        request = handle.into_inner();
        sub = match conn.subscribe(response_rule(&request), RPC_TIMEOUT) {
            Ok(sub) => sub,
            Err(error) => {
                close_request(conn, &request);
                return Err(map_dbus_error(error));
            }
        };
    }
    let signal = conn.wait_signal(sub, Some(CONSENT_TIMEOUT), Some(stop.as_fd()));
    conn.unsubscribe(sub);
    let message = match signal {
        Ok(message) => message,
        Err(error) => {
            close_request(conn, &request);
            return Err(map_dbus_error(error));
        }
    };
    let (status, results) = message.decode_body::<(u32, VarDict)>().map_err(|e| {
        Failure::Failed(format!(
            "xdg-desktop-portal returned an invalid response: {e}"
        ))
    })?;
    if status != 0 {
        return Err(match status {
            1 => Failure::Failed("Wayland portal consent was cancelled.".to_owned()),
            2 => Failure::Failed("Wayland portal consent was denied by the desktop.".to_owned()),
            other => Failure::Failed(format!(
                "xdg-desktop-portal ended the request with status {other}."
            )),
        });
    }
    Ok((status, results))
}

fn extract_session_handle(results: &VarDict) -> Result<ObjectPath, Failure> {
    let value = results
        .get("session_handle")
        .ok_or_else(|| Failure::Failed("xdg-desktop-portal omitted session_handle.".to_owned()))?;
    match value.unwrap_variants() {
        Value::ObjectPath(path) => Ok(path.clone()),
        Value::Str(text) => ObjectPath::try_from(text.as_str()).map_err(|e| {
            Failure::Failed(format!(
                "xdg-desktop-portal returned invalid session_handle: {e}"
            ))
        }),
        _ => Err(Failure::Failed(
            "xdg-desktop-portal returned an invalid session_handle type.".to_owned(),
        )),
    }
}

fn create_session(conn: &Connection, stop: &StopToken) -> Result<ObjectPath, Failure> {
    let handle_token = next_token("create");
    let session_token = next_token("session");
    let options: VarDict = HashMap::from([
        (
            "handle_token".to_owned(),
            Value::from(handle_token.as_str()),
        ),
        (
            "session_handle_token".to_owned(),
            Value::from(session_token.as_str()),
        ),
    ]);
    let (_, results) = portal_request(
        conn,
        stop,
        REMOTE_DESKTOP,
        &handle_token,
        "CreateSession",
        &(options,),
    )?;
    extract_session_handle(&results)
}

fn select_sources(
    conn: &Connection,
    session: &ObjectPath,
    stop: &StopToken,
) -> Result<(), Failure> {
    let handle_token = next_token("sources");
    let available = conn
        .get_property::<u32>(DEST, PATH, SCREENCAST, "AvailableCursorModes", RPC_TIMEOUT)
        .unwrap_or(CURSOR_MODE_HIDDEN);
    let cursor_mode = if available & CURSOR_MODE_EMBEDDED != 0 {
        CURSOR_MODE_EMBEDDED
    } else {
        CURSOR_MODE_HIDDEN
    };
    let options: VarDict = HashMap::from([
        (
            "handle_token".to_owned(),
            Value::from(handle_token.as_str()),
        ),
        ("types".to_owned(), Value::from(REQUEST_TYPES_MONITOR)),
        ("multiple".to_owned(), Value::from(false)),
        ("cursor_mode".to_owned(), Value::from(cursor_mode)),
    ]);
    portal_request(
        conn,
        stop,
        SCREENCAST,
        &handle_token,
        "SelectSources",
        &(session.clone(), options),
    )?;
    Ok(())
}

fn select_devices(
    conn: &Connection,
    session: &ObjectPath,
    stop: &StopToken,
) -> Result<(), Failure> {
    let handle_token = next_token("devices");
    let options: VarDict = HashMap::from([
        (
            "handle_token".to_owned(),
            Value::from(handle_token.as_str()),
        ),
        (
            "types".to_owned(),
            Value::from(DEVICE_KEYBOARD | DEVICE_POINTER),
        ),
    ]);
    portal_request(
        conn,
        stop,
        REMOTE_DESKTOP,
        &handle_token,
        "SelectDevices",
        &(session.clone(), options),
    )?;
    Ok(())
}

struct PortalStream {
    node: u32,
    width: i32,
    height: i32,
}

fn parse_stream(results: &VarDict) -> Result<PortalStream, Failure> {
    let (_, items) = results
        .get("streams")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            Failure::Failed("xdg-desktop-portal omitted ScreenCast streams.".to_owned())
        })?;
    let entry = items.first().ok_or_else(|| {
        Failure::Failed("xdg-desktop-portal returned no ScreenCast stream.".to_owned())
    })?;
    let fields = entry.as_struct().ok_or_else(|| {
        Failure::Failed("xdg-desktop-portal returned an invalid stream entry.".to_owned())
    })?;
    let node = fields
        .first()
        .and_then(Value::as_u32)
        .filter(|node| *node != 0)
        .ok_or_else(|| {
            Failure::Failed("xdg-desktop-portal returned an invalid stream node id.".to_owned())
        })?;
    let mut width = 0;
    let mut height = 0;
    if let Some((_, _, entries)) = fields.get(1).and_then(Value::as_dict) {
        for (key, value) in entries {
            if key.as_str() != Some("size") {
                continue;
            }
            if let Some(size) = value.as_struct()
                && size.len() >= 2
            {
                width = size[0].as_i32().unwrap_or(0);
                height = size[1].as_i32().unwrap_or(0);
            }
        }
    }
    Ok(PortalStream {
        node,
        width,
        height,
    })
}

struct OpenedPortal {
    conn: Connection,
    session: ObjectPath,
    stream: PortalStream,
    devices: u32,
    fd: OwnedFd,
    closed_sub: Option<SubscriptionId>,
}

fn open_portal(stop: &StopToken) -> Result<OpenedPortal, Failure> {
    let conn = Connection::session_timeout(RPC_TIMEOUT).map_err(|e| {
        Failure::Failed(format!(
            "D-Bus session bus is unavailable; xdg-desktop-portal cannot be reached: {e}"
        ))
    })?;
    let session = create_session(&conn, stop)?;
    let opened = (|| -> Result<OpenedPortal, Failure> {
        let closed_sub = conn
            .subscribe(
                MatchRule::signal()
                    .sender(DEST)
                    .path(session.as_str())
                    .interface(SESSION)
                    .member("Closed"),
                RPC_TIMEOUT,
            )
            .ok();
        select_sources(&conn, &session, stop)?;
        select_devices(&conn, &session, stop)?;
        let handle_token = next_token("start");
        let options: VarDict = HashMap::from([(
            "handle_token".to_owned(),
            Value::from(handle_token.as_str()),
        )]);
        let (_, results) = portal_request(
            &conn,
            stop,
            REMOTE_DESKTOP,
            &handle_token,
            "Start",
            &(session.clone(), String::new(), options),
        )?;
        let devices = results.get("devices").and_then(Value::as_u32).unwrap_or(0);
        let stream = parse_stream(&results)?;
        let fd: OwnedFd = conn
            .call_with_options(
                Some(DEST),
                PATH,
                Some(SCREENCAST),
                "OpenPipeWireRemote",
                &(session.clone(), VarDict::new()),
                RPC_TIMEOUT,
                Some(stop.as_fd()),
                false,
            )
            .map_err(map_dbus_error)?;
        Ok(OpenedPortal {
            conn: conn.clone(),
            session: session.clone(),
            stream,
            devices,
            fd,
            closed_sub,
        })
    })();
    match opened {
        Ok(portal) => Ok(portal),
        Err(error) => {
            close_session(&conn, &session);
            conn.close();
            Err(error)
        }
    }
}

fn run_worker(shared: Arc<Shared>, stop: Arc<StopToken>) {
    if let Err(failure) = run_inner(&shared, &stop)
        && let Some(message) = failure.message()
    {
        shared.set_error(message);
    }
}

fn run_inner(shared: &Arc<Shared>, stop: &Arc<StopToken>) -> Result<(), Failure> {
    let portal = open_portal(stop)?;
    let mut pipewire =
        match PipeWireSession::open(portal.stream.node, &portal.fd, Arc::clone(shared)) {
            Ok(pipewire) => pipewire,
            Err(error) => {
                close_session(&portal.conn, &portal.session);
                portal.conn.close();
                return Err(Failure::Failed(error));
            }
        };
    shared.set_ready(Ready {
        conn: portal.conn.clone(),
        session: portal.session.clone(),
        stream_node: portal.stream.node,
        logical_width: portal.stream.width,
        logical_height: portal.stream.height,
        devices: portal.devices,
    });
    let result = (|| -> Result<(), Failure> {
        loop {
            if stop.is_cancelled() {
                return Ok(());
            }
            pipewire.iterate(50).map_err(Failure::Failed)?;
            if stop.is_cancelled() {
                return Ok(());
            }
            portal.conn.pump_incoming().map_err(|e| {
                Failure::Failed(format!("xdg-desktop-portal connection closed: {e}"))
            })?;
            if let Some(sub) = portal.closed_sub
                && portal.conn.try_next_signal(sub).is_some()
            {
                return Err(Failure::Failed(
                    "The Wayland screen sharing session was closed by the desktop.".to_owned(),
                ));
            }
        }
    })();
    drop(pipewire);
    close_session(&portal.conn, &portal.session);
    portal.conn.close();
    result
}

pub struct WaylandSession {
    shared: Arc<Shared>,
    stop: Arc<StopToken>,
    worker: Option<JoinHandle<()>>,
}

impl WaylandSession {
    pub fn start() -> Result<Self, String> {
        let stop = Arc::new(StopToken::new()?);
        let shared = Arc::new(Shared::new());
        let worker_shared = Arc::clone(&shared);
        let worker_stop = Arc::clone(&stop);
        let worker = thread::Builder::new()
            .name("computer-use-wayland".to_owned())
            .spawn(move || run_worker(worker_shared, worker_stop))
            .map_err(|e| format!("failed to start the Wayland portal worker: {e}"))?;
        Ok(Self {
            shared,
            stop,
            worker: Some(worker),
        })
    }

    pub fn capture(&mut self) -> Result<Option<CapturedFrame>, String> {
        self.shared.take_capture()
    }

    pub fn send(&self, action: &InputAction) -> Result<(), String> {
        send_action(&self.shared, action)
    }

    pub fn stop(&mut self) {
        self.stop.cancel();
        if let Some(worker) = self.worker.take() {
            drop(worker.join());
        }
    }
}

impl Drop for WaylandSession {
    fn drop(&mut self) {
        self.stop();
    }
}

fn require_device(ready: &Ready, device: u32, name: &str) -> Result<(), String> {
    if ready.devices & device == 0 {
        return Err(format!(
            "xdg-desktop-portal RemoteDesktop session did not grant {name} input access."
        ));
    }
    Ok(())
}

fn map_pointer(ready: &Ready, frame_size: Option<(u32, u32)>, x: i32, y: i32) -> (f64, f64) {
    let (mut lx, mut ly) = (x as f64, y as f64);
    if let Some((frame_width, frame_height)) = frame_size {
        if frame_width > 0 && ready.logical_width > 0 {
            lx = lx * ready.logical_width as f64 / frame_width as f64;
        }
        if frame_height > 0 && ready.logical_height > 0 {
            ly = ly * ready.logical_height as f64 / frame_height as f64;
        }
    }
    if ready.logical_width > 0 {
        lx = lx.clamp(0.0, (ready.logical_width - 1).max(0) as f64);
    } else {
        lx = lx.max(0.0);
    }
    if ready.logical_height > 0 {
        ly = ly.clamp(0.0, (ready.logical_height - 1).max(0) as f64);
    } else {
        ly = ly.max(0.0);
    }
    (lx, ly)
}

fn notify<B: rune_dbus::EncodeBody>(ready: &Ready, method: &str, body: &B) -> Result<(), String> {
    ready
        .conn
        .call::<_, ()>(
            Some(DEST),
            PATH,
            Some(REMOTE_DESKTOP),
            method,
            body,
            NOTIFY_TIMEOUT,
        )
        .map_err(map_input_error)
}

fn send_action(shared: &Arc<Shared>, action: &InputAction) -> Result<(), String> {
    let (ready, frame_size) = shared.ready_and_frame().ok_or_else(|| {
        "Wayland portal session is not ready; start the capture preview and finish the \
         xdg-desktop-portal consent dialog first."
            .to_owned()
    })?;
    match action {
        InputAction::MovePointer { x, y } => {
            require_device(&ready, DEVICE_POINTER, "pointer")?;
            let (lx, ly) = map_pointer(&ready, frame_size, *x, *y);
            notify(
                &ready,
                "NotifyPointerMotionAbsolute",
                &(
                    ready.session.clone(),
                    VarDict::new(),
                    ready.stream_node,
                    lx,
                    ly,
                ),
            )
        }
        InputAction::Button { button, pressed } => {
            require_device(&ready, DEVICE_POINTER, "pointer")?;
            let code = evdev_button(*button);
            let state = u32::from(*pressed);
            notify(
                &ready,
                "NotifyPointerButton",
                &(ready.session.clone(), VarDict::new(), code, state),
            )
        }
        InputAction::Wheel { delta } => {
            require_device(&ready, DEVICE_POINTER, "pointer")?;
            if *delta == 0 {
                return Ok(());
            }
            let steps = (*delta)
                .unsigned_abs()
                .div_ceil(120)
                .max(1)
                .min(MAX_WHEEL_STEPS as u32) as i32;
            let steps = if *delta > 0 { steps } else { -steps };
            notify(
                &ready,
                "NotifyPointerAxisDiscrete",
                &(ready.session.clone(), VarDict::new(), 0u32, steps),
            )
        }
        InputAction::Key { key, pressed } => {
            require_device(&ready, DEVICE_KEYBOARD, "keyboard")?;
            send_keysym(&ready, *key, *pressed)
        }
        InputAction::Text(text) => {
            require_device(&ready, DEVICE_KEYBOARD, "keyboard")?;
            for ch in text.chars() {
                let keysym = text_keysym(ch)? as i32;
                send_keysym_raw(&ready, keysym, true)?;
                send_keysym_raw(&ready, keysym, false)?;
            }
            Ok(())
        }
    }
}

fn send_keysym(ready: &Ready, key: KeyCode, pressed: bool) -> Result<(), String> {
    send_keysym_raw(ready, key_to_keysym(key) as i32, pressed)
}

fn send_keysym_raw(ready: &Ready, keysym: i32, pressed: bool) -> Result<(), String> {
    notify(
        ready,
        "NotifyKeyboardKeysym",
        &(
            ready.session.clone(),
            VarDict::new(),
            keysym,
            u32::from(pressed),
        ),
    )
}
