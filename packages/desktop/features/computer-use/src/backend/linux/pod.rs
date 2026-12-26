//! SPA pod helpers for the PipeWire ScreenCast stream format and buffer negotiation.

use std::ptr;

const SPA_TYPE_OBJECT: u32 = 15;
const SPA_TYPE_ID: u32 = 3;
const SPA_TYPE_INT: u32 = 4;
const SPA_TYPE_RECTANGLE: u32 = 10;
const SPA_TYPE_CHOICE: u32 = 19;

pub(super) const SPA_PARAM_FORMAT: u32 = 4;
const SPA_TYPE_OBJECT_FORMAT: u32 = 0x0004_0003;
const SPA_TYPE_OBJECT_PARAM_BUFFERS: u32 = 0x0004_0004;

const SPA_FORMAT_MEDIA_TYPE: u32 = 1;
const SPA_FORMAT_MEDIA_SUBTYPE: u32 = 2;
const SPA_FORMAT_VIDEO_FORMAT: u32 = 0x0002_0001;
const SPA_FORMAT_VIDEO_SIZE: u32 = 0x0002_0003;
const SPA_FORMAT_VIDEO_FRAMERATE: u32 = 0x0002_0004;

const SPA_MEDIA_TYPE_VIDEO: u32 = 2;
const SPA_MEDIA_SUBTYPE_RAW: u32 = 1;

const SPA_VIDEO_FORMAT_RGBX: u32 = 7;
const SPA_VIDEO_FORMAT_BGRX: u32 = 8;
const SPA_VIDEO_FORMAT_RGBA: u32 = 11;
const SPA_VIDEO_FORMAT_BGRA: u32 = 12;

#[repr(C)]
pub(super) struct SpaPod {
    pub(super) size: u32,
    pub(super) type_: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum PixelFormat {
    Rgbx,
    Bgrx,
    Rgba,
    Bgra,
}

impl PixelFormat {
    fn from_spa(format: u32) -> Option<Self> {
        match format {
            SPA_VIDEO_FORMAT_RGBX => Some(Self::Rgbx),
            SPA_VIDEO_FORMAT_BGRX => Some(Self::Bgrx),
            SPA_VIDEO_FORMAT_RGBA => Some(Self::Rgba),
            SPA_VIDEO_FORMAT_BGRA => Some(Self::Bgra),
            _ => None,
        }
    }

    pub(super) fn swaps_red_blue(self) -> bool {
        matches!(self, Self::Bgrx | Self::Bgra)
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) struct VideoFormat {
    pub(super) format: PixelFormat,
    pub(super) width: u32,
    pub(super) height: u32,
}

/// Minimal SPA pod writer for the fixed format and buffer objects this capture stream needs.
struct PodWriter {
    buf: Vec<u8>,
}

impl PodWriter {
    fn object(type_: u32, id: u32) -> Self {
        let mut buf = vec![0u8; 8];
        buf.extend_from_slice(&type_.to_le_bytes());
        buf.extend_from_slice(&id.to_le_bytes());
        Self { buf }
    }

    fn pad8(&mut self) {
        while !self.buf.len().is_multiple_of(8) {
            self.buf.push(0);
        }
    }

    fn prop(&mut self, key: u32) {
        self.buf.extend_from_slice(&key.to_le_bytes());
        self.buf.extend_from_slice(&0u32.to_le_bytes());
    }

    fn id_prop(&mut self, key: u32, value: u32) {
        self.prop(key);
        self.buf.extend_from_slice(&4u32.to_le_bytes());
        self.buf.extend_from_slice(&SPA_TYPE_ID.to_le_bytes());
        self.buf.extend_from_slice(&value.to_le_bytes());
        self.buf.extend_from_slice(&0u32.to_le_bytes());
    }

    fn int_prop(&mut self, key: u32, value: i32) {
        self.prop(key);
        self.buf.extend_from_slice(&4u32.to_le_bytes());
        self.buf.extend_from_slice(&SPA_TYPE_INT.to_le_bytes());
        self.buf.extend_from_slice(&(value as u32).to_le_bytes());
        self.buf.extend_from_slice(&0u32.to_le_bytes());
    }

    fn choice_header(&mut self, body_type: u32, child_size: u32, child_type: u32, body: usize) {
        self.buf.extend_from_slice(&(body as u32).to_le_bytes());
        self.buf.extend_from_slice(&SPA_TYPE_CHOICE.to_le_bytes());
        self.buf.extend_from_slice(&body_type.to_le_bytes());
        self.buf.extend_from_slice(&0u32.to_le_bytes());
        self.buf.extend_from_slice(&child_size.to_le_bytes());
        self.buf.extend_from_slice(&child_type.to_le_bytes());
    }

    fn choice_enum_id_prop(&mut self, key: u32, values: &[u32]) {
        self.prop(key);
        self.choice_header(3, 4, SPA_TYPE_ID, 16 + values.len() * 4);
        for value in values {
            self.buf.extend_from_slice(&value.to_le_bytes());
        }
        self.pad8();
    }

    fn choice_range_rect_prop(&mut self, key: u32, rects: [(u32, u32); 3]) {
        self.prop(key);
        self.choice_header(1, 8, SPA_TYPE_RECTANGLE, 16 + 3 * 8);
        for (width, height) in rects {
            self.buf.extend_from_slice(&width.to_le_bytes());
            self.buf.extend_from_slice(&height.to_le_bytes());
        }
        self.pad8();
    }

    fn choice_range_fraction_prop(&mut self, key: u32, values: [(u32, u32); 3]) {
        self.prop(key);
        self.choice_header(1, 8, 11, 16 + 3 * 8);
        for (num, denom) in values {
            self.buf.extend_from_slice(&num.to_le_bytes());
            self.buf.extend_from_slice(&denom.to_le_bytes());
        }
        self.pad8();
    }

    fn choice_range_int_prop(&mut self, key: u32, values: [i32; 3]) {
        self.prop(key);
        self.choice_header(1, 4, SPA_TYPE_INT, 16 + 3 * 4);
        for value in values {
            self.buf.extend_from_slice(&(value as u32).to_le_bytes());
        }
        self.pad8();
    }

    fn choice_flags_int_prop(&mut self, key: u32, value: i32) {
        self.prop(key);
        self.choice_header(4, 4, SPA_TYPE_INT, 16 + 4);
        self.buf.extend_from_slice(&(value as u32).to_le_bytes());
        self.pad8();
    }

    fn finish(mut self) -> Vec<u8> {
        self.pad8();
        let size = (self.buf.len() as u32).saturating_sub(8);
        self.buf[0..4].copy_from_slice(&size.to_le_bytes());
        self.buf[4..8].copy_from_slice(&SPA_TYPE_OBJECT.to_le_bytes());
        self.buf
    }
}

pub(super) fn format_pod() -> Vec<u8> {
    let mut writer = PodWriter::object(SPA_TYPE_OBJECT_FORMAT, 3);
    writer.id_prop(SPA_FORMAT_MEDIA_TYPE, SPA_MEDIA_TYPE_VIDEO);
    writer.id_prop(SPA_FORMAT_MEDIA_SUBTYPE, SPA_MEDIA_SUBTYPE_RAW);
    writer.choice_enum_id_prop(
        SPA_FORMAT_VIDEO_FORMAT,
        &[
            SPA_VIDEO_FORMAT_BGRX,
            SPA_VIDEO_FORMAT_BGRX,
            SPA_VIDEO_FORMAT_BGRA,
            SPA_VIDEO_FORMAT_RGBX,
            SPA_VIDEO_FORMAT_RGBA,
        ],
    );
    writer.choice_range_rect_prop(SPA_FORMAT_VIDEO_SIZE, [(1920, 1080), (1, 1), (8192, 8192)]);
    writer.choice_range_fraction_prop(SPA_FORMAT_VIDEO_FRAMERATE, [(30, 1), (0, 1), (1000, 1)]);
    writer.finish()
}

pub(super) fn buffers_pod(width: u32, height: u32) -> Vec<u8> {
    let stride = width.saturating_mul(4).min(i32::MAX as u32);
    let size = stride.saturating_mul(height).min(i32::MAX as u32);
    let mut writer = PodWriter::object(SPA_TYPE_OBJECT_PARAM_BUFFERS, 5);
    writer.choice_range_int_prop(1, [8, 2, 32]);
    writer.int_prop(2, 1);
    writer.int_prop(3, size as i32);
    writer.int_prop(4, stride as i32);
    // MemPtr (bit 1) and MemFd (bit 2); libpipewire maps MemFd buffers into `spa_data.data`.
    writer.choice_flags_int_prop(6, (1 << 1) | (1 << 2));
    writer.finish()
}

fn read_u32(ptr: *const u8, offset: usize) -> u32 {
    // SAFETY: Caller guarantees `offset + 4` lies inside the SPA pod allocation.
    unsafe { ptr::read_unaligned(ptr.add(offset).cast::<u32>()) }
}

fn align8(value: usize) -> usize {
    (value + 7) & !7
}

/// Parses the negotiated raw video format (`SPA_PARAM_Format` object pod).
pub(super) unsafe fn parse_format_pod(param: *const SpaPod) -> Option<VideoFormat> {
    let ptr = param.cast::<u8>();
    // SAFETY: libpipewire passes a valid SPA pod pointer for the duration of the callback.
    let (size, type_) = (read_u32(ptr, 0), read_u32(ptr, 4));
    if type_ != SPA_TYPE_OBJECT {
        return None;
    }
    // SAFETY: the header guarantees at least 8 bytes for the object body.
    if read_u32(ptr, 8) != SPA_TYPE_OBJECT_FORMAT {
        return None;
    }
    let end = (8usize).checked_add(size as usize)?;
    let mut offset = 16usize;
    let mut format = None;
    let mut width = 0u32;
    let mut height = 0u32;
    while offset + 16 <= end {
        // SAFETY: `offset` is bounded by the pod size.
        let key = read_u32(ptr, offset);
        let value_ptr = offset + 8;
        // SAFETY: the property value pod header is inside the object.
        let value_size = read_u32(ptr, value_ptr) as usize;
        // SAFETY: same as above.
        let value_type = read_u32(ptr, value_ptr + 4);
        if key == SPA_FORMAT_VIDEO_FORMAT {
            if value_type == SPA_TYPE_ID {
                // SAFETY: Id pod body holds one u32.
                format = Some(read_u32(ptr, value_ptr + 8));
            } else if value_type == SPA_TYPE_CHOICE {
                // SAFETY: choice child type is at +20 and the first Id value at +24.
                if read_u32(ptr, value_ptr + 20) == SPA_TYPE_ID {
                    format = Some(read_u32(ptr, value_ptr + 24));
                }
            }
        } else if key == SPA_FORMAT_VIDEO_SIZE {
            if value_type == SPA_TYPE_RECTANGLE {
                width = read_u32(ptr, value_ptr + 8);
                height = read_u32(ptr, value_ptr + 12);
            } else if value_type == SPA_TYPE_CHOICE
                && read_u32(ptr, value_ptr + 20) == SPA_TYPE_RECTANGLE
            {
                width = read_u32(ptr, value_ptr + 24);
                height = read_u32(ptr, value_ptr + 28);
            }
        }
        let step = 8usize.checked_add(align8(8usize.checked_add(value_size)?))?;
        offset = offset.checked_add(step)?;
    }
    let format = PixelFormat::from_spa(format?)?;
    if width == 0 || height == 0 || width > 16_384 || height > 16_384 {
        return None;
    }
    Some(VideoFormat {
        format,
        width,
        height,
    })
}
