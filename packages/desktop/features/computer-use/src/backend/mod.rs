//! Platform capture and input backend for computer use.
//!
//! The crate compiles a Windows DXGI Desktop Duplication (with GDI fallback) + `SendInput`
//! backend, a Linux backend that selects X11 (MIT-SHM / `XGetImage` + XTest) or the Wayland
//! xdg-desktop-portal ScreenCast + RemoteDesktop session backed by PipeWire, and an explicit
//! unsupported stub elsewhere so the feature's state machine and UI remain testable without
//! pretending capture works.

#[cfg(target_os = "linux")]
mod linux;
#[cfg(not(any(target_os = "windows", target_os = "linux")))]
mod unsupported;
#[cfg(target_os = "windows")]
mod windows;

#[cfg(target_os = "linux")]
use linux as imp;
#[cfg(not(any(target_os = "windows", target_os = "linux")))]
use unsupported as imp;
#[cfg(target_os = "windows")]
use windows as imp;

/// Whether screen capture and input have a native implementation on this target.
pub const fn supported() -> bool {
    cfg!(any(target_os = "windows", target_os = "linux"))
}

/// Detected desktop session family for status reporting in the settings UI.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionFamily {
    Windows,
    X11,
    WaylandPortal,
    Unsupported,
}

/// Human-readable session detection result, including an explicit unsupported/failure detail.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionReport {
    pub family: SessionFamily,
    pub label: String,
    pub detail: Option<String>,
}

/// Detects the current desktop session for the settings UI without prompting the portal.
pub fn session_report() -> SessionReport {
    #[cfg(target_os = "windows")]
    {
        SessionReport {
            family: SessionFamily::Windows,
            label: "Windows desktop (DXGI Desktop Duplication / GDI + SendInput)".to_owned(),
            detail: None,
        }
    }
    #[cfg(target_os = "linux")]
    {
        linux::session_report()
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        SessionReport {
            family: SessionFamily::Unsupported,
            label: "Unsupported platform".to_owned(),
            detail: Some(
                "Computer use capture and input are only implemented on Windows and Linux \
                 (X11 or Wayland xdg-desktop-portal)."
                    .to_owned(),
            ),
        }
    }
}

/// Which capture path produced a frame.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CaptureMethod {
    DesktopDuplication,
    Gdi,
    X11Shm,
    X11GetImage,
    PortalScreenCast,
}

impl CaptureMethod {
    pub const fn label(self) -> &'static str {
        match self {
            Self::DesktopDuplication => "DXGI Desktop Duplication",
            Self::Gdi => "GDI fallback",
            Self::X11Shm => "X11 MIT-SHM",
            Self::X11GetImage => "X11 XGetImage",
            Self::PortalScreenCast => "Wayland portal ScreenCast",
        }
    }
}

/// One captured desktop frame in straight-alpha RGBA8 bytes, top row first.
#[derive(Clone, Debug)]
pub struct CapturedFrame {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
    pub method: CaptureMethod,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MouseButton {
    Left,
    Right,
    Middle,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum KeyCode {
    Enter,
    Escape,
    Tab,
    Backspace,
    Delete,
    ArrowUp,
    ArrowDown,
    ArrowLeft,
    ArrowRight,
    Home,
    End,
    PageUp,
    PageDown,
    Space,
    Shift,
    Control,
    Alt,
    F1,
    F2,
    F3,
    F4,
    F5,
    F6,
    F7,
    F8,
    F9,
    F10,
    F11,
    F12,
}

/// Upper bound on wheel notches from a single bridge scroll call (and on X11/Wayland wheel
/// synthesis), so an oversized delta cannot stall the UI thread in an input loop.
pub(crate) const MAX_WHEEL_STEPS: usize = 20;
/// Upper bound on the signed wheel delta accepted by the bridge.
pub(crate) const MAX_WHEEL_DELTA: u32 = 120 * MAX_WHEEL_STEPS as u32;
/// Upper bound on typed text bytes accepted by the bridge.
pub(crate) const MAX_TEXT_BYTES: usize = 4096;

/// A synthetic user input action sent through the platform input backend.
#[derive(Clone, Debug, PartialEq)]
pub enum InputAction {
    MovePointer { x: i32, y: i32 },
    Button { button: MouseButton, pressed: bool },
    Wheel { delta: i32 },
    Key { key: KeyCode, pressed: bool },
    Text(String),
}

/// Capture and input state owned by the feature's per-window state.
#[derive(Default)]
pub struct Backend {
    inner: imp::Backend,
}

impl Backend {
    pub fn capture(&mut self) -> Result<Option<CapturedFrame>, String> {
        self.inner.capture()
    }

    pub fn start_capture(&mut self) {
        self.inner.start_capture();
    }

    pub fn stop_capture(&mut self) {
        self.inner.stop_capture();
    }

    pub fn release_input(&mut self) {
        self.inner.release_input();
    }

    pub fn send(&mut self, action: &InputAction) -> Result<(), String> {
        self.inner.send(action)
    }
}
