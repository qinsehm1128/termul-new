//! Desktop system audio (T14): ScreenCaptureKit audio → system Opus → 0x16.
//!
//! The capture and encoding live in `sck_bridge.m` / `opus_bridge.m`; this
//! module owns the pure wire logic (epoch/seq bookkeeping, header checks), the
//! one-time encoder probe that gates `audioCodecs`, and a real-encoder test.
//! Audio content is never logged anywhere on this path.

use std::sync::OnceLock;

pub(crate) const SAMPLE_RATE: u32 = 48_000;
pub(crate) const CHANNELS: u32 = 2;
pub(crate) const FRAME_SAMPLES: u32 = 960;
pub(crate) const CODEC: &str = "opus";
/// Audio packets waiting for the transport; 25 × 20 ms = 500 ms. Older packets
/// are dropped so a stalled writer never pins memory.
pub(crate) const MAX_QUEUED_PACKETS: usize = 25;

/// True when this build can use macOS 13+ ScreenCaptureKit audio and the
/// system PCM→Opus converter. The live stream still needs permission and a
/// successful start; the probe does not start any capture.
pub(crate) fn encoder_available() -> bool {
    static AVAILABLE: OnceLock<bool> = OnceLock::new();
    *AVAILABLE.get_or_init(|| {
        #[cfg(all(target_os = "macos", not(opus_bridge_missing), not(sck_missing)))]
        {
            extern "C" {
                fn se_sck_audio_supported() -> bool;
                fn se_opus_encoder_available() -> bool;
            }
            let (available, code) = unsafe {
                if !se_sck_audio_supported() {
                    (false, "SCK_AUDIO_UNSUPPORTED")
                } else if !se_opus_encoder_available() {
                    (false, "AUDIO_ENCODER_UNAVAILABLE")
                } else {
                    (true, "OK")
                }
            };
            log::info!("operation=desktop_audio_probe stable_code={code}");
            available
        }
        #[cfg(not(all(target_os = "macos", not(opus_bridge_missing), not(sck_missing))))]
        {
            false
        }
    })
}

/// One encoded packet on its way to the transport, already stamped for the wire.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct AudioPacket {
    pub epoch: u32,
    pub seq: u32,
    pub sample_time: u64,
    pub discontinuity: bool,
    pub opus: Vec<u8>,
}

/// Per-stream audio epoch/sequence bookkeeping. Every (re)start of capture
/// bumps the epoch and resets `seq`; the client drops stale epochs and
/// out-of-order packets. A capture restart also marks the first packet as a
/// discontinuity so the decoder flushes.
#[derive(Debug, Default)]
pub(crate) struct AudioSequencer {
    epoch: u32,
    seq: u32,
}

impl AudioSequencer {
    /// Starts a new epoch: the next packet is `seq 0` and flagged discontinuous.
    pub(crate) fn restart(&mut self) -> u32 {
        self.epoch = self.epoch.wrapping_add(1);
        self.seq = 0;
        self.epoch
    }

    pub(crate) fn epoch(&self) -> u32 {
        self.epoch
    }

    /// Stamps one packet from the capture. Packets that exceed the wire limit
    /// are dropped here rather than corrupting the datagram path.
    pub(crate) fn stamp(
        &mut self,
        sample_time: u64,
        discontinuity: bool,
        opus: Vec<u8>,
    ) -> Option<AudioPacket> {
        if opus.is_empty() || opus.len() > se_transport::MAX_DESKTOP_OPUS_BYTES {
            return None;
        }
        let seq = self.seq;
        self.seq = self.seq.wrapping_add(1);
        // seq 0 of an epoch is always a discontinuity: the stream just began.
        let packet = AudioPacket {
            epoch: self.epoch,
            seq,
            sample_time,
            discontinuity: discontinuity || seq == 0,
            opus,
        };
        Some(packet)
    }
}

/// Pure: the stable code for `set_audio` before anything touches capture.
/// Order matters: an unknown request is the client's fault; a capability that
/// was never negotiated or switched off locally is refused with its own code.
pub(crate) fn set_audio_gate(
    negotiated_opus: bool,
    opt_in: bool,
    encoder: bool,
) -> Result<(), &'static str> {
    if !negotiated_opus {
        Err("INVALID_REQUEST")
    } else if !opt_in {
        Err("AUDIO_DISABLED")
    } else if !encoder {
        Err("AUDIO_UNAVAILABLE")
    } else {
        Ok(())
    }
}

#[cfg(all(target_os = "macos", not(opus_bridge_missing)))]
pub(crate) mod native {
    use super::{CHANNELS, FRAME_SAMPLES, SAMPLE_RATE};
    use std::ffi::c_void;

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(crate) struct AudioStreamBasicDescription {
        pub sample_rate: f64,
        pub format_id: u32,
        pub format_flags: u32,
        pub bytes_per_packet: u32,
        pub frames_per_packet: u32,
        pub bytes_per_frame: u32,
        pub channels_per_frame: u32,
        pub bits_per_channel: u32,
        pub reserved: u32,
    }

    pub(crate) const LINEAR_PCM: u32 = u32::from_be_bytes(*b"lpcm");
    pub(crate) const FLAG_IS_FLOAT: u32 = 1;
    pub(crate) const FLAG_IS_PACKED: u32 = 8;
    pub(crate) const FLAG_IS_NON_INTERLEAVED: u32 = 0x20;

    #[repr(C)]
    pub(crate) struct AudioBuffer {
        pub number_channels: u32,
        pub data_byte_size: u32,
        pub data: *mut c_void,
    }

    /// Variable-length CoreAudio list: `number_buffers` followed by that many
    /// `AudioBuffer`s in the same allocation.
    #[repr(C)]
    pub(crate) struct AudioBufferList {
        pub number_buffers: u32,
    }

    extern "C" {
        fn se_opus_encoder_create(asbd: *const AudioStreamBasicDescription) -> *mut c_void;
        fn se_opus_encoder_destroy(handle: *mut c_void);
        fn se_opus_encoder_push(
            handle: *mut c_void,
            abl: *const AudioBufferList,
            frames: u32,
            sample_time: u64,
        ) -> i32;
        fn se_opus_encoder_next(
            handle: *mut c_void,
            out: *mut u8,
            capacity: u32,
            out_len: *mut u32,
            sample_time: *mut u64,
            discontinuity: *mut bool,
        ) -> i32;
    }

    /// 48 kHz stereo non-interleaved Float32, the format the stream captures.
    pub(crate) fn planar_stereo_description() -> AudioStreamBasicDescription {
        AudioStreamBasicDescription {
            sample_rate: f64::from(SAMPLE_RATE),
            format_id: LINEAR_PCM,
            format_flags: FLAG_IS_FLOAT | FLAG_IS_PACKED | FLAG_IS_NON_INTERLEAVED,
            bytes_per_packet: 4,
            frames_per_packet: 1,
            bytes_per_frame: 4,
            channels_per_frame: CHANNELS,
            bits_per_channel: 32,
            reserved: 0,
        }
    }

    /// Owns one system encoder. `None` is returned with the OSStatus when the
    /// converter cannot be created; callers report `AUDIO_UNAVAILABLE`.
    pub(crate) struct Encoder {
        handle: *mut c_void,
    }

    // The encoder is used from one thread at a time and owns no shared state.
    unsafe impl Send for Encoder {}

    impl Encoder {
        pub(crate) fn new(asbd: &AudioStreamBasicDescription) -> Result<Self, i32> {
            let handle = unsafe { se_opus_encoder_create(asbd) };
            if handle.is_null() {
                return Err(-2 /* SE_OPUS_ENCODER_UNAVAILABLE */);
            }
            Ok(Self { handle })
        }

        /// Pushes one planar stereo block; `left`/`right` hold `frames` samples each.
        pub(crate) fn push_planar(
            &mut self,
            left: &[f32],
            right: &[f32],
            frames: u32,
            sample_time: u64,
        ) -> i32 {
            debug_assert_eq!(left.len() >= frames as usize, true);
            debug_assert_eq!(right.len() >= frames as usize, true);
            // AudioBufferList is a variable-length struct: `buffers[1]` is followed
            // by a second AudioBuffer in the same allocation.
            #[repr(C)]
            struct StereoList {
                number_buffers: u32,
                buffers: [AudioBuffer; 2],
            }
            let list = StereoList {
                number_buffers: 2,
                buffers: [
                    AudioBuffer {
                        number_channels: 1,
                        data_byte_size: (frames as usize * 4) as u32,
                        data: left.as_ptr() as *mut c_void,
                    },
                    AudioBuffer {
                        number_channels: 1,
                        data_byte_size: (frames as usize * 4) as u32,
                        data: right.as_ptr() as *mut c_void,
                    },
                ],
            };
            unsafe {
                se_opus_encoder_push(
                    self.handle,
                    &list as *const StereoList as *const AudioBufferList,
                    frames,
                    sample_time,
                )
            }
        }

        /// Pulls the next encoded packet, if the encoder has one ready.
        pub(crate) fn next_packet(&mut self) -> Option<(Vec<u8>, u64, bool)> {
            let mut out = [0u8; se_transport::MAX_DESKTOP_OPUS_BYTES];
            let mut len = 0u32;
            let mut sample_time = 0u64;
            let mut discontinuity = false;
            let rc = unsafe {
                se_opus_encoder_next(
                    self.handle,
                    out.as_mut_ptr(),
                    out.len() as u32,
                    &mut len,
                    &mut sample_time,
                    &mut discontinuity,
                )
            };
            if rc < 0 || len == 0 {
                return None;
            }
            Some((out[..len as usize].to_vec(), sample_time, discontinuity))
        }
    }

    impl Drop for Encoder {
        fn drop(&mut self) {
            unsafe { se_opus_encoder_destroy(self.handle) };
        }
    }
}

/// Synthetic 440 Hz test tone in the stream's planar stereo format.
#[cfg(any(test, feature = "desktop-audio-tone"))]
pub(crate) fn tone_block(start_frame: u32, frames: u32) -> (Vec<f32>, Vec<f32>) {
    let mut left = Vec::with_capacity(frames as usize);
    let mut right = Vec::with_capacity(frames as usize);
    for i in 0..frames {
        let t = f64::from(start_frame + i) / f64::from(SAMPLE_RATE);
        let v = (2.0 * std::f64::consts::PI * 440.0 * t).sin() as f32 * 0.3;
        left.push(v);
        right.push(v);
    }
    (left, right)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[test]
    fn audio_header_roundtrips_epoch_seq_and_flags() {
        let bytes =
            se_transport::encode_desktop_audio(7, 9, 0x0102_0304_0506_0708, true, &[1, 2, 3])
                .unwrap();
        assert_eq!(bytes.len(), se_transport::DESKTOP_AUDIO_HEADER_LEN + 3);
        let decoded = se_transport::decode_desktop_audio(&bytes).unwrap();
        assert_eq!(
            (
                decoded.epoch,
                decoded.seq,
                decoded.sample_time,
                decoded.discontinuity
            ),
            (7, 9, 0x0102_0304_0506_0708, true)
        );
        // Unknown flag bits and oversized payloads are rejected, never decoded loosely.
        let mut bad = bytes.to_vec();
        bad[17] = 0x82;
        assert!(se_transport::decode_desktop_audio(&bad).is_none());
        assert!(se_transport::encode_desktop_audio(
            1,
            1,
            1,
            false,
            &vec![0; se_transport::MAX_DESKTOP_OPUS_BYTES + 1]
        )
        .is_none());
    }

    #[test]
    fn sequencer_restarts_epoch_flags_first_packet_and_rejects_oversize() {
        let mut sequencer = AudioSequencer::default();
        assert_eq!(sequencer.restart(), 1);
        let first = sequencer.stamp(100, false, vec![1]).unwrap();
        assert_eq!((first.epoch, first.seq, first.discontinuity), (1, 0, true));
        let second = sequencer.stamp(1060, false, vec![2]).unwrap();
        assert_eq!(
            (second.epoch, second.seq, second.discontinuity),
            (1, 1, false)
        );
        let gap = sequencer.stamp(2120, true, vec![3]).unwrap();
        assert!(gap.discontinuity);
        assert!(sequencer.stamp(0, false, Vec::new()).is_none());
        assert!(sequencer
            .stamp(0, false, vec![0; se_transport::MAX_DESKTOP_OPUS_BYTES + 1])
            .is_none());
        // A restart bumps the epoch and resets seq: the client flushes on epoch change.
        assert_eq!(sequencer.restart(), 2);
        let restarted = sequencer.stamp(9999, false, vec![4]).unwrap();
        assert_eq!(
            (restarted.epoch, restarted.seq, restarted.discontinuity),
            (2, 0, true)
        );
    }

    #[test]
    fn set_audio_gate_refuses_in_stable_order() {
        // Not negotiated (no datagrams / client did not offer opus): client error.
        assert_eq!(set_audio_gate(false, true, true), Err("INVALID_REQUEST"));
        // Negotiated but the local opt-in is off: stable code, nothing captured.
        assert_eq!(set_audio_gate(true, false, true), Err("AUDIO_DISABLED"));
        // Opt-in on but the encoder is missing on this Mac.
        assert_eq!(set_audio_gate(true, true, false), Err("AUDIO_UNAVAILABLE"));
        assert_eq!(set_audio_gate(true, true, true), Ok(()));
    }

    /// Real encoder: a synthetic 440 Hz tone through the bridge in 20 ms blocks
    /// yields Opus packets of a plausible size. Skips only when the encoder
    /// genuinely fails to initialise (prints the OSStatus), never on packet size.
    #[cfg(all(target_os = "macos", not(opus_bridge_missing)))]
    #[test]
    fn real_encoder_encodes_tone_into_plausible_opus_packets() {
        use native::{planar_stereo_description, Encoder};
        let mut encoder = match Encoder::new(&planar_stereo_description()) {
            Ok(encoder) => encoder,
            Err(status) => {
                eprintln!(
                    "desktop_audio_real_encoder_skip reason=encoder_init_failed osstatus={status}"
                );
                return;
            }
        };
        // One 960-frame (20 ms) block per push: 50 blocks → 50 packets. The
        // stream feeds 20 ms blocks the same way from SCK's delivery queue.
        let blocks = 50u32;
        let mut packets = Vec::new();
        for block in 0..blocks {
            let (left, right) = tone_block(block * FRAME_SAMPLES, FRAME_SAMPLES);
            let rc = encoder.push_planar(
                &left,
                &right,
                FRAME_SAMPLES,
                u64::from(block) * u64::from(FRAME_SAMPLES),
            );
            assert_eq!(rc, 0, "push failed with bridge code {rc}");
            while let Some((opus, sample_time, discontinuity)) = encoder.next_packet() {
                packets.push((opus.len(), sample_time, discontinuity));
            }
        }
        let sizes: Vec<usize> = packets.iter().map(|(size, _, _)| *size).collect();
        eprintln!(
            "desktop_audio_real_encoder packets={} min={} max={} first_sizes={:?}",
            sizes.len(),
            sizes.iter().min().copied().unwrap_or(0),
            sizes.iter().max().copied().unwrap_or(0),
            &sizes[..sizes.len().min(8)]
        );
        // Encoder priming may hold back the first block; everything after is one packet per block.
        assert!(
            packets.len() >= 49,
            "expected one packet per 960-frame block, got {}",
            packets.len()
        );
        for (size, _, _) in &packets {
            assert!(
                (40..=500).contains(size),
                "opus packet size {size} outside plausible range"
            );
        }
        // 960 frames = 20 ms: consecutive packets advance the sample clock by 960.
        for pair in packets.windows(2) {
            assert_eq!(pair[1].1 - pair[0].1, u64::from(FRAME_SAMPLES));
        }
        assert!(packets[0].2, "first packet of a stream is a discontinuity");
        assert!(packets[1..].iter().all(|(_, _, disc)| !disc));
    }
}
