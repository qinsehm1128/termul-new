//! H.264 (AVC) and H.265 (HEVC) encoding through macOS VideoToolbox.
//!
//! This module only turns an `RgbaImage` (or a hardware-retained
//! `CVPixelBuffer`) into an AVCC access unit plus parameter sets. Wire framing,
//! keyframe policy and packet validation live in [`super::codec`].
//! Hardware encoding is preferred but never required: when no
//! `VTCompressionSession` can be created the host advertises `codecs: ["jpeg"]`
//! and the JPEG path is unchanged. Frame bytes are never logged.
//!
//! Windows/Linux compile without VideoToolbox: every entry point is a stub that
//! reports the codec as unavailable.

use std::fmt;

/// Hardware video codec selected for a streaming session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VideoCodec {
    H264,
    Hevc,
}

impl VideoCodec {
    pub fn stream_codec(self) -> super::codec::StreamCodec {
        match self {
            Self::H264 => super::codec::StreamCodec::H264,
            Self::Hevc => super::codec::StreamCodec::Hevc,
        }
    }

    pub fn from_stream(codec: super::codec::StreamCodec) -> Option<Self> {
        match codec {
            super::codec::StreamCodec::H264 => Some(Self::H264),
            super::codec::StreamCodec::Hevc => Some(Self::Hevc),
            super::codec::StreamCodec::Jpeg => None,
        }
    }
}

/// One encoded H.264/HEVC access unit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncodedH264 {
    /// Codec that produced this access unit.
    pub codec: VideoCodec,
    /// True for an IDR sample; parameter sets are present only on keyframes.
    pub keyframe: bool,
    pub width: u32,
    pub height: u32,
    /// Raw VPS NAL without start code (HEVC keyframes only; empty for H.264).
    pub vps: Vec<u8>,
    /// Raw SPS NAL without start code (keyframes only).
    pub sps: Vec<u8>,
    /// Raw PPS NAL without start code (keyframes only).
    pub pps: Vec<u8>,
    /// AVCC sample: 4-byte big-endian NAL lengths, no start codes.
    pub sample: Vec<u8>,
    /// Long-term-reference acknowledgement token (`RequireLTRAcknowledgementToken`)
    /// when the encoder marked this frame as an LTR; `None` otherwise.
    pub ltr_token: Option<u64>,
    /// True for an LTR refresh frame: encoded against an acknowledged LTR, so
    /// it repairs the picture at P-frame size. Never set on an IDR.
    pub recovery: bool,
}

impl EncodedH264 {
    /// Packet payload for [`super::codec::H264Frame`]: SPS + PPS + sample.
    pub fn payload(&self) -> Vec<u8> {
        let mut payload = Vec::with_capacity(
            self.vps.len() + self.sps.len() + self.pps.len() + self.sample.len(),
        );
        payload.extend_from_slice(&self.vps);
        payload.extend_from_slice(&self.sps);
        payload.extend_from_slice(&self.pps);
        payload.extend_from_slice(&self.sample);
        payload
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum H264Error {
    /// No usable VideoToolbox encoder on this platform or machine.
    Unavailable,
    /// The session rejected this frame; the stream reports the boundary.
    Rejected(String),
}

impl H264Error {
    /// Log-safe reason: never contains frame bytes or tokens.
    pub fn reason(&self) -> String {
        match self {
            Self::Unavailable => "videotoolbox_unavailable".to_owned(),
            Self::Rejected(detail) => format!("rejected:{detail}"),
        }
    }
}

impl fmt::Display for H264Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.reason())
    }
}

impl std::error::Error for H264Error {}

/// Hardware/software encoder availability, probed lazily and cached.
///
/// The probe creates and tears down a real session, which is the only reliable
/// signal: framework presence alone does not guarantee a usable encoder.
pub fn available() -> bool {
    #[cfg(test)]
    if let Some(forced) = TEST_AVAILABILITY.with(std::cell::Cell::get) {
        return forced;
    }
    #[cfg(target_os = "macos")]
    {
        static AVAILABLE: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
        *AVAILABLE.get_or_init(|| match macos::probe(VideoCodec::H264) {
            Ok(()) => true,
            Err(reason) => {
                log::warn!("desktop_h264_unavailable reason={reason}");
                false
            }
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

/// HEVC (H.265) hardware/software encoder availability, probed once and cached.
pub fn available_hevc() -> bool {
    #[cfg(test)]
    if let Some(forced) = TEST_HEVC_AVAILABILITY.with(std::cell::Cell::get) {
        return forced;
    }
    #[cfg(target_os = "macos")]
    {
        static AVAILABLE: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
        *AVAILABLE.get_or_init(|| match macos::probe(VideoCodec::Hevc) {
            Ok(()) => true,
            Err(reason) => {
                log::warn!("desktop_hevc_unavailable reason={reason}");
                false
            }
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

#[cfg(test)]
thread_local! {
    static TEST_AVAILABILITY: std::cell::Cell<Option<bool>> = const { std::cell::Cell::new(None) };
    static TEST_HEVC_AVAILABILITY: std::cell::Cell<Option<bool>> =
        const { std::cell::Cell::new(None) };
}

/// Test-only override for the cached probe. Session starts run on the caller's
/// thread, so a thread-local value is enough and no parallel test is affected.
#[cfg(test)]
pub fn force_availability_for_tests(value: Option<bool>) -> Option<bool> {
    TEST_AVAILABILITY.with(|slot| slot.replace(value))
}

#[cfg(test)]
pub fn force_hevc_availability_for_tests(value: Option<bool>) -> Option<bool> {
    TEST_HEVC_AVAILABILITY.with(|slot| slot.replace(value))
}

/// Value advertised by `GET /remote/desktop/info`.
pub fn available_codecs() -> Vec<&'static str> {
    match (available_hevc(), available()) {
        (true, true) => vec!["hevc", "h264", "jpeg"],
        (true, false) => vec!["hevc", "jpeg"],
        (false, true) => vec!["h264", "jpeg"],
        (false, false) => vec!["jpeg"],
    }
}

/// Serializes VideoToolbox sessions across the lib test binary: parallel
/// encoders share the hardware and would make the throughput assertion flaky.
#[cfg(test)]
static TEST_ENCODER_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[cfg(test)]
pub(crate) fn lock_test_encoder() -> tokio::sync::MutexGuard<'static, ()> {
    TEST_ENCODER_LOCK.blocking_lock()
}

#[cfg(test)]
pub(crate) async fn lock_test_encoder_async() -> tokio::sync::MutexGuard<'static, ()> {
    TEST_ENCODER_LOCK.lock().await
}

/// H.264 requires even dimensions; odd capture sizes lose the last column/row.
pub fn even_dimension(value: u32) -> u32 {
    value & !1
}

/// True when a capture of `width`x`height` can be encoded at all.
pub fn can_encode(width: u32, height: u32) -> bool {
    even_dimension(width) > 0 && even_dimension(height) > 0
}

/// `DataRateLimits` steady-state byte budget: kbps -> bytes/second (÷8) with
/// 25% headroom. The second array element is a one-second window.
fn data_rate_limit_bytes(bitrate_kbps: u32) -> f64 {
    let bytes_per_second = f64::from(bitrate_kbps.max(1)) * 125.0;
    bytes_per_second * 1.25
}

pub struct H264Encoder {
    #[cfg(target_os = "macos")]
    inner: macos::Encoder,
    width: u32,
    height: u32,
    codec: VideoCodec,
}

impl H264Encoder {
    /// Creates an H.264 session at the given capture size (cropped to even dimensions).
    pub fn new(width: u32, height: u32, bitrate_kbps: u32, fps: u32) -> Result<Self, H264Error> {
        Self::new_with_codec(VideoCodec::H264, width, height, bitrate_kbps, fps)
    }

    /// Creates a session for `codec` at the given capture size (cropped to
    /// even dimensions; VideoToolbox requires both codecs to be even).
    pub fn new_with_codec(
        codec: VideoCodec,
        width: u32,
        height: u32,
        bitrate_kbps: u32,
        fps: u32,
    ) -> Result<Self, H264Error> {
        let width = even_dimension(width);
        let height = even_dimension(height);
        if width == 0 || height == 0 {
            return Err(H264Error::Rejected("empty_dimensions".into()));
        }
        #[cfg(target_os = "macos")]
        {
            let inner = macos::Encoder::new(codec, width, height, bitrate_kbps, fps.max(1))?;
            Ok(Self {
                inner,
                width,
                height,
                codec,
            })
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (codec, bitrate_kbps, fps);
            Err(H264Error::Unavailable)
        }
    }

    /// Even dimensions this session encodes; callers recreate on changes.
    pub fn dimensions(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    /// Codec this session encodes.
    pub fn codec(&self) -> VideoCodec {
        self.codec
    }

    /// Updates the live session bitrate in kbps without recreating the socket
    /// or the encoder. Returns `Unavailable` when no VideoToolbox session exists.
    pub fn set_bitrate(&mut self, bitrate_kbps: u32) -> Result<(), H264Error> {
        #[cfg(target_os = "macos")]
        {
            self.inner.set_bitrate(bitrate_kbps)
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = bitrate_kbps;
            Err(H264Error::Unavailable)
        }
    }

    /// True when this session can emit long-term-reference frames and refreshes.
    pub fn ltr_enabled(&self) -> bool {
        #[cfg(target_os = "macos")]
        {
            self.inner.ltr_enabled()
        }
        #[cfg(not(target_os = "macos"))]
        {
            false
        }
    }

    /// Encodes one frame. `force_keyframe` requests an IDR. `force_ltr_refresh`
    /// requests a P-sized repair frame against an acknowledged long-term
    /// reference; it is ignored (the frame encodes normally) when the session
    /// has no LTR support, and an IDR always wins over a refresh. `acked` is
    /// the cumulative set of tokens the client has confirmed and is attached to
    /// every frame. Returns `None` when VideoToolbox dropped the frame.
    pub fn encode(
        &mut self,
        image: &image::RgbaImage,
        force_keyframe: bool,
        force_ltr_refresh: bool,
        acked: &[u64],
    ) -> Result<Option<EncodedH264>, H264Error> {
        let (width, height) = image.dimensions();
        if width < self.width || height < self.height {
            return Err(H264Error::Rejected("capture_smaller_than_session".into()));
        }
        #[cfg(target_os = "macos")]
        {
            self.inner.encode(
                image,
                self.width,
                self.height,
                force_keyframe,
                force_ltr_refresh,
                acked,
            )
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (image, force_keyframe, force_ltr_refresh, acked);
            Err(H264Error::Unavailable)
        }
    }

    /// Encodes a hardware-retained `CVPixelBuffer` (BGRA, from ScreenCaptureKit)
    /// without any CPU copy or resize. `buffer` must stay valid for the call;
    /// VideoToolbox retains it internally. Only available on macOS.
    #[cfg(target_os = "macos")]
    pub fn encode_pixel_buffer(
        &mut self,
        buffer: *mut objc2_core_video::CVPixelBuffer,
        force_keyframe: bool,
        force_ltr_refresh: bool,
        acked: &[u64],
    ) -> Result<Option<EncodedH264>, H264Error> {
        if buffer.is_null() {
            return Err(H264Error::Rejected("null_pixel_buffer".into()));
        }
        self.inner
            .encode_pixel_buffer(buffer, force_keyframe, force_ltr_refresh, acked)
    }

    /// Non-macOS stub so cross-platform call sites compile unchanged.
    #[cfg(not(target_os = "macos"))]
    pub fn encode_pixel_buffer(
        &mut self,
        _buffer: *mut std::ffi::c_void,
        _force_keyframe: bool,
        _force_ltr_refresh: bool,
        _acked: &[u64],
    ) -> Result<Option<EncodedH264>, H264Error> {
        Err(H264Error::Unavailable)
    }
}

/// Whether the encoder for `codec` supports long-term reference frames.
///
/// Probed once per codec through `VTCopySupportedPropertyDictionaryForEncoder`
/// with the same low-latency specification the session will use, so the answer
/// is known before any encoder exists (`meta.features` is computed from it).
/// Always `false` when `SE_DESKTOP_LTR=0`, when the OS lacks the LTR symbols,
/// or on non-macOS targets.
pub fn ltr_supported(codec: VideoCodec) -> bool {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = codec;
        false
    }
    #[cfg(target_os = "macos")]
    {
        if ltr_disabled_by_env() {
            return false;
        }
        // Probed once per codec: the answer is fixed for the process, and
        // `info`/`start` ask on every request.
        static CACHE: std::sync::OnceLock<std::sync::Mutex<[Option<bool>; 2]>> =
            std::sync::OnceLock::new();
        let cache = CACHE.get_or_init(|| std::sync::Mutex::new([None; 2]));
        let index = match codec {
            VideoCodec::H264 => 0usize,
            VideoCodec::Hevc => 1usize,
        };
        if let Ok(guard) = cache.lock() {
            if let Some(supported) = guard[index] {
                return supported;
            }
        }
        let supported = macos::probe_ltr(codec);
        if let Ok(mut guard) = cache.lock() {
            guard[index] = Some(supported);
        }
        supported
    }
}

/// `SE_DESKTOP_LTR=0` disables long-term references (the rollback switch).
/// Read once; the process does not re-read it on a live stream.
fn ltr_disabled_by_env() -> bool {
    static DISABLED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *DISABLED.get_or_init(|| std::env::var("SE_DESKTOP_LTR").is_ok_and(|value| value.trim() == "0"))
}

/// RGB A row copy used by [`macos`]; pure so it is testable with a synthetic
/// stride. `source_stride` and `destination_stride` are bytes per row and
/// must both be at least `width * 4`; destination padding is left untouched
/// so a padded row never overwrites the previous row's tail.
fn copy_rgba_to_bgra(
    source: &[u8],
    source_stride: usize,
    destination: &mut [u8],
    destination_stride: usize,
    width: usize,
    height: usize,
) -> Result<(), H264Error> {
    let row_bytes = width
        .checked_mul(4)
        .ok_or_else(|| H264Error::Rejected("invalid_pixel_buffer_layout".into()))?;
    if width == 0 || height == 0 || row_bytes == 0 {
        return Err(H264Error::Rejected("invalid_pixel_buffer_layout".into()));
    }
    if source_stride < row_bytes || destination_stride < row_bytes {
        return Err(H264Error::Rejected("invalid_pixel_buffer_layout".into()));
    }
    let source_bytes = (height - 1)
        .checked_mul(source_stride)
        .and_then(|n| n.checked_add(row_bytes))
        .ok_or_else(|| H264Error::Rejected("invalid_pixel_buffer_layout".into()))?;
    let destination_bytes = (height - 1)
        .checked_mul(destination_stride)
        .and_then(|n| n.checked_add(row_bytes))
        .ok_or_else(|| H264Error::Rejected("invalid_pixel_buffer_layout".into()))?;
    if source.len() < source_bytes || destination.len() < destination_bytes {
        return Err(H264Error::Rejected("invalid_pixel_buffer_layout".into()));
    }
    for row in 0..height {
        let source_start = row * source_stride;
        let destination_start = row * destination_stride;
        let src = &source[source_start..source_start + row_bytes];
        let dst = &mut destination[destination_start..destination_start + row_bytes];
        for (pixel, out) in src.chunks_exact(4).zip(dst.chunks_exact_mut(4)) {
            // RGBA -> BGRA.
            out[0] = pixel[2];
            out[1] = pixel[1];
            out[2] = pixel[0];
            out[3] = pixel[3];
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
mod macos {
    use super::{EncodedH264, H264Error};
    use image::RgbaImage;
    use objc2_core_foundation::{
        CFArray, CFBoolean, CFDictionary, CFNumber, CFRetained, CFString, CFType,
    };
    use objc2_core_media::{
        kCMSampleAttachmentKey_NotSync, CMBlockBuffer, CMFormatDescription, CMSampleBuffer,
    };
    use objc2_core_video::{kCVPixelFormatType_32BGRA, CVPixelBuffer, CVPixelBufferLockFlags};
    use std::{
        ffi::c_void,
        ptr::{self, NonNull},
        sync::{
            atomic::{AtomicU64, Ordering},
            Mutex,
        },
    };

    type OSStatus = i32;
    type CFTypeRef = *const c_void;
    type VTCompressionSessionRef = *mut c_void;
    type CMSampleBufferRef = *mut c_void;
    type CMImageBufferRef = *const c_void;

    const K_CM_VIDEO_CODEC_TYPE_H264: u32 = 0x6176_6331; // 'avc1'
    const K_CM_VIDEO_CODEC_TYPE_HEVC: u32 = 0x6876_6331; // 'hvc1'
    /// Hard cap for one access unit; a 4K keyframe is well below this.
    const MAX_SAMPLE_BYTES: usize = 16 * 1024 * 1024;
    const AVCC_HEADER_BYTES: i32 = 4;

    /// C `CMTime` layout (value/timescale = seconds).
    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CMTime {
        value: i64,
        timescale: i32,
        flags: u32,
        epoch: i64,
    }

    impl CMTime {
        fn seconds(value: i64, timescale: i32) -> Self {
            Self {
                value,
                timescale,
                flags: 1, // kCMTimeFlags_Valid
                epoch: 0,
            }
        }

        fn invalid() -> Self {
            Self::default()
        }
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRetain(cf: CFTypeRef) -> CFTypeRef;
        fn CFRelease(cf: CFTypeRef);
        fn CFArrayGetCount(array: CFTypeRef) -> isize;
        fn CFArrayGetValueAtIndex(array: CFTypeRef, index: isize) -> *const c_void;
        fn CFDictionaryContainsKey(dict: CFTypeRef, key: CFTypeRef) -> u8;
        fn CFDictionaryGetValue(dict: CFTypeRef, key: CFTypeRef) -> CFTypeRef;
        fn CFNumberGetValue(number: CFTypeRef, the_type: i32, value_ptr: *mut c_void) -> u8;
    }

    /// `kCFNumberSInt64Type` for `CFNumberGetValue`.
    const K_CF_NUMBER_SINT64: i32 = 4;

    #[link(name = "VideoToolbox", kind = "framework")]
    extern "C" {
        static kVTCompressionPropertyKey_RealTime: *const CFString;
        static kVTCompressionPropertyKey_AllowFrameReordering: *const CFString;
        static kVTCompressionPropertyKey_ProfileLevel: *const CFString;
        static kVTCompressionPropertyKey_AverageBitRate: *const CFString;
        /// CFArray of [bytes per second, seconds]; a hard rate ceiling for the
        /// low-latency encoder. Present since macOS 10.8.
        static kVTCompressionPropertyKey_DataRateLimits: *const CFString;
        static kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration: *const CFString;
        static kVTCompressionPropertyKey_ExpectedFrameRate: *const CFString;
        /// Encoder-specification key (not a session property): hardware first.
        static kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder: *const CFString;
        static kVTProfileLevel_H264_High_AutoLevel: *const CFString;
        static kVTProfileLevel_H264_Main_AutoLevel: *const CFString;
        /// HEVC Main profile, automatic level. Present on every HEVC-capable
        /// macOS (10.13+), so a null value simply means "do not set a profile".
        static kVTProfileLevel_HEVC_Main_AutoLevel: *const CFString;
        static kVTEncodeFrameOptionKey_ForceKeyFrame: *const CFString;

        fn VTCompressionSessionCreate(
            allocator: CFTypeRef,
            width: i32,
            height: i32,
            codec_type: u32,
            encoder_specification: CFTypeRef,
            source_image_buffer_attributes: CFTypeRef,
            compressed_data_allocator: CFTypeRef,
            output_callback: Option<OutputCallback>,
            output_callback_ref_con: *mut c_void,
            compression_session_out: *mut VTCompressionSessionRef,
        ) -> OSStatus;
        fn VTCompressionSessionPrepareToEncodeFrames(session: VTCompressionSessionRef) -> OSStatus;
        fn VTSessionSetProperty(
            session: VTCompressionSessionRef,
            key: CFTypeRef,
            value: CFTypeRef,
        ) -> OSStatus;
        fn VTCompressionSessionEncodeFrame(
            session: VTCompressionSessionRef,
            image_buffer: *mut CVPixelBuffer,
            presentation_time_stamp: CMTime,
            duration: CMTime,
            frame_properties: CFTypeRef,
            source_frame_ref_con: *mut c_void,
            info_flags_out: *mut u32,
        ) -> OSStatus;
        fn VTCompressionSessionCompleteFrames(
            session: VTCompressionSessionRef,
            complete_until_presentation_time_stamp: CMTime,
        ) -> OSStatus;
        fn VTCompressionSessionInvalidate(session: VTCompressionSessionRef);
        /// macOS 10.13+. Builds the supported-property dictionary for the
        /// encoder that would be chosen for `codec_type`/`encoder_specification`.
        fn VTCopySupportedPropertyDictionaryForEncoder(
            width: i32,
            height: i32,
            codec_type: u32,
            encoder_specification: CFTypeRef,
            encoder_id_out: *mut CFTypeRef,
            supported_properties_out: *mut CFTypeRef,
        ) -> OSStatus;
    }

    /// VideoToolbox symbol names that are newer than this binary's deployment
    /// target. They are resolved with `dlsym(RTLD_DEFAULT, ..)` at runtime so
    /// an older macOS simply reports "unsupported" instead of aborting in dyld
    /// at launch (a Rust `extern static` is a strong reference).
    mod symbols {
        /// Encoder-specification hint: drop the normal VBV/rate-control delay
        /// (macOS 11.3). Some encoders on older macOS reject the key.
        pub const ENABLE_LOW_LATENCY_RATE_CONTROL: &str =
            "kVTVideoEncoderSpecification_EnableLowLatencyRateControl";
        /// Enable Long Term Reference frames during encoding (macOS 12.0).
        pub const ENABLE_LTR: &str = "kVTCompressionPropertyKey_EnableLTR";
        /// Per-frame CFArray of acknowledged LTR tokens (macOS 12.0).
        pub const ACKNOWLEDGED_LTR_TOKENS: &str = "kVTEncodeFrameOptionKey_AcknowledgedLTRTokens";
        /// Per-frame request for an LTR refresh frame (macOS 12.0).
        pub const FORCE_LTR_REFRESH: &str = "kVTEncodeFrameOptionKey_ForceLTRRefresh";
        /// Sample attachment carrying the LTR token (macOS 12.0).
        pub const REQUIRE_LTR_ACKNOWLEDGEMENT_TOKEN: &str =
            "kVTSampleAttachmentKey_RequireLTRAcknowledgementToken";
    }

    /// A framework `CFStringRef` constant. The symbol lives for the whole
    /// process, so sharing the raw pointer across threads is sound.
    #[derive(Clone, Copy, PartialEq, Eq)]
    struct Symbol(*const CFString);

    // SAFETY: the pointer targets an immutable framework constant that never
    // moves or is released for the lifetime of the process.
    unsafe impl Send for Symbol {}
    unsafe impl Sync for Symbol {}

    /// Resolves a VideoToolbox `CFStringRef` symbol by name. `None` when the
    /// running OS does not export it. The returned pointer is a framework
    /// constant with process lifetime; it is never released.
    fn load_symbol(name: &str) -> Option<Symbol> {
        let cstring = std::ffi::CString::new(name).ok()?;
        // SAFETY: `dlsym` with `RTLD_DEFAULT` only looks the symbol up; the
        // pointer it returns is a permanent framework constant.
        let pointer = unsafe {
            libc::dlsym(
                libc::RTLD_DEFAULT,
                cstring.as_ptr().cast::<std::ffi::c_char>(),
            )
        };
        if pointer.is_null() {
            return None;
        }
        // `dlsym` returns the address of the exported `CFStringRef` variable,
        // not the string itself: read the variable to get the constant.
        // SAFETY: the symbol is a `const CFStringRef` exported by VideoToolbox.
        let value = unsafe { *pointer.cast::<*const CFString>() };
        if value.is_null() {
            return None;
        }
        Some(Symbol(value))
    }

    /// Each optional symbol is resolved once per process.
    macro_rules! cached_symbol {
        ($fn_name:ident, $constant:ident) => {
            fn $fn_name() -> Option<Symbol> {
                static CELL: std::sync::OnceLock<Option<Symbol>> = std::sync::OnceLock::new();
                *CELL.get_or_init(|| load_symbol(symbols::$constant))
            }
        };
    }

    cached_symbol!(
        low_latency_rate_control_key,
        ENABLE_LOW_LATENCY_RATE_CONTROL
    );
    cached_symbol!(enable_ltr_key, ENABLE_LTR);
    cached_symbol!(acknowledged_ltr_tokens_key, ACKNOWLEDGED_LTR_TOKENS);
    cached_symbol!(force_ltr_refresh_key, FORCE_LTR_REFRESH);
    cached_symbol!(
        require_ltr_acknowledgement_token_key,
        REQUIRE_LTR_ACKNOWLEDGEMENT_TOKEN
    );

    type OutputCallback = unsafe extern "C" fn(
        output_callback_ref_con: *mut c_void,
        source_frame_ref_con: *mut c_void,
        status: OSStatus,
        info_flags: u32,
        sample_buffer: CMSampleBufferRef,
    );

    /// Retained sample buffers handed from the VT callback to the encoder thread.
    struct CallbackCtx {
        samples: Mutex<Vec<*mut c_void>>,
        dropped: AtomicU64,
    }

    // The raw pointers are CF objects retained by us; access is mutex-guarded.
    unsafe impl Send for CallbackCtx {}
    unsafe impl Sync for CallbackCtx {}

    unsafe extern "C" fn output_callback(
        ref_con: *mut c_void,
        _source: *mut c_void,
        status: OSStatus,
        _info_flags: u32,
        sample_buffer: CMSampleBufferRef,
    ) {
        if ref_con.is_null() {
            return;
        }
        let ctx = unsafe { &*(ref_con as *const CallbackCtx) };
        if status != 0 || sample_buffer.is_null() {
            ctx.dropped.fetch_add(1, Ordering::Relaxed);
            return;
        }
        // Retain before returning: VT owns the buffer only for this callback.
        unsafe { CFRetain(sample_buffer as CFTypeRef) };
        let mut queue = ctx
            .samples
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        queue.push(sample_buffer);
    }

    /// `[bytes_per_second * 1.25, 1.0]` as a CFArray of CFNumber, matching
    /// Apple's documented `kVTCompressionPropertyKey_DataRateLimits` shape.
    fn data_rate_limits(bitrate_kbps: u32) -> CFRetained<CFArray<CFNumber>> {
        let limit = CFNumber::new_f64(super::data_rate_limit_bytes(bitrate_kbps));
        let window = CFNumber::new_f64(1.0);
        let limit_ref: &CFNumber = &limit;
        let window_ref: &CFNumber = &window;
        CFArray::from_objects(&[limit_ref, window_ref])
    }

    pub(super) struct Encoder {
        session: VTCompressionSessionRef,
        ctx: Box<CallbackCtx>,
        fps: u32,
        frame_index: i64,
        codec: super::VideoCodec,
        /// True only when the session was created with the low-latency rate
        /// control specification (macOS 11.3+ encoder that accepted the key).
        /// Such sessions must not carry `DataRateLimits`: the combination makes
        /// the encoder drop frames on large scene changes (Sunshine).
        low_latency: bool,
        /// True when `EnableLTR` was accepted by this session.
        ltr_enabled: bool,
    }

    impl Encoder {
        pub(super) fn new(
            codec: super::VideoCodec,
            width: u32,
            height: u32,
            bitrate_kbps: u32,
            fps: u32,
        ) -> Result<Self, H264Error> {
            let codec_type = match codec {
                super::VideoCodec::H264 => K_CM_VIDEO_CODEC_TYPE_H264,
                super::VideoCodec::Hevc => K_CM_VIDEO_CODEC_TYPE_HEVC,
            };
            let mut ctx = Box::new(CallbackCtx {
                samples: Mutex::new(Vec::new()),
                dropped: AtomicU64::new(0),
            });
            // Prefer hardware, but never require it: a NULL/empty specification
            // would also let VT pick the software encoder.
            let hardware_key: &CFString =
                unsafe { &*kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder };
            let low_latency_key = low_latency_rate_control_key();
            let mut keys: Vec<&CFString> = vec![hardware_key];
            let mut values: Vec<&CFBoolean> = vec![CFBoolean::new(true)];
            if let Some(Symbol(low_latency_key)) = low_latency_key {
                // Best-effort hint: older macOS/encoders may not know the key.
                keys.push(unsafe { &*low_latency_key });
                values.push(CFBoolean::new(true));
            }
            let specification = CFDictionary::from_slices(keys.as_slice(), values.as_slice());
            let mut session: VTCompressionSessionRef = ptr::null_mut();
            let status = unsafe {
                VTCompressionSessionCreate(
                    ptr::null(),
                    width as i32,
                    height as i32,
                    codec_type,
                    CFRetained::as_ptr(&specification).as_ptr() as CFTypeRef,
                    ptr::null(),
                    ptr::null(),
                    Some(output_callback),
                    (&mut *ctx) as *mut CallbackCtx as *mut c_void,
                    &mut session,
                )
            };
            let mut low_latency = status == 0 && keys.len() > 1;
            let status = if status != 0 && keys.len() > 1 {
                // Some encoders on older macOS reject the low-latency hint.
                // Retry with hardware acceleration only so streaming still works.
                log::warn!("desktop_h264_low_latency_spec_unsupported status={status}");
                let fallback = CFDictionary::from_slices(&keys[..1], &values[..1]);
                unsafe {
                    VTCompressionSessionCreate(
                        ptr::null(),
                        width as i32,
                        height as i32,
                        codec_type,
                        CFRetained::as_ptr(&fallback).as_ptr() as CFTypeRef,
                        ptr::null(),
                        ptr::null(),
                        Some(output_callback),
                        (&mut *ctx) as *mut CallbackCtx as *mut c_void,
                        &mut session,
                    )
                };
                if status == 0 {
                    // The hardware-only fallback is not a low-latency session.
                    low_latency = false;
                }
                status
            } else {
                status
            };
            if status != 0 || session.is_null() {
                return Err(H264Error::Rejected(format!(
                    "VTCompressionSessionCreate(status={status})"
                )));
            }
            let mut encoder = Self {
                session,
                ctx,
                fps,
                frame_index: 0,
                codec,
                low_latency,
                ltr_enabled: false,
            };
            if let Err(error) = encoder.configure(bitrate_kbps) {
                // Explicit teardown nulls the session so Drop does not release it twice.
                encoder.drop_session();
                return Err(error);
            }
            Ok(encoder)
        }

        /// True when the session accepted `EnableLTR`; LTR frame options are
        /// only meaningful on such a session.
        pub(super) fn ltr_enabled(&self) -> bool {
            self.ltr_enabled
        }

        fn configure(&mut self, bitrate_kbps: u32) -> Result<(), H264Error> {
            let mut failures = Vec::new();
            let mut set = |key: *const CFString, value: CFTypeRef, name: &str| {
                if key.is_null() {
                    return;
                }
                let status = unsafe { VTSessionSetProperty(self.session, key as CFTypeRef, value) };
                if status != 0 {
                    failures.push(format!("{name}:{status}"));
                }
            };
            let boolean = |value: bool| -> CFTypeRef {
                CFBoolean::new(value) as *const CFBoolean as CFTypeRef
            };
            set(
                unsafe { kVTCompressionPropertyKey_RealTime },
                boolean(true),
                "RealTime",
            );
            set(
                unsafe { kVTCompressionPropertyKey_AllowFrameReordering },
                boolean(false),
                "AllowFrameReordering",
            );
            let bitrate = CFNumber::new_i32((bitrate_kbps.max(1) * 1000) as i32);
            set(
                unsafe { kVTCompressionPropertyKey_AverageBitRate },
                CFRetained::as_ptr(&bitrate).as_ptr() as CFTypeRef,
                "AverageBitRate",
            );
            // Hard rate ceiling used by the low-latency rate controller. Best
            // effort: older encoders may report an error but AverageBitRate
            // still bounds the stream. A low-latency session must NOT set it
            // (see `low_latency`); the hardware-only fallback keeps it.
            if !self.low_latency {
                let limits = data_rate_limits(bitrate_kbps);
                set(
                    unsafe { kVTCompressionPropertyKey_DataRateLimits },
                    CFRetained::as_ptr(&limits).as_ptr() as CFTypeRef,
                    "DataRateLimits",
                );
            }
            let fps = CFNumber::new_i32(self.fps.max(1) as i32);
            set(
                unsafe { kVTCompressionPropertyKey_ExpectedFrameRate },
                CFRetained::as_ptr(&fps).as_ptr() as CFTypeRef,
                "ExpectedFrameRate",
            );
            let interval =
                CFNumber::new_i32(super::super::codec::H264_KEYFRAME_INTERVAL_SECONDS as i32);
            set(
                unsafe { kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration },
                CFRetained::as_ptr(&interval).as_ptr() as CFTypeRef,
                "MaxKeyFrameIntervalDuration",
            );
            // Long-term references: only a low-latency session whose encoder
            // advertises `EnableLTR` (probed per codec by `ltr_supported`, which
            // also honors the SE_DESKTOP_LTR=0 rollback switch) gets it, so a
            // session never carries an option its encoder rejects.
            self.ltr_enabled = false;
            if self.low_latency && super::ltr_supported(self.codec) {
                if let Some(Symbol(enable_ltr)) = enable_ltr_key() {
                    let status = unsafe {
                        VTSessionSetProperty(self.session, enable_ltr as CFTypeRef, boolean(true))
                    };
                    if status == 0 {
                        self.ltr_enabled = true;
                    } else {
                        failures.push(format!("EnableLTR:{status}"));
                    }
                }
            }
            match self.codec {
                super::VideoCodec::H264 => {
                    // High profile first; Main is the documented fallback on
                    // older GPUs.
                    let high = unsafe { kVTProfileLevel_H264_High_AutoLevel };
                    if !high.is_null() {
                        let status = unsafe {
                            VTSessionSetProperty(
                                self.session,
                                kVTCompressionPropertyKey_ProfileLevel as CFTypeRef,
                                high as CFTypeRef,
                            )
                        };
                        if status != 0 {
                            let main = unsafe { kVTProfileLevel_H264_Main_AutoLevel };
                            if !main.is_null() {
                                let status = unsafe {
                                    VTSessionSetProperty(
                                        self.session,
                                        kVTCompressionPropertyKey_ProfileLevel as CFTypeRef,
                                        main as CFTypeRef,
                                    )
                                };
                                if status != 0 {
                                    failures.push(format!("ProfileLevel:{status}"));
                                }
                            }
                        }
                    }
                }
                super::VideoCodec::Hevc => {
                    let main = unsafe { kVTProfileLevel_HEVC_Main_AutoLevel };
                    if !main.is_null() {
                        let status = unsafe {
                            VTSessionSetProperty(
                                self.session,
                                kVTCompressionPropertyKey_ProfileLevel as CFTypeRef,
                                main as CFTypeRef,
                            )
                        };
                        if status != 0 {
                            failures.push(format!("ProfileLevel:{status}"));
                        }
                    }
                }
            }
            // Rate control and profile hints are best-effort. RealTime and
            // frame reordering are mandatory for a low-latency stream.
            if let Some(fatal) = failures.iter().find(|entry| {
                entry.starts_with("RealTime") || entry.starts_with("AllowFrameReordering")
            }) {
                return Err(H264Error::Rejected(fatal.clone()));
            }
            if !failures.is_empty() {
                log::warn!(
                    "desktop_h264_property_fallback properties={}",
                    failures.join(",")
                );
            }
            let status = unsafe { VTCompressionSessionPrepareToEncodeFrames(self.session) };
            if status != 0 {
                return Err(H264Error::Rejected(format!(
                    "VTCompressionSessionPrepareToEncodeFrames(status={status})"
                )));
            }
            log::info!(
                "desktop_encoder_ltr enabled={} codec={} low_latency={}",
                self.ltr_enabled,
                self.codec.stream_codec().as_str(),
                self.low_latency
            );
            Ok(())
        }

        /// Applies a new target bitrate to an already-created session. Older
        /// encoders that reject live changes return `Rejected` so the stream
        /// logs the boundary and keeps the previous rate.
        pub(super) fn set_bitrate(&mut self, bitrate_kbps: u32) -> Result<(), H264Error> {
            if self.session.is_null() {
                return Err(H264Error::Rejected("session_closed".into()));
            }
            let bitrate = CFNumber::new_i32((bitrate_kbps.max(1) * 1000) as i32);
            let status = unsafe {
                VTSessionSetProperty(
                    self.session,
                    kVTCompressionPropertyKey_AverageBitRate as CFTypeRef,
                    CFRetained::as_ptr(&bitrate).as_ptr() as CFTypeRef,
                )
            };
            if status != 0 {
                return Err(H264Error::Rejected(format!("set_bitrate(status={status})")));
            }
            // Refresh the hard ceiling alongside AverageBitRate. The bitrate
            // already applied if this fails, so it is a best-effort refinement.
            // A low-latency session never carries DataRateLimits (see `new`).
            if self.low_latency {
                return Ok(());
            }
            let limits = data_rate_limits(bitrate_kbps);
            let status = unsafe {
                VTSessionSetProperty(
                    self.session,
                    kVTCompressionPropertyKey_DataRateLimits as CFTypeRef,
                    CFRetained::as_ptr(&limits).as_ptr() as CFTypeRef,
                )
            };
            if status != 0 {
                log::warn!("desktop_h264_data_rate_limits_failed status={status}");
            }
            Ok(())
        }

        pub(super) fn encode(
            &mut self,
            image: &RgbaImage,
            width: u32,
            height: u32,
            force_keyframe: bool,
            force_ltr_refresh: bool,
            acked: &[u64],
        ) -> Result<Option<EncodedH264>, H264Error> {
            let pixel_buffer = copy_to_pixel_buffer(image, width, height)?;
            self.encode_buffer(
                pixel_buffer.as_ptr(),
                width,
                height,
                force_keyframe,
                force_ltr_refresh,
                acked,
            )
        }

        /// Zero-copy path: ScreenCaptureKit hands us a retained BGRA
        /// `CVPixelBuffer`; encode it in place. VideoToolbox retains the buffer
        /// for the duration of the call, so the caller keeps ownership.
        pub(super) fn encode_pixel_buffer(
            &mut self,
            pixel_buffer: *mut CVPixelBuffer,
            force_keyframe: bool,
            force_ltr_refresh: bool,
            acked: &[u64],
        ) -> Result<Option<EncodedH264>, H264Error> {
            let width = objc2_core_video::CVPixelBufferGetWidth(unsafe { &*pixel_buffer }) as u32;
            let height = objc2_core_video::CVPixelBufferGetHeight(unsafe { &*pixel_buffer }) as u32;
            if width == 0 || height == 0 || width % 2 != 0 || height % 2 != 0 {
                return Err(H264Error::Rejected(
                    "invalid_pixel_buffer_dimensions".into(),
                ));
            }
            self.encode_buffer(
                pixel_buffer,
                width,
                height,
                force_keyframe,
                force_ltr_refresh,
                acked,
            )
        }

        fn encode_buffer(
            &mut self,
            pixel_buffer: *mut CVPixelBuffer,
            width: u32,
            height: u32,
            force_keyframe: bool,
            force_ltr_refresh: bool,
            acked: &[u64],
        ) -> Result<Option<EncodedH264>, H264Error> {
            let pts = CMTime::seconds(self.frame_index * 1_000 / i64::from(self.fps.max(1)), 1_000);
            let duration = CMTime::seconds(1_000 / i64::from(self.fps.max(1)), 1_000);
            self.frame_index = self.frame_index.wrapping_add(1);

            // An IDR supersedes a pending refresh: both flags on the same frame
            // are ambiguous, and an IDR invalidates every acknowledged LTR.
            let requested_refresh = force_ltr_refresh && !force_keyframe && self.ltr_enabled;
            let frame_properties = frame_properties(force_keyframe, requested_refresh, acked);
            let frame_properties_ref = frame_properties.as_ref().map_or(ptr::null(), |dict| {
                CFRetained::as_ptr(dict).as_ptr() as CFTypeRef
            });
            let mut info_flags = 0u32;
            let status = unsafe {
                VTCompressionSessionEncodeFrame(
                    self.session,
                    pixel_buffer,
                    pts,
                    duration,
                    frame_properties_ref,
                    ptr::null_mut(),
                    &mut info_flags,
                )
            };
            if status != 0 {
                return Err(H264Error::Rejected(format!(
                    "VTCompressionSessionEncodeFrame(status={status})"
                )));
            }
            // Real-time sessions buffer one frame; completion forces output so
            // the capture thread owns the ordering (no async callback races).
            let status =
                unsafe { VTCompressionSessionCompleteFrames(self.session, CMTime::invalid()) };
            if status != 0 {
                return Err(H264Error::Rejected(format!(
                    "VTCompressionSessionCompleteFrames(status={status})"
                )));
            }
            let samples: Vec<*mut c_void> = {
                let mut queue = self
                    .ctx
                    .samples
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                std::mem::take(&mut *queue)
            };
            let mut encoded = None;
            for sample in samples {
                let result = unsafe { extract(sample, self.codec) };
                unsafe { CFRelease(sample as CFTypeRef) };
                match result? {
                    Some(mut frame) => {
                        frame.width = width;
                        frame.height = height;
                        // `recovery` is only ever a P-sized refresh; an IDR is
                        // self-contained and already `key: true` on the wire.
                        frame.recovery = requested_refresh && !frame.keyframe;
                        encoded = Some(frame);
                    }
                    None => {}
                }
            }
            Ok(encoded)
        }

        /// Drop order contract: flush every queued frame through the output
        /// callback while the session AND the `CallbackCtx` refcon are still
        /// valid, then invalidate, then release the session, then drain any
        /// retained samples. `VTCompressionSessionCompleteFrames` blocks until
        /// all pending callbacks have run, so no callback can outlive `ctx`.
        fn drop_session(&mut self) {
            if !self.session.is_null() {
                let session = self.session;
                self.session = ptr::null_mut();
                unsafe {
                    let status = VTCompressionSessionCompleteFrames(session, CMTime::invalid());
                    if status != 0 {
                        log::warn!("desktop_h264_flush_failed status={status}");
                    }
                    VTCompressionSessionInvalidate(session);
                    CFRelease(session as CFTypeRef);
                }
            }
            drain_pending(&self.ctx);
        }
    }

    impl Drop for Encoder {
        fn drop(&mut self) {
            // Documented order: CompleteFrames -> Invalidate -> CFRelease -> drain.
            self.drop_session();
        }
    }

    fn drain_pending(ctx: &CallbackCtx) {
        let mut queue = ctx
            .samples
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for sample in queue.drain(..) {
            unsafe { CFRelease(sample as CFTypeRef) };
        }
    }

    /// Frame options for one encode. The acknowledged-token set is attached to
    /// *every* frame (not just the refresh): the SDK documents it as a per-frame
    /// option and does not promise that VT retains it across frames. Re-sending
    /// an already-acknowledged token is harmless; forgetting it would turn a
    /// `ForceLTRRefresh` into a full IDR. An IDR never carries LTR options.
    fn frame_properties(
        force_keyframe: bool,
        force_ltr_refresh: bool,
        acked: &[u64],
    ) -> Option<CFRetained<CFDictionary<CFString, CFType>>> {
        let force_key: &CFString = unsafe { &*kVTEncodeFrameOptionKey_ForceKeyFrame };
        let force_value = CFBoolean::new(true);
        if force_keyframe {
            // CF types deref to CFType.
            return Some(CFDictionary::from_slices(&[force_key], &[&*force_value]));
        }
        let mut keys: Vec<&CFString> = Vec::new();
        let mut values: Vec<&CFType> = Vec::new();
        if force_ltr_refresh {
            if let Some(Symbol(refresh)) = force_ltr_refresh_key() {
                keys.push(unsafe { &*refresh });
                values.push(force_value);
            }
        }
        let numbers: Vec<CFRetained<CFNumber>> = acked
            .iter()
            .map(|token| CFNumber::new_i64(*token as i64))
            .collect();
        let refs: Vec<&CFNumber> = numbers.iter().map(|number| &**number).collect();
        // The CFArray must outlive the dictionary build below.
        let acked_entry = match acknowledged_ltr_tokens_key() {
            Some(Symbol(acked_key)) if !refs.is_empty() => {
                Some((acked_key, CFArray::from_objects(refs.as_slice())))
            }
            _ => None,
        };
        if let Some((acked_key, array)) = &acked_entry {
            keys.push(unsafe { &**acked_key });
            let value: &CFType = array;
            values.push(value);
        }
        if keys.is_empty() {
            return None;
        }
        Some(CFDictionary::from_slices(
            keys.as_slice(),
            values.as_slice(),
        ))
    }

    fn copy_to_pixel_buffer(
        image: &RgbaImage,
        width: u32,
        height: u32,
    ) -> Result<PixelBuffer, H264Error> {
        let mut raw: *mut CVPixelBuffer = ptr::null_mut();
        let status = unsafe {
            objc2_core_video::CVPixelBufferCreate(
                None,
                width as usize,
                height as usize,
                kCVPixelFormatType_32BGRA,
                None,
                NonNull::new_unchecked(&mut raw),
            )
        };
        if status != 0 || raw.is_null() {
            return Err(H264Error::Rejected(format!(
                "CVPixelBufferCreate(status={status})"
            )));
        }
        let buffer = PixelBuffer(raw);
        let pixel_buffer: &CVPixelBuffer = unsafe { &*raw };
        let lock = unsafe {
            objc2_core_video::CVPixelBufferLockBaseAddress(pixel_buffer, CVPixelBufferLockFlags(0))
        };
        if lock != 0 {
            return Err(H264Error::Rejected(format!(
                "CVPixelBufferLockBaseAddress(status={lock})"
            )));
        }
        let base = objc2_core_video::CVPixelBufferGetBaseAddress(pixel_buffer);
        let stride = objc2_core_video::CVPixelBufferGetBytesPerRow(pixel_buffer);
        let copy_result = if base.is_null() || stride < width as usize * 4 {
            Err(H264Error::Rejected("invalid_pixel_buffer_layout".into()))
        } else {
            let length = stride
                .checked_mul(height as usize)
                .ok_or_else(|| H264Error::Rejected("invalid_pixel_buffer_layout".into()))?;
            let destination = unsafe { std::slice::from_raw_parts_mut(base as *mut u8, length) };
            super::copy_rgba_to_bgra(
                image.as_raw(),
                image.width() as usize * 4,
                destination,
                stride,
                width as usize,
                height as usize,
            )
        };
        let unlock = unsafe {
            objc2_core_video::CVPixelBufferUnlockBaseAddress(
                pixel_buffer,
                CVPixelBufferLockFlags(0),
            )
        };
        if unlock != 0 && copy_result.is_ok() {
            return Err(H264Error::Rejected(format!(
                "CVPixelBufferUnlockBaseAddress(status={unlock})"
            )));
        }
        copy_result?;
        Ok(buffer)
    }

    struct PixelBuffer(*mut CVPixelBuffer);

    impl PixelBuffer {
        fn as_ptr(&self) -> *mut CVPixelBuffer {
            self.0
        }
    }

    impl Drop for PixelBuffer {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CFRelease(self.0 as CFTypeRef) };
            }
        }
    }

    unsafe fn extract(
        sample: *mut c_void,
        codec: super::VideoCodec,
    ) -> Result<Option<EncodedH264>, H264Error> {
        let sample: &CMSampleBuffer = unsafe { &*(sample as *const CMSampleBuffer) };
        // A sample without a format description or data buffer is not "no
        // output": it is a broken access unit. Return an error so the caller
        // forces a fresh IDR instead of silently dropping the frame.
        let format = unsafe { sample.format_description() }
            .ok_or_else(|| H264Error::Rejected("missing_format_description".into()))?;
        let block = unsafe { sample.data_buffer() }
            .ok_or_else(|| H264Error::Rejected("missing_data_buffer".into()))?;
        // One sample buffer carries one H.264 access unit. Multiple samples
        // would be separate access units and cannot be concatenated into one
        // AVCC sample.
        if unsafe { sample.num_samples() } > 1 {
            return Err(H264Error::Rejected("multiple_samples_in_buffer".into()));
        }
        // `CMSampleBufferGetTotalSampleSize` is 0 when the buffer has no sample
        // size array, so fall back to the whole block buffer. `CMBlockBufferGetDataLength`
        // covers every segment of a non-contiguous / multi-block buffer, and
        // `CMBlockBufferCopyDataBytes` walks those segments, unlike a raw pointer.
        let block_length = unsafe { block.data_length() };
        let total_sample_size = unsafe { sample.total_sample_size() };
        let length = if total_sample_size == 0 {
            block_length
        } else if total_sample_size <= block_length {
            total_sample_size
        } else {
            return Err(H264Error::Rejected("invalid_sample_length".into()));
        };
        if length == 0 || length > MAX_SAMPLE_BYTES {
            return Err(H264Error::Rejected("invalid_sample_length".into()));
        }
        let mut bytes = vec![0u8; length];
        let destination = NonNull::new(bytes.as_mut_ptr() as *mut c_void)
            .ok_or_else(|| H264Error::Rejected("empty_sample_buffer".into()))?;
        let status = unsafe { block.copy_data_bytes(0, length, destination) };
        if status != 0 {
            return Err(H264Error::Rejected(format!(
                "CMBlockBufferCopyDataBytes(status={status})"
            )));
        }
        let keyframe = unsafe { is_keyframe(sample) };
        let ltr_token = unsafe { ltr_token(sample) };
        let (vps, sps, pps) = if keyframe {
            unsafe { parameter_sets(&format, codec)? }
        } else {
            (Vec::new(), Vec::new(), Vec::new())
        };
        Ok(Some(EncodedH264 {
            codec,
            keyframe,
            width: 0, // filled by the caller from the session
            height: 0,
            vps,
            sps,
            pps,
            sample: bytes,
            ltr_token,
            recovery: false,
        }))
    }

    /// `kVTSampleAttachmentKey_RequireLTRAcknowledgementToken` of the first
    /// sample attachment: a CFNumber that the receiver returns as an
    /// acknowledgement. `None` when the OS lacks the symbol, the frame is not
    /// an LTR, or the attachment is not a number.
    unsafe fn ltr_token(sample: &CMSampleBuffer) -> Option<u64> {
        let Symbol(key) = require_ltr_acknowledgement_token_key()?;
        let attachments = unsafe { sample.sample_attachments_array(false) }?;
        let array = CFRetained::as_ptr(&attachments).as_ptr() as CFTypeRef;
        if array.is_null() || unsafe { CFArrayGetCount(array) } <= 0 {
            return None;
        }
        let dict = unsafe { CFArrayGetValueAtIndex(array, 0) };
        if dict.is_null() {
            return None;
        }
        let value = unsafe { CFDictionaryGetValue(dict, key as CFTypeRef) };
        if value.is_null() {
            return None;
        }
        let mut token = 0i64;
        let ok =
            unsafe { CFNumberGetValue(value, K_CF_NUMBER_SINT64, (&mut token as *mut i64).cast()) };
        (ok != 0 && token >= 0).then_some(token as u64)
    }

    unsafe fn is_keyframe(sample: &CMSampleBuffer) -> bool {
        let Some(attachments) = (unsafe { sample.sample_attachments_array(false) }) else {
            return true;
        };
        let array = CFRetained::as_ptr(&attachments).as_ptr() as CFTypeRef;
        if array.is_null() {
            return true;
        }
        let count = unsafe { CFArrayGetCount(array) };
        if count <= 0 {
            return true;
        }
        let dict = unsafe { CFArrayGetValueAtIndex(array, 0) };
        if dict.is_null() {
            return true;
        }
        // AVFoundation marks non-sync frames with `NotSync`; absent means IDR.
        let not_sync = unsafe { kCMSampleAttachmentKey_NotSync } as *const CFString as CFTypeRef;
        if not_sync.is_null() {
            return true;
        }
        (unsafe { CFDictionaryContainsKey(dict, not_sync) }) == 0
    }

    unsafe fn parameter_sets(
        format: &CMFormatDescription,
        codec: super::VideoCodec,
    ) -> Result<(Vec<u8>, Vec<u8>, Vec<u8>), H264Error> {
        match codec {
            super::VideoCodec::H264 => {
                // CMFormatDescription is an opaque CF type; the H.264 accessor
                // accepts it directly.
                let mut sps = Vec::new();
                let mut pps = Vec::new();
                let mut count = 0usize;
                let mut header_length = 0i32;
                for index in 0..2usize {
                    let mut pointer: *const u8 = ptr::null();
                    let mut size = 0usize;
                    let status = unsafe {
                        objc2_core_media::CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                            format,
                            index,
                            &mut pointer,
                            &mut size,
                            &mut count,
                            &mut header_length,
                        )
                    };
                    if status != 0 {
                        return Err(H264Error::Rejected(format!(
                            "CMVideoFormatDescriptionGetH264ParameterSetAtIndex(index={index},status={status})"
                        )));
                    }
                    if pointer.is_null() || size == 0 || size > 1024 {
                        return Err(H264Error::Rejected("invalid_parameter_set".into()));
                    }
                    let bytes = unsafe { std::slice::from_raw_parts(pointer, size) }.to_vec();
                    if index == 0 {
                        sps = bytes;
                    } else {
                        pps = bytes;
                    }
                }
                if count < 2 {
                    return Err(H264Error::Rejected("missing_parameter_sets".into()));
                }
                if header_length != AVCC_HEADER_BYTES {
                    return Err(H264Error::Rejected(format!(
                        "unexpected_nal_length_size:{header_length}"
                    )));
                }
                Ok((Vec::new(), sps, pps))
            }
            super::VideoCodec::Hevc => unsafe { hevc_parameter_sets(format) },
        }
    }

    /// HEVC carries VPS/SPS/PPS. The decoder-configuration record order is
    /// defined by ISO/IEC 14496-15 (indices 0/1/2), but classify by NAL type so
    /// a record carrying extra NALs still yields the three required sets.
    unsafe fn hevc_parameter_sets(
        format: &CMFormatDescription,
    ) -> Result<(Vec<u8>, Vec<u8>, Vec<u8>), H264Error> {
        let mut count = 0usize;
        let mut header_length = 0i32;
        let status = unsafe {
            objc2_core_media::CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(
                format,
                0,
                ptr::null_mut(),
                ptr::null_mut(),
                &mut count,
                &mut header_length,
            )
        };
        if status != 0 || count == 0 {
            return Err(H264Error::Rejected(format!(
                "CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(count,status={status})"
            )));
        }
        let mut vps: Option<Vec<u8>> = None;
        let mut sps: Option<Vec<u8>> = None;
        let mut pps: Option<Vec<u8>> = None;
        for index in 0..count {
            let mut pointer: *const u8 = ptr::null();
            let mut size = 0usize;
            let status = unsafe {
                objc2_core_media::CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(
                    format,
                    index,
                    &mut pointer,
                    &mut size,
                    ptr::null_mut(),
                    ptr::null_mut(),
                )
            };
            if status != 0 || pointer.is_null() || size == 0 || size > 1024 {
                return Err(H264Error::Rejected(format!(
                    "invalid_hevc_parameter_set(index={index},status={status})"
                )));
            }
            let bytes = unsafe { std::slice::from_raw_parts(pointer, size) }.to_vec();
            match hevc_nal_type(&bytes) {
                32 => vps = Some(bytes),
                33 => sps = Some(bytes),
                34 => pps = Some(bytes),
                _ => {}
            }
        }
        if header_length != AVCC_HEADER_BYTES {
            return Err(H264Error::Rejected(format!(
                "unexpected_nal_length_size:{header_length}"
            )));
        }
        match (vps, sps, pps) {
            (Some(vps), Some(sps), Some(pps)) => Ok((vps, sps, pps)),
            _ => Err(H264Error::Rejected("missing_hevc_parameter_sets".into())),
        }
    }

    /// HEVC NAL unit type: forbidden_zero_bit(1) + nal_unit_type(6).
    fn hevc_nal_type(nal: &[u8]) -> u8 {
        nal.first().map_or(0, |byte| (byte >> 1) & 0x3f)
    }

    /// Cheap session lifecycle check used by `available()`/`available_hevc()`.
    pub(super) fn probe(codec: super::VideoCodec) -> Result<(), String> {
        let encoder = Encoder::new(codec, 320, 240, 1_000, 30).map_err(|error| error.reason())?;
        drop(encoder);
        Ok(())
    }

    /// True when the encoder chosen for `codec` under the low-latency
    /// specification lists `EnableLTR` in its supported properties. Uses the
    /// same encoder specification as `Encoder::new` so the answer matches the
    /// session that will actually be created.
    pub(super) fn probe_ltr(codec: super::VideoCodec) -> bool {
        let (Some(Symbol(enable_ltr)), Some(Symbol(low_latency))) =
            (enable_ltr_key(), low_latency_rate_control_key())
        else {
            return false;
        };
        let codec_type = match codec {
            super::VideoCodec::H264 => K_CM_VIDEO_CODEC_TYPE_H264,
            super::VideoCodec::Hevc => K_CM_VIDEO_CODEC_TYPE_HEVC,
        };
        let hardware_key: &CFString =
            unsafe { &*kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder };
        let low_latency_key: &CFString = unsafe { &*low_latency };
        let specification = CFDictionary::from_slices(
            &[hardware_key, low_latency_key],
            &[CFBoolean::new(true), CFBoolean::new(true)],
        );
        let mut encoder_id: CFTypeRef = ptr::null();
        let mut supported: CFTypeRef = ptr::null();
        let status = unsafe {
            VTCopySupportedPropertyDictionaryForEncoder(
                320,
                240,
                codec_type,
                CFRetained::as_ptr(&specification).as_ptr() as CFTypeRef,
                &mut encoder_id,
                &mut supported,
            )
        };
        if status != 0 || supported.is_null() {
            log::info!(
                "desktop_ltr_probe_failed codec={} status={status}",
                codec.stream_codec().as_str()
            );
            return false;
        }
        let contains = unsafe { CFDictionaryContainsKey(supported, enable_ltr as CFTypeRef) != 0 };
        if !encoder_id.is_null() {
            unsafe { CFRelease(encoder_id) };
        }
        if contains {
            log::info!(
                "desktop_ltr_supported codec={}",
                codec.stream_codec().as_str()
            );
        }
        unsafe { CFRelease(supported) };
        contains
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use image::{Rgba, RgbaImage};
    use std::time::Instant;

    /// Synthetic frames need no screen-recording permission (no TCC prompt).
    fn synthetic(width: u32, height: u32, tick: u32) -> RgbaImage {
        RgbaImage::from_fn(width, height, |x, y| {
            let a = ((x + tick) & 0xff) as u8;
            let b = ((y * 3 / 2 + tick * 5) & 0xff) as u8;
            Rgba([a, b, a.wrapping_add(b), 255])
        })
    }

    #[test]
    fn rgba_to_bgra_copy_honors_a_padded_destination_stride() {
        let (width, height) = (2usize, 3usize);
        let source_stride = width * 4;
        let destination_stride = width * 4 + 8; // padded, as CVPixelBuffer may return
        let source: Vec<u8> = (0..(source_stride * height) as u8).collect();
        let mut destination = vec![0xAAu8; destination_stride * height];
        copy_rgba_to_bgra(
            &source,
            source_stride,
            &mut destination,
            destination_stride,
            width,
            height,
        )
        .unwrap();
        for row in 0..height {
            for x in 0..width {
                let s = row * source_stride + x * 4;
                let d = row * destination_stride + x * 4;
                assert_eq!(
                    &destination[d..d + 4],
                    &[source[s + 2], source[s + 1], source[s], source[s + 3]],
                    "row={row} pixel={x}"
                );
            }
            // The row padding is never overwritten by the next row's copy.
            let pad = row * destination_stride + width * 4;
            assert!(
                destination[pad..pad + 8].iter().all(|byte| *byte == 0xAA),
                "row {row} padding must stay untouched"
            );
        }
        // A stride narrower than one row cannot be copied safely.
        let mut too_short = vec![0u8; destination_stride * height];
        assert!(copy_rgba_to_bgra(
            &source,
            source_stride,
            &mut too_short,
            width * 4 - 4,
            width,
            height
        )
        .is_err());
    }

    #[test]
    fn video_toolbox_encodes_idr_with_parameter_sets() {
        let _guard = lock_test_encoder();
        if !available() {
            eprintln!("skipping: VideoToolbox unavailable on this host");
            return;
        }
        let (width, height) = (1280, 720);
        let mut encoder = H264Encoder::new(width, height, 4_000, 30).expect("create encoder");
        assert_eq!(encoder.dimensions(), (1280, 720));

        let frames = 60u32;
        let mut keyframes = 0u32;
        let mut total_bytes = 0usize;
        let mut delta_bytes = 0usize;
        let mut deltas = 0u32;
        let started = Instant::now();
        for tick in 0..frames {
            let image = synthetic(width, height, tick * 4);
            let encoded = encoder
                .encode(&image, tick == 0, false, &[])
                .expect("encode frame")
                .expect("video toolbox returned a frame");
            assert_even(&encoded);
            if encoded.keyframe {
                keyframes += 1;
                assert_eq!(encoded.sps.first().map(|b| b & 0x1f), Some(7));
                assert_eq!(encoded.pps.first().map(|b| b & 0x1f), Some(8));
                assert!(!encoded.sps.is_empty() && !encoded.pps.is_empty());
            } else {
                assert!(encoded.sps.is_empty() && encoded.pps.is_empty());
                deltas += 1;
                delta_bytes += encoded.sample.len();
            }
            // The AVCC sample must be structurally valid, exactly as framed.
            let mut offset = 0usize;
            while offset < encoded.sample.len() {
                assert!(encoded.sample.len() - offset >= 4, "truncated NAL length");
                let len = u32::from_be_bytes(encoded.sample[offset..offset + 4].try_into().unwrap())
                    as usize;
                assert!(len > 0, "empty NAL");
                offset += 4 + len;
                assert!(offset <= encoded.sample.len(), "NAL length overflow");
            }
            assert_eq!(offset, encoded.sample.len(), "trailing sample bytes");
            total_bytes += encoded.sample.len() + encoded.sps.len() + encoded.pps.len();

            // Every packet must round-trip through the frozen wire framing.
            let frame = super::super::codec::H264Frame {
                header: super::super::codec::H264Header {
                    r#type: super::super::codec::H264FrameType::H264,
                    display: "1".into(),
                    seq: u64::from(tick),
                    w: encoded.width,
                    h: encoded.height,
                    key: encoded.keyframe,
                    ps: if encoded.keyframe {
                        vec![encoded.sps.len() as u32, encoded.pps.len() as u32]
                    } else {
                        Vec::new()
                    },
                    len: encoded.sample.len() as u32,
                    ltr: None,
                    recovery: None,
                    ts: None,
                },
                payload: encoded.payload(),
            };
            let packet = super::super::codec::encode_h264_frame(&frame).expect("frame valid");
            super::super::codec::decode_h264_frame(&packet).expect("frame round-trips");
        }
        let elapsed = started.elapsed();
        let fps = f64::from(frames) / elapsed.as_secs_f64().max(f64::MIN_POSITIVE);
        eprintln!(
            "h264 synthetic benchmark: frames={frames} size={width}x{height} keyframes={keyframes} \
             deltas={deltas} total_bytes={total_bytes} avg_delta_bytes={} fps={fps:.1} \
             avg_bytes_per_frame={:.0} bitrate_mbps={:.2}",
            delta_bytes / deltas.max(1) as usize,
            total_bytes as f64 / f64::from(frames),
            (total_bytes as f64 * 8.0) / elapsed.as_secs_f64() / 1_000_000.0,
        );
        assert!(keyframes >= 1, "at least the first frame must be an IDR");
        assert!(deltas > 0, "later frames must be deltas");
        assert!(total_bytes > 0);
        // Throughput is reported, not benchmarked: the whole lib test binary
        // runs in parallel, so a strict fps floor here would be flaky. The
        // floor only catches a completely stalled hardware encoder.
        assert!(
            fps >= 3.0,
            "host encoder should exceed 3fps at 720p, got {fps:.1}"
        );
    }

    fn assert_even(encoded: &EncodedH264) {
        assert_eq!(encoded.width % 2, 0);
        assert_eq!(encoded.height % 2, 0);
    }

    #[test]
    fn odd_capture_is_cropped_to_even_dimensions() {
        let _guard = lock_test_encoder();
        if !available() {
            eprintln!("skipping: VideoToolbox unavailable on this host");
            return;
        }
        let (width, height) = (1919, 1081);
        let mut encoder = H264Encoder::new(width, height, 4_000, 30).expect("create encoder");
        assert_eq!(encoder.dimensions(), (1918, 1080));
        let image = synthetic(width, height, 0);
        let encoded = encoder.encode(&image, true, false, &[]).unwrap().unwrap();
        assert_eq!((encoded.width, encoded.height), (1918, 1080));
        assert!(encoded.keyframe);
    }

    /// Forced keyframes must always carry SPS/PPS, including mid-stream.
    #[test]
    fn forced_keyframe_carries_parameter_sets() {
        let _guard = lock_test_encoder();
        if !available() {
            eprintln!("skipping: VideoToolbox unavailable on this host");
            return;
        }
        let mut encoder = H264Encoder::new(640, 360, 2_000, 30).expect("create encoder");
        let mut saw_delta = false;
        for tick in 0..20u32 {
            let encoded = encoder
                .encode(&synthetic(640, 360, tick), false, false, &[])
                .unwrap()
                .unwrap();
            if !encoded.keyframe {
                saw_delta = true;
            }
        }
        assert!(saw_delta, "expected at least one delta frame");
        let forced = encoder
            .encode(&synthetic(640, 360, 99), true, false, &[])
            .unwrap()
            .unwrap();
        assert!(forced.keyframe, "forced keyframe must be an IDR");
        assert!(!forced.sps.is_empty() && !forced.pps.is_empty());
    }

    /// HEVC hardware encoding: a keyframe must carry VPS/SPS/PPS (NAL types
    /// 32/33/34) and round-trip through the shared 3-slot wire framing.
    #[test]
    fn video_toolbox_encodes_hevc_idr_with_three_parameter_sets() {
        let _guard = lock_test_encoder();
        if !available_hevc() {
            eprintln!("skipping: HEVC VideoToolbox unavailable on this host");
            return;
        }
        let (width, height) = (640, 360);
        let mut encoder = H264Encoder::new_with_codec(VideoCodec::Hevc, width, height, 2_000, 30)
            .expect("create HEVC encoder");
        let encoded = encoder
            .encode(&synthetic(width, height, 0), true, false, &[])
            .expect("encode HEVC keyframe")
            .expect("HEVC encoder returned a frame");
        assert_eq!(encoded.codec, VideoCodec::Hevc);
        assert!(encoded.keyframe, "the first frame must be an IDR");
        assert_eq!(encoded.vps[0] >> 1 & 0x3f, 32, "VPS NAL type");
        assert_eq!(encoded.sps[0] >> 1 & 0x3f, 33, "SPS NAL type");
        assert_eq!(encoded.pps[0] >> 1 & 0x3f, 34, "PPS NAL type");
        // Exactly the frozen 3-slot contract, verified end to end.
        let frame = super::super::codec::H264Frame {
            header: super::super::codec::H264Header {
                r#type: super::super::codec::H264FrameType::Hevc,
                display: "1".into(),
                seq: 0,
                w: encoded.width,
                h: encoded.height,
                key: true,
                ps: vec![
                    encoded.vps.len() as u32,
                    encoded.sps.len() as u32,
                    encoded.pps.len() as u32,
                ],
                len: encoded.sample.len() as u32,
                ltr: None,
                recovery: None,
                ts: None,
            },
            payload: encoded.payload(),
        };
        let packet = super::super::codec::encode_h264_frame(&frame).expect("valid HEVC frame");
        let decoded = super::super::codec::decode_h264_frame(&packet).expect("round-trips");
        assert_eq!(decoded.codec(), super::super::codec::StreamCodec::Hevc);
        assert_eq!(decoded.header.ps.len(), 3);

        // A follow-up frame must still encode after the IDR.
        let delta = encoder
            .encode(&synthetic(width, height, 7), false, false, &[])
            .expect("encode HEVC delta")
            .expect("HEVC delta produced");
        assert!(!delta.sample.is_empty());
        if !delta.keyframe {
            assert!(delta.vps.is_empty() && delta.sps.is_empty() && delta.pps.is_empty());
        }
    }

    /// Zero-copy path: encode a BGRA `CVPixelBuffer` directly (no RGBA copy),
    /// as ScreenCaptureKit delivers it.
    #[test]
    fn video_toolbox_encodes_a_retained_pixel_buffer_without_copy() {
        let _guard = lock_test_encoder();
        if !available() {
            eprintln!("skipping: VideoToolbox unavailable on this host");
            return;
        }
        let (width, height) = (320u32, 240u32);
        let mut encoder = H264Encoder::new(width, height, 1_000, 30).expect("create encoder");
        let pixel_buffer = fill_pixel_buffer(width, height);
        let encoded = encoder
            .encode_pixel_buffer(pixel_buffer.0, true, false, &[])
            .expect("encode CVPixelBuffer")
            .expect("frame produced");
        assert!(encoded.keyframe);
        assert_eq!((encoded.width, encoded.height), (width, height));
        assert!(!encoded.sample.is_empty());
        assert_eq!(encoded.sps[0] & 0x1f, 7);
        assert_eq!(encoded.pps[0] & 0x1f, 8);
    }

    /// A retained BGRA CVPixelBuffer holding a deterministic gradient.
    struct TestPixelBuffer(*mut objc2_core_video::CVPixelBuffer);

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: *const std::ffi::c_void);
    }

    impl Drop for TestPixelBuffer {
        fn drop(&mut self) {
            unsafe { CFRelease(self.0 as *const std::ffi::c_void) };
        }
    }

    fn fill_pixel_buffer(width: u32, height: u32) -> TestPixelBuffer {
        use objc2_core_video::{
            kCVPixelFormatType_32BGRA, CVPixelBuffer, CVPixelBufferGetBaseAddress,
            CVPixelBufferGetBytesPerRow, CVPixelBufferLockBaseAddress, CVPixelBufferLockFlags,
            CVPixelBufferUnlockBaseAddress,
        };
        use std::ptr::NonNull;
        let mut raw: *mut CVPixelBuffer = std::ptr::null_mut();
        let status = unsafe {
            objc2_core_video::CVPixelBufferCreate(
                None,
                width as usize,
                height as usize,
                kCVPixelFormatType_32BGRA,
                None,
                NonNull::new_unchecked(&mut raw),
            )
        };
        assert_eq!(status, 0, "CVPixelBufferCreate");
        let buffer = TestPixelBuffer(raw);
        let view = unsafe { &*raw };
        assert_eq!(
            unsafe { CVPixelBufferLockBaseAddress(view, CVPixelBufferLockFlags(0)) },
            0
        );
        let base = CVPixelBufferGetBaseAddress(view) as *mut u8;
        let stride = CVPixelBufferGetBytesPerRow(view);
        for y in 0..height as usize {
            for x in 0..width as usize {
                let offset = y * stride + x * 4;
                unsafe {
                    *base.add(offset) = (x & 0xff) as u8;
                    *base.add(offset + 1) = (y & 0xff) as u8;
                    *base.add(offset + 2) = ((x + y) & 0xff) as u8;
                    *base.add(offset + 3) = 255;
                }
            }
        }
        assert_eq!(
            unsafe { CVPixelBufferUnlockBaseAddress(view, CVPixelBufferLockFlags(0)) },
            0
        );
        buffer
    }

    /// A live session must accept a new bitrate and keep encoding afterwards.
    #[test]
    fn live_encoder_accepts_a_new_bitrate() {
        let _guard = lock_test_encoder();
        if !available() {
            eprintln!("skipping: VideoToolbox unavailable on this host");
            return;
        }
        let mut encoder = H264Encoder::new(640, 360, 4_000, 30).expect("create encoder");
        encoder.set_bitrate(2_000).expect("live bitrate update");
        let encoded = encoder
            .encode(&synthetic(640, 360, 1), true, false, &[])
            .unwrap()
            .unwrap();
        assert!(encoded.keyframe);
        assert!(!encoded.sample.is_empty());
    }

    // -- Long-term reference (LTR) -------------------------------------------------

    /// Frames with enough change that the encoder does not emit a trivially
    /// small P frame: a moving block plus a varying gradient.
    fn ltr_synthetic(width: u32, height: u32, tick: u32) -> RgbaImage {
        RgbaImage::from_fn(width, height, |x, y| {
            let moving = if (x + tick * 9) % 320 < 160 && (y + tick * 5) % 180 < 90 {
                255u8
            } else {
                0u8
            };
            Rgba([
                moving,
                ((y * 3 / 2 + tick * 5) & 0xff) as u8,
                ((x + tick) & 0xff) as u8,
                255,
            ])
        })
    }

    /// Desktop-like content: a fixed detailed background (text/icons stand-in)
    /// with one small moving window, so an IDR is expensive while a reference
    /// frame a few ticks old still predicts almost the whole picture.
    fn desktop_like(width: u32, height: u32, tick: u32) -> RgbaImage {
        let (box_x, box_y) = ((tick * 12) % (width - 96), (tick * 7) % (height - 96));
        RgbaImage::from_fn(width, height, |x, y| {
            if x >= box_x && x < box_x + 96 && y >= box_y && y < box_y + 96 {
                return Rgba([240, 40, 40, 255]);
            }
            let h = x.wrapping_mul(0x9E37_79B1) ^ y.wrapping_mul(0x85EB_CA77);
            let h = (h ^ (h >> 13)).wrapping_mul(0xC2B2_AE35);
            let v = (h >> 24) as u8;
            Rgba([v, v.wrapping_add((x / 8) as u8), v ^ (y as u8), 255])
        })
    }

    /// Plan §4: with LTR enabled the encoder returns a token; acknowledging it
    /// on frame k and forcing `ForceLTRRefresh` on frame k+5 (with the cumulative
    /// set attached to every frame) yields a non-IDR frame clearly smaller than
    /// an IDR. This is the multi-frame probe RV-006 asked for.
    #[test]
    fn ltr_refresh_after_acknowledgement_is_a_small_non_idr_frame() {
        let _guard = lock_test_encoder();
        if !available() {
            eprintln!("skipping: VideoToolbox unavailable on this host");
            return;
        }
        if !ltr_supported(VideoCodec::H264) {
            eprintln!("skipping: this host's H.264 encoder does not list EnableLTR");
            return;
        }
        let (width, height) = (1280, 720);
        let mut encoder = H264Encoder::new(width, height, 4_000, 30).expect("create encoder");
        assert!(
            encoder.ltr_enabled(),
            "the session must have EnableLTR when ltr_supported is true"
        );
        // IDR baseline for the size comparison.
        let idr = encoder
            .encode(&desktop_like(width, height, 0), true, false, &[])
            .expect("encode idr")
            .expect("idr produced");
        assert!(idr.keyframe);
        let idr_bytes = idr.sample.len();
        eprintln!("ltr probe: idr_bytes={idr_bytes}");

        // Encode frames until the encoder tags one as a long-term reference.
        let mut acked: Vec<u64> = Vec::new();
        let mut token_frame = None;
        let mut k = 0u32;
        while token_frame.is_none() && k < 60 {
            let frame = encoder
                .encode(&desktop_like(width, height, k + 1), false, false, &acked)
                .expect("encode delta")
                .expect("delta produced");
            assert!(!frame.keyframe, "only the first frame is an IDR");
            if let Some(token) = frame.ltr_token {
                token_frame = Some((k, token, frame.sample.len()));
                acked.push(token);
            }
            k += 1;
        }
        let Some((token_at, token, token_bytes)) = token_frame else {
            panic!("encoder never issued an LTR token in 60 frames although EnableLTR is listed");
        };
        eprintln!("ltr probe: token_frame={token_at} token_bytes={token_bytes}");
        // Keep encoding with the cumulative set attached to every frame; five
        // frames after the token, force a refresh.
        let mut refresh_frame = None;
        for step in 1..=6u32 {
            let force = step >= 5;
            let frame = encoder
                .encode(
                    &desktop_like(width, height, token_at + step + 2),
                    false,
                    force,
                    &acked,
                )
                .expect("encode refresh")
                .expect("refresh produced");
            if force && refresh_frame.is_none() {
                refresh_frame = Some(frame);
            }
        }
        let refresh = refresh_frame.expect("a refresh frame was produced");
        assert!(
            !refresh.keyframe,
            "ForceLTRRefresh after an acknowledged token must be a P-sized frame, not an IDR"
        );
        assert!(refresh.recovery, "the host marks the frame as recovery");
        assert!(
            refresh.sps.is_empty() && refresh.pps.is_empty(),
            "a recovery frame carries no parameter sets"
        );
        let refresh_bytes = refresh.sample.len();
        eprintln!("ltr probe: refresh_bytes={refresh_bytes} (idr={idr_bytes})");
        assert!(
            refresh_bytes * 2 < idr_bytes,
            "recovery frame must be clearly smaller than an IDR: refresh={refresh_bytes} idr={idr_bytes}"
        );
        // The refresh itself may be tagged as a new LTR; that is fine either way.
    }

    /// Plan §4: with LTR disabled the encoder never issues a token. The
    /// `SE_DESKTOP_LTR=0` switch is read once per process, so in-test the
    /// disabled path is reached through `ltr_supported` (env or encoder). The
    /// session flag must follow it exactly, and an unsupported session must
    /// ignore `force_ltr_refresh` and never attach a token.
    #[test]
    fn ltr_disabled_session_emits_no_tokens() {
        let _guard = lock_test_encoder();
        if !available() {
            eprintln!("skipping: VideoToolbox unavailable on this host");
            return;
        }
        let supported = ltr_supported(VideoCodec::H264);
        let mut encoder = H264Encoder::new(640, 360, 2_000, 30).expect("create encoder");
        assert_eq!(
            encoder.ltr_enabled(),
            supported,
            "EnableLTR on the session must follow ltr_supported exactly"
        );
        if supported {
            eprintln!("skipping: LTR is supported on this host (SE_DESKTOP_LTR unset); disabled path covered by ltr_supported");
            return;
        }
        let mut acked = Vec::new();
        for tick in 0..20u32 {
            let frame = encoder
                .encode(
                    &ltr_synthetic(640, 360, tick),
                    tick == 0,
                    tick == 10,
                    &acked,
                )
                .expect("encode")
                .expect("frame produced");
            assert!(frame.ltr_token.is_none(), "no token without EnableLTR");
            assert!(!frame.recovery, "no recovery flag without EnableLTR");
        }
    }

    /// Plan §4 / RV-011: on a low-latency session (no DataRateLimits) lowering
    /// AverageBitRate alone must actually shrink the output.
    #[test]
    fn low_latency_bitrate_drop_reduces_average_frame_size() {
        let _guard = lock_test_encoder();
        if !available() {
            eprintln!("skipping: VideoToolbox unavailable on this host");
            return;
        }
        let (width, height) = (1280, 720);
        let mut encoder = H264Encoder::new(width, height, 8_000, 30).expect("create encoder");
        let measure = |encoder: &mut H264Encoder, tick_base: u32, frames: u32| -> usize {
            let mut total = 0usize;
            for step in 0..frames {
                // The low-latency rate controller may skip a frame (None):
                // that contributes zero bytes, which is what the budget means.
                let Some(frame) = encoder
                    .encode(
                        &ltr_synthetic(width, height, tick_base + step),
                        false,
                        false,
                        &[],
                    )
                    .expect("encode")
                else {
                    continue;
                };
                // Count deltas only: the first IDR would dominate the average.
                if step > 0 || !frame.keyframe {
                    total += frame.sample.len();
                }
            }
            total
        };
        // Prime with an IDR, then measure at the high rate.
        encoder
            .encode(&ltr_synthetic(width, height, 0), true, false, &[])
            .expect("idr")
            .expect("idr produced");
        let high = measure(&mut encoder, 1, 40);
        encoder.set_bitrate(1_000).expect("live bitrate update");
        // Let the rate controller settle at the new target before measuring.
        let _ = measure(&mut encoder, 200, 15);
        let low = measure(&mut encoder, 300, 40);
        eprintln!("low_latency_bitrate_drop: high_bytes={high} low_bytes={low}");
        assert!(
            low * 10 < high * 7,
            "a 8x bitrate drop must shrink the output: high={high} low={low}"
        );
    }
}

#[cfg(test)]
mod pure_tests {
    use super::*;

    #[test]
    fn data_rate_limit_applies_25_percent_headroom() {
        // 4000 kbps = 500_000 B/s; * 1.25 = 625_000 B/s.
        assert!((data_rate_limit_bytes(4_000) - 625_000.0).abs() < f64::EPSILON);
        assert!((data_rate_limit_bytes(1) - 156.25).abs() < f64::EPSILON);
        // Zero is treated as the minimum 1 kbps, never a zero-byte budget.
        assert!((data_rate_limit_bytes(0) - 156.25).abs() < f64::EPSILON);
    }
}
