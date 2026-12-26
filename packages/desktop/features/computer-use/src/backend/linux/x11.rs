//! X11 capture and input backend for Linux computer use.
//!
//! Capture prefers the MIT-SHM extension (`XShmGetImage`) and falls back to `XGetImage` on the
//! root window. Input uses the `XTest` extension (`XTestFake*`) so synthetic pointer and keyboard
//! events are delivered through the X server as normal devices.

#![allow(unsafe_code)]

use std::ffi::{CStr, c_char, c_int, c_uint, c_ulong, c_void};
use std::mem::{size_of, zeroed};
use std::ptr;
use std::sync::OnceLock;

use super::keys::{XK_SHIFT_L, key_to_keysym, text_keysym, wheel_steps};
use crate::{CaptureMethod, CapturedFrame, InputAction, MouseButton};

const ZPIXMAP: c_int = 2;
const ALL_PLANES: c_ulong = c_ulong::MAX;
const LSB_FIRST: c_int = 0;

#[repr(C)]
struct Display {
    _opaque: [u8; 0],
}

#[repr(C)]
struct Visual {
    _opaque: [u8; 0],
}

#[repr(C)]
struct XImage {
    width: c_int,
    height: c_int,
    xoffset: c_int,
    format: c_int,
    data: *mut c_char,
    byte_order: c_int,
    bitmap_unit: c_int,
    bitmap_bit_order: c_int,
    bitmap_pad: c_int,
    depth: c_int,
    bytes_per_line: c_int,
    bits_per_pixel: c_int,
    red_mask: c_ulong,
    green_mask: c_ulong,
    blue_mask: c_ulong,
    obdata: *mut c_void,
    functions: [*mut c_void; 6],
}

#[repr(C)]
struct XShmSegmentInfo {
    shmseg: c_ulong,
    shmid: c_int,
    shmaddr: *mut c_char,
    read_only: c_int,
}

type XErrorHandler = Option<unsafe extern "C" fn(*mut Display, *mut c_void) -> c_int>;

struct X11Lib {
    _handle: *mut c_void,
    open_display: unsafe extern "C" fn(*const c_char) -> *mut Display,
    close_display: unsafe extern "C" fn(*mut Display) -> c_int,
    default_screen: unsafe extern "C" fn(*mut Display) -> c_int,
    root_window: unsafe extern "C" fn(*mut Display, c_int) -> c_ulong,
    display_width: unsafe extern "C" fn(*mut Display, c_int) -> c_int,
    display_height: unsafe extern "C" fn(*mut Display, c_int) -> c_int,
    default_depth: unsafe extern "C" fn(*mut Display, c_int) -> c_int,
    default_visual: unsafe extern "C" fn(*mut Display, c_int) -> *mut Visual,
    get_image: unsafe extern "C" fn(
        *mut Display,
        c_ulong,
        c_int,
        c_int,
        c_uint,
        c_uint,
        c_ulong,
        c_int,
    ) -> *mut XImage,
    destroy_image: unsafe extern "C" fn(*mut XImage) -> c_int,
    keysym_to_keycode: unsafe extern "C" fn(*mut Display, c_ulong) -> u8,
    keycode_to_keysym: unsafe extern "C" fn(*mut Display, u8, c_int) -> c_ulong,
    sync: unsafe extern "C" fn(*mut Display, c_int) -> c_int,
    flush: unsafe extern "C" fn(*mut Display) -> c_int,
    set_error_handler: unsafe extern "C" fn(XErrorHandler) -> XErrorHandler,
}

struct XTestLib {
    _handle: *mut c_void,
    query_extension:
        unsafe extern "C" fn(*mut Display, *mut c_int, *mut c_int, *mut c_int, *mut c_int) -> c_int,
    fake_key_event: unsafe extern "C" fn(*mut Display, c_uint, c_int, c_ulong) -> c_int,
    fake_button_event: unsafe extern "C" fn(*mut Display, c_uint, c_int, c_ulong) -> c_int,
    fake_motion_event: unsafe extern "C" fn(*mut Display, c_int, c_int, c_int, c_ulong) -> c_int,
}

struct XShmLib {
    _handle: *mut c_void,
    query_extension: unsafe extern "C" fn(*mut Display) -> c_int,
    create_image: unsafe extern "C" fn(
        *mut Display,
        *mut Visual,
        c_uint,
        c_int,
        *mut c_char,
        *mut XShmSegmentInfo,
        c_uint,
        c_uint,
    ) -> *mut XImage,
    attach: unsafe extern "C" fn(*mut Display, *mut XShmSegmentInfo) -> c_int,
    detach: unsafe extern "C" fn(*mut Display, *mut XShmSegmentInfo) -> c_int,
    get_image:
        unsafe extern "C" fn(*mut Display, c_ulong, *mut XImage, c_int, c_int, c_ulong) -> c_int,
}

// SAFETY: the loaded library keeps a process-lifetime dlopen handle and exposes immutable C
// function pointers; Xlib synchronizes each `Display` internally.
unsafe impl Send for X11Lib {}
// SAFETY: same as `X11Lib` above.
unsafe impl Sync for X11Lib {}
// SAFETY: the loaded library keeps a process-lifetime dlopen handle and exposes immutable C
// function pointers; Xlib synchronizes each `Display` internally.
unsafe impl Send for XTestLib {}
// SAFETY: same as `XTestLib` above.
unsafe impl Sync for XTestLib {}
// SAFETY: the loaded library keeps a process-lifetime dlopen handle and exposes immutable C
// function pointers; Xlib synchronizes each `Display` internally.
unsafe impl Send for XShmLib {}
// SAFETY: same as `XShmLib` above.
unsafe impl Sync for XShmLib {}

unsafe fn load_sym<T>(handle: *mut c_void, name: &CStr) -> Option<T> {
    // SAFETY: `handle` is a valid dlopen handle and `name` is NUL-terminated.
    let sym = unsafe { libc::dlsym(handle, name.as_ptr()) };
    if sym.is_null() {
        return None;
    }
    // SAFETY: Caller specifies the exact C ABI signature for `name`.
    Some(unsafe { std::mem::transmute_copy(&sym) })
}

unsafe fn open_library(names: &[&CStr]) -> Option<*mut c_void> {
    for name in names {
        // SAFETY: `name` is a static NUL-terminated library name.
        let handle = unsafe { libc::dlopen(name.as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL) };
        if !handle.is_null() {
            return Some(handle);
        }
    }
    None
}

unsafe extern "C" fn suppress_x11_error(_display: *mut Display, _event: *mut c_void) -> c_int {
    0
}

fn load_x11() -> Option<X11Lib> {
    // SAFETY: library loading and symbol resolution only read static data; the loader validates
    // every required symbol before constructing the table.
    unsafe {
        let handle = open_library(&[c"libX11.so.6", c"libX11.so"])?;
        let loaded = (|| {
            Some(X11Lib {
                _handle: handle,
                open_display: load_sym(handle, c"XOpenDisplay")?,
                close_display: load_sym(handle, c"XCloseDisplay")?,
                default_screen: load_sym(handle, c"XDefaultScreen")?,
                root_window: load_sym(handle, c"XRootWindow")?,
                display_width: load_sym(handle, c"XDisplayWidth")?,
                display_height: load_sym(handle, c"XDisplayHeight")?,
                default_depth: load_sym(handle, c"XDefaultDepth")?,
                default_visual: load_sym(handle, c"XDefaultVisual")?,
                get_image: load_sym(handle, c"XGetImage")?,
                destroy_image: load_sym(handle, c"XDestroyImage")?,
                keysym_to_keycode: load_sym(handle, c"XKeysymToKeycode")?,
                keycode_to_keysym: load_sym(handle, c"XKeycodeToKeysym")?,
                sync: load_sym(handle, c"XSync")?,
                flush: load_sym(handle, c"XFlush")?,
                set_error_handler: load_sym(handle, c"XSetErrorHandler")?,
            })
        })();
        if loaded.is_none() {
            libc::dlclose(handle);
            return None;
        }
        let lib = loaded?;
        // Prevent Xlib's default error handler from terminating the desktop app when a capture
        // request hits a stale drawable during a session transition.
        let _ = (lib.set_error_handler)(Some(suppress_x11_error));
        Some(lib)
    }
}

fn load_xtst() -> Option<XTestLib> {
    // SAFETY: library loading and symbol resolution only read static data.
    unsafe {
        let handle = open_library(&[c"libXtst.so.6", c"libXtst.so"])?;
        let loaded = (|| {
            Some(XTestLib {
                _handle: handle,
                query_extension: load_sym(handle, c"XTestQueryExtension")?,
                fake_key_event: load_sym(handle, c"XTestFakeKeyEvent")?,
                fake_button_event: load_sym(handle, c"XTestFakeButtonEvent")?,
                fake_motion_event: load_sym(handle, c"XTestFakeMotionEvent")?,
            })
        })();
        if loaded.is_none() {
            libc::dlclose(handle);
        }
        loaded
    }
}

fn load_xshm() -> Option<XShmLib> {
    // SAFETY: library loading and symbol resolution only read static data.
    unsafe {
        let handle = open_library(&[c"libXext.so.6", c"libXext.so"])?;
        let loaded = (|| {
            Some(XShmLib {
                _handle: handle,
                query_extension: load_sym(handle, c"XShmQueryExtension")?,
                create_image: load_sym(handle, c"XShmCreateImage")?,
                attach: load_sym(handle, c"XShmAttach")?,
                detach: load_sym(handle, c"XShmDetach")?,
                get_image: load_sym(handle, c"XShmGetImage")?,
            })
        })();
        if loaded.is_none() {
            libc::dlclose(handle);
        }
        loaded
    }
}

fn libx11() -> Option<&'static X11Lib> {
    static LIB: OnceLock<Option<X11Lib>> = OnceLock::new();
    LIB.get_or_init(load_x11).as_ref()
}

fn libxtst() -> Option<&'static XTestLib> {
    static LIB: OnceLock<Option<XTestLib>> = OnceLock::new();
    LIB.get_or_init(load_xtst).as_ref()
}

fn libxshm() -> Option<&'static XShmLib> {
    static LIB: OnceLock<Option<XShmLib>> = OnceLock::new();
    LIB.get_or_init(load_xshm).as_ref()
}

struct ShmCapture {
    image: *mut XImage,
    info: XShmSegmentInfo,
    display: *mut Display,
    attached: bool,
}

impl Drop for ShmCapture {
    fn drop(&mut self) {
        let Some(lib) = libx11() else { return };
        let Some(xshm) = libxshm() else { return };
        // SAFETY: `image`, `info`, and the display come from this live session.
        unsafe {
            if self.attached {
                let _ = (xshm.detach)(self.display, &raw mut self.info);
            }
            (lib.destroy_image)(self.image);
            if !self.info.shmaddr.is_null() {
                libc::shmdt(self.info.shmaddr.cast());
            }
            if self.info.shmid >= 0 {
                let _ = libc::shmctl(self.info.shmid, libc::IPC_RMID, ptr::null_mut());
            }
        }
    }
}

enum CaptureMode {
    Idle,
    Shm(ShmCapture),
    GetImage,
}

pub struct X11Session {
    lib: &'static X11Lib,
    xtst: Option<&'static XTestLib>,
    xshm: Option<&'static XShmLib>,
    display: *mut Display,
    screen: c_int,
    root: c_ulong,
    width: u32,
    height: u32,
    depth: c_int,
    visual: *mut Visual,
    mode: CaptureMode,
}

impl X11Session {
    pub fn open() -> Result<Self, String> {
        let lib =
            libx11().ok_or_else(|| "X11 client library libX11.so.6 is unavailable".to_owned())?;
        let xtst = libxtst();
        let xshm = libxshm();
        // SAFETY: `XOpenDisplay(null)` reads `$DISPLAY` and returns an owned connection.
        let display = unsafe { (lib.open_display)(ptr::null()) };
        if display.is_null() {
            return Err(
                "X11 session detected but XOpenDisplay failed; check DISPLAY and X11 authorization"
                    .to_owned(),
            );
        }
        // SAFETY: `display` is a live, null-checked connection owned by this session, and
        // every accessor only reads the default screen it selects.
        let (screen, root, width, height, depth, visual) = unsafe {
            let screen = (lib.default_screen)(display);
            (
                screen,
                (lib.root_window)(display, screen),
                (lib.display_width)(display, screen),
                (lib.display_height)(display, screen),
                (lib.default_depth)(display, screen),
                (lib.default_visual)(display, screen),
            )
        };
        if width <= 0 || height <= 0 || visual.is_null() {
            // SAFETY: closes our owned display.
            unsafe { (lib.close_display)(display) };
            return Err("X11 default screen has no capturable root window".to_owned());
        }
        let xtst = xtst.filter(|xtst| {
            let mut event_base = 0;
            let mut error_base = 0;
            let mut major = 0;
            let mut minor = 0;
            // SAFETY: all out-parameters are valid stack addresses.
            unsafe {
                (xtst.query_extension)(
                    display,
                    &raw mut event_base,
                    &raw mut error_base,
                    &raw mut major,
                    &raw mut minor,
                ) != 0
            }
        });
        Ok(Self {
            lib,
            xtst,
            xshm,
            display,
            screen,
            root,
            width: width.cast_unsigned(),
            height: height.cast_unsigned(),
            depth,
            visual,
            mode: CaptureMode::Idle,
        })
    }

    pub fn start_capture(&mut self) {
        self.mode = CaptureMode::Idle;
    }

    pub fn stop_capture(&mut self) {
        self.mode = CaptureMode::Idle;
    }

    pub fn capture(&mut self) -> Result<Option<CapturedFrame>, String> {
        if matches!(self.mode, CaptureMode::Idle) {
            self.mode = match self.init_shm() {
                Ok(shm) => CaptureMode::Shm(shm),
                Err(_) => CaptureMode::GetImage,
            };
        }
        match &mut self.mode {
            CaptureMode::Idle => Ok(None),
            CaptureMode::Shm(shm) => {
                // SAFETY: `shm.image` and `self.display` are live and owned by this session.
                let ok = unsafe {
                    (self
                        .xshm
                        .ok_or_else(|| "MIT-SHM library unavailable".to_owned())?
                        .get_image)(
                        self.display, self.root, shm.image, 0, 0, ALL_PLANES
                    )
                };
                if ok == 0 {
                    let shm_error = "XShmGetImage failed".to_owned();
                    self.mode = CaptureMode::GetImage;
                    return self.capture_get_image().map(Some).map_err(|fallback| {
                        format!("{shm_error}; XGetImage fallback failed: {fallback}")
                    });
                }
                // SAFETY: `shm.image` remains live for the duration of this borrow.
                let image = unsafe { &*shm.image };
                convert_image(image).map(|rgba| {
                    Some(CapturedFrame {
                        width: image.width.cast_unsigned(),
                        height: image.height.cast_unsigned(),
                        rgba,
                        method: CaptureMethod::X11Shm,
                    })
                })
            }
            CaptureMode::GetImage => self.capture_get_image().map(Some),
        }
    }

    fn init_shm(&self) -> Result<ShmCapture, String> {
        let xshm = self.xshm.ok_or_else(|| "MIT-SHM unavailable".to_owned())?;
        // SAFETY: `self.display` is live and the extension query takes only the display.
        if unsafe { (xshm.query_extension)(self.display) } == 0 {
            return Err("MIT-SHM extension unavailable".to_owned());
        }
        // SAFETY: the all-zero bit pattern is valid for every `XShmSegmentInfo` field
        // (scalars and a null pointer), and the value is filled in below before use.
        let mut info: XShmSegmentInfo = unsafe { zeroed() };
        // SAFETY: creates an XImage backed by a yet-to-be-allocated shared segment.
        let image = unsafe {
            (xshm.create_image)(
                self.display,
                self.visual,
                self.depth.cast_unsigned(),
                ZPIXMAP,
                ptr::null_mut(),
                &raw mut info,
                self.width,
                self.height,
            )
        };
        if image.is_null() {
            return Err("XShmCreateImage failed".to_owned());
        }
        // SAFETY: `image` was just returned by XShmCreateImage and is valid until destroyed.
        let (bytes_per_line, image_height) = unsafe { ((*image).bytes_per_line, (*image).height) };
        if bytes_per_line <= 0 || image_height <= 0 {
            // SAFETY: destroys the owned image on the error path.
            unsafe { (self.lib.destroy_image)(image) };
            return Err("XShmCreateImage returned an empty image".to_owned());
        }
        let size = (bytes_per_line.cast_unsigned() as usize)
            .checked_mul(image_height.cast_unsigned() as usize)
            .ok_or_else(|| "XShm image size overflowed".to_owned())?;
        // SAFETY: `size` is the overflow-checked image size; IPC_PRIVATE creates a fresh
        // segment mode 0600, owned solely by this process.
        let shmid = unsafe { libc::shmget(libc::IPC_PRIVATE, size, libc::IPC_CREAT | 0o600) };
        if shmid < 0 {
            // SAFETY: destroys the owned image on the error path.
            unsafe { (self.lib.destroy_image)(image) };
            return Err("shmget failed for the capture segment".to_owned());
        }
        // SAFETY: `shmid` is the fresh segment just created above; a null hint attaches it
        // read-write at a kernel-chosen address.
        let addr = unsafe { libc::shmat(shmid, ptr::null(), 0) };
        if addr as isize == -1 {
            // SAFETY: removes the just-created segment (its only mapping failed), then
            // destroys the owned image.
            let _ = unsafe { libc::shmctl(shmid, libc::IPC_RMID, ptr::null_mut()) };
            // SAFETY: destroys the owned image on the error path.
            unsafe { (self.lib.destroy_image)(image) };
            return Err("shmat failed for the capture segment".to_owned());
        }
        info.shmseg = 0;
        info.shmid = shmid;
        info.shmaddr = addr.cast();
        info.read_only = 0;
        // SAFETY: `image` and `info` are valid and the shared address is attached.
        unsafe {
            (*image).data = info.shmaddr;
        }
        // SAFETY: `self.display` is live, `info` names the just-attached segment, and
        // `image.data` points at it.
        let attached = unsafe { (xshm.attach)(self.display, &raw mut info) } != 0;
        if !attached {
            // SAFETY: detaches the failed segment and destroys the owned image; every
            // pointer here comes from this session's live setup above.
            unsafe {
                libc::shmdt(info.shmaddr.cast());
                let _ = libc::shmctl(shmid, libc::IPC_RMID, ptr::null_mut());
                (self.lib.destroy_image)(image);
            }
            return Err("XShmAttach failed".to_owned());
        }
        // SAFETY: synchronizes the server-side segment mapping before capture.
        unsafe {
            (self.lib.sync)(self.display, 0);
        }
        Ok(ShmCapture {
            image,
            info,
            display: self.display,
            attached,
        })
    }

    fn capture_get_image(&self) -> Result<CapturedFrame, String> {
        // SAFETY: captures the live root window into a newly allocated XImage.
        let image = unsafe {
            (self.lib.get_image)(
                self.display,
                self.root,
                0,
                0,
                self.width,
                self.height,
                ALL_PLANES,
                ZPIXMAP,
            )
        };
        if image.is_null() {
            return Err("XGetImage returned no image".to_owned());
        }
        // SAFETY: `image` is non-null above and stays alive until it is destroyed below;
        // the borrow ends before that destroy.
        let result = unsafe { &*image };
        let converted = convert_image(result);
        // SAFETY: `image` was allocated by XGetImage and is destroyed exactly once.
        unsafe {
            (self.lib.destroy_image)(image);
        }
        converted.map(|rgba| CapturedFrame {
            width: result.width.cast_unsigned(),
            height: result.height.cast_unsigned(),
            rgba,
            method: CaptureMethod::X11GetImage,
        })
    }

    pub fn send(&self, action: &InputAction) -> Result<(), String> {
        let xtst = self.xtst.ok_or_else(|| {
            "X11 XTest extension (libXtst) is unavailable; input is disabled".to_owned()
        })?;
        match action {
            InputAction::MovePointer { x, y } => {
                // SAFETY: sends one synthetic pointer motion through XTest on the live display.
                let ok = unsafe { (xtst.fake_motion_event)(self.display, self.screen, *x, *y, 0) };
                if ok == 0 {
                    return Err("XTest rejected the pointer motion".to_owned());
                }
            }
            InputAction::Button { button, pressed } => {
                let code = match button {
                    MouseButton::Left => 1,
                    MouseButton::Middle => 2,
                    MouseButton::Right => 3,
                };
                // SAFETY: sends one synthetic button event through XTest on the live display.
                let ok =
                    unsafe { (xtst.fake_button_event)(self.display, code, i32::from(*pressed), 0) };
                if ok == 0 {
                    return Err("XTest rejected the pointer button event".to_owned());
                }
            }
            InputAction::Wheel { delta } => {
                let (button, steps) = wheel_steps(*delta);
                for _ in 0..steps {
                    // SAFETY: sends one synthetic wheel press/release pair through XTest on
                    // the live display.
                    let (press, release) = unsafe {
                        (
                            (xtst.fake_button_event)(self.display, button, 1, 0),
                            (xtst.fake_button_event)(self.display, button, 0, 0),
                        )
                    };
                    if press == 0 || release == 0 {
                        return Err("XTest rejected the wheel event".to_owned());
                    }
                }
            }
            InputAction::Key { key, pressed } => {
                self.send_keysym(key_to_keysym(*key), *pressed)?;
            }
            InputAction::Text(text) => {
                for ch in text.chars() {
                    let keysym = text_keysym(ch)?;
                    let code = self.keysym_keycode(keysym)?;
                    let (shift, base_keysym) = self.key_requires_shift(code, keysym);
                    if shift {
                        self.send_keysym(XK_SHIFT_L, true)?;
                    }
                    self.send_keycode(code, true)?;
                    self.send_keycode(code, false)?;
                    if shift {
                        self.send_keysym(XK_SHIFT_L, false)?;
                    }
                    let _ = base_keysym;
                }
            }
        }
        // SAFETY: flushes queued XTest requests to the server.
        unsafe {
            (self.lib.flush)(self.display);
        }
        Ok(())
    }

    fn keysym_keycode(&self, keysym: c_ulong) -> Result<u8, String> {
        // SAFETY: `display` is live; query is read-only.
        let code = unsafe { (self.lib.keysym_to_keycode)(self.display, keysym) };
        if code == 0 {
            return Err(format!("X11 keymap has no keycode for keysym 0x{keysym:x}"));
        }
        Ok(code)
    }

    fn key_requires_shift(&self, code: u8, keysym: c_ulong) -> (bool, c_ulong) {
        // SAFETY: `display` is live; keycode came from the same display's keymap.
        let (unshifted, shifted) = unsafe {
            (
                (self.lib.keycode_to_keysym)(self.display, code, 0),
                (self.lib.keycode_to_keysym)(self.display, code, 1),
            )
        };
        let need_shift = unshifted != keysym && shifted == keysym;
        (need_shift, unshifted)
    }

    fn send_keysym(&self, keysym: c_ulong, pressed: bool) -> Result<(), String> {
        let code = self.keysym_keycode(keysym)?;
        self.send_keycode(code, pressed)
    }

    fn send_keycode(&self, code: u8, pressed: bool) -> Result<(), String> {
        let xtst = self
            .xtst
            .ok_or_else(|| "libXtst is unavailable".to_owned())?;
        // SAFETY: sends one synthetic key event through XTest.
        let ok =
            unsafe { (xtst.fake_key_event)(self.display, u32::from(code), i32::from(pressed), 0) };
        if ok == 0 {
            return Err("XTest rejected the keyboard event".to_owned());
        }
        Ok(())
    }
}

impl Drop for X11Session {
    fn drop(&mut self) {
        self.mode = CaptureMode::Idle;
        if !self.display.is_null() {
            // SAFETY: `display` is owned by this session and closed exactly once.
            unsafe {
                (self.lib.close_display)(self.display);
            }
        }
    }
}

fn convert_image(image: &XImage) -> Result<Vec<u8>, String> {
    let width = image.width;
    let height = image.height;
    if width <= 0 || height <= 0 {
        return Err("capture image has empty dimensions".to_owned());
    }
    if image.data.is_null() {
        return Err("capture image has no pixel data".to_owned());
    }
    if image.byte_order != LSB_FIRST {
        return Err("X11 capture image uses an unsupported big-endian byte order".to_owned());
    }
    // Source pixels are packed 3 bytes apart at 24bpp (stride ≈ width * 3) and 4 bytes
    // apart at 32bpp (stride ≈ width * 4); the output is always packed RGBA (4 bytes).
    let bytes_per_pixel = match image.bits_per_pixel {
        24 => 3usize,
        32 => 4usize,
        bpp => {
            return Err(format!(
                "unsupported X11 capture pixel depth: {bpp} bits per pixel"
            ));
        }
    };
    let width_usize = width.cast_unsigned() as usize;
    let height_usize = height.cast_unsigned() as usize;
    let src_row_bytes = width_usize
        .checked_mul(bytes_per_pixel)
        .ok_or_else(|| "X11 capture image size overflowed".to_owned())?;
    if image.bytes_per_line <= 0 {
        return Err("X11 capture image has no stride".to_owned());
    }
    let stride = image.bytes_per_line.cast_unsigned() as usize;
    if stride < src_row_bytes {
        return Err("X11 capture image stride is smaller than its width".to_owned());
    }
    let row_bytes = width_usize
        .checked_mul(4)
        .ok_or_else(|| "X11 capture image size overflowed".to_owned())?;
    let bytes_len = stride
        .checked_mul(height_usize)
        .ok_or_else(|| "X11 capture image size overflowed".to_owned())?;
    // SAFETY: the XImage data buffer is at least `bytes_per_line * height` bytes for a ZPixmap.
    let source = unsafe { std::slice::from_raw_parts(image.data as *const u8, bytes_len) };
    let rgba_len = row_bytes
        .checked_mul(height_usize)
        .ok_or_else(|| "X11 capture image size overflowed".to_owned())?;
    let mut rgba = vec![0u8; rgba_len];
    for (src_row, dst_row) in source
        .chunks_exact(stride)
        .zip(rgba.chunks_exact_mut(row_bytes))
    {
        for (x, dst) in dst_row.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            let offset = x * bytes_per_pixel;
            if offset + bytes_per_pixel > src_row.len() {
                return Err("X11 capture row was shorter than expected".to_owned());
            }
            // The colour channels live in the first three source bytes at both 24bpp and
            // 32bpp (the fourth 32bpp byte is padding/alpha, replaced with opaque below),
            // so one unpacking serves both depths.
            let pixel =
                u32::from_le_bytes([src_row[offset], src_row[offset + 1], src_row[offset + 2], 0]);
            dst[0] = channel(pixel, image.red_mask);
            dst[1] = channel(pixel, image.green_mask);
            dst[2] = channel(pixel, image.blue_mask);
            dst[3] = 255;
        }
    }
    Ok(rgba)
}

fn channel(pixel: u32, mask: c_ulong) -> u8 {
    // Masks for a 24bpp/32bpp `ZPixmap` fit in 32 bits; anything wider has no channel here.
    let mask = u32::try_from(mask).unwrap_or(0);
    if mask == 0 {
        return 0;
    }
    let shift = mask.trailing_zeros();
    let max = mask >> shift;
    let value = (pixel >> shift) & max;
    u8::try_from((value * 255 + max / 2) / max).unwrap_or(255)
}

#[allow(dead_code)]
fn _assert_abi_sizes() {
    let _ = (size_of::<XImage>(), size_of::<XShmSegmentInfo>());
}
