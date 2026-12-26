//! Localhost MCP bridge: exposes capture and input tools to the agent over a loopback-only
//! Streamable HTTP MCP endpoint owned by this desktop process.
//!
//! The bridge binds strictly to `127.0.0.1` on an ephemeral port and requires a per-start
//! bearer token, so only the `OpenCode` server this desktop registers it with (via the existing
//! `PUT`/`DELETE /api/experimental/mcp/:server` routes) can call it. Tool jobs are handed to
//! the UI thread over a channel (see `crate::poll`): capture and input stay on the thread that
//! owns the platform backend, and the consent phase is checked there again before anything runs.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{
    Receiver, RecvTimeoutError, Sender, SyncSender, TrySendError, channel, sync_channel,
};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::backend::{CapturedFrame, InputAction, KeyCode, MouseButton};

/// Name the bridge MCP server registers under on the `OpenCode` server.
pub const MCP_NAME: &str = "computer-use";
/// Path of the Streamable HTTP endpoint on the loopback listener.
pub const MCP_PATH: &str = "/mcp";
/// Protocol version answered when the client offers none.
const FALLBACK_PROTOCOL: &str = "2025-11-25";
/// How long a tool call waits for the UI thread to execute it.
const JOB_TIMEOUT: Duration = Duration::from_secs(30);
/// Largest accepted request body (tool arguments stay far below this).
const MAX_BODY: usize = 1 << 20;
/// Largest accepted request head.
const MAX_HEAD: usize = 64 << 10;
/// Bounded tool-call queue depth; excess calls get a busy reply instead of unbounded backlog.
const MAX_QUEUED_JOBS: usize = 8;
/// Concurrent accepted connections; excess connections are dropped immediately.
const MAX_CONNECTIONS: usize = 32;

/// Whether the bridge may be registered with the connected server, from the host's view.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BridgeRegistration {
    /// The server endpoint is loopback: `http://127.0.0.1:<port>/mcp` reaches this desktop.
    Loopback,
    /// No live server is connected (fixture or startup), so nothing can be registered.
    NoLiveServer,
    /// The server runs elsewhere: this desktop's loopback address is unreachable from it.
    RemoteServer,
}

/// Lifecycle of the bridge as shown in the settings UI.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum BridgeLifecycle {
    /// No listener and no registration.
    #[default]
    Stopped,
    /// Listening on the loopback endpoint; `registered` says whether the server was told.
    Running {
        url: String,
        /// Location directory the registration was made for, when the host scopes by project.
        directory: Option<String>,
        registered: bool,
        /// Why the bridge is not registered, when it is not.
        note: Option<String>,
    },
}

/// One unit of work for the UI thread. Replies travel back over the job's own channel.
pub enum BridgeJobKind {
    Capture,
    Input(Vec<InputAction>),
    Release,
}

/// A tool call queued by the bridge listener for the UI thread to execute.
pub struct BridgeJob {
    pub kind: BridgeJobKind,
    pub reply: Sender<Result<BridgeReply, String>>,
    pub deadline: Instant,
    pub cancelled: Arc<AtomicBool>,
}

impl BridgeJob {
    /// True once the caller timed out/disconnected or the job's deadline passed, so it must be
    /// discarded without touching capture or input.
    #[must_use]
    pub fn is_abandoned(&self) -> bool {
        self.cancelled.load(Ordering::Acquire) || Instant::now() >= self.deadline
    }

    /// Caps how long the UI thread keeps an async capture job pending before reporting no frame.
    pub fn shorten_deadline(&mut self, wait: Duration) {
        self.deadline = self.deadline.min(Instant::now() + wait);
    }
}

/// What the UI thread produced for a [`BridgeJob`].
pub enum BridgeReply {
    Frame(Box<CapturedFrame>),
    Done,
}

struct Shared {
    sender: SyncSender<BridgeJob>,
    token: Arc<str>,
    wake: Option<rune::Waker>,
    port: u16,
    connections: Arc<AtomicUsize>,
}

/// Running bridge listener. Dropping (or [`Self::stop`]) closes the listener thread.
pub struct BridgeHandle {
    url: String,
    token: Arc<str>,
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl BridgeHandle {
    /// Binds `127.0.0.1:0`, spawns the accept loop, and returns the handle plus the job
    /// receiver the UI thread drains. `wake` (when given) is called per queued job so an
    /// idle window still runs its poll and executes the job.
    ///
    /// # Errors
    /// Returns an error when binding, token generation, or spawning fails.
    pub fn start(wake: Option<rune::Waker>) -> Result<(Self, Receiver<BridgeJob>), String> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("bind loopback MCP bridge: {e}"))?;
        listener
            .set_nonblocking(true)
            .map_err(|e| format!("loopback MCP bridge listener: {e}"))?;
        let addr = listener
            .local_addr()
            .map_err(|e| format!("loopback MCP bridge address: {e}"))?;
        let (sender, receiver) = sync_channel(MAX_QUEUED_JOBS);
        let token: Arc<str> = Arc::from(new_token()?.as_str());
        let shared = Arc::new(Shared {
            sender,
            token: Arc::clone(&token),
            wake,
            port: addr.port(),
            connections: Arc::new(AtomicUsize::new(0)),
        });
        let stop = Arc::new(AtomicBool::new(false));
        let thread_stop = Arc::clone(&stop);
        let thread = std::thread::Builder::new()
            .name("computer-use-mcp".to_owned())
            .spawn(move || accept_loop(&listener, &shared, &thread_stop))
            .map_err(|e| format!("spawn loopback MCP bridge: {e}"))?;
        Ok((
            Self {
                url: format!("http://{addr}{MCP_PATH}"),
                token,
                stop,
                thread: Some(thread),
            },
            receiver,
        ))
    }

    /// The `http://127.0.0.1:<port>/mcp` endpoint handed to the server at registration.
    #[must_use]
    pub fn url(&self) -> &str {
        &self.url
    }

    /// The per-start bearer token registration sends as a header.
    #[must_use]
    pub fn token(&self) -> &str {
        &self.token
    }

    /// Stops accepting and joins the listener thread. In-flight jobs fail through their
    /// dropped reply channels instead of running.
    pub fn stop(mut self) {
        self.shutdown();
    }

    fn shutdown(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(thread) = self.thread.take() { drop(thread.join()); }
    }
}

impl Drop for BridgeHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn new_token() -> Result<String, String> {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut raw = [0u8; 16];
    getrandom::fill(&mut raw).map_err(|error| format!("generate bridge token: {error}"))?;
    let mut token = String::with_capacity(32);
    for byte in raw {
        token.push(HEX[usize::from(byte >> 4)] as char);
        token.push(HEX[usize::from(byte & 0x0f)] as char);
    }
    Ok(token)
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() { return false; }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    std::hint::black_box(diff) == 0
}

struct ConnGuard(Arc<AtomicUsize>);

impl Drop for ConnGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

fn accept_loop(listener: &TcpListener, shared: &Arc<Shared>, stop: &Arc<AtomicBool>) {
    while !stop.load(Ordering::SeqCst) {
        match listener.accept() {
            Ok((stream, _)) => {
                if shared
                    .connections
                    .try_update(Ordering::AcqRel, Ordering::Acquire, |n| {
                        (n < MAX_CONNECTIONS).then_some(n + 1)
                    })
                    .is_err()
                {
                    drop(stream);
                    continue;
                }
                let guard = ConnGuard(Arc::clone(&shared.connections));
                let shared = Arc::clone(shared);
                drop(
                    std::thread::Builder::new()
                        .name("computer-use-mcp-conn".to_owned())
                        .spawn(move || {
                            let _guard = guard;
                            handle_connection(stream, &shared);
                        }),
                );
            }
            // WouldBlock (the usual idle case) and any other accept error both just retry.
            Err(_) => std::thread::sleep(Duration::from_millis(20)),
        }
    }
}

struct Request {
    method: String,
    path: String,
    token: String,
    body: Vec<u8>,
    forbidden: bool,
}

fn read_request(stream: &mut TcpStream, port: u16) -> Option<Request> {
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .ok()?;
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 8192];
    let head_end = loop {
        if let Some(pos) = find(&buf, b"\r\n\r\n") {
            break pos + 4;
        }
        if buf.len() > MAX_HEAD {
            return None;
        }
        let read = stream.read(&mut chunk).ok()?;
        if read == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..read]);
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).into_owned();
    let mut lines = head.lines();
    let first = lines.next()?;
    let mut parts = first.split_whitespace();
    let method = parts.next()?.to_owned();
    let target = parts.next()?.to_owned();
    let path = target.split('?').next().unwrap_or(&target).to_owned();
    let expected_origin = format!("http://127.0.0.1:{port}");
    let expected_host = &expected_origin["http://".len()..];
    let mut content_length = 0usize;
    let mut token = String::new();
    let mut chunks = false;
    let mut host_count = 0usize;
    let mut host_valid = true;
    let mut forbidden = false;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let value = value.trim();
        match name.trim().to_ascii_lowercase().as_str() {
            "content-length" => content_length = value.parse().ok()?,
            "transfer-encoding" if value.eq_ignore_ascii_case("chunked") => chunks = true,
            "authorization" => value.clone_into(&mut token),
            "host" => {
                host_count += 1;
                host_valid &= value == expected_host;
            }
            "origin" => forbidden |= !value.eq_ignore_ascii_case(&expected_origin),
            "sec-fetch-site" => forbidden |= value.eq_ignore_ascii_case("cross-site"),
            _ => {}
        }
    }
    if chunks || content_length > MAX_BODY {
        return None;
    }
    let mut body = buf[head_end..].to_vec();
    while body.len() < content_length {
        let read = stream.read(&mut chunk).ok()?;
        if read == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..read]);
    }
    body.truncate(content_length);
    Some(Request {
        method,
        path,
        token,
        body,
        forbidden: forbidden || host_count != 1 || !host_valid,
    })
}

fn handle_connection(mut stream: TcpStream, shared: &Arc<Shared>) {
    let Some(request) = read_request(&mut stream, shared.port) else {
        return;
    };
    drop(stream.set_write_timeout(Some(Duration::from_secs(30))));
    if request.forbidden {
        respond(
            &mut stream,
            403,
            "application/json",
            br#"{"error":"forbidden"}"#,
        );
        return;
    }
    if request.path != MCP_PATH {
        respond(
            &mut stream,
            404,
            "application/json",
            br#"{"error":"not found"}"#,
        );
        return;
    }
    let expected = format!("Bearer {}", shared.token);
    if !ct_eq(request.token.as_bytes(), expected.as_bytes()) {
        respond(
            &mut stream,
            401,
            "application/json",
            br#"{"error":"unauthorized"}"#,
        );
        return;
    }
    match request.method.as_str() {
        "GET" => {
            // No server-initiated stream: the SDK client treats 405 as "no GET stream".
            respond(&mut stream, 405, "application/json", b"");
        }
        "DELETE" => respond(&mut stream, 200, "application/json", b""),
        "POST" => {
            let value: Value = if let Ok(value) = serde_json::from_slice(&request.body) {
                value
            } else {
                respond(
                    &mut stream,
                    400,
                    "application/json",
                    &rpc_error(&Value::Null, -32700, "parse error"),
                );
                return;
            };
            let (status, payload) = dispatch(shared, &value);
            match payload {
                Some(payload) => respond(&mut stream, status, "application/json", &payload),
                None => respond(&mut stream, 202, "application/json", b""),
            }
        }
        _ => respond(&mut stream, 405, "application/json", b""),
    }
}

fn respond(stream: &mut TcpStream, status: u16, content_type: &str, body: &[u8]) {
    let reason = match status {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        _ => "Internal Server Error",
    };
    let head = format!("HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
    if stream.write_all(head.as_bytes()).and_then(|()| stream.write_all(body)).is_err() { return; }
    drop(stream.flush());
}

/// Handles one JSON-RPC payload (single message or batch). Returns HTTP status and the JSON
/// body to send (`None` for an all-notification payload). The server assigns no session id, so
/// the bearer token is never echoed back in an `Mcp-Session-Id` header.
fn dispatch(shared: &Shared, value: &Value) -> (u16, Option<Vec<u8>>) {
    if let Some(batch) = value.as_array() {
        let mut replies = Vec::new();
        for item in batch {
            replies.extend(handle_message(shared, item));
        }
        if replies.is_empty() {
            return (202, None);
        }
        return (200, Some(json!(replies).to_string().into_bytes()));
    }
    match handle_message(shared, value) {
        Some(reply) => (200, Some(reply.to_string().into_bytes())),
        None => (202, None),
    }
}

fn handle_message(shared: &Shared, message: &Value) -> Option<Value> {
    let method = message["method"].as_str().unwrap_or_default();
    let id = message.get("id")?.clone();
    match method {
        "initialize" => {
            let offered = message["params"]["protocolVersion"]
                .as_str()
                .unwrap_or(FALLBACK_PROTOCOL);
            let result = json!({
                "protocolVersion": offered,
                "capabilities": { "tools": {} },
                "serverInfo": { "name": MCP_NAME, "title": "Computer use (this desktop)", "version": "1.0.0" },
            });
            Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
        }
        "ping" => Some(json!({ "jsonrpc": "2.0", "id": id, "result": {} })),
        "tools/list" => Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "tools": tool_defs() },
        })),
        "tools/call" => {
            let name = message["params"]["name"].as_str().unwrap_or_default();
            let arguments = message["params"]["arguments"].clone();
            Some(match call_tool(shared, name, &arguments) {
                Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
                Err(code) => json!({ "jsonrpc": "2.0", "id": id, "error": code }),
            })
        }
        _ => Some(
            json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": format!("Method not found: {method}") } }),
        ),
    }
}

fn rpc_error(id: &Value, code: i64, message: &str) -> Vec<u8> {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }).to_string().into_bytes()
}

fn tool_defs() -> Value {
    let object = |properties: Value, required: &[&str]| {
        json!({
            "type": "object",
            "properties": properties,
            "required": required,
            "additionalProperties": false,
        })
    };
    let point = json!({
        "x": { "type": "integer", "description": "Absolute x pixel in the captured frame." },
        "y": { "type": "integer", "description": "Absolute y pixel in the captured frame." },
    });
    json!([
        {
            "name": "screenshot",
            "description": "Capture the primary display of this desktop as a PNG image. Requires local consent in the Computer use settings.",
            "inputSchema": object(json!({}), &[]),
        },
        {
            "name": "move_pointer",
            "description": "Move the pointer to an absolute pixel of the captured frame. Requires local consent.",
            "inputSchema": object(point.clone(), &["x", "y"]),
        },
        {
            "name": "click",
            "description": "Move to an absolute pixel, press, and release a mouse button there. Requires local consent.",
            "inputSchema": object(json!({
                "x": point["x"], "y": point["y"],
                "button": { "type": "string", "enum": ["left", "right", "middle"], "default": "left" },
            }), &["x", "y"]),
        },
        {
            "name": "scroll",
            "description": "Scroll at the current pointer position by a signed wheel delta. Requires local consent.",
            "inputSchema": object(json!({
                "delta": { "type": "integer", "description": "Wheel delta; positive scrolls up on most platforms." },
            }), &["delta"]),
        },
        {
            "name": "type_text",
            "description": "Type a line of text at the current focus. Requires local consent.",
            "inputSchema": object(json!({
                "text": { "type": "string" },
            }), &["text"]),
        },
        {
            "name": "press_key",
            "description": "Press or release a named key (for example Enter, Escape, Tab, Backspace, Delete, ArrowUp, Space, F1). Requires local consent.",
            "inputSchema": object(json!({
                "key": { "type": "string" },
                "pressed": { "type": "boolean", "default": true },
            }), &["key"]),
        },
        {
            "name": "release_all_input",
            "description": "Release every mouse button and key this bridge is holding. Requires local consent.",
            "inputSchema": object(json!({}), &[]),
        },
    ])
}

fn tool_error(message: &str) -> Value {
    json!({ "content": [{ "type": "text", "text": message }], "isError": true })
}

fn call_tool(shared: &Shared, name: &str, arguments: &Value) -> Result<Value, Value> {
    let kind =
        plan(name, arguments).map_err(|message| json!({ "code": -32602, "message": message }))?;
    let (reply_tx, reply_rx) = channel();
    let cancelled = Arc::new(AtomicBool::new(false));
    let job = BridgeJob {
        kind,
        reply: reply_tx,
        deadline: Instant::now() + JOB_TIMEOUT,
        cancelled: Arc::clone(&cancelled),
    };
    match shared.sender.try_send(job) {
        Ok(()) => {}
        Err(TrySendError::Full(_)) => {
            return Ok(tool_error("computer-use bridge is busy; try again"));
        }
        Err(TrySendError::Disconnected(_)) => {
            return Ok(tool_error("computer-use bridge is stopped"));
        }
    }
    if let Some(wake) = &shared.wake {
        wake();
    }
    let reply = match reply_rx.recv_timeout(JOB_TIMEOUT) {
        Ok(reply) => reply,
        Err(RecvTimeoutError::Timeout) => {
            cancelled.store(true, Ordering::Release);
            return Ok(tool_error(
                "timed out waiting for the desktop to run the tool",
            ));
        }
        Err(RecvTimeoutError::Disconnected) => {
            cancelled.store(true, Ordering::Release);
            return Ok(tool_error(
                "computer-use bridge stopped before the tool ran",
            ));
        }
    };
    match reply {
        Err(error) => Ok(tool_error(&error)),
        Ok(BridgeReply::Done) => Ok(json!({ "content": [{ "type": "text", "text": "ok" }] })),
        Ok(BridgeReply::Frame(frame)) => match encode_png(&frame) {
            Some(png) => Ok(json!({
                "content": [
                    { "type": "image", "data": base64_encode(&png), "mimeType": "image/png" },
                    { "type": "text", "text": format!("{} × {} via {}", frame.width, frame.height, frame.method.label()) },
                ],
            })),
            None => Ok(tool_error("captured frame is not a well-formed RGBA image")),
        },
    }
}

fn plan(name: &str, arguments: &Value) -> Result<BridgeJobKind, String> {
    let int = |key: &str| {
        arguments[key]
            .as_i64()
            .and_then(|v| i32::try_from(v).ok())
            .ok_or_else(|| format!("{key} must be an integer"))
    };
    match name {
        "screenshot" => Ok(BridgeJobKind::Capture),
        "release_all_input" => Ok(BridgeJobKind::Release),
        "move_pointer" => Ok(BridgeJobKind::Input(vec![InputAction::MovePointer {
            x: int("x")?,
            y: int("y")?,
        }])),
        "click" => {
            let button = match arguments["button"].as_str().unwrap_or("left") {
                "left" => MouseButton::Left,
                "right" => MouseButton::Right,
                "middle" => MouseButton::Middle,
                other => return Err(format!("unknown mouse button: {other}")),
            };
            Ok(BridgeJobKind::Input(vec![
                InputAction::MovePointer {
                    x: int("x")?,
                    y: int("y")?,
                },
                InputAction::Button {
                    button,
                    pressed: true,
                },
                InputAction::Button {
                    button,
                    pressed: false,
                },
            ]))
        }
        "scroll" => {
            let delta = int("delta")?;
            if delta.unsigned_abs() > crate::backend::MAX_WHEEL_DELTA {
                return Err(format!(
                    "delta must be within ±{}",
                    crate::backend::MAX_WHEEL_DELTA
                ));
            }
            Ok(BridgeJobKind::Input(vec![InputAction::Wheel { delta }]))
        }
        "type_text" => {
            let text = arguments["text"]
                .as_str()
                .ok_or_else(|| "text must be a string".to_owned())?;
            if text.len() > crate::backend::MAX_TEXT_BYTES {
                return Err(format!(
                    "text must be at most {} bytes",
                    crate::backend::MAX_TEXT_BYTES
                ));
            }
            Ok(BridgeJobKind::Input(vec![InputAction::Text(
                text.to_owned(),
            )]))
        }
        "press_key" => {
            let raw = arguments["key"]
                .as_str()
                .ok_or_else(|| "key must be a string".to_owned())?;
            let key = parse_key(raw).ok_or_else(|| format!("unknown key: {raw}"))?;
            let pressed = arguments["pressed"].as_bool().unwrap_or(true);
            Ok(BridgeJobKind::Input(vec![InputAction::Key {
                key,
                pressed,
            }]))
        }
        other => Err(format!("unknown tool: {other}")),
    }
}

fn parse_key(raw: &str) -> Option<KeyCode> {
    Some(match raw {
        "Enter" => KeyCode::Enter,
        "Escape" => KeyCode::Escape,
        "Tab" => KeyCode::Tab,
        "Backspace" => KeyCode::Backspace,
        "Delete" => KeyCode::Delete,
        "ArrowUp" => KeyCode::ArrowUp,
        "ArrowDown" => KeyCode::ArrowDown,
        "ArrowLeft" => KeyCode::ArrowLeft,
        "ArrowRight" => KeyCode::ArrowRight,
        "Home" => KeyCode::Home,
        "End" => KeyCode::End,
        "PageUp" => KeyCode::PageUp,
        "PageDown" => KeyCode::PageDown,
        "Space" => KeyCode::Space,
        "Shift" => KeyCode::Shift,
        "Control" => KeyCode::Control,
        "Alt" => KeyCode::Alt,
        "F1" => KeyCode::F1,
        "F2" => KeyCode::F2,
        "F3" => KeyCode::F3,
        "F4" => KeyCode::F4,
        "F5" => KeyCode::F5,
        "F6" => KeyCode::F6,
        "F7" => KeyCode::F7,
        "F8" => KeyCode::F8,
        "F9" => KeyCode::F9,
        "F10" => KeyCode::F10,
        "F11" => KeyCode::F11,
        "F12" => KeyCode::F12,
        _ => return None,
    })
}

/// Uncompressed (stored-block) RGBA -> PNG, the same no-dependency encoding the icon tooling
/// uses. Screen frames are large but this stays well inside the tool-result budget.
fn encode_png(frame: &CapturedFrame) -> Option<Vec<u8>> {
    let (width, height) = (frame.width as usize, frame.height as usize);
    if frame.width == 0
        || frame.height == 0
        || frame.rgba.len() != width.checked_mul(height)?.checked_mul(4)?
    {
        return None;
    }
    let stride = width * 4;
    let mut raw = Vec::with_capacity((stride + 1) * height);
    for row in frame.rgba.chunks_exact(stride) {
        raw.push(0);
        raw.extend_from_slice(row);
    }
    let mut zlib = Vec::with_capacity(raw.len() + 32);
    zlib.extend_from_slice(&[0x78, 0x01]);
    let mut offset = 0;
    while offset < raw.len() {
        let take = (raw.len() - offset).min(65_535);
        zlib.push(u8::from(offset + take == raw.len()));
        let len = u16::try_from(take).unwrap_or(u16::MAX);
        zlib.extend_from_slice(&len.to_le_bytes());
        zlib.extend_from_slice(&(!len).to_le_bytes());
        zlib.extend_from_slice(&raw[offset..offset + take]);
        offset += take;
    }
    zlib.extend_from_slice(&adler32(&raw).to_be_bytes());
    let mut png = Vec::with_capacity(zlib.len() + 64);
    png.extend_from_slice(b"\x89PNG\r\n\x1a\n");
    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&frame.width.to_be_bytes());
    ihdr[4..8].copy_from_slice(&frame.height.to_be_bytes());
    ihdr[8] = 8;
    ihdr[9] = 6;
    write_chunk(&mut png, *b"IHDR", &ihdr);
    write_chunk(&mut png, *b"IDAT", &zlib);
    write_chunk(&mut png, *b"IEND", &[]);
    Some(png)
}

fn write_chunk(out: &mut Vec<u8>, tag: [u8; 4], data: &[u8]) {
    out.extend_from_slice(&u32::try_from(data.len()).unwrap_or(u32::MAX).to_be_bytes());
    out.extend_from_slice(&tag);
    out.extend_from_slice(data);
    let mut crc = 0xffff_ffffu32;
    for &byte in tag.iter().chain(data) {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            crc = if crc & 1 != 0 {
                (crc >> 1) ^ 0xedb8_8320
            } else {
                crc >> 1
            };
        }
    }
    out.extend_from_slice(&(!crc).to_be_bytes());
}

fn adler32(data: &[u8]) -> u32 {
    let (mut a, mut b) = (1u32, 0u32);
    for &byte in data {
        a = (a + u32::from(byte)) % 65_521;
        b = (b + a) % 65_521;
    }
    (b << 16) | a
}

fn base64_encode(data: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = u32::from_be_bytes([0, b[0], b[1], b[2]]);
        out.push(ALPHABET[(n >> 18) as usize & 63] as char);
        out.push(ALPHABET[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            ALPHABET[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            ALPHABET[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}
