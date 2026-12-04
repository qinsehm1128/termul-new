//! Blocking remote desktop engine. Transport/auth policy belongs to the host lane.
//!
//! `origin_*` are global desktop points; dimensions are physical pixels. macOS
//! uses Quartz points, while Windows injection translates to native physical
//! coordinates at its boundary. No pixels or input text are written to logs.
#![allow(dead_code, unused_imports)] // Consumed by the separately delivered host adapters.

mod codec;
pub(crate) mod audio;
pub(crate) mod cursor;
mod h264;
pub(crate) mod host_state;
pub(crate) mod image_clipboard;
mod input;
pub(crate) mod macos_actions;
pub mod sck;
mod stream;
mod topology;
pub(crate) mod virtual_display;

pub use codec::*;
pub use h264::*;
pub use input::*;
pub use stream::*;
pub use topology::*;

use image::{DynamicImage, RgbaImage};
use serde::{Deserialize, Serialize};
use std::io::Cursor;
use std::time::Instant;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DisplayInfo {
    /// Native monitor identity, never an enumeration index.
    pub id: String,
    pub name: String,
    pub pixel_width: u32,
    pub pixel_height: u32,
    pub scale: f64,
    pub origin_x: i32,
    pub origin_y: i32,
    pub is_primary: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScreenError {
    Unsupported,
    ScreenPermissionRequired,
    DisplayNotFound,
    CaptureFailed(String),
    InputPermissionRequired,
    InputFailed(String),
}

impl ScreenError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Unsupported => "SCREEN_UNSUPPORTED",
            Self::ScreenPermissionRequired => "SCREEN_PERMISSION_REQUIRED",
            Self::DisplayNotFound => "DISPLAY_NOT_FOUND",
            Self::CaptureFailed(_) => "CAPTURE_FAILED",
            Self::InputPermissionRequired => "INPUT_PERMISSION_REQUIRED",
            Self::InputFailed(_) => "INPUT_FAILED",
        }
    }
}

impl std::fmt::Display for ScreenError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.code())?;
        if let Self::CaptureFailed(detail) | Self::InputFailed(detail) = self {
            write!(f, ": {detail}")?;
        }
        Ok(())
    }
}

impl std::error::Error for ScreenError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageFormat {
    Jpeg { quality: u8 },
    Png,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CaptureOptions {
    pub max_width: u32,
    pub format: ImageFormat,
}

impl Default for CaptureOptions {
    fn default() -> Self {
        Self {
            max_width: 1920,
            format: ImageFormat::Jpeg { quality: 80 },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncodedImage {
    pub bytes: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub mime: &'static str,
}

/// No native capture dependencies are linked on Linux, including se-server.
/// A missing GUI session (headless/locked macOS) is not supported.
pub fn supported() -> bool {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        #[cfg(target_os = "macos")]
        if !crate::macos_permissions::desktop_session_active() {
            return false;
        }
        xcap::Monitor::all().is_ok_and(|monitors| !monitors.is_empty())
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        false
    }
}

pub fn list_displays() -> Result<Vec<DisplayInfo>, ScreenError> {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        #[cfg(target_os = "macos")]
        if !crate::macos_permissions::desktop_session_active() {
            return Err(ScreenError::Unsupported);
        }
        let monitors = xcap::Monitor::all().map_err(capture_error)?;
        if monitors.is_empty() {
            return Err(ScreenError::Unsupported);
        }
        monitors.iter().map(display_info).collect()
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Err(ScreenError::Unsupported)
    }
}

/// Physical pixel dimensions of an enumerated display. ScreenCaptureKit works
/// in pixels, so the streaming path resolves geometry from the same
/// `DisplayInfo` values the client sees.
pub(crate) fn display_pixel_size(display_id: &str) -> Result<(u32, u32), ScreenError> {
    list_displays()?
        .into_iter()
        .find(|display| display.id == display_id)
        .map(|display| (display.pixel_width, display.pixel_height))
        .ok_or(ScreenError::DisplayNotFound)
}

/// Maximum UTF-8 payload for one clipboard sync (256 KiB). Enforced on both
/// directions at the transport boundary.
pub const MAX_CLIPBOARD_BYTES: usize = 256 * 1024;

/// True when `text` fits the bounded clipboard wire payload. Length is UTF-8
/// bytes, not characters, so multi-byte text cannot bypass the cap.
pub fn clipboard_payload_within_limit(text: &str) -> bool {
    text.len() <= MAX_CLIPBOARD_BYTES
}

/// Stable non-cryptographic fingerprint used only to suppress clipboard echo
/// loops. The clipboard text itself is never logged or persisted.
pub fn clipboard_fingerprint(text: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    text.hash(&mut hasher);
    hasher.finish()
}

/// Host clipboard abstraction, injectable so transports can be exercised
/// without touching the real pasteboard.
pub trait Clipboard: Send + Sync {
    fn read_text(&self) -> Result<String, ScreenError>;
    fn write_text(&self, text: &str) -> Result<(), ScreenError>;
}

/// Real host clipboard. macOS shells out to `pbpaste`/`pbcopy` because both are
/// TCC-free, available on every supported macOS version, and cannot leave a
/// dangling NSPasteboard owner. No other platform is supported today.
pub struct SystemClipboard;

impl Clipboard for SystemClipboard {
    fn read_text(&self) -> Result<String, ScreenError> {
        #[cfg(target_os = "macos")]
        {
            let output = std::process::Command::new("pbpaste")
                .output()
                .map_err(|error| ScreenError::InputFailed(format!("clipboard read: {error}")))?;
            if !output.status.success() {
                return Err(ScreenError::InputFailed("clipboard read failed".into()));
            }
            if output.stdout.len() > MAX_CLIPBOARD_BYTES {
                return Err(ScreenError::InputFailed("clipboard text too large".into()));
            }
            String::from_utf8(output.stdout)
                .map_err(|_| ScreenError::InputFailed("clipboard text is not utf-8".into()))
        }
        #[cfg(not(target_os = "macos"))]
        {
            Err(ScreenError::Unsupported)
        }
    }

    fn write_text(&self, text: &str) -> Result<(), ScreenError> {
        #[cfg(target_os = "macos")]
        {
            use std::io::Write;
            if !clipboard_payload_within_limit(text) {
                return Err(ScreenError::InputFailed("clipboard text too large".into()));
            }
            let mut child = std::process::Command::new("pbcopy")
                .stdin(std::process::Stdio::piped())
                .spawn()
                .map_err(|error| ScreenError::InputFailed(format!("clipboard write: {error}")))?;
            if let Some(mut stdin) = child.stdin.take() {
                stdin.write_all(text.as_bytes()).map_err(|error| {
                    ScreenError::InputFailed(format!("clipboard write: {error}"))
                })?;
            }
            let status = child
                .wait()
                .map_err(|error| ScreenError::InputFailed(format!("clipboard write: {error}")))?;
            if !status.success() {
                return Err(ScreenError::InputFailed("clipboard write failed".into()));
            }
            Ok(())
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = text;
            Err(ScreenError::Unsupported)
        }
    }
}

/// macOS reports `CGDisplayBounds` in points, already rotated to the current
/// orientation. `CGDisplayModeGetPixelWidth`/`Height` describe the mode's pixel
/// dimensions, which may still be in the panel's native (unrotated) order, and
/// the NSScreen-derived scale divides those by rotated point bounds. That
/// combination makes a portrait (rotated) Retina monitor report ~3.5x instead
/// of 2x and skews `pixel_width`/`pixel_height`. Orient the mode pixels to the
/// bounds aspect ratio, then derive the scale from the oriented width.
fn oriented_pixel_geometry(
    bounds_width: f64,
    bounds_height: f64,
    mode_pixel_width: u32,
    mode_pixel_height: u32,
) -> Option<(u32, u32, f64)> {
    if !bounds_width.is_finite()
        || !bounds_height.is_finite()
        || bounds_width <= 0.0
        || bounds_height <= 0.0
        || mode_pixel_width == 0
        || mode_pixel_height == 0
    {
        return None;
    }
    let mut pixel_width = mode_pixel_width;
    let mut pixel_height = mode_pixel_height;
    let bounds_portrait = bounds_height > bounds_width;
    let pixels_portrait = pixel_height > pixel_width;
    if bounds_portrait != pixels_portrait && pixel_width != pixel_height {
        std::mem::swap(&mut pixel_width, &mut pixel_height);
    }
    let scale = f64::from(pixel_width) / bounds_width;
    if !scale.is_finite() || scale <= 0.0 {
        return None;
    }
    Some((pixel_width, pixel_height, scale))
}

#[cfg(target_os = "macos")]
#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGDisplayCopyDisplayMode(display: u32) -> *mut std::ffi::c_void;
    fn CGDisplayModeGetPixelWidth(mode: *mut std::ffi::c_void) -> usize;
    fn CGDisplayModeGetPixelHeight(mode: *mut std::ffi::c_void) -> usize;
    fn CGDisplayModeRelease(mode: *mut std::ffi::c_void);
}

#[cfg(target_os = "macos")]
fn macos_mode_pixels(display_id: u32) -> Option<(u32, u32)> {
    // `CGDisplayCopyDisplayMode` returns a +1 mode only while the display is
    // active; a null mode means "fall back to xcap's point geometry".
    let mode = unsafe { CGDisplayCopyDisplayMode(display_id) };
    if mode.is_null() {
        return None;
    }
    let width = unsafe { CGDisplayModeGetPixelWidth(mode) };
    let height = unsafe { CGDisplayModeGetPixelHeight(mode) };
    unsafe { CGDisplayModeRelease(mode) };
    u32::try_from(width).ok().zip(u32::try_from(height).ok())
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn capture_error(error: impl std::fmt::Display) -> ScreenError {
    ScreenError::CaptureFailed(error.to_string())
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn display_info(monitor: &xcap::Monitor) -> Result<DisplayInfo, ScreenError> {
    let name = monitor.name().map_err(capture_error)?;
    let xcap_scale = f64::from(monitor.scale_factor().map_err(capture_error)?);
    let bounds_width = monitor.width().map_err(capture_error)?;
    let bounds_height = monitor.height().map_err(capture_error)?;
    // xcap's macOS CGDisplayBounds uses points; GDI dimensions are pixels.
    #[cfg(target_os = "macos")]
    let display_id = monitor.id().map_err(capture_error)?;
    #[cfg(target_os = "macos")]
    let id = format!("macos:{display_id}");
    // Windows Monitor::id is derived from a pointer; the device name is stable
    // across enumerations and does not truncate a 64-bit HMONITOR.
    #[cfg(target_os = "windows")]
    let id = format!("windows:{name}");
    #[cfg(target_os = "macos")]
    let (width, height, scale) = {
        let fallback = || {
            (
                (f64::from(bounds_width) * xcap_scale).round() as u32,
                (f64::from(bounds_height) * xcap_scale).round() as u32,
                xcap_scale,
            )
        };
        macos_mode_pixels(display_id)
            .and_then(|(pixel_width, pixel_height)| {
                oriented_pixel_geometry(
                    f64::from(bounds_width),
                    f64::from(bounds_height),
                    pixel_width,
                    pixel_height,
                )
            })
            .unwrap_or_else(fallback)
    };
    #[cfg(target_os = "windows")]
    let (width, height, scale) = (bounds_width, bounds_height, xcap_scale);
    if !scale.is_finite() || scale <= 0.0 {
        return Err(ScreenError::CaptureFailed("invalid monitor scale".into()));
    }
    Ok(DisplayInfo {
        id,
        name,
        pixel_width: width,
        pixel_height: height,
        scale,
        origin_x: monitor.x().map_err(capture_error)?,
        origin_y: monitor.y().map_err(capture_error)?,
        is_primary: monitor.is_primary().map_err(capture_error)?,
    })
}

/// Capture, resize and encode synchronously. Use `capture_async` in async hosts.
pub fn capture(display_id: &str, opts: CaptureOptions) -> Result<EncodedImage, ScreenError> {
    let started = Instant::now();
    let result = (|| {
        if !cfg!(any(target_os = "macos", target_os = "windows")) {
            return Err(ScreenError::Unsupported);
        }
        validate_options(opts)?;
        let frame = capture_raw(display_id, opts.max_width)?;
        encode_image(&frame, opts.format)
    })();
    log::info!(
        "operation=desktop_capture stable_code={} duration_ms={}",
        result
            .as_ref()
            .map_or_else(|error: &ScreenError| error.code(), |_| "OK"),
        started.elapsed().as_millis()
    );
    result
}

fn validate_options(opts: CaptureOptions) -> Result<(), ScreenError> {
    if opts.max_width == 0 || opts.max_width > 8192 {
        return Err(ScreenError::CaptureFailed(
            "max_width must be in 1..=8192".into(),
        ));
    }
    if matches!(
        opts.format,
        ImageFormat::Jpeg {
            quality: 0 | 101..=255
        }
    ) {
        return Err(ScreenError::CaptureFailed(
            "JPEG quality must be in 1..=100".into(),
        ));
    }
    Ok(())
}

/// Internal raw-frame path shared with the streaming worker; no async runtime
/// thread is blocked. Every call re-enumerates the requested native monitor.
pub(super) fn capture_raw(display_id: &str, max_width: u32) -> Result<RgbaImage, ScreenError> {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        if !(1..=8192).contains(&max_width) {
            return Err(ScreenError::CaptureFailed("invalid max_width".into()));
        }
        #[cfg(target_os = "macos")]
        {
            if !crate::macos_permissions::desktop_session_active() {
                return Err(ScreenError::Unsupported);
            }
            if !crate::macos_permissions::ensure_desktop_capture_access() {
                return Err(ScreenError::ScreenPermissionRequired);
            }
        }
        let monitors = xcap::Monitor::all().map_err(capture_error)?;
        if monitors.is_empty() {
            return Err(ScreenError::Unsupported);
        }
        for monitor in monitors {
            if display_info(&monitor)?.id == display_id {
                let frame = monitor.capture_image().map_err(capture_error)?;
                return downscale(frame, max_width);
            }
        }
        Err(ScreenError::DisplayNotFound)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (display_id, max_width);
        Err(ScreenError::Unsupported)
    }
}

fn downscale(frame: RgbaImage, max_width: u32) -> Result<RgbaImage, ScreenError> {
    if frame.width() == 0 || frame.height() == 0 || max_width == 0 {
        return Err(ScreenError::CaptureFailed(
            "empty image or invalid width".into(),
        ));
    }
    if frame.width() <= max_width {
        return Ok(frame);
    }
    let height = ((u64::from(frame.height()) * u64::from(max_width)) / u64::from(frame.width()))
        .max(1) as u32;
    Ok(image::imageops::resize(
        &frame,
        max_width,
        height,
        image::imageops::FilterType::Triangle,
    ))
}

fn encode_image(frame: &RgbaImage, format: ImageFormat) -> Result<EncodedImage, ScreenError> {
    let mut bytes = Vec::new();
    let mime = match format {
        ImageFormat::Jpeg { quality } => {
            let rgb = DynamicImage::ImageRgba8(frame.clone()).into_rgb8();
            image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, quality)
                .encode_image(&rgb)
                .map_err(|e| ScreenError::CaptureFailed(e.to_string()))?;
            "image/jpeg"
        }
        ImageFormat::Png => {
            DynamicImage::ImageRgba8(frame.clone())
                .write_to(&mut Cursor::new(&mut bytes), image::ImageFormat::Png)
                .map_err(|e| ScreenError::CaptureFailed(e.to_string()))?;
            "image/png"
        }
    };
    Ok(EncodedImage {
        bytes,
        width: frame.width(),
        height: frame.height(),
        mime,
    })
}

pub async fn capture_async(
    display_id: String,
    opts: CaptureOptions,
) -> Result<EncodedImage, ScreenError> {
    tokio::task::spawn_blocking(move || capture(&display_id, opts))
        .await
        .map_err(|e| ScreenError::CaptureFailed(format!("capture worker: {e}")))?
}

pub async fn list_displays_async() -> Result<Vec<DisplayInfo>, ScreenError> {
    tokio::task::spawn_blocking(list_displays)
        .await
        .map_err(|e| ScreenError::CaptureFailed(format!("display worker: {e}")))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_and_stable_codes() {
        assert_eq!(CaptureOptions::default().max_width, 1920);
        for (error, code) in [
            (ScreenError::Unsupported, "SCREEN_UNSUPPORTED"),
            (
                ScreenError::ScreenPermissionRequired,
                "SCREEN_PERMISSION_REQUIRED",
            ),
            (ScreenError::DisplayNotFound, "DISPLAY_NOT_FOUND"),
            (ScreenError::CaptureFailed("test".into()), "CAPTURE_FAILED"),
            (
                ScreenError::InputPermissionRequired,
                "INPUT_PERMISSION_REQUIRED",
            ),
            (ScreenError::InputFailed("test".into()), "INPUT_FAILED"),
        ] {
            assert_eq!(error.code(), code);
        }
    }

    #[test]
    fn portrait_and_landscape_scale_math_is_orientation_aware() {
        // Landscape Retina: mode pixels already match bounds orientation.
        assert_eq!(
            oriented_pixel_geometry(1920.0, 1080.0, 3840, 2160),
            Some((3840, 2160, 2.0))
        );
        // Portrait Retina with an unrotated (landscape) mode: swap to match
        // the rotated point bounds, otherwise scale becomes 3.55x and the
        // reported pixel height is skewed.
        assert_eq!(
            oriented_pixel_geometry(1080.0, 1920.0, 3840, 2160),
            Some((2160, 3840, 2.0))
        );
        // Portrait mode that is already oriented must not be swapped.
        assert_eq!(
            oriented_pixel_geometry(1080.0, 1920.0, 2160, 3840),
            Some((2160, 3840, 2.0))
        );
        // Non-Retina landscape.
        assert_eq!(
            oriented_pixel_geometry(1920.0, 1080.0, 1920, 1080),
            Some((1920, 1080, 1.0))
        );
        // Square panels are never swapped and still derive a scale.
        assert_eq!(
            oriented_pixel_geometry(100.0, 100.0, 200, 200),
            Some((200, 200, 2.0))
        );
        // Degenerate geometry never fabricates a scale.
        assert_eq!(oriented_pixel_geometry(0.0, 1080.0, 1920, 1080), None);
        assert_eq!(oriented_pixel_geometry(1920.0, 1080.0, 0, 1080), None);
        assert_eq!(
            oriented_pixel_geometry(f64::NAN, 1080.0, 1920, 1080),
            None
        );
    }

    #[test]
    fn clipboard_limit_counts_utf8_bytes_not_characters() {
        assert!(clipboard_payload_within_limit(&"a".repeat(
            MAX_CLIPBOARD_BYTES
        )));
        assert!(!clipboard_payload_within_limit(&"a".repeat(
            MAX_CLIPBOARD_BYTES + 1
        )));
        // "é" is two UTF-8 bytes, so this exceeds the byte cap while staying
        // below it in character count.
        let multibyte = "é".repeat(MAX_CLIPBOARD_BYTES / 2 + 1);
        assert!(!clipboard_payload_within_limit(&multibyte));
        assert_eq!(clipboard_fingerprint("same"), clipboard_fingerprint("same"));
        assert_ne!(
            clipboard_fingerprint("same"),
            clipboard_fingerprint("different")
        );
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn system_clipboard_is_explicitly_unsupported_off_macos() {
        assert!(SystemClipboard.read_text().is_err());
        assert!(SystemClipboard.write_text("text").is_err());
    }

    #[test]
    fn resize_preserves_aspect_and_never_upscales() {
        let frame = RgbaImage::new(400, 200);
        let small = downscale(frame, 100).unwrap();
        assert_eq!(small.dimensions(), (100, 50));
        assert_eq!(downscale(small, 1920).unwrap().dimensions(), (100, 50));
        assert!(downscale(RgbaImage::new(0, 0), 100).is_err());
    }

    #[test]
    fn image_encoders_produce_decodable_dimensions() {
        for format in [ImageFormat::Jpeg { quality: 80 }, ImageFormat::Png] {
            let encoded = encode_image(&RgbaImage::new(32, 16), format).unwrap();
            assert_eq!(image::load_from_memory(&encoded.bytes).unwrap().width(), 32);
            assert_eq!(encoded.height, 16);
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    #[tokio::test]
    async fn unsupported_platform_is_explicit() {
        assert!(!supported());
        assert_eq!(list_displays().unwrap_err().code(), "SCREEN_UNSUPPORTED");
        assert_eq!(
            capture("unknown", CaptureOptions::default())
                .unwrap_err()
                .code(),
            "SCREEN_UNSUPPORTED"
        );
        assert_eq!(
            capture_async("unknown".into(), CaptureOptions::default())
                .await
                .unwrap_err()
                .code(),
            "SCREEN_UNSUPPORTED"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "real Screen Recording TCC check; requires an unlocked macOS desktop"]
    fn real_capture_main_display() {
        let displays = list_displays().expect("real macOS GUI display enumeration");
        let main = displays
            .iter()
            .find(|d| d.is_primary)
            .expect("primary display");
        let image = capture(&main.id, CaptureOptions::default());
        match image {
            Ok(image) => {
                assert!(!image.bytes.is_empty());
                assert!(image.width > 0 && image.width <= 1920);
                println!(
                    "real capture OK: {}x{}, {} bytes, {}",
                    image.width,
                    image.height,
                    image.bytes.len(),
                    image.mime
                );
            }
            Err(error) => panic!(
                "real capture failed: {} (grant Screen Recording to the test host and retry)",
                error.code()
            ),
        }
    }
}
