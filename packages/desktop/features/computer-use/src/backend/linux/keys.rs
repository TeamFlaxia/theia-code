//! Shared keysym and wheel mapping for the Linux capture backends.

use std::ffi::{c_uint, c_ulong};

use super::{KeyCode, MouseButton};
use crate::backend::MAX_WHEEL_STEPS;

pub(super) const XK_SHIFT_L: c_ulong = 0xffe1;

pub(super) fn wheel_steps(delta: i32) -> (c_uint, usize) {
    if delta == 0 {
        return (4, 0);
    }
    let notches = (delta.unsigned_abs().div_ceil(120))
        .max(1)
        .min(MAX_WHEEL_STEPS as u32) as usize;
    let button = if delta > 0 { 4 } else { 5 };
    (button, notches)
}

/// Linux Evdev button code for RemoteDesktop portal pointer button events.
pub(super) fn evdev_button(button: MouseButton) -> i32 {
    match button {
        MouseButton::Left => 0x110,
        MouseButton::Right => 0x111,
        MouseButton::Middle => 0x112,
    }
}

pub(super) fn key_to_keysym(key: KeyCode) -> c_ulong {
    match key {
        KeyCode::Enter => 0xff0d,
        KeyCode::Escape => 0xff1b,
        KeyCode::Tab => 0xff09,
        KeyCode::Backspace => 0xff08,
        KeyCode::Delete => 0xffff,
        KeyCode::ArrowUp => 0xff52,
        KeyCode::ArrowDown => 0xff54,
        KeyCode::ArrowLeft => 0xff51,
        KeyCode::ArrowRight => 0xff53,
        KeyCode::Home => 0xff50,
        KeyCode::End => 0xff57,
        KeyCode::PageUp => 0xff55,
        KeyCode::PageDown => 0xff56,
        KeyCode::Space => 0x0020,
        KeyCode::Shift => 0xffe1,
        KeyCode::Control => 0xffe3,
        KeyCode::Alt => 0xffe9,
        KeyCode::F1 => 0xffbe,
        KeyCode::F2 => 0xffbf,
        KeyCode::F3 => 0xffc0,
        KeyCode::F4 => 0xffc1,
        KeyCode::F5 => 0xffc2,
        KeyCode::F6 => 0xffc3,
        KeyCode::F7 => 0xffc4,
        KeyCode::F8 => 0xffc5,
        KeyCode::F9 => 0xffc6,
        KeyCode::F10 => 0xffc7,
        KeyCode::F11 => 0xffc8,
        KeyCode::F12 => 0xffc9,
    }
}

pub(super) fn text_keysym(ch: char) -> Result<c_ulong, String> {
    match ch {
        '\n' => Ok(0xff0d),
        '\t' => Ok(0xff09),
        ch => {
            let code = ch as u32;
            if code <= 0xff {
                Ok(code as c_ulong)
            } else {
                Ok(0x0100_0000 | code as c_ulong)
            }
        }
    }
}
