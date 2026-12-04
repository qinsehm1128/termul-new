//! Native macOS ScreenCaptureKit bridge (macOS 12.3+).
//!
//! Compiled by `build.rs` with `clang -fobjc-arc` and linked weakly against
//! `ScreenCaptureKit.framework` so the binary still loads on older macOS.
//! Every entry point is a no-op/NULL there, which is what the Rust fallback
//! path expects.
//!
//! Contract: a captured frame is a retained `CVPixelBuffer` (BGRA). Ownership
//! transfers to the caller of `se_sck_next_frame`, which must `CFRelease` it.
//! Buffers are never copied on this side.
//!
//! Audio (macOS 13+): when requested at creation, `SCStreamOutputTypeAudio`
//! samples are encoded to Opus by `opus_bridge.m` on SCK's delivery queue and
//! handed to the capture thread through an independent bounded queue
//! (`se_sck_next_audio`); audio never touches the frame slot or the encoder.

#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreVideo/CoreVideo.h>

// ScreenCaptureKit is compiled against directly and linked weakly by Cargo
// (`-Wl,-weak_framework,ScreenCaptureKit`). Guard every use on a runtime class
// lookup so pre-12.3 systems never message a missing class.
#import <ScreenCaptureKit/ScreenCaptureKit.h>

#include <stdint.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdatomic.h>

// PCM -> Opus encoder implemented in `opus_bridge.m` (linked from build.rs).
// Weak imports: the SCK bridge must still link when the Opus bridge failed to
// compile (`opus_bridge_missing`); the audio path then reports no packets
// instead of breaking video capture. Guarded at runtime in `consumeAudio`.
#define SE_OPUS_WEAK __attribute__((weak_import))
SE_OPUS_WEAK void *se_opus_encoder_create(const AudioStreamBasicDescription *asbd);
SE_OPUS_WEAK void se_opus_encoder_destroy(void *handle);
SE_OPUS_WEAK int se_opus_encoder_push(void *handle, const AudioBufferList *abl, uint32_t frames, uint64_t sampleTime);
SE_OPUS_WEAK int se_opus_encoder_next(void *handle, uint8_t *out, uint32_t capacity, uint32_t *outLen,
                                      uint64_t *sampleTime, bool *discontinuity);

// Only allowlisted event IDs and aggregate counts cross into the Rust logger.
// Keep IDs in sync with se_sck_audit in sck.rs.
typedef enum {
    SCK_AUDIT_ENCODER_UNAVAILABLE = 1,
    SCK_AUDIT_STREAM_STOPPED,
    SCK_AUDIT_STOP_OK,
    SCK_AUDIT_STOP_FAILED,
    SCK_AUDIT_STOP_TIMEOUT,
    SCK_AUDIT_LATE_START_STOPPED,
    SCK_AUDIT_LATE_START_FAILED,
    SCK_AUDIT_LATE_STOP_OK,
    SCK_AUDIT_LATE_STOP_FAILED,
    SCK_AUDIT_AUDIO_DROPS,
} SeSckAuditEvent;
void se_sck_audit(int event, uint64_t count);

#define SE_SCK_OK 0
#define SE_SCK_UNSUPPORTED 1
#define SE_SCK_FAILED 2
#define SE_SCK_NO_FRAME 3
#define SE_SCK_RESET 4

/// Maximum encoded packets waiting for the Rust consumer (500 ms at 20 ms).
/// The queue is independent of the frame slot so audio can never delay video.
#define SE_SCK_AUDIO_QUEUE_CAPACITY 25
/// Maximum Opus payload accepted from the encoder (wire limit, not header).
#define SE_SCK_MAX_OPUS_BYTES 500

typedef struct SeSckCapture SeSckCapture;

typedef struct {
    CVPixelBufferRef pixel_buffer; // retained; caller owns one reference
    uint32_t width;
    uint32_t height;
} SeSckFrame;

#pragma mark - Frame slot

/// Thread-safe one-deep handoff between the SCK delivery queue and the Rust
/// capture thread. Only the newest buffer is kept; older ones are released.
@interface SeSckFrameSlot : NSObject
@property(nonatomic, strong) NSCondition *condition;
@property(nonatomic, assign) CVPixelBufferRef latest; // retained
@property(nonatomic, assign) uint64_t version;
@property(nonatomic, assign) uint64_t consumed;
@property(nonatomic, assign) bool needsReset;
@property(nonatomic, assign) bool closed;
@end

@implementation SeSckFrameSlot
- (instancetype)init {
    self = [super init];
    if (self) {
        _condition = [[NSCondition alloc] init];
        _latest = NULL;
        _version = 0;
        _consumed = 0;
        _needsReset = false;
    }
    return self;
}

- (void)push:(CVPixelBufferRef)buffer {
    if (buffer == NULL) {
        return;
    }
    [self.condition lock];
    if (self.closed) {
        [self.condition unlock];
        return;
    }
    CVPixelBufferRetain(buffer);
    CVPixelBufferRef previous = self.latest;
    self.latest = buffer;
    self.version += 1;
    self.needsReset = false;
    [self.condition broadcast];
    [self.condition unlock];
    if (previous != NULL) {
        CVPixelBufferRelease(previous);
    }
}

/// Waits up to `timeoutMs` for a frame newer than everything consumed so far.
/// Returns SE_SCK_OK with a retained buffer, SE_SCK_NO_FRAME on timeout and
/// SE_SCK_RESET after `se_sck_reset` invalidated the pending sample.
- (int)takeNewFrame:(SeSckFrame *)out timeoutMs:(uint32_t)timeoutMs {
    [self.condition lock];
    if (self.needsReset) {
        self.needsReset = false;
        [self.condition unlock];
        return SE_SCK_RESET;
    }
    if (self.latest == NULL || self.version <= self.consumed) {
        NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:((double)timeoutMs) / 1000.0];
        while (!self.closed && (self.latest == NULL || self.version <= self.consumed)) {
            if (![self.condition waitUntilDate:deadline]) {
                break;
            }
            if (self.needsReset) {
                self.needsReset = false;
                [self.condition unlock];
                return SE_SCK_RESET;
            }
        }
    }
    if (self.needsReset) {
        self.needsReset = false;
        [self.condition unlock];
        return SE_SCK_RESET;
    }
    if (self.latest == NULL || self.version <= self.consumed) {
        [self.condition unlock];
        return SE_SCK_NO_FRAME;
    }
    // Keep the reference we hand over: the slot may replace it at any time.
    CVPixelBufferRef buffer = self.latest;
    CVPixelBufferRetain(buffer);
    self.consumed = self.version;
    out->pixel_buffer = buffer;
    out->width = (uint32_t)CVPixelBufferGetWidth(buffer);
    out->height = (uint32_t)CVPixelBufferGetHeight(buffer);
    [self.condition unlock];
    return SE_SCK_OK;
}

- (void)invalidateClosing:(bool)close {
    [self.condition lock];
    self.closed |= close;
    CVPixelBufferRef previous = self.latest;
    self.latest = NULL;
    self.version += 1;
    self.consumed = 0;
    self.needsReset = true;
    [self.condition broadcast];
    [self.condition unlock];
    if (previous != NULL) {
        CVPixelBufferRelease(previous);
    }
}

- (void)dealloc {
    if (_latest != NULL) {
        CVPixelBufferRelease(_latest);
        _latest = NULL;
    }
}
@end

#pragma mark - Audio packet queue

/// Thread-safe bounded FIFO of encoded Opus packets between the SCK audio
/// delivery queue and the Rust capture thread. Oldest packets are dropped on
/// overflow and the next delivered packet carries the discontinuity flag.
@interface SeSckAudioQueue : NSObject
@property(nonatomic, strong) NSCondition *condition;
@property(nonatomic, strong) NSMutableArray<NSData *> *packets;
@property(nonatomic, strong) NSMutableArray<NSNumber *> *sampleTimes;
@property(nonatomic, assign) bool pendingDiscontinuity;
@property(nonatomic, assign) uint64_t dropped;
@property(nonatomic, assign) bool closed;
@end

@implementation SeSckAudioQueue
- (instancetype)init {
    self = [super init];
    if (self) {
        _condition = [[NSCondition alloc] init];
        _packets = [NSMutableArray arrayWithCapacity:SE_SCK_AUDIO_QUEUE_CAPACITY];
        _sampleTimes = [NSMutableArray arrayWithCapacity:SE_SCK_AUDIO_QUEUE_CAPACITY];
        _pendingDiscontinuity = true; // first packet of a new capture is a discontinuity
        _dropped = 0;
    }
    return self;
}

- (void)push:(NSData *)packet sampleTime:(uint64_t)sampleTime discontinuity:(bool)discontinuity {
    [self.condition lock];
    if (self.closed) {
        [self.condition unlock];
        return;
    }
    if (self.packets.count >= SE_SCK_AUDIO_QUEUE_CAPACITY) {
        [self.packets removeObjectAtIndex:0];
        [self.sampleTimes removeObjectAtIndex:0];
        self.dropped += 1;
        self.pendingDiscontinuity = true;
    }
    [self.packets addObject:packet];
    [self.sampleTimes addObject:@(sampleTime)];
    if (discontinuity) self.pendingDiscontinuity = true;
    [self.condition broadcast];
    [self.condition unlock];
}

/// Blocks up to `timeoutMs` for one packet. Writes at most `capacity` bytes.
- (int)take:(uint8_t *)out capacity:(uint32_t)capacity outLen:(uint32_t *)outLen
  sampleTime:(uint64_t *)sampleTime discontinuity:(bool *)discontinuity
   timeoutMs:(uint32_t)timeoutMs {
    [self.condition lock];
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:((double)timeoutMs) / 1000.0];
    while (self.packets.count == 0) {
        if (self.closed || ![self.condition waitUntilDate:deadline]) {
            [self.condition unlock];
            return SE_SCK_NO_FRAME;
        }
    }
    NSData *packet = self.packets[0];
    [self.packets removeObjectAtIndex:0];
    uint64_t time = self.sampleTimes[0].unsignedLongLongValue;
    [self.sampleTimes removeObjectAtIndex:0];
    bool disc = self.pendingDiscontinuity;
    self.pendingDiscontinuity = false;
    uint32_t length = (uint32_t)packet.length;
    if (length > capacity) {
        [self.condition unlock];
        return SE_SCK_FAILED;
    }
    memcpy(out, packet.bytes, length);
    *outLen = length;
    if (sampleTime != NULL) *sampleTime = time;
    if (discontinuity != NULL) *discontinuity = disc;
    [self.condition unlock];
    return SE_SCK_OK;
}

- (uint64_t)flushClosing:(bool)close {
    [self.condition lock];
    self.closed |= close;
    [self.packets removeAllObjects];
    [self.sampleTimes removeAllObjects];
    self.pendingDiscontinuity = true;
    uint64_t dropped = self.dropped;
    if (close) [self.condition broadcast];
    [self.condition unlock];
    return dropped;
}
@end

#pragma mark - Stream output

@interface SeSckStreamOutput : NSObject <SCStreamOutput, SCStreamDelegate> {
    atomic_bool _acceptingSamples;
}
@property(nonatomic, strong, readonly) SeSckFrameSlot *slot;
@property(nonatomic, strong, readonly) SeSckAudioQueue *audioQueue; // nil when audio is off
@property(nonatomic, strong, readonly) dispatch_queue_t audioDelivery;
@property(nonatomic, assign) void *opusEncoder; // owned; created lazily from the first audio format
@property(nonatomic, assign) AudioStreamBasicDescription audioFormat;
@property(nonatomic, assign) bool audioFormatKnown;
@end

@implementation SeSckStreamOutput
- (instancetype)initWithAudio:(bool)audio {
    self = [super init];
    if (self) {
        atomic_init(&_acceptingSamples, true);
        _slot = [[SeSckFrameSlot alloc] init];
        if (audio) {
            _audioQueue = [[SeSckAudioQueue alloc] init];
            _audioDelivery = dispatch_queue_create("se.desktop.sck.audio", DISPATCH_QUEUE_SERIAL);
        }
    }
    return self;
}

- (bool)isAcceptingSamples {
    return atomic_load(&_acceptingSamples);
}

- (void)close {
    // Serialize concurrent stop/error calls so each returns with both handoffs closed.
    @synchronized(self) {
        if (!atomic_exchange(&_acceptingSamples, false)) return;
        [self.slot invalidateClosing:true];
        uint64_t dropped = [self.audioQueue flushClosing:true];
        if (dropped != 0) se_sck_audit(SCK_AUDIT_AUDIO_DROPS, dropped);
        if (self.audioDelivery != nil) {
            // Don't extend the stop deadline waiting on AVAudioConverter. In-flight
            // work cannot publish into the closed queue, and disposal follows it.
            dispatch_async(self.audioDelivery, ^{
                if (self.opusEncoder != NULL) {
                    se_opus_encoder_destroy(self.opusEncoder);
                    self.opusEncoder = NULL;
                }
            });
        }
    }
}

- (void)stream:(SCStream *)stream
    didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer
                   ofType:(SCStreamOutputType)type API_AVAILABLE(macos(12.3)) {
    if (sampleBuffer == NULL || !atomic_load(&_acceptingSamples)) {
        return;
    }
    if (@available(macOS 13.0, *)) {
        if (type == SCStreamOutputTypeAudio) {
            [self consumeAudio:sampleBuffer];
            return;
        }
    }
    if (type != SCStreamOutputTypeScreen) {
        return;
    }
    if (!CMSampleBufferIsValid(sampleBuffer)) {
        return;
    }
    CVImageBufferRef image = CMSampleBufferGetImageBuffer(sampleBuffer);
    if (image == NULL) {
        return;
    }
    CVPixelBufferRef pixel = (CVPixelBufferRef)image;
    // BGRA preview frames arrive complete; skip attachments-only updates.
    [self.slot push:pixel];
}

/// Encodes one SCK audio sample buffer. Encoding happens here (SCK's own
/// queue) so the capture thread only drains ready packets; a 960-frame Opus
/// packet costs a fraction of a millisecond.
- (void)consumeAudio:(CMSampleBufferRef)sampleBuffer {
    if (self.audioQueue == nil || !CMSampleBufferIsValid(sampleBuffer)) {
        return;
    }
    dispatch_assert_queue(self.audioDelivery);
    CMFormatDescriptionRef format = CMSampleBufferGetFormatDescription(sampleBuffer);
    if (format == NULL) {
        return;
    }
    const AudioStreamBasicDescription *asbd = CMAudioFormatDescriptionGetStreamBasicDescription(format);
    if (asbd == NULL || asbd->mSampleRate <= 0 || asbd->mChannelsPerFrame == 0) {
        return;
    }
    const AudioStreamBasicDescription incoming = *asbd;
    const AudioStreamBasicDescription current = self.audioFormat;
    if (!self.audioFormatKnown || memcmp(&current, &incoming, sizeof(incoming)) != 0) {
        // Format change (or first buffer): the encoder is format-bound, so it
        // is rebuilt; pending audio is stale and dropped.
        if (self.opusEncoder != NULL) {
            se_opus_encoder_destroy(self.opusEncoder);
            self.opusEncoder = NULL;
        }
        [self.audioQueue flushClosing:false];
        self.audioFormat = incoming;
        self.audioFormatKnown = true;
        self.opusEncoder = se_opus_encoder_create(asbd);
        if (self.opusEncoder == NULL) {
            se_sck_audit(SCK_AUDIT_ENCODER_UNAVAILABLE, 0);
            return;
        }
    }
    if (self.opusEncoder == NULL) return;
    CMItemCount frames = CMSampleBufferGetNumSamples(sampleBuffer);
    if (frames <= 0 || (uint64_t)frames > UINT32_MAX) return;

    // The sizing call does not extract PCM or return a retained block.
    size_t listSize = 0;
    const uint32_t flags = kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment;
    OSStatus status = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
        sampleBuffer, &listSize, NULL, 0, NULL, NULL, flags, NULL);
    if (status != noErr || listSize < sizeof(AudioBufferList) || listSize > 64 * 1024) return;
    AudioBufferList *list = calloc(1, listSize);
    if (list == NULL) return;

    CMBlockBufferRef blockBuffer = NULL;
    status = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
        sampleBuffer, NULL, list, listSize, NULL, NULL, flags, &blockBuffer);
    int rc = -1;
    if (status == noErr && blockBuffer != NULL &&
        list->mNumberBuffers <= (listSize - offsetof(AudioBufferList, mBuffers)) / sizeof(AudioBuffer)) {
        // Opus packet timestamps and their 960-frame increments use the wire clock.
        CMTime pts = CMTimeConvertScale(CMSampleBufferGetPresentationTimeStamp(sampleBuffer),
                                        48000, kCMTimeRoundingMethod_RoundHalfAwayFromZero);
        uint64_t sampleTime = CMTIME_IS_NUMERIC(pts) && pts.value > 0 ? (uint64_t)pts.value : 0;
        rc = se_opus_encoder_push(self.opusEncoder, list, (uint32_t)frames, sampleTime);
    }
    if (blockBuffer != NULL) CFRelease(blockBuffer);
    free(list);
    if (rc != 0) return;
    uint8_t packet[SE_SCK_MAX_OPUS_BYTES];
    while (atomic_load(&_acceptingSamples)) {
        uint32_t length = 0;
        uint64_t packetTime = 0;
        bool discontinuity = false;
        int prc = se_opus_encoder_next(self.opusEncoder, packet, sizeof(packet), &length, &packetTime, &discontinuity);
        if (prc < 0 || length == 0) {
            break;
        }
        if (length > SE_SCK_MAX_OPUS_BYTES) {
            break;
        }
        [self.audioQueue push:[NSData dataWithBytes:packet length:length] sampleTime:packetTime discontinuity:discontinuity];
    }
}

- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error API_AVAILABLE(macos(12.3)) {
    (void)stream;
    [self close];
    if (error != nil) se_sck_audit(SCK_AUDIT_STREAM_STOPPED, 0);
}
@end

#pragma mark - Capture handle

struct SeSckCapture {
    CFTypeRef stream; // +1 (CFBridgingRetain)
    CFTypeRef output; // +1 (CFBridgingRetain)
    CFTypeRef slot; // +1 (CFBridgingRetain)
    CFTypeRef audio_queue; // +1, NULL unless audio capture was requested
    CGDirectDisplayID display_id;
    uint32_t width;
    uint32_t height;
    uint32_t fps;
    bool captures_audio;
};

static uint32_t even_dimension(uint32_t value) {
    return value & ~1u;
}

typedef enum {
    SCK_PENDING,
    SCK_COMPLETED,
    SCK_COMPLETION_FAILED,
    SCK_ABANDONED,
    SCK_AUDIO_DENIED,
} SeSckCompletion;

typedef void (^SeSckCompletionHandler)(NSError *);
typedef void (^SeSckOperation)(SeSckCompletionHandler);
typedef bool (*SeSckAudioAdmission)(const void *context);

// The semaphore bounds the synchronous wait; the atomic handoff elects exactly
// one late-cleanup owner even if completion races the timeout. Do not access
// caller-owned or handle storage from a completion (it may already be gone).
static SeSckCompletion wait_for_completion(SeSckOperation operation, int64_t timeout,
                                           dispatch_block_t invalidate,
                                           void (^late)(SeSckCompletion)) {
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    dispatch_time_t deadline = dispatch_time(DISPATCH_TIME_NOW, timeout);
    __block atomic_int state = SCK_PENDING;
    operation(^(NSError *error) {
        SeSckCompletion result = error == nil ? SCK_COMPLETED : SCK_COMPLETION_FAILED;
        int expected = SCK_PENDING;
        if (atomic_compare_exchange_strong(&state, &expected, result)) {
            dispatch_semaphore_signal(done);
        } else if (expected == SCK_ABANDONED && late != nil) {
            late(result);
        }
    });
    if (dispatch_semaphore_wait(done, deadline) == 0) {
        return (SeSckCompletion)atomic_load(&state);
    }
    if (invalidate != nil) invalidate();
    int completed = atomic_exchange(&state, SCK_ABANDONED);
    if (completed != SCK_PENDING && late != nil) late((SeSckCompletion)completed);
    return SCK_ABANDONED;
}

static void stop_stream(SCStream *stream, bool afterLateStart, int64_t timeout) API_AVAILABLE(macos(12.3));
static void stop_stream(SCStream *stream, bool afterLateStart, int64_t timeout) {
    SeSckCompletion result = wait_for_completion(^(SeSckCompletionHandler done) {
        [stream stopCaptureWithCompletionHandler:done];
    }, timeout, nil, ^(SeSckCompletion late) {
        se_sck_audit(late == SCK_COMPLETED ? SCK_AUDIT_LATE_STOP_OK : SCK_AUDIT_LATE_STOP_FAILED, 0);
    });
    SeSckAuditEvent event = result == SCK_ABANDONED ? SCK_AUDIT_STOP_TIMEOUT :
        result == SCK_COMPLETED ? (afterLateStart ? SCK_AUDIT_LATE_START_STOPPED : SCK_AUDIT_STOP_OK) :
        SCK_AUDIT_STOP_FAILED;
    se_sck_audit(event, 0);
}

static SeSckCompletion start_stream(SCStream *stream, SeSckStreamOutput *output, int64_t timeout,
                                    int64_t stopTimeout, SeSckAudioAdmission admission,
                                    const void *admissionContext) API_AVAILABLE(macos(12.3));
static SeSckCompletion start_stream(SCStream *stream, SeSckStreamOutput *output, int64_t timeout,
                                    int64_t stopTimeout, SeSckAudioAdmission admission,
                                    const void *admissionContext) {
    // Grant pointers are borrowed from Rust and must never enter any completion
    // block. Only this synchronous stack may invoke them.
    if (admission != NULL && !admission(admissionContext)) return SCK_AUDIO_DENIED;
    // SCK can retain a pending completion. The completion cannot retain the
    // SCStream back: if the framework releases the stream, dealloc cleans it;
    // if it still owns a late successful start, explicitly stop that stream.
    __weak SCStream *weakStream = stream;
    SeSckCompletion result = wait_for_completion(^(SeSckCompletionHandler done) {
        [stream startCaptureWithCompletionHandler:done];
    }, timeout, ^{ [output close]; }, ^(SeSckCompletion late) {
        if (late != SCK_COMPLETED) {
            se_sck_audit(SCK_AUDIT_LATE_START_FAILED, 0);
            return;
        }
        SCStream *lateStream = weakStream;
        if (lateStream != nil) {
            // Avoid invoking a blocking stop on SCK's completion queue.
            dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{ stop_stream(lateStream, true, stopTimeout); });
        }
    });
    if (result == SCK_COMPLETED && admission != NULL && !admission(admissionContext)) {
        [output close];
        stop_stream(stream, false, stopTimeout);
        return SCK_AUDIO_DENIED;
    }
    return result;
}

// Reject timeout without reading a result that a callback could still write.
static SCShareableContent *fetch_content(bool *timedOut) API_AVAILABLE(macos(12.3));
static SCShareableContent *fetch_content(bool *timedOut) {
    __block SCShareableContent *result = nil;
    dispatch_semaphore_t semaphore = dispatch_semaphore_create(0);
    [SCShareableContent getShareableContentExcludingDesktopWindows:NO
                                              onScreenWindowsOnly:YES
                                                completionHandler:^(SCShareableContent *content,
                                                                    NSError *error) {
        if (error == nil) result = content;
        dispatch_semaphore_signal(semaphore);
    }];
    *timedOut = dispatch_semaphore_wait(semaphore, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC)) != 0;
    return *timedOut ? nil : result;
}

static bool opus_bridge_present(void) {
    return se_opus_encoder_create != NULL && se_opus_encoder_destroy != NULL &&
           se_opus_encoder_push != NULL && se_opus_encoder_next != NULL;
}

static bool sck_classes_present(void) {
    return NSClassFromString(@"SCStream") != nil && NSClassFromString(@"SCShareableContent") != nil;
}

// No permissions or capture side effects: capability negotiation still needs
// opt-in and the separate Opus converter probe before offering audio.
bool se_sck_audio_supported(void) {
    if (@available(macOS 13.0, *)) {
        return sck_classes_present() && opus_bridge_present();
    }
    return false;
}

static SeSckCapture *fail_create(char *buffer, size_t capacity, const char *code) {
    if (buffer != NULL && capacity != 0) strlcpy(buffer, code, capacity);
    return NULL;
}

static SCStreamConfiguration *make_configuration(uint32_t width, uint32_t height, uint32_t fps, bool captures_audio)
    API_AVAILABLE(macos(12.3));
static SCStreamConfiguration *make_configuration(uint32_t width, uint32_t height, uint32_t fps, bool captures_audio) {
    SCStreamConfiguration *config = [[SCStreamConfiguration alloc] init];
    config.width = width;
    config.height = height;
    // Zero CPU-side RGBA->BGRA conversion: ScreenCaptureKit delivers BGRA that
    // VideoToolbox consumes without a copy.
    config.pixelFormat = kCVPixelFormatType_32BGRA;
    // The cursor is never embedded: legacy clients draw their own from
    // `cursor_state`, `separateV1` clients draw the 0x17 overlay.
    config.showsCursor = NO;
    config.queueDepth = 3;
    config.scalesToFit = YES;
    config.minimumFrameInterval = CMTimeMake(1, (int32_t)(fps > 0 ? fps : 30));
    if (@available(macOS 13.0, *)) {
        if (captures_audio) {
            // System audio only; exclude this process to avoid feedback.
            config.capturesAudio = YES;
            config.excludesCurrentProcessAudio = YES;
            config.sampleRate = 48000;
            config.channelCount = 2;
        }
    }
    return config;
}

static SeSckCapture *create_capture(CGDirectDisplayID display_id, uint32_t width, uint32_t height,
                                    uint32_t fps, bool captures_audio, SeSckAudioAdmission admission,
                                    const void *admissionContext, char *error_buffer, size_t error_capacity) API_AVAILABLE(macos(12.3));
static SeSckCapture *create_capture(CGDirectDisplayID display_id, uint32_t width, uint32_t height,
                                    uint32_t fps, bool captures_audio, SeSckAudioAdmission admission,
                                    const void *admissionContext, char *error_buffer, size_t error_capacity) {
    uint32_t target_width = even_dimension(width);
    uint32_t target_height = even_dimension(height);
    if (target_width == 0 || target_height == 0) {
        return fail_create(error_buffer, error_capacity, "SCK_INVALID_DIMENSIONS");
    }
    uint32_t target_fps = fps > 0 ? fps : 30;

    bool contentTimedOut;
    SCShareableContent *content = fetch_content(&contentTimedOut);
    if (content == nil) {
        return fail_create(error_buffer, error_capacity, contentTimedOut ? "SCK_CONTENT_TIMEOUT" : "SCK_CONTENT_FAILED");
    }

    SCDisplay *selected = nil;
    for (SCDisplay *display in content.displays) {
        if (display.displayID == display_id) {
            selected = display;
            break;
        }
    }
    if (selected == nil) return fail_create(error_buffer, error_capacity, "SCK_DISPLAY_NOT_FOUND");

    SeSckStreamOutput *output = [[SeSckStreamOutput alloc] initWithAudio:captures_audio];
    SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:selected excludingWindows:@[]];
    SCStreamConfiguration *config = make_configuration(target_width, target_height, target_fps, captures_audio);
    SCStream *stream = [[SCStream alloc] initWithFilter:filter configuration:config delegate:output];
    if (stream == nil) return fail_create(error_buffer, error_capacity, "SCK_CREATE_FAILED");

    BOOL added = [stream addStreamOutput:output
                                    type:SCStreamOutputTypeScreen
                      sampleHandlerQueue:dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0)
                                   error:NULL];
    if (!added) {
        [output close];
        return fail_create(error_buffer, error_capacity, "SCK_ADD_VIDEO_FAILED");
    }
    if (@available(macOS 13.0, *)) {
        if (captures_audio && ![stream addStreamOutput:output type:SCStreamOutputTypeAudio
                                     sampleHandlerQueue:output.audioDelivery error:NULL]) {
            [output close];
            return fail_create(error_buffer, error_capacity, "SCK_ADD_AUDIO_FAILED");
        }
    }

    // Allocate before starting. Failed allocation never leaves a running stream.
    SeSckCapture *capture = calloc(1, sizeof(SeSckCapture));
    if (capture == NULL) {
        [output close];
        return fail_create(error_buffer, error_capacity, "SCK_ALLOCATION_FAILED");
    }
    SeSckCompletion result = start_stream(stream, output, 5 * NSEC_PER_SEC, 2 * NSEC_PER_SEC,
                                          admission, admissionContext);
    if (result != SCK_COMPLETED || !output.isAcceptingSamples) {
        [output close];
        free(capture);
        const char *code = result == SCK_AUDIO_DENIED ? "AUDIO_DISABLED" :
            result == SCK_ABANDONED ? "SCK_START_TIMEOUT" : "SCK_START_FAILED";
        return fail_create(error_buffer, error_capacity, code);
    }

    // Insert into the C struct as CFTypeRefs (the +1 transfer from ARC is
    // explicit); borrowing happens before every message send below.
    capture->stream = CFBridgingRetain(stream);
    capture->output = CFBridgingRetain(output);
    capture->slot = CFBridgingRetain(output.slot);
    capture->audio_queue = captures_audio ? CFBridgingRetain(output.audioQueue) : NULL;
    capture->display_id = display_id;
    capture->width = target_width;
    capture->height = target_height;
    capture->fps = target_fps;
    capture->captures_audio = captures_audio;
    return capture;
}

SeSckCapture *se_sck_create(CGDirectDisplayID display_id, uint32_t width, uint32_t height,
                            uint32_t fps, bool captures_audio, SeSckAudioAdmission admission,
                            const void *admissionContext, char *error_buffer, size_t error_capacity) {
    if (@available(macOS 12.3, *)) {
        if (!sck_classes_present()) return fail_create(error_buffer, error_capacity, "SCK_UNSUPPORTED");
        if (captures_audio && !se_sck_audio_supported()) {
            return fail_create(error_buffer, error_capacity, "AUDIO_UNAVAILABLE");
        }
        return create_capture(display_id, width, height, fps, captures_audio,
                              captures_audio ? admission : NULL, admissionContext, error_buffer, error_capacity);
    }
    return fail_create(error_buffer, error_capacity, "SCK_UNSUPPORTED");
}

void se_sck_destroy(SeSckCapture *capture) {
    if (capture == NULL) {
        return;
    }
    [(__bridge SeSckStreamOutput *)capture->output close];
    if (@available(macOS 12.3, *)) stop_stream((__bridge SCStream *)capture->stream, false, 2 * NSEC_PER_SEC);
    CFRelease(capture->stream);
    CFRelease(capture->output);
    CFRelease(capture->slot);
    if (capture->audio_queue != NULL) CFRelease(capture->audio_queue);
    free(capture);
}

CGDirectDisplayID se_sck_display_id(const SeSckCapture *capture) {
    return capture == NULL ? 0 : capture->display_id;
}

uint32_t se_sck_width(const SeSckCapture *capture) {
    return capture == NULL ? 0 : capture->width;
}

uint32_t se_sck_height(const SeSckCapture *capture) {
    return capture == NULL ? 0 : capture->height;
}

void se_sck_reset(SeSckCapture *capture) {
    if (capture == NULL || capture->slot == NULL) {
        return;
    }
    [(__bridge SeSckFrameSlot *)capture->slot invalidateClosing:false];
}

int se_sck_next_frame(SeSckCapture *capture, uint32_t timeout_ms, SeSckFrame *out_frame) {
    if (capture == NULL || out_frame == NULL) {
        return SE_SCK_FAILED;
    }
    return [(__bridge SeSckFrameSlot *)capture->slot takeNewFrame:out_frame timeoutMs:timeout_ms];
}

bool se_sck_captures_audio(const SeSckCapture *capture) {
    return capture != NULL && capture->captures_audio &&
        [(__bridge SeSckStreamOutput *)capture->output isAcceptingSamples];
}

/// Takes one encoded Opus packet. Returns SE_SCK_OK with `out_len` > 0, or
/// SE_SCK_NO_FRAME on timeout. Audio content is never logged.
int se_sck_next_audio(SeSckCapture *capture,
                      uint32_t timeout_ms,
                      uint8_t *out,
                      uint32_t capacity,
                      uint32_t *out_len,
                      uint64_t *sample_time,
                      bool *discontinuity) {
    if (capture == NULL || capture->audio_queue == NULL || out == NULL || out_len == NULL) {
        return SE_SCK_FAILED;
    }
    return [(__bridge SeSckAudioQueue *)capture->audio_queue take:out capacity:capacity outLen:out_len
                                                      sampleTime:sample_time discontinuity:discontinuity
                                                       timeoutMs:timeout_ms];
}

#if defined(SE_SCK_SELF_TEST)
// Permission-free native regression harness. Build this file with
// -DSE_SCK_SELF_TEST and link opus_bridge.m + the normal macOS frameworks.
#import <AVFAudio/AVFAudio.h>
#include <assert.h>

static atomic_uint auditCounts[SCK_AUDIT_AUDIO_DROPS + 1];
void se_sck_audit(int event, uint64_t count) {
    (void)count;
    assert(event > 0 && event <= SCK_AUDIT_AUDIO_DROPS);
    atomic_fetch_add(&auditCounts[event], 1);
}

typedef struct {
    UInt32 mNumberBuffers;
    AudioBuffer mBuffers[2];
} TestAudioList;

enum { testFrames = 960 };

typedef enum { testFloat32, testInt16, testInt32 } TestSample;

static AudioStreamBasicDescription test_format(bool planar, TestSample kind) {
    UInt32 bytes = (kind == testInt16 ? sizeof(int16_t) : 4) * (planar ? 1 : 2);
    return (AudioStreamBasicDescription){
        .mSampleRate = 48000,
        .mFormatID = kAudioFormatLinearPCM,
        .mFormatFlags = kAudioFormatFlagIsPacked | (kind == testInt16 || kind == testInt32 ? kAudioFormatFlagIsSignedInteger : kAudioFormatFlagIsFloat) |
                        (planar ? kAudioFormatFlagIsNonInterleaved : 0),
        .mBytesPerPacket = bytes,
        .mFramesPerPacket = 1,
        .mBytesPerFrame = bytes,
        .mChannelsPerFrame = 2,
        .mBitsPerChannel = kind == testInt16 ? 16 : 32,
    };
}

static CMSampleBufferRef test_sample(bool planar, TestSample kind, int64_t pts) CF_RETURNS_RETAINED {
    AudioStreamBasicDescription format = test_format(planar, kind);
    CMAudioFormatDescriptionRef description = NULL;
    assert(CMAudioFormatDescriptionCreate(NULL, &format, 0, NULL, 0, NULL, NULL, &description) == noErr);
    CMSampleTimingInfo timing = { CMTimeMake(1, 48000), CMTimeMake(pts, 48000), kCMTimeInvalid };
    CMSampleBufferRef sample = NULL;
    assert(CMSampleBufferCreate(NULL, NULL, false, NULL, NULL, description, testFrames,
                                1, &timing, 0, NULL, &sample) == noErr);
    CFRelease(description);

    float floats[2 * testFrames];
    int16_t integers[2 * testFrames];
    int32_t longs[2 * testFrames];
    for (int i = 0; i < testFrames; ++i) {
        for (int ch = 0; ch < 2; ++ch) {
            int index = planar ? ch * testFrames + i : 2 * i + ch;
            // Distinct channels catch bad interleaved stride and channel order.
            double hz = ch == 0 ? 400 : 1000;
            integers[index] = (int16_t)(8192 * sin(2 * M_PI * hz * i / 48000));
            floats[index] = integers[index] / 32768.0f;
            longs[index] = integers[index] * 65536;
        }
    }
    uint8_t *data = kind == testInt16 ? (uint8_t *)integers : kind == testInt32 ? (uint8_t *)longs : (uint8_t *)floats;
    UInt32 bytes = testFrames * format.mBytesPerFrame;
    TestAudioList list = { planar ? 2 : 1, {{ planar ? 1 : 2, bytes, data }, { 1, bytes, planar ? data + bytes : NULL }} };
    assert(CMSampleBufferSetDataBufferFromAudioBufferList(sample, NULL, NULL, 0, (const AudioBufferList *)&list) == noErr);
    assert(CMSampleBufferSetDataReady(sample) == noErr);
    return sample;
}

static int test_take(SeSckStreamOutput *output, uint8_t *opus, uint32_t *len, uint64_t *time, bool *gap) {
    return [output.audioQueue take:opus capacity:SE_SCK_MAX_OPUS_BYTES outLen:len
                        sampleTime:time discontinuity:gap timeoutMs:0];
}

static double test_tone_energy(const float *data, uint32_t frames, double hz) {
    double inPhase = 0, quadrature = 0;
    for (uint32_t i = 0; i < frames; ++i) {
        double phase = 2 * M_PI * hz * i / 48000;
        inPhase += data[i] * cos(phase);
        quadrature += data[i] * sin(phase);
    }
    return (inPhase * inPhase + quadrature * quadrature) / (frames * frames);
}

static void test_pcm_and_sample_buffers(void) API_AVAILABLE(macos(13.0));
static void test_pcm_and_sample_buffers(void) {
    AudioStreamBasicDescription opus = { .mSampleRate = 48000, .mFormatID = kAudioFormatOpus,
                                           .mFramesPerPacket = testFrames, .mChannelsPerFrame = 2 };
    AVAudioFormat *encoded = [[AVAudioFormat alloc] initWithStreamDescription:&opus];
    AVAudioFormat *pcm = [[AVAudioFormat alloc] initStandardFormatWithSampleRate:48000 channels:2];
    for (int variant = 0; variant < 6; ++variant) {
        @autoreleasepool {
            bool planar = (variant & 1) != 0;
            TestSample kind = variant < 2 ? testFloat32 : variant < 4 ? testInt16 : testInt32;
            SeSckStreamOutput *output = [[SeSckStreamOutput alloc] initWithAudio:true];
            AVAudioConverter *decoder = [[AVAudioConverter alloc] initFromFormat:encoded toFormat:pcm];
            assert(decoder != nil);
            AVAudioCompressedBuffer *input = [[AVAudioCompressedBuffer alloc] initWithFormat:encoded
                                                                            packetCapacity:1 maximumPacketSize:SE_SCK_MAX_OPUS_BYTES];
            unsigned packets = 0;
            uint64_t last = 0;
            for (int i = 0; i < 8; ++i) {
                CMSampleBufferRef sample = test_sample(planar, kind, 48000 + i * testFrames);
                dispatch_sync(output.audioDelivery, ^{
                    [output stream:(SCStream *)output didOutputSampleBuffer:sample ofType:SCStreamOutputTypeAudio];
                });
                CFRelease(sample);
                uint32_t len = 0;
                uint64_t time = 0;
                bool gap = false;
                if (test_take(output, input.data, &len, &time, &gap) != SE_SCK_OK) continue;
                assert(len > 0 && len <= SE_SCK_MAX_OPUS_BYTES);
                assert(time == 48000 + i * testFrames && (packets == 0 || time == last + testFrames));
                assert(gap == (packets == 0));
                last = time;
                ++packets;
                input.byteLength = len;
                input.packetCount = 1;
                input.packetDescriptions[0] = (AudioStreamPacketDescription){ .mDataByteSize = len };
                AVAudioPCMBuffer *decoded = [[AVAudioPCMBuffer alloc] initWithPCMFormat:pcm frameCapacity:testFrames];
                __block bool fed = false;
                AVAudioConverterOutputStatus status = [decoder convertToBuffer:decoded error:nil
                    withInputFromBlock:^AVAudioBuffer *(AVAudioPacketCount n, AVAudioConverterInputStatus *out) {
                        (void)n;
                        *out = fed ? AVAudioConverterInputStatus_NoDataNow : AVAudioConverterInputStatus_HaveData;
                        if (fed) return nil;
                        fed = true;
                        return input;
                    }];
                assert(status != AVAudioConverterOutputStatus_Error);
                if (packets > 2) {
                    assert(decoded.frameLength == testFrames);
                    const float *left = decoded.floatChannelData[0], *right = decoded.floatChannelData[1];
                    assert(test_tone_energy(left, testFrames, 400) > 0.001);
                    assert(test_tone_energy(right, testFrames, 1000) > 0.001);
                    assert(test_tone_energy(left, testFrames, 1000) < 0.001);
                    assert(test_tone_energy(right, testFrames, 400) < 0.001);
                }
            }
            assert(packets >= 7);
            [output close];
            dispatch_sync(output.audioDelivery, ^{ assert(output.opusEncoder == NULL); });

            // An undersized buffer, a null pointer, a missing plane, or a
            // mismatched channel count must all be rejected without FIFO input.
            AudioStreamBasicDescription desc = test_format(planar, kind);
            void *encoder = se_opus_encoder_create(&desc);
            assert(encoder != NULL);
            uint8_t data[2 * testFrames * sizeof(float)] = {0}, packet[SE_SCK_MAX_OPUS_BYTES];
            UInt32 bytes = testFrames * desc.mBytesPerFrame, count = planar ? 2 : 1;
            TestAudioList list = { count, {{ planar ? 1 : 2, bytes, data }, { 1, bytes, data }} };
            list.mBuffers[count - 1].mDataByteSize--;
            assert(se_opus_encoder_push(encoder, (const AudioBufferList *)&list, testFrames, 1) == -1);
            list.mBuffers[count - 1].mDataByteSize++;
            list.mBuffers[0].mData = NULL;
            assert(se_opus_encoder_push(encoder, (const AudioBufferList *)&list, testFrames, 1) == -1);
            list.mBuffers[0].mData = data;
            list.mNumberBuffers--;
            assert(se_opus_encoder_push(encoder, (const AudioBufferList *)&list, testFrames, 1) == -1);
            list.mNumberBuffers++;
            list.mBuffers[0].mNumberChannels++;
            assert(se_opus_encoder_push(encoder, (const AudioBufferList *)&list, testFrames, 1) == -1);
            uint32_t len = 1;
            assert(se_opus_encoder_next(encoder, packet, sizeof(packet), &len, NULL, NULL) == 0 && len == 0);
            se_opus_encoder_destroy(encoder);
        }
    }
    puts("PASS: CoreMedia sample buffer -> SCK callback -> Opus -> decoded distinct stereo tones (packed/planar Float32, Int16, Int32); bad PCM lists rejected");
}

@interface SeSckOverlapOutput : SeSckStreamOutput
@property(nonatomic, strong) dispatch_semaphore_t entered;
@property(nonatomic, strong) dispatch_semaphore_t resume;
@end

@implementation SeSckOverlapOutput
- (void)consumeAudio:(CMSampleBufferRef)sample {
    if (self.entered != nil) {
        dispatch_semaphore_signal(self.entered);
        assert(dispatch_semaphore_wait(self.resume, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC)) == 0);
    }
    [super consumeAudio:sample];
}
@end

static void test_stop_overlap(void) API_AVAILABLE(macos(13.0));
static void test_stop_overlap(void) {
    CMSampleBufferRef first = test_sample(true, false, 48000);
    CMSampleBufferRef changed = test_sample(false, true, 48000 + testFrames);
    for (unsigned i = 0; i < 64; ++i) {
        @autoreleasepool {
            SeSckOverlapOutput *output = [[SeSckOverlapOutput alloc] initWithAudio:true];
            dispatch_sync(output.audioDelivery, ^{
                // Establish one live encoder, then enqueue a format change.
                [output stream:(SCStream *)output didOutputSampleBuffer:first ofType:SCStreamOutputTypeAudio];
                assert(output.opusEncoder != NULL);
            });
            output.entered = dispatch_semaphore_create(0);
            output.resume = dispatch_semaphore_create(0);
            dispatch_async(output.audioDelivery, ^{
                [output stream:(SCStream *)output didOutputSampleBuffer:changed ofType:SCStreamOutputTypeAudio];
            });
            assert(dispatch_semaphore_wait(output.entered, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC)) == 0);
            dispatch_async(output.audioDelivery, ^{
                [output stream:(SCStream *)output didOutputSampleBuffer:first ofType:SCStreamOutputTypeAudio];
            });
            [output close];
            uint8_t opus[SE_SCK_MAX_OPUS_BYTES];
            uint32_t len = 0;
            assert(test_take(output, opus, &len, NULL, NULL) == SE_SCK_NO_FRAME);
            dispatch_semaphore_signal(output.resume);
            dispatch_sync(output.audioDelivery, ^{ assert(output.opusEncoder == NULL); });
            assert(test_take(output, opus, &len, NULL, NULL) == SE_SCK_NO_FRAME);
        }
    }
    CFRelease(first);
    CFRelease(changed);
    puts("PASS: 64 in-flight format changes overlapping stop and queued audio callbacks");
}

@interface SeSckFakeStream : NSObject
@property(nonatomic, copy) SeSckCompletionHandler started;
@property(nonatomic, copy) SeSckCompletionHandler stopped;
@property(nonatomic, copy) dispatch_block_t beforeStartCompletion;
@property(nonatomic, strong) dispatch_semaphore_t stopIssued;
@property(nonatomic, assign) bool completeStop;
@end
@implementation SeSckFakeStream
- (void)startCaptureWithCompletionHandler:(SeSckCompletionHandler)handler {
    if (self.beforeStartCompletion != nil) {
        self.beforeStartCompletion();
        handler(nil);
    } else {
        self.started = handler;
    }
}
- (void)stopCaptureWithCompletionHandler:(SeSckCompletionHandler)handler {
    if (self.completeStop) handler(nil);
    else self.stopped = handler;
    dispatch_semaphore_signal(self.stopIssued);
}
@end

typedef struct {
    bool allowed;
    unsigned checks;
} TestAdmission;

static bool test_grant(const void *context) {
    TestAdmission *grant = (TestAdmission *)context;
    ++grant->checks;
    return grant->allowed;
}

static void test_audio_admission(void) API_AVAILABLE(macos(13.0));
static void test_audio_admission(void) {
    __block TestAdmission grant = {false, 0};
    SeSckFakeStream *fake = [[SeSckFakeStream alloc] init];
    SeSckStreamOutput *output = [[SeSckStreamOutput alloc] initWithAudio:true];
    assert(start_stream((SCStream *)fake, output, 0, 0, test_grant, &grant) == SCK_AUDIO_DENIED);
    assert(fake.started == nil && grant.checks == 1);
    [output close];

    output = [[SeSckStreamOutput alloc] initWithAudio:true];
    fake.stopIssued = dispatch_semaphore_create(0);
    fake.completeStop = true;
    fake.beforeStartCompletion = ^{ grant.allowed = false; };
    grant = (TestAdmission){true, 0};
    assert(start_stream((SCStream *)fake, output, 0, 0, test_grant, &grant) == SCK_AUDIO_DENIED);
    assert(grant.checks == 2 && !output.isAcceptingSamples);
    assert(dispatch_semaphore_wait(fake.stopIssued, DISPATCH_TIME_NOW) == 0);

    output = [[SeSckStreamOutput alloc] initWithAudio:true];
    fake.beforeStartCompletion = ^{};
    grant = (TestAdmission){true, 0};
    assert(start_stream((SCStream *)fake, output, 0, 0, test_grant, &grant) == SCK_COMPLETED);
    assert(grant.checks == 2 && output.isAcceptingSamples);
    [output close];
    puts("PASS: borrowed audio grant rejects before start or stops after late revocation; current grant succeeds");
}

static void test_capture_deadlines(void) API_AVAILABLE(macos(13.0));
static void test_capture_deadlines(void) {
    __block SeSckCompletionHandler racing = nil;
    __block unsigned cleaned = 0;
    // A completion during timeout invalidation is still late and gets exactly
    // one cleanup even though the callback itself saw a pending operation.
    assert(wait_for_completion(^(SeSckCompletionHandler done) { racing = done; }, 0,
                                ^{ racing(nil); }, ^(SeSckCompletion result) {
        assert(result == SCK_COMPLETED);
        ++cleaned;
    }) == SCK_ABANDONED);
    racing = nil;
    assert(cleaned == 1);

    SeSckStreamOutput *output = [[SeSckStreamOutput alloc] initWithAudio:false];
    SeSckFakeStream *fake = [[SeSckFakeStream alloc] init];
    __weak SeSckFakeStream *weakFake = fake;
    fake.stopIssued = dispatch_semaphore_create(0);
    assert(start_stream((SCStream *)fake, output, 0, 0, NULL, NULL) == SCK_ABANDONED);
    assert(output.slot.closed);
    assert(fake.stopped == nil);
    SeSckCompletionHandler started = fake.started;
    fake.started = nil;
    started(nil);
    assert(dispatch_semaphore_wait(fake.stopIssued, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC)) == 0);
    // Let that stop time out, hold only its callback, and then let it finish.
    for (unsigned i = 0; i < 1000 && atomic_load(&auditCounts[SCK_AUDIT_STOP_TIMEOUT]) == 0; ++i) usleep(1000);
    assert(atomic_load(&auditCounts[SCK_AUDIT_STOP_TIMEOUT]) == 1);
    SeSckCompletionHandler stopped = fake.stopped;
    fake.stopped = nil;
    fake = nil;
    stopped(nil);
    assert(atomic_load(&auditCounts[SCK_AUDIT_LATE_STOP_OK]) == 1);
    for (unsigned i = 0; i < 1000 && weakFake != nil; ++i) usleep(1000);
    assert(weakFake == nil);
    assert(output.slot.closed);

    // Neither a never-delivered start callback nor an OS error can keep the
    // stream alive or emit its diagnostic message through the audit bridge.
    @autoreleasepool {
        fake = [[SeSckFakeStream alloc] init];
        weakFake = fake;
        assert(start_stream((SCStream *)fake, output, 0, 0, NULL, NULL) == SCK_ABANDONED);
        fake = nil;
    }
    assert(weakFake == nil);
    @autoreleasepool {
        fake = [[SeSckFakeStream alloc] init];
        assert(start_stream((SCStream *)fake, output, 0, 0, NULL, NULL) == SCK_ABANDONED);
        NSError *sentinel = [NSError errorWithDomain:@"sck-redaction-test" code:99 userInfo:@{
            NSLocalizedDescriptionKey: @"NATIVE_SCK_REDACTION_SENTINEL"
        }];
        fake.started(sentinel);
        assert(atomic_load(&auditCounts[SCK_AUDIT_LATE_START_FAILED]) == 1);
        [output stream:(SCStream *)fake didStopWithError:sentinel];
        assert(atomic_load(&auditCounts[SCK_AUDIT_STREAM_STOPPED]) == 1);
        assert(fake.stopped == nil);
    }
    puts("PASS: deadline invalidates delivery, late start issues stop, late stop finishes after timeout, no retain cycle, error audits are code-only");
}

int main(void) {
    @autoreleasepool {
        if (@available(macOS 13.0, *)) {
            assert(opus_bridge_present());
            test_pcm_and_sample_buffers();
            test_stop_overlap();
            test_capture_deadlines();
            test_audio_admission();
        } else {
            fputs("SKIP: native SCK audio tests require macOS 13+\n", stderr);
            return 77;
        }
    }
    return 0;
}
#endif
