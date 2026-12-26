//! PipeWire ScreenCast consumer for the Wayland xdg-desktop-portal backend.
//!
//! `libpipewire-0.3` is loaded at runtime (`dlopen`) so the desktop still builds on systems
//! without PipeWire development headers. The stream negotiates a raw RGBA/BGRA/RGBx/BGRx video
//! format and publishes every received frame into the shared portal state polled by the preview.

#![allow(unsafe_code)]

use std::ffi::{CStr, c_char, c_int, c_void};
use std::os::fd::{AsRawFd, OwnedFd};
use std::ptr;
use std::sync::{Arc, OnceLock};

use super::pod::{
    SPA_PARAM_FORMAT, SpaPod, VideoFormat, buffers_pod, format_pod, parse_format_pod,
};
use super::wayland::Shared;
use crate::{CaptureMethod, CapturedFrame};

const PW_STREAM_FLAG_AUTOCONNECT: u32 = 1 << 0;
const PW_STREAM_FLAG_MAP_BUFFERS: u32 = 1 << 2;
const PW_STREAM_STATE_ERROR: c_int = -1;

#[repr(C)]
struct PwBuffer {
    buffer: *mut SpaBuffer,
    user_data: *mut c_void,
    size: u64,
    requested: u64,
    time: u64,
}

#[repr(C)]
struct SpaBuffer {
    n_metas: u32,
    n_datas: u32,
    metas: *mut c_void,
    datas: *mut SpaData,
}

#[repr(C)]
struct SpaData {
    type_: u32,
    flags: u32,
    fd: i64,
    mapoffset: u32,
    maxsize: u32,
    data: *mut c_void,
    chunk: *mut SpaChunk,
}

#[derive(Clone, Copy)]
#[repr(C)]
struct SpaChunk {
    offset: u32,
    size: u32,
    stride: i32,
    flags: i32,
}

#[repr(C)]
struct SpaList {
    next: *mut SpaList,
    prev: *mut SpaList,
}

#[repr(C)]
struct SpaCallbacks {
    funcs: *const c_void,
    data: *mut c_void,
}

#[repr(C)]
struct SpaHook {
    link: SpaList,
    cb: SpaCallbacks,
    removed: Option<unsafe extern "C" fn(*mut SpaHook)>,
    priv_: *mut c_void,
}

type StateChangedFn = unsafe extern "C" fn(*mut c_void, c_int, c_int, *const c_char);
type ParamChangedFn = unsafe extern "C" fn(*mut c_void, u32, *const SpaPod);
type ProcessFn = unsafe extern "C" fn(*mut c_void);

#[repr(C)]
struct PwStreamEvents {
    version: u32,
    destroy: Option<unsafe extern "C" fn(*mut c_void)>,
    state_changed: Option<StateChangedFn>,
    control_info: Option<unsafe extern "C" fn(*mut c_void, u32, *const c_void)>,
    io_changed: Option<unsafe extern "C" fn(*mut c_void, u32, *mut c_void, u32)>,
    param_changed: Option<ParamChangedFn>,
    add_buffer: Option<unsafe extern "C" fn(*mut c_void, *mut c_void)>,
    remove_buffer: Option<unsafe extern "C" fn(*mut c_void, *mut c_void)>,
    process: Option<ProcessFn>,
    drained: Option<unsafe extern "C" fn(*mut c_void)>,
    command: Option<unsafe extern "C" fn(*mut c_void, *const c_void)>,
    trigger_done: Option<unsafe extern "C" fn(*mut c_void)>,
}

struct PipeWireLib {
    _handle: *mut c_void,
    init: unsafe extern "C" fn(*mut c_int, *mut *mut *mut c_char),
    deinit: unsafe extern "C" fn(),
    main_loop_new: unsafe extern "C" fn(*const c_void) -> *mut c_void,
    main_loop_destroy: unsafe extern "C" fn(*mut c_void),
    main_loop_get_loop: unsafe extern "C" fn(*mut c_void) -> *mut c_void,
    loop_enter: unsafe extern "C" fn(*mut c_void),
    loop_leave: unsafe extern "C" fn(*mut c_void),
    loop_iterate: unsafe extern "C" fn(*mut c_void, c_int) -> c_int,
    context_new: unsafe extern "C" fn(*mut c_void, *mut c_void, usize) -> *mut c_void,
    context_destroy: unsafe extern "C" fn(*mut c_void),
    context_connect_fd: unsafe extern "C" fn(*mut c_void, c_int, *mut c_void, usize) -> *mut c_void,
    core_disconnect: unsafe extern "C" fn(*mut c_void) -> c_int,
    properties_new_string: unsafe extern "C" fn(*const c_char) -> *mut c_void,
    stream_new: unsafe extern "C" fn(*mut c_void, *const c_char, *mut c_void) -> *mut c_void,
    stream_add_listener:
        unsafe extern "C" fn(*mut c_void, *mut SpaHook, *const PwStreamEvents, *mut c_void),
    stream_connect:
        unsafe extern "C" fn(*mut c_void, c_int, u32, u32, *const *const SpaPod, u32) -> c_int,
    stream_disconnect: unsafe extern "C" fn(*mut c_void) -> c_int,
    stream_destroy: unsafe extern "C" fn(*mut c_void),
    stream_dequeue_buffer: unsafe extern "C" fn(*mut c_void) -> *mut PwBuffer,
    stream_queue_buffer: unsafe extern "C" fn(*mut c_void, *mut PwBuffer) -> c_int,
    stream_update_params: unsafe extern "C" fn(*mut c_void, *const *const SpaPod, u32) -> c_int,
}

// SAFETY: the loaded library keeps a process-lifetime dlopen handle and immutable function pointers.
unsafe impl Send for PipeWireLib {}
// SAFETY: function pointers are immutable and stream state is only touched on the worker thread.
unsafe impl Sync for PipeWireLib {}

unsafe fn load_sym<T>(handle: *mut c_void, name: &CStr) -> Option<T> {
    // SAFETY: `handle` is a valid dlopen handle and `name` is NUL-terminated.
    let sym = unsafe { libc::dlsym(handle, name.as_ptr()) };
    if sym.is_null() {
        return None;
    }
    // SAFETY: Caller specifies the exact C ABI signature for `name`.
    Some(unsafe { std::mem::transmute_copy(&sym) })
}

fn load_pipewire() -> Option<PipeWireLib> {
    // SAFETY: library loading and symbol resolution only read static data; every required symbol
    // is validated before constructing the table.
    unsafe {
        let mut handle = ptr::null_mut();
        for name in [c"libpipewire-0.3.so.0", c"libpipewire-0.3.so"] {
            handle = libc::dlopen(name.as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL);
            if !handle.is_null() {
                break;
            }
        }
        if handle.is_null() {
            return None;
        }
        let loaded = (|| {
            Some(PipeWireLib {
                _handle: handle,
                init: load_sym(handle, c"pw_init")?,
                deinit: load_sym(handle, c"pw_deinit")?,
                main_loop_new: load_sym(handle, c"pw_main_loop_new")?,
                main_loop_destroy: load_sym(handle, c"pw_main_loop_destroy")?,
                main_loop_get_loop: load_sym(handle, c"pw_main_loop_get_loop")?,
                loop_enter: load_sym(handle, c"pw_loop_enter")?,
                loop_leave: load_sym(handle, c"pw_loop_leave")?,
                loop_iterate: load_sym(handle, c"pw_loop_iterate")?,
                context_new: load_sym(handle, c"pw_context_new")?,
                context_destroy: load_sym(handle, c"pw_context_destroy")?,
                context_connect_fd: load_sym(handle, c"pw_context_connect_fd")?,
                core_disconnect: load_sym(handle, c"pw_core_disconnect")?,
                properties_new_string: load_sym(handle, c"pw_properties_new_string")?,
                stream_new: load_sym(handle, c"pw_stream_new")?,
                stream_add_listener: load_sym(handle, c"pw_stream_add_listener")?,
                stream_connect: load_sym(handle, c"pw_stream_connect")?,
                stream_disconnect: load_sym(handle, c"pw_stream_disconnect")?,
                stream_destroy: load_sym(handle, c"pw_stream_destroy")?,
                stream_dequeue_buffer: load_sym(handle, c"pw_stream_dequeue_buffer")?,
                stream_queue_buffer: load_sym(handle, c"pw_stream_queue_buffer")?,
                stream_update_params: load_sym(handle, c"pw_stream_update_params")?,
            })
        })();
        if loaded.is_none() {
            libc::dlclose(handle);
        }
        loaded
    }
}

fn libpipewire() -> Option<&'static PipeWireLib> {
    static LIB: OnceLock<Option<PipeWireLib>> = OnceLock::new();
    LIB.get_or_init(load_pipewire).as_ref()
}

struct StreamContext {
    lib: &'static PipeWireLib,
    shared: Arc<Shared>,
    format: Option<VideoFormat>,
    stream: *mut c_void,
    error: Option<String>,
}

unsafe extern "C" fn on_state_changed(
    data: *mut c_void,
    _old: c_int,
    state: c_int,
    error: *const c_char,
) {
    if state != PW_STREAM_STATE_ERROR {
        return;
    }
    // SAFETY: `data` is the live `StreamContext` registered with `pw_stream_add_listener`.
    let ctx = unsafe { &mut *(data as *mut StreamContext) };
    let message = if error.is_null() {
        "unknown error".to_owned()
    } else {
        // SAFETY: PipeWire supplies a NUL-terminated error string for the callback duration.
        unsafe { CStr::from_ptr(error) }
            .to_string_lossy()
            .into_owned()
    };
    ctx.error
        .get_or_insert(format!("PipeWire stream error: {message}"));
}

unsafe extern "C" fn on_param_changed(data: *mut c_void, id: u32, param: *const SpaPod) {
    if id != SPA_PARAM_FORMAT || param.is_null() {
        return;
    }
    // SAFETY: `data` is the live `StreamContext` registered with `pw_stream_add_listener`.
    let ctx = unsafe { &mut *(data as *mut StreamContext) };
    // SAFETY: `param` is a valid pod for the callback duration.
    let Some(format) = (unsafe { parse_format_pod(param) }) else {
        ctx.error.get_or_insert(
            "PipeWire advertised an unsupported video format (expected raw BGRx/BGRA/RGBx/RGBA)"
                .to_owned(),
        );
        return;
    };
    ctx.format = Some(format);
    let buffers = buffers_pod(format.width, format.height);
    let params: [*const SpaPod; 1] = [buffers.as_ptr().cast()];
    // SAFETY: `ctx.stream` is live and `params` points to a valid pod during the call.
    let res = unsafe { (ctx.lib.stream_update_params)(ctx.stream, params.as_ptr(), 1) };
    if res < 0 {
        ctx.error.get_or_insert(format!(
            "PipeWire rejected the capture buffer parameters (error {res})"
        ));
    }
}

unsafe fn copy_frame(
    format: VideoFormat,
    data: &SpaData,
    chunk: SpaChunk,
) -> Result<CapturedFrame, String> {
    if chunk.flags & 2 != 0 || chunk.size == 0 {
        return Err("PipeWire returned an empty frame".to_owned());
    }
    if chunk.stride <= 0 {
        return Err("PipeWire returned a frame with a negative row stride".to_owned());
    }
    let width = format.width as usize;
    let height = format.height as usize;
    let row_bytes = width
        .checked_mul(4)
        .ok_or_else(|| "capture row size overflowed".to_owned())?;
    let stride = chunk.stride as usize;
    if stride < row_bytes {
        return Err("PipeWire frame stride is smaller than its width".to_owned());
    }
    let maxsize = data.maxsize as usize;
    if data.data.is_null() || maxsize == 0 {
        return Err("PipeWire buffer has no mapped frame memory".to_owned());
    }
    let offset = chunk.offset as usize % maxsize;
    let needed = stride
        .checked_mul(height - 1)
        .and_then(|rows| rows.checked_add(row_bytes))
        .ok_or_else(|| "capture frame size overflowed".to_owned())?;
    match offset.checked_add(needed) {
        Some(end) if end <= maxsize => {}
        _ => return Err("PipeWire frame exceeds its buffer bounds".to_owned()),
    }
    let frame_bytes = row_bytes
        .checked_mul(height)
        .ok_or_else(|| "capture frame size overflowed".to_owned())?;
    // SAFETY: `data.data` points to `maxsize` mapped bytes and the bounds above stay inside it.
    let source = unsafe { std::slice::from_raw_parts(data.data.cast::<u8>(), maxsize) };
    let mut rgba = vec![0u8; frame_bytes];
    let swap = format.format.swaps_red_blue();
    for row in 0..height {
        let src_start = offset + row * stride;
        let src_row = &source[src_start..src_start + row_bytes];
        let dst_row = &mut rgba[row * row_bytes..(row + 1) * row_bytes];
        let src_pixels = src_row.as_chunks::<4>().0;
        let dst_pixels = dst_row.as_chunks_mut::<4>().0;
        for (src, dst) in src_pixels.iter().zip(dst_pixels.iter_mut()) {
            if swap {
                dst[0] = src[2];
                dst[1] = src[1];
                dst[2] = src[0];
            } else {
                dst[0] = src[0];
                dst[1] = src[1];
                dst[2] = src[2];
            }
            dst[3] = 255;
        }
    }
    Ok(CapturedFrame {
        width: format.width,
        height: format.height,
        rgba,
        method: CaptureMethod::PortalScreenCast,
    })
}

unsafe extern "C" fn on_process(data: *mut c_void) {
    // SAFETY: `data` is the live `StreamContext` registered with `pw_stream_add_listener`.
    let ctx = unsafe { &mut *(data as *mut StreamContext) };
    // SAFETY: `ctx.stream` is live while the stream exists.
    let Some(buffer) = (unsafe {
        let raw = (ctx.lib.stream_dequeue_buffer)(ctx.stream);
        raw.as_mut()
    }) else {
        return;
    };
    // SAFETY: the dequeued buffer's `buffer` pointer is live until it is queued again.
    let Some(spa_buffer) = (unsafe { buffer.buffer.as_ref() }) else {
        // SAFETY: the dequeued buffer is owned by the stream until queued again.
        unsafe {
            (ctx.lib.stream_queue_buffer)(ctx.stream, buffer);
        }
        return;
    };
    if spa_buffer.n_datas > 0 && !spa_buffer.datas.is_null() {
        // SAFETY: `datas` has `n_datas` entries; the capture port advertises one data block.
        let data = unsafe { &*spa_buffer.datas };
        if !data.chunk.is_null() {
            // SAFETY: `chunk` points inside the mapped buffer metadata owned by the stream.
            let chunk = unsafe { *data.chunk };
            if let Some(format) = ctx.format {
                // SAFETY: `ctx.lib`, `ctx.shared`, `data`, and `chunk` all belong to the live stream.
                match unsafe { copy_frame(format, data, chunk) } {
                    Ok(frame) => {
                        // SAFETY: queue the buffer back to PipeWire before publishing the copy.
                        unsafe {
                            (ctx.lib.stream_queue_buffer)(ctx.stream, buffer);
                        }
                        ctx.shared.publish_frame(frame);
                        return;
                    }
                    Err(error) => {
                        ctx.error.get_or_insert(error);
                    }
                }
            }
        }
    }
    // SAFETY: the dequeued buffer is owned by the stream until queued again.
    unsafe {
        (ctx.lib.stream_queue_buffer)(ctx.stream, buffer);
    }
}

fn stream_events() -> PwStreamEvents {
    PwStreamEvents {
        version: 2,
        destroy: None,
        state_changed: Some(on_state_changed),
        control_info: None,
        io_changed: None,
        param_changed: Some(on_param_changed),
        add_buffer: None,
        remove_buffer: None,
        process: Some(on_process),
        drained: None,
        command: None,
        trigger_done: None,
    }
}

pub struct PipeWireSession {
    lib: &'static PipeWireLib,
    initialized: bool,
    main_loop: *mut c_void,
    loop_: *mut c_void,
    context: *mut c_void,
    core: *mut c_void,
    stream: *mut c_void,
    events: Box<PwStreamEvents>,
    hook: Box<SpaHook>,
    ctx: Box<StreamContext>,
    entered: bool,
}

impl PipeWireSession {
    pub fn open(node_id: u32, fd: &OwnedFd, shared: Arc<Shared>) -> Result<Self, String> {
        let lib = libpipewire().ok_or_else(|| {
            "PipeWire client library libpipewire-0.3.so.0 is unavailable".to_owned()
        })?;
        // SAFETY: passing null argc/argv is supported by pw_init for embedded library use.
        unsafe {
            (lib.init)(ptr::null_mut(), ptr::null_mut());
        }
        let mut session = Self {
            lib,
            initialized: true,
            main_loop: ptr::null_mut(),
            loop_: ptr::null_mut(),
            context: ptr::null_mut(),
            core: ptr::null_mut(),
            stream: ptr::null_mut(),
            events: Box::new(stream_events()),
            hook: Box::new(SpaHook {
                link: SpaList {
                    next: ptr::null_mut(),
                    prev: ptr::null_mut(),
                },
                cb: SpaCallbacks {
                    funcs: ptr::null(),
                    data: ptr::null_mut(),
                },
                removed: None,
                priv_: ptr::null_mut(),
            }),
            ctx: Box::new(StreamContext {
                lib,
                shared: Arc::clone(&shared),
                format: None,
                stream: ptr::null_mut(),
                error: None,
            }),
            entered: false,
        };
        let setup = (|| -> Result<(), String> {
            // SAFETY: creates an owned PipeWire main loop and context from the library.
            session.main_loop = unsafe { (lib.main_loop_new)(ptr::null()) };
            if session.main_loop.is_null() {
                return Err("PipeWire main loop creation failed".to_owned());
            }
            // SAFETY: `main_loop` is a live PipeWire main loop.
            session.loop_ = unsafe { (lib.main_loop_get_loop)(session.main_loop) };
            // SAFETY: null properties are accepted by `pw_context_new`.
            session.context = unsafe { (lib.context_new)(session.loop_, ptr::null_mut(), 0) };
            if session.context.is_null() {
                return Err("PipeWire context creation failed".to_owned());
            }
            // SAFETY: duplicate the portal-owned remote fd so this session owns its connection fd.
            let dup = unsafe { libc::dup(fd.as_raw_fd()) };
            if dup < 0 {
                return Err(
                    "failed to duplicate the portal PipeWire remote file descriptor".to_owned(),
                );
            }
            // SAFETY: `context` is live and `dup` is a fresh connected PipeWire remote descriptor.
            session.core =
                unsafe { (lib.context_connect_fd)(session.context, dup, ptr::null_mut(), 0) };
            if session.core.is_null() {
                return Err("failed to connect to the portal PipeWire remote".to_owned());
            }
            // SAFETY: `properties_new_string` parses a static NUL-terminated property string.
            let props = unsafe {
                (lib.properties_new_string)(
                    c"media.type=Video media.category=Capture media.role=Screen".as_ptr(),
                )
            };
            // SAFETY: `core` is live and `stream_new` takes ownership of `props`.
            session.stream = unsafe {
                (lib.stream_new)(session.core, c"theiacode-computer-use".as_ptr(), props)
            };
            if session.stream.is_null() {
                return Err("PipeWire stream creation failed".to_owned());
            }
            session.ctx.stream = session.stream;
            // SAFETY: the hook, events, and context boxes are stable heap allocations kept alive by `session`.
            unsafe {
                (lib.stream_add_listener)(
                    session.stream,
                    session.hook.as_mut(),
                    session.events.as_ref(),
                    session.ctx.as_mut() as *mut StreamContext as *mut c_void,
                );
            }
            let pod = format_pod();
            let params: [*const SpaPod; 1] = [pod.as_ptr().cast()];
            // SAFETY: `stream` is live and `params` points to a valid format pod for the call.
            let res = unsafe {
                (lib.stream_connect)(
                    session.stream,
                    0,
                    node_id,
                    PW_STREAM_FLAG_AUTOCONNECT | PW_STREAM_FLAG_MAP_BUFFERS,
                    params.as_ptr(),
                    1,
                )
            };
            if res < 0 {
                return Err(format!("PipeWire stream connection failed (error {res})"));
            }
            // SAFETY: `loop_` is the live main loop used by this worker thread.
            unsafe {
                (lib.loop_enter)(session.loop_);
            }
            session.entered = true;
            Ok(())
        })();
        if let Err(error) = setup {
            session.teardown();
            return Err(error);
        }
        Ok(session)
    }

    pub fn iterate(&mut self, timeout_ms: c_int) -> Result<(), String> {
        // SAFETY: `loop_` is live and entered for this worker thread.
        let result = unsafe { (self.lib.loop_iterate)(self.loop_, timeout_ms) };
        if let Some(error) = self.ctx.error.take() {
            return Err(error);
        }
        if result < 0 && result != -libc::EINTR {
            return Err(format!("PipeWire event loop failed (error {result})"));
        }
        Ok(())
    }

    fn teardown(&mut self) {
        if !self.initialized {
            return;
        }
        self.initialized = false;
        // SAFETY: every handle is owned by this session and non-null checks guard each release.
        unsafe {
            if self.entered && !self.loop_.is_null() {
                (self.lib.loop_leave)(self.loop_);
                self.entered = false;
            }
            if !self.stream.is_null() {
                (self.lib.stream_disconnect)(self.stream);
                (self.lib.stream_destroy)(self.stream);
                self.stream = ptr::null_mut();
            }
            if !self.core.is_null() {
                (self.lib.core_disconnect)(self.core);
                self.core = ptr::null_mut();
            }
            if !self.context.is_null() {
                (self.lib.context_destroy)(self.context);
                self.context = ptr::null_mut();
            }
            if !self.main_loop.is_null() {
                (self.lib.main_loop_destroy)(self.main_loop);
                self.main_loop = ptr::null_mut();
            }
            (self.lib.deinit)();
        }
    }
}

impl Drop for PipeWireSession {
    fn drop(&mut self) {
        self.teardown();
    }
}
