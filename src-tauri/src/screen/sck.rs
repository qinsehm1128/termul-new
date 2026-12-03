//! macOS ScreenCaptureKit capture backend (12.3+), with graceful fallback.
//!
//! The heavy lifting lives in `sck_bridge.m`, compiled by `build.rs`. This
//! module owns the retained `CVPixelBuffer` handoff and the pure geometry
//! helpers that are unit-tested on every platform. When the bridge is not
//! available (no `clang` at build time, pre-12.3 macOS, or a failed stream
//! start) callers fall back to the `xcap` path unchanged.

use super::ScreenError;

/// True when this build includes the native ScreenCaptureKit bridge. The
/// runtime 12.3+/permission check happens when a stream is created and is
/// reported through the `cursor_hidden` flag / capture fallback.
pub fn available() -> bool {
    cfg!(all(target_os = "macos", not(sck_missing)))
}

/// Pure: parse a stable display id (`macos:<CGDirectDisplayID>`) into the
/// numeric id ScreenCaptureKit expects.
pub fn parse_display_id(display_id: &str) -> Option<u32> {
    display_id
        .strip_prefix("macos:")
        .and_then(|rest| rest.parse::<u32>().ok())
        .filter(|id| *id != 0)
}

/// Pure: even, aspect-preserving target size capped at `max_width` (never
/// upscales). ScreenCaptureKit scales in hardware, so this is the only place
/// the geometry is computed.
pub fn target_size(pixel_width: u32, pixel_height: u32, max_width: u32) -> Option<(u32, u32)> {
    if pixel_width == 0 || pixel_height == 0 || max_width == 0 {
        return None;
    }
    let scaled_width = pixel_width.min(max_width).max(2);
    let scaled_height = ((u64::from(pixel_height) * u64::from(scaled_width))
        / u64::from(pixel_width))
    .max(2) as u32;
    // VideoToolbox requires even dimensions for both H.264 and HEVC.
    Some(((scaled_width & !1).max(2), (scaled_height & !1).max(2)))
}

#[cfg(all(target_os = "macos", not(sck_missing)))]
mod native {
    use super::ScreenError;
    use std::{
        ffi::{c_char, c_void},
        ptr,
    };

    #[repr(C)]
    struct RawFrame {
        pixel_buffer: *mut c_void,
        width: u32,
        height: u32,
    }

    const OK: i32 = 0;
    const NO_FRAME: i32 = 3;
    const RESET: i32 = 4;

    extern "C" {
        fn se_sck_create(
            display_id: u32,
            width: u32,
            height: u32,
            fps: u32,
            error_buffer: *mut c_char,
            error_capacity: usize,
        ) -> *mut c_void;
        fn se_sck_destroy(capture: *mut c_void);
        fn se_sck_display_id(capture: *const c_void) -> u32;
        fn se_sck_width(capture: *const c_void) -> u32;
        fn se_sck_height(capture: *const c_void) -> u32;
        fn se_sck_reset(capture: *mut c_void);
        fn se_sck_next_frame(capture: *mut c_void, timeout_ms: u32, out: *mut RawFrame) -> i32;
        fn CFRelease(cf: *const c_void);
    }

    /// A retained BGRA `CVPixelBuffer` delivered by ScreenCaptureKit. Never
    /// copied: the pointer is handed straight to VideoToolbox.
    pub struct CapturedBuffer {
        raw: *mut c_void,
        width: u32,
        height: u32,
    }

    // The buffer is a +1 retained CF object owned solely by this value; moving
    // it to the capture thread is safe and there is no shared access.
    unsafe impl Send for CapturedBuffer {}

    impl CapturedBuffer {
        pub fn as_ptr(&self) -> *mut objc2_core_video::CVPixelBuffer {
            self.raw as *mut objc2_core_video::CVPixelBuffer
        }

        pub fn width(&self) -> u32 {
            self.width
        }

        pub fn height(&self) -> u32 {
            self.height
        }
    }

    impl Drop for CapturedBuffer {
        fn drop(&mut self) {
            if !self.raw.is_null() {
                unsafe { CFRelease(self.raw) };
            }
        }
    }

    pub enum Poll {
        Frame(CapturedBuffer),
        Timeout,
        Reset,
    }

    /// Owns a running SCStream. Dropping it stops the stream synchronously.
    pub struct SckCapture {
        handle: *mut c_void,
    }

    // The bridge serializes every access with its own locks; the handle is only
    // used from the owning capture thread.
    unsafe impl Send for SckCapture {}

    impl SckCapture {
        pub fn new(
            display_id: u32,
            width: u32,
            height: u32,
            fps: u32,
        ) -> Result<Self, ScreenError> {
            let mut error = [0 as c_char; 256];
            let handle = unsafe {
                se_sck_create(
                    display_id,
                    width,
                    height,
                    fps,
                    error.as_mut_ptr(),
                    error.len(),
                )
            };
            if handle.is_null() {
                let detail = unsafe { std::ffi::CStr::from_ptr(error.as_ptr()) }
                    .to_string_lossy()
                    .into_owned();
                return Err(ScreenError::CaptureFailed(format!("sck: {detail}")));
            }
            Ok(Self { handle })
        }

        pub fn display_id(&self) -> u32 {
            unsafe { se_sck_display_id(self.handle) }
        }

        pub fn dimensions(&self) -> (u32, u32) {
            unsafe { (se_sck_width(self.handle), se_sck_height(self.handle)) }
        }

        /// Discards any pending sample so a switch/keyframe never consumes a
        /// frame captured for the previous display.
        pub fn reset(&mut self) {
            unsafe { se_sck_reset(self.handle) }
        }

        /// Waits up to `timeout` for a frame newer than the last consumed one.
        /// ScreenCaptureKit only delivers on content changes, so a timeout is
        /// normal for a static desktop.
        pub fn next_frame(&mut self, timeout: std::time::Duration) -> Poll {
            let mut raw = RawFrame {
                pixel_buffer: ptr::null_mut(),
                width: 0,
                height: 0,
            };
            let timeout_ms = timeout.as_millis().min(u128::from(u32::MAX)) as u32;
            match unsafe { se_sck_next_frame(self.handle, timeout_ms, &mut raw) } {
                OK if !raw.pixel_buffer.is_null() => Poll::Frame(CapturedBuffer {
                    raw: raw.pixel_buffer,
                    width: raw.width,
                    height: raw.height,
                }),
                RESET => Poll::Reset,
                NO_FRAME | OK => Poll::Timeout,
                _ => Poll::Timeout,
            }
        }
    }

    impl Drop for SckCapture {
        fn drop(&mut self) {
            if !self.handle.is_null() {
                unsafe { se_sck_destroy(self.handle) };
            }
        }
    }
}

#[cfg(not(all(target_os = "macos", not(sck_missing))))]
mod native {
    use super::ScreenError;
    use std::time::Duration;

    pub struct CapturedBuffer;

    impl CapturedBuffer {
        pub fn width(&self) -> u32 {
            0
        }
        pub fn height(&self) -> u32 {
            0
        }
    }

    pub enum Poll {
        Frame(CapturedBuffer),
        Timeout,
        Reset,
    }

    pub struct SckCapture;

    impl SckCapture {
        pub fn new(
            _display_id: u32,
            _width: u32,
            _height: u32,
            _fps: u32,
        ) -> Result<Self, ScreenError> {
            Err(ScreenError::Unsupported)
        }
        pub fn display_id(&self) -> u32 {
            0
        }
        pub fn dimensions(&self) -> (u32, u32) {
            (0, 0)
        }
        pub fn reset(&mut self) {}
        pub fn next_frame(&mut self, _timeout: Duration) -> Poll {
            Poll::Timeout
        }
    }
}

pub use native::{CapturedBuffer, Poll, SckCapture};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn display_ids_parse_from_stable_macos_form() {
        assert_eq!(parse_display_id("macos:1"), Some(1));
        assert_eq!(parse_display_id("macos:4294967295"), Some(u32::MAX));
        assert_eq!(parse_display_id("macos:0"), None);
        assert_eq!(parse_display_id("windows:1"), None);
        assert_eq!(parse_display_id("macos:not-a-number"), None);
        assert_eq!(parse_display_id(""), None);
    }

    #[test]
    fn target_size_is_even_aspect_preserving_and_capped() {
        // Downscale a 4K panel to 1920 wide, keeping 16:9.
        assert_eq!(target_size(3840, 2160, 1920), Some((1920, 1080)));
        // Never upscale.
        assert_eq!(target_size(1280, 720, 1920), Some((1280, 720)));
        // Odd inputs are cropped to even dimensions in hardware.
        assert_eq!(target_size(1919, 1081, 1920), Some((1918, 1080)));
        // Very small targets still have encodeable even dimensions.
        assert_eq!(target_size(3840, 2160, 1), Some((2, 2)));
        // Degenerate geometry is rejected rather than guessed.
        assert_eq!(target_size(0, 2160, 1920), None);
        assert_eq!(target_size(1920, 0, 1920), None);
        assert_eq!(target_size(1920, 1080, 0), None);
        // The cap is never exceeded after rounding.
        let (w, _) = target_size(3841, 2161, 1920).unwrap();
        assert!(w <= 1920);
    }

    #[test]
    fn availability_matches_the_compiled_bridge() {
        // On a macOS build with `clang`, the native bridge is compiled in; on
        // every other target the pure fallback reports unavailable.
        #[cfg(all(target_os = "macos", not(sck_missing)))]
        assert!(available());
        #[cfg(not(all(target_os = "macos", not(sck_missing))))]
        assert!(!available());
    }
}
