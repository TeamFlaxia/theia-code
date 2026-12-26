//! Windows capture and input backend for computer use.
//!
//! Screen capture prefers DXGI Desktop Duplication on a hardware adapter and falls back to a GDI
//! `BitBlt` capture of the primary display when duplication cannot be created or loses the desktop.
//! Input uses `SendInput` with absolute mouse coordinates over the primary display and virtual-key
//! or Unicode keyboard events.

#![allow(unsafe_code)]

use std::mem::size_of;

use windows::Win32::Foundation::HMODULE;
use windows::Win32::Graphics::Direct3D::{
    D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1,
};
use windows::Win32::Graphics::Direct3D11::{
    D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAP_READ,
    D3D11_MAPPED_SUBRESOURCE, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D,
};
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_MODE_ROTATION_IDENTITY, DXGI_SAMPLE_DESC,
};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE, DXGI_ERROR_WAIT_TIMEOUT,
    DXGI_OUTDUPL_FRAME_INFO, IDXGIAdapter, IDXGIFactory1, IDXGIOutput1, IDXGIOutputDuplication,
    IDXGIResource,
};
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BitBlt, CAPTUREBLT, CreateCompatibleBitmap,
    CreateCompatibleDC, DIB_RGB_COLORS, DeleteDC, DeleteObject, GetDC, GetDIBits, ROP_CODE,
    ReleaseDC, SRCCOPY, SelectObject,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBD_EVENT_FLAGS, KEYBDINPUT,
    KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOUSE_EVENT_FLAGS,
    MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN,
    MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
    MOUSEEVENTF_WHEEL, MOUSEINPUT, SendInput, VIRTUAL_KEY, VK_BACK, VK_CONTROL, VK_DELETE, VK_DOWN,
    VK_END, VK_ESCAPE, VK_F1, VK_F2, VK_F3, VK_F4, VK_F5, VK_F6, VK_F7, VK_F8, VK_F9, VK_F10,
    VK_F11, VK_F12, VK_HOME, VK_LEFT, VK_MENU, VK_NEXT, VK_PRIOR, VK_RETURN, VK_RIGHT, VK_SHIFT,
    VK_SPACE, VK_TAB, VK_UP,
};
use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};
use windows::core::Interface;

use super::{CaptureMethod, CapturedFrame, InputAction, KeyCode, MouseButton};

const ROP: ROP_CODE = ROP_CODE(SRCCOPY.0 | CAPTUREBLT.0);
const ABSOLUTE_RANGE: i64 = 65_535;

pub struct Capture {
    mode: Option<Mode>,
}

enum Mode {
    Duplicated(Duplication),
    Gdi,
}

impl Default for Capture {
    fn default() -> Self {
        Self { mode: None }
    }
}

impl Capture {
    pub fn reset(&mut self) {
        self.mode = None;
    }

    pub fn release(&mut self) {
        self.mode = None;
    }

    pub fn capture(&mut self) -> Result<Option<CapturedFrame>, String> {
        if self.mode.is_none() {
            self.mode = Some(match Duplication::new() {
                Ok(session) => Mode::Duplicated(session),
                Err(_) => Mode::Gdi,
            });
        }
        let mut fallback_error = None;
        let result = match self.mode.as_mut() {
            Some(Mode::Duplicated(session)) => match session.capture() {
                Ok(frame) => Ok(frame),
                Err(error) => {
                    fallback_error = Some(error);
                    Ok(None)
                }
            },
            Some(Mode::Gdi) => capture_gdi().map(Some),
            None => Ok(None),
        };
        if let Some(error) = fallback_error {
            self.mode = Some(Mode::Gdi);
            return capture_gdi()
                .map(Some)
                .map_err(|gdi| format!("{error}; GDI fallback failed: {gdi}"));
        }
        result
    }
}

struct FrameGuard<'a> {
    duplication: &'a IDXGIOutputDuplication,
    active: bool,
}

impl Drop for FrameGuard<'_> {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        // SAFETY: the guard is only constructed immediately after a successful
        // `AcquireNextFrame`, and releases that outstanding frame exactly once.
        let _ = unsafe { self.duplication.ReleaseFrame() };
    }
}

struct Duplication {
    _adapter: IDXGIAdapter,
    _output: IDXGIOutput1,
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    duplication: IDXGIOutputDuplication,
    staging: Option<ID3D11Texture2D>,
    staging_width: u32,
    staging_height: u32,
}

impl Duplication {
    fn new() -> Result<Self, String> {
        // SAFETY: DXGI factory creation, adapter/output enumeration, D3D11 device creation, and
        // desktop duplication are standard Win32 COM calls; every returned interface is owned and
        // kept alive for the lifetime of `Duplication`, and every pointer argument points to
        // stack-owned out-parameters with the signatures the API expects.
        unsafe {
            let factory: IDXGIFactory1 =
                CreateDXGIFactory1().map_err(|e| format!("DXGI factory: {e}"))?;
            let mut chosen = None;
            for index in 0..8 {
                let Ok(candidate) = factory.EnumAdapters1(index) else {
                    break;
                };
                let desc = candidate
                    .GetDesc1()
                    .map_err(|e| format!("DXGI adapter description: {e}"))?;
                if desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0 {
                    continue;
                }
                let adapter: IDXGIAdapter = candidate
                    .cast()
                    .map_err(|e| format!("DXGI adapter cast: {e}"))?;
                if adapter.EnumOutputs(0).is_ok() {
                    chosen = Some(adapter);
                    break;
                }
            }
            let adapter =
                chosen.ok_or_else(|| "no DXGI adapter with a display output".to_owned())?;
            let output = adapter
                .EnumOutputs(0)
                .map_err(|e| format!("DXGI output: {e}"))?;
            let output: IDXGIOutput1 = output.cast().map_err(|e| format!("DXGI output1: {e}"))?;
            let mut device = None;
            let mut context = None;
            D3D11CreateDevice(
                Some(&adapter),
                D3D_DRIVER_TYPE_UNKNOWN,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                Some(&[D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0]),
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )
            .map_err(|e| format!("D3D11 device: {e}"))?;
            let device = device.ok_or_else(|| "D3D11 returned no device".to_owned())?;
            let context =
                context.ok_or_else(|| "D3D11 returned no immediate context".to_owned())?;
            let duplication = output
                .DuplicateOutput(&device)
                .map_err(|e| format!("desktop duplication: {e}"))?;
            let desc = duplication.GetDesc();
            if desc.Rotation != DXGI_MODE_ROTATION_IDENTITY {
                return Err("rotated desktop output requires GDI capture".to_owned());
            }
            let mut session = Self {
                _adapter: adapter,
                _output: output,
                device,
                context,
                duplication,
                staging: None,
                staging_width: 0,
                staging_height: 0,
            };
            session.ensure_staging(desc.ModeDesc.Width.max(1), desc.ModeDesc.Height.max(1))?;
            Ok(session)
        }
    }

    fn ensure_staging(&mut self, width: u32, height: u32) -> Result<(), String> {
        if self.staging.is_some() && self.staging_width == width && self.staging_height == height {
            return Ok(());
        }
        let desc = D3D11_TEXTURE2D_DESC {
            Width: width,
            Height: height,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_STAGING,
            BindFlags: 0,
            CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
            MiscFlags: 0,
        };
        let mut texture = None;
        // SAFETY: `desc` is a valid 2D BGRA8 staging texture description, `device` is live, and
        // `texture` is an owned out-parameter; the resulting texture is kept in `self.staging`.
        unsafe { self.device.CreateTexture2D(&desc, None, Some(&mut texture)) }
            .map_err(|e| format!("create copy texture: {e}"))?;
        self.staging = Some(texture.ok_or_else(|| "D3D11 returned no copy texture".to_owned())?);
        self.staging_width = width;
        self.staging_height = height;
        Ok(())
    }

    fn capture(&mut self) -> Result<Option<CapturedFrame>, String> {
        // SAFETY: `duplication`, `device`, `context`, and `staging` are live COM objects owned by
        // `self`. `AcquireNextFrame` writes into stack out-parameters; when it succeeds a
        // `FrameGuard` guarantees matching `ReleaseFrame`. The staging copy is only read between
        // `Map` and `Unmap`, and the source slice is bounded by the mapped row pitch and texture
        // height reported by D3D11.
        unsafe {
            let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
            let mut resource: Option<IDXGIResource> = None;
            match self
                .duplication
                .AcquireNextFrame(0, &mut info, &mut resource)
            {
                Ok(()) => {}
                Err(error) if error.code() == DXGI_ERROR_WAIT_TIMEOUT => return Ok(None),
                Err(error) => return Err(format!("DXGI desktop duplication acquire: {error}")),
            }
            let duplication = self.duplication.clone();
            let guard = FrameGuard {
                duplication: &duplication,
                active: true,
            };
            let Some(resource) = resource else {
                return Ok(None);
            };
            let texture: ID3D11Texture2D = resource
                .cast()
                .map_err(|e| format!("desktop resource cast: {e}"))?;
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            texture.GetDesc(&mut desc);
            if desc.Width == 0 || desc.Height == 0 {
                return Ok(None);
            }
            if desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM {
                return Err(format!(
                    "unsupported desktop texture format {:?}",
                    desc.Format
                ));
            }
            let (width, height) = (desc.Width, desc.Height);
            self.ensure_staging(width, height)?;
            let staging = self
                .staging
                .as_ref()
                .ok_or_else(|| "staging texture missing".to_owned())?;
            self.context.CopyResource(staging, &texture);
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            self.context
                .Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                .map_err(|e| format!("map staging texture: {e}"))?;
            let row_bytes = width as usize * 4;
            let row_pitch = mapped.RowPitch as usize;
            if mapped.pData.is_null() || row_pitch < row_bytes {
                self.context.Unmap(staging, 0);
                return Err("D3D11 returned an invalid mapped staging view".to_owned());
            }
            let source = std::slice::from_raw_parts(
                mapped.pData.cast::<u8>(),
                row_pitch.saturating_mul(height as usize),
            );
            let mut rgba = vec![0u8; row_bytes.saturating_mul(height as usize)];
            for row in 0..height as usize {
                let src_row = &source[row * row_pitch..row * row_pitch + row_bytes];
                let dst_row = &mut rgba[row * row_bytes..(row + 1) * row_bytes];
                for (src, dst) in src_row.chunks_exact(4).zip(dst_row.chunks_exact_mut(4)) {
                    dst[0] = src[2];
                    dst[1] = src[1];
                    dst[2] = src[0];
                    dst[3] = 255;
                }
            }
            self.context.Unmap(staging, 0);
            drop(guard);
            Ok(Some(CapturedFrame {
                width,
                height,
                rgba,
                method: CaptureMethod::DesktopDuplication,
            }))
        }
    }
}

fn capture_gdi() -> Result<CapturedFrame, String> {
    // SAFETY: GDI objects obtained here are validated and released on every path. The DIB section
    // is allocated with the exact `width * height * 4` byte length requested by `GetDIBits`, which
    // writes at most that many lines into the vector.
    unsafe {
        let width = GetSystemMetrics(SM_CXSCREEN);
        let height = GetSystemMetrics(SM_CYSCREEN);
        if width <= 0 || height <= 0 {
            return Err("no primary display available".to_owned());
        }
        let screen = GetDC(None);
        if screen.is_invalid() {
            return Err("GetDC returned an invalid screen DC".to_owned());
        }
        let memory = CreateCompatibleDC(Some(screen));
        if memory.is_invalid() {
            ReleaseDC(None, screen);
            return Err("CreateCompatibleDC failed".to_owned());
        }
        let bitmap = CreateCompatibleBitmap(screen, width, height);
        if bitmap.is_invalid() {
            let _ = DeleteDC(memory);
            ReleaseDC(None, screen);
            return Err("CreateCompatibleBitmap failed".to_owned());
        }
        let previous = SelectObject(memory, bitmap.into());
        if previous.is_invalid() {
            let _ = DeleteObject(bitmap.into());
            let _ = DeleteDC(memory);
            ReleaseDC(None, screen);
            return Err("SelectObject failed for the capture bitmap".to_owned());
        }
        let blit = BitBlt(memory, 0, 0, width, height, Some(screen), 0, 0, ROP);
        if blit.is_err() {
            SelectObject(memory, previous);
            let _ = DeleteObject(bitmap.into());
            let _ = DeleteDC(memory);
            ReleaseDC(None, screen);
            return Err(format!(
                "BitBlt failed: {}",
                blit.err().map(|e| e.to_string()).unwrap_or_default()
            ));
        }
        let mut info = BITMAPINFO::default();
        info.bmiHeader = BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            biHeight: -height,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        };
        let mut frame = vec![0u8; width as usize * height as usize * 4];
        // GetDIBits requires the bitmap not be selected into a device context.
        let _ = SelectObject(memory, previous);
        let lines = GetDIBits(
            memory,
            bitmap,
            0,
            height as u32,
            Some(frame.as_mut_ptr().cast()),
            &mut info,
            DIB_RGB_COLORS,
        );
        let _ = DeleteObject(bitmap.into());
        let _ = DeleteDC(memory);
        ReleaseDC(None, screen);
        if lines != height {
            return Err(format!("GetDIBits returned {lines} of {height} lines"));
        }
        for pixel in frame.chunks_exact_mut(4) {
            pixel.swap(0, 2);
            pixel[3] = 255;
        }
        Ok(CapturedFrame {
            width: width as u32,
            height: height as u32,
            rgba: frame,
            method: CaptureMethod::Gdi,
        })
    }
}

/// Capture and input state owned by the feature's per-window state.
#[derive(Default)]
pub struct Backend {
    capture: Capture,
    input: InputController,
}

impl Backend {
    pub fn capture(&mut self) -> Result<Option<CapturedFrame>, String> {
        self.capture.capture()
    }

    pub fn start_capture(&mut self) {
        self.capture.reset();
    }

    pub fn stop_capture(&mut self) {
        self.capture.release();
        self.input.release_all();
    }

    pub fn release_input(&mut self) {
        self.input.release_all();
    }

    pub fn send(&mut self, action: &InputAction) -> Result<(), String> {
        self.input.send(action)
    }
}

pub struct InputController {
    pressed_buttons: Vec<MouseButton>,
    pressed_keys: Vec<KeyCode>,
}

impl Default for InputController {
    fn default() -> Self {
        Self {
            pressed_buttons: Vec::new(),
            pressed_keys: Vec::new(),
        }
    }
}

impl InputController {
    pub fn send(&mut self, action: &InputAction) -> Result<(), String> {
        match action {
            InputAction::MovePointer { x, y } => {
                send_mouse(*x, *y, MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_MOVE, 0)
            }
            InputAction::Button { button, pressed } => {
                let flag = button_flag(*button, *pressed);
                let result = send_mouse(0, 0, flag, 0);
                if result.is_ok() {
                    if *pressed {
                        if !self.pressed_buttons.contains(button) {
                            self.pressed_buttons.push(*button);
                        }
                    } else {
                        self.pressed_buttons.retain(|held| held != button);
                    }
                }
                result
            }
            InputAction::Wheel { delta } => send_mouse(0, 0, MOUSEEVENTF_WHEEL, *delta as u32),
            InputAction::Key { key, pressed } => {
                let result = send_key(*key, *pressed);
                if result.is_ok() {
                    if *pressed {
                        if !self.pressed_keys.contains(key) {
                            self.pressed_keys.push(*key);
                        }
                    } else {
                        self.pressed_keys.retain(|held| held != key);
                    }
                }
                result
            }
            InputAction::Text(text) => {
                for unit in text.encode_utf16() {
                    send_unicode(unit, false)?;
                    send_unicode(unit, true)?;
                }
                Ok(())
            }
        }
    }

    pub fn release_all(&mut self) {
        let buttons = std::mem::take(&mut self.pressed_buttons);
        for button in buttons {
            let _ = send_mouse(0, 0, button_flag(button, false), 0);
        }
        let keys = std::mem::take(&mut self.pressed_keys);
        for key in keys {
            let _ = send_key(key, false);
        }
    }
}

fn button_flag(button: MouseButton, pressed: bool) -> MOUSE_EVENT_FLAGS {
    match (button, pressed) {
        (MouseButton::Left, true) => MOUSEEVENTF_LEFTDOWN,
        (MouseButton::Left, false) => MOUSEEVENTF_LEFTUP,
        (MouseButton::Right, true) => MOUSEEVENTF_RIGHTDOWN,
        (MouseButton::Right, false) => MOUSEEVENTF_RIGHTUP,
        (MouseButton::Middle, true) => MOUSEEVENTF_MIDDLEDOWN,
        (MouseButton::Middle, false) => MOUSEEVENTF_MIDDLEUP,
    }
}

fn absolute_axis(pixel: i32, extent: i32) -> i32 {
    if extent <= 1 {
        return 0;
    }
    (i64::from(pixel.clamp(0, extent - 1)) * ABSOLUTE_RANGE / i64::from(extent - 1)) as i32
}

fn send_mouse(x: i32, y: i32, flags: MOUSE_EVENT_FLAGS, data: u32) -> Result<(), String> {
    // SAFETY: `GetSystemMetrics` is a read-only metric query; the result feeds normalized
    // absolute coordinates, and `SendInput` copies one initialized `INPUT` from its slice.
    unsafe {
        let width = GetSystemMetrics(SM_CXSCREEN);
        let height = GetSystemMetrics(SM_CYSCREEN);
        let input = INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: absolute_axis(x, width),
                    dy: absolute_axis(y, height),
                    mouseData: data,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        let sent = SendInput(&[input], size_of::<INPUT>() as i32);
        if sent == 1 {
            Ok(())
        } else {
            Err("SendInput rejected the mouse event".to_owned())
        }
    }
}

fn key_info(key: KeyCode) -> (VIRTUAL_KEY, bool) {
    let extended = |key| (key, true);
    match key {
        KeyCode::Enter => (VK_RETURN, false),
        KeyCode::Escape => (VK_ESCAPE, false),
        KeyCode::Tab => (VK_TAB, false),
        KeyCode::Backspace => (VK_BACK, false),
        KeyCode::Delete => extended(VK_DELETE),
        KeyCode::ArrowUp => extended(VK_UP),
        KeyCode::ArrowDown => extended(VK_DOWN),
        KeyCode::ArrowLeft => extended(VK_LEFT),
        KeyCode::ArrowRight => extended(VK_RIGHT),
        KeyCode::Home => extended(VK_HOME),
        KeyCode::End => extended(VK_END),
        KeyCode::PageUp => extended(VK_PRIOR),
        KeyCode::PageDown => extended(VK_NEXT),
        KeyCode::Space => (VK_SPACE, false),
        KeyCode::Shift => (VK_SHIFT, false),
        KeyCode::Control => (VK_CONTROL, false),
        KeyCode::Alt => (VK_MENU, false),
        KeyCode::F1 => (VK_F1, false),
        KeyCode::F2 => (VK_F2, false),
        KeyCode::F3 => (VK_F3, false),
        KeyCode::F4 => (VK_F4, false),
        KeyCode::F5 => (VK_F5, false),
        KeyCode::F6 => (VK_F6, false),
        KeyCode::F7 => (VK_F7, false),
        KeyCode::F8 => (VK_F8, false),
        KeyCode::F9 => (VK_F9, false),
        KeyCode::F10 => (VK_F10, false),
        KeyCode::F11 => (VK_F11, false),
        KeyCode::F12 => (VK_F12, false),
    }
}

fn send_key(key: KeyCode, pressed: bool) -> Result<(), String> {
    let (virtual_key, extended) = key_info(key);
    let mut flags = if pressed {
        KEYBD_EVENT_FLAGS(0)
    } else {
        KEYEVENTF_KEYUP
    };
    if extended {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    // SAFETY: `SendInput` copies one initialized keyboard `INPUT` from its slice; `wVk` is one of
    // the fixed virtual-key constants above and `flags` contains only valid KEYEVENTF bits.
    unsafe {
        let input = INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: virtual_key,
                    wScan: 0,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        let sent = SendInput(&[input], size_of::<INPUT>() as i32);
        if sent == 1 {
            Ok(())
        } else {
            Err("SendInput rejected the keyboard event".to_owned())
        }
    }
}

fn send_unicode(unit: u16, pressed: bool) -> Result<(), String> {
    let flags = if pressed {
        KEYEVENTF_UNICODE
    } else {
        KEYEVENTF_UNICODE | KEYEVENTF_KEYUP
    };
    // SAFETY: `SendInput` copies one initialized Unicode keyboard `INPUT` from its slice; the
    // 16-bit code unit is passed in `wScan` as the Unicode API requires.
    unsafe {
        let input = INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(0),
                    wScan: unit,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        let sent = SendInput(&[input], size_of::<INPUT>() as i32);
        if sent == 1 {
            Ok(())
        } else {
            Err("SendInput rejected the Unicode text event".to_owned())
        }
    }
}
