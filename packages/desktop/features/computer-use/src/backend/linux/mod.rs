//! Linux capture and input backend for computer use.
//!
//! Prefers the Wayland xdg-desktop-portal ScreenCast + RemoteDesktop session when the desktop
//! session is Wayland, and otherwise uses X11 MIT-SHM / `XGetImage` capture with XTest input.

#![allow(unsafe_code)]

use std::env;
use std::ffi::OsStr;
use std::path::Path;

use super::{CapturedFrame, InputAction, KeyCode, MouseButton, SessionFamily, SessionReport};

mod keys;
mod pipewire;
mod pod;
mod wayland;
mod x11;

use wayland::WaylandSession;
use x11::X11Session;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DetectedSession {
    Wayland,
    X11,
    None,
}

fn is_wayland_session() -> bool {
    match env::var_os("XDG_SESSION_TYPE").as_deref() {
        Some(value) if value == OsStr::new("wayland") => true,
        Some(value) if value == OsStr::new("x11") => false,
        _ => env::var_os("WAYLAND_DISPLAY").is_some(),
    }
}

fn detect_session() -> DetectedSession {
    if is_wayland_session() {
        DetectedSession::Wayland
    } else if env::var_os("DISPLAY").is_some() {
        DetectedSession::X11
    } else {
        DetectedSession::None
    }
}

fn session_bus_path_likely_available() -> bool {
    if env::var_os("DBUS_SESSION_BUS_ADDRESS").is_some() {
        return true;
    }
    if let Some(runtime) = env::var_os("XDG_RUNTIME_DIR") {
        return Path::new(&runtime).join("bus").exists();
    }
    true
}

pub fn session_report() -> SessionReport {
    match detect_session() {
        DetectedSession::Wayland => {
            let detail = if env::var_os("WAYLAND_DISPLAY").is_none() {
                Some(
                    "WAYLAND_DISPLAY is not set; xdg-desktop-portal ScreenCast may still be \
                     reachable over the D-Bus session bus."
                        .to_owned(),
                )
            } else if !session_bus_path_likely_available() {
                Some(
                    "D-Bus session bus is unavailable; xdg-desktop-portal ScreenCast and \
                     RemoteDesktop cannot be reached."
                        .to_owned(),
                )
            } else {
                None
            };
            SessionReport {
                family: SessionFamily::WaylandPortal,
                label: "Linux Wayland (xdg-desktop-portal ScreenCast + RemoteDesktop)".to_owned(),
                detail,
            }
        }
        DetectedSession::X11 => SessionReport {
            family: SessionFamily::X11,
            label: "Linux X11 (MIT-SHM / XGetImage + XTest)".to_owned(),
            detail: None,
        },
        DetectedSession::None => SessionReport {
            family: SessionFamily::Unsupported,
            label: "Unsupported Linux session".to_owned(),
            detail: Some(
                "Neither WAYLAND_DISPLAY (xdg-desktop-portal) nor DISPLAY (X11) is set.".to_owned(),
            ),
        },
    }
}

enum ActiveSession {
    X11(X11Session),
    Wayland(WaylandSession),
}

impl ActiveSession {
    fn capture(&mut self) -> Result<Option<CapturedFrame>, String> {
        match self {
            Self::X11(session) => session.capture(),
            Self::Wayland(session) => session.capture(),
        }
    }

    fn start_capture(&mut self) {
        if let Self::X11(session) = self {
            session.start_capture();
        }
    }

    fn stop_capture(&mut self) {
        match self {
            Self::X11(session) => session.stop_capture(),
            Self::Wayland(session) => session.stop(),
        }
    }

    fn send(&mut self, action: &InputAction) -> Result<(), String> {
        match self {
            Self::X11(session) => session.send(action),
            Self::Wayland(session) => session.send(action),
        }
    }
}

fn open_session() -> Result<ActiveSession, String> {
    match detect_session() {
        DetectedSession::Wayland => WaylandSession::start().map(ActiveSession::Wayland),
        DetectedSession::X11 => X11Session::open().map(ActiveSession::X11),
        DetectedSession::None => Err(
            "computer use requires an X11 or Wayland desktop session; neither DISPLAY nor \
             WAYLAND_DISPLAY is set"
                .to_owned(),
        ),
    }
}

#[derive(Default)]
pub struct Backend {
    inner: Option<ActiveSession>,
    pressed_buttons: Vec<MouseButton>,
    pressed_keys: Vec<KeyCode>,
}

impl Backend {
    pub fn capture(&mut self) -> Result<Option<CapturedFrame>, String> {
        if self.inner.is_none() {
            self.inner = Some(open_session()?);
        }
        match self.inner.as_mut() {
            Some(session) => session.capture(),
            None => Ok(None),
        }
    }

    pub fn start_capture(&mut self) {
        if let Some(session) = &mut self.inner {
            session.start_capture();
        }
    }

    pub fn stop_capture(&mut self) {
        self.release_input();
        if let Some(mut session) = self.inner.take() {
            session.stop_capture();
        }
    }

    pub fn release_input(&mut self) {
        let buttons = std::mem::take(&mut self.pressed_buttons);
        let keys = std::mem::take(&mut self.pressed_keys);
        let Some(session) = &mut self.inner else {
            return;
        };
        for button in buttons {
            drop(session.send(&InputAction::Button {
                button,
                pressed: false,
            }));
        }
        for key in keys {
            drop(session.send(&InputAction::Key {
                key,
                pressed: false,
            }));
        }
    }

    pub fn send(&mut self, action: &InputAction) -> Result<(), String> {
        if self.inner.is_none() {
            self.inner = Some(open_session()?);
        }
        let result = match self.inner.as_mut() {
            Some(session) => session.send(action),
            None => Err("no Linux capture session is active".to_owned()),
        };
        if result.is_ok() {
            self.track_pressed(action);
        }
        result
    }

    fn track_pressed(&mut self, action: &InputAction) {
        match action {
            InputAction::Button {
                button,
                pressed: true,
            } => {
                if !self.pressed_buttons.contains(button) {
                    self.pressed_buttons.push(*button);
                }
            }
            InputAction::Button {
                button,
                pressed: false,
            } => {
                self.pressed_buttons.retain(|held| held != button);
            }
            InputAction::Key { key, pressed: true } => {
                if !self.pressed_keys.contains(key) {
                    self.pressed_keys.push(*key);
                }
            }
            InputAction::Key {
                key,
                pressed: false,
            } => {
                self.pressed_keys.retain(|held| held != key);
            }
            _ => {}
        }
    }
}

impl Drop for Backend {
    fn drop(&mut self) {
        self.stop_capture();
    }
}
