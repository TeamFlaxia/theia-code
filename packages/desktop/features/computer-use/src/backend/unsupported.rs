//! Non-Windows/non-Linux stub for the computer-use backend.
//!
//! Capture returns an explicit error so starting a preview on unsupported platforms reports why
//! it cannot run instead of silently doing nothing. Input refuses to pretend it can drive the OS.

use super::{CapturedFrame, InputAction};

const UNSUPPORTED: &str =
    "computer use screen capture and input are only supported on Windows and Linux";

#[derive(Default)]
pub struct Backend;

impl Backend {
    pub fn capture(&mut self) -> Result<Option<CapturedFrame>, String> {
        Err(UNSUPPORTED.to_owned())
    }

    pub fn start_capture(&mut self) {}

    pub fn stop_capture(&mut self) {}

    pub fn release_input(&mut self) {}

    pub fn send(&mut self, _action: &InputAction) -> Result<(), String> {
        Err(UNSUPPORTED.to_owned())
    }
}
