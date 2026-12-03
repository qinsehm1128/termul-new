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

#define SE_SCK_OK 0
#define SE_SCK_UNSUPPORTED 1
#define SE_SCK_FAILED 2
#define SE_SCK_NO_FRAME 3
#define SE_SCK_RESET 4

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
@property(nonatomic, strong) NSLock *lock;
@property(nonatomic, strong) NSCondition *condition;
@property(nonatomic, assign) CVPixelBufferRef latest; // retained
@property(nonatomic, assign) uint64_t version;
@property(nonatomic, assign) uint64_t consumed;
@property(nonatomic, assign) bool needsReset;
@end

@implementation SeSckFrameSlot
- (instancetype)init {
    self = [super init];
    if (self) {
        _lock = [[NSLock alloc] init];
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
    CVPixelBufferRetain(buffer);
    [self.condition lock];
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
        while (self.latest == NULL || self.version <= self.consumed) {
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

- (void)invalidate {
    [self.condition lock];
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

#pragma mark - Stream output

@interface SeSckStreamOutput : NSObject <SCStreamOutput, SCStreamDelegate>
@property(nonatomic, strong) SeSckFrameSlot *slot;
@property(nonatomic, assign) uint32_t width;
@property(nonatomic, assign) uint32_t height;
@end

@implementation SeSckStreamOutput
- (void)stream:(SCStream *)stream
    didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer
                   ofType:(SCStreamOutputType)type {
    if (type != SCStreamOutputTypeScreen || sampleBuffer == NULL) {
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

- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
    (void)stream;
    if (error != nil) {
        NSLog(@"[se-sck] stream stopped: %@", error.localizedDescription);
    }
}
@end

#pragma mark - Capture handle

struct SeSckCapture {
    CFTypeRef stream; // +1 (CFBridgingRetain)
    CFTypeRef output; // +1 (CFBridgingRetain)
    CFTypeRef slot; // +1 (CFBridgingRetain)
    CGDirectDisplayID display_id;
    uint32_t width;
    uint32_t height;
    uint32_t fps;
};

static uint32_t even_dimension(uint32_t value) {
    return value & ~1u;
}

static SEL start_selector(void) {
    if (@available(macOS 14.0, *)) {
        return @selector(startCaptureWithCompletionHandler:);
    }
    if (@available(macOS 12.3, *)) {
        return @selector(startCaptureWithCompletionHandler:);
    }
    return NULL;
}

/// Synchronous shareable-content fetch. The completion handler runs on an
/// internal queue, so blocking the dedicated capture thread is safe.
static SCShareableContent *fetch_content(NSError **out_error) {
    __block SCShareableContent *result = nil;
    __block NSError *captured = nil;
    dispatch_semaphore_t semaphore = dispatch_semaphore_create(0);
    [SCShareableContent getShareableContentExcludingDesktopWindows:NO
                                              onScreenWindowsOnly:YES
                                                completionHandler:^(SCShareableContent *content,
                                                                    NSError *error) {
        result = content;
        captured = error;
        dispatch_semaphore_signal(semaphore);
    }];
    dispatch_semaphore_wait(semaphore, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC));
    if (out_error != NULL) {
        *out_error = captured;
    }
    return result;
}

static SCStreamConfiguration *make_configuration(uint32_t width, uint32_t height, uint32_t fps) {
    SCStreamConfiguration *config = [[SCStreamConfiguration alloc] init];
    config.width = width;
    config.height = height;
    // Zero CPU-side RGBA->BGRA conversion: ScreenCaptureKit delivers BGRA that
    // VideoToolbox consumes without a copy.
    config.pixelFormat = kCVPixelFormatType_32BGRA;
    config.showsCursor = NO;
    config.queueDepth = 3;
    config.scalesToFit = YES;
    config.minimumFrameInterval = CMTimeMake(1, (int32_t)(fps > 0 ? fps : 30));
    return config;
}

SeSckCapture *se_sck_create(CGDirectDisplayID display_id,
                            uint32_t width,
                            uint32_t height,
                            uint32_t fps,
                            char *error_buffer,
                            size_t error_capacity) {
    if (@available(macOS 12.3, *)) {
        // continue below
    } else {
        if (error_buffer != NULL && error_capacity > 0) {
            snprintf(error_buffer, error_capacity, "macos<12.3");
        }
        return NULL;
    }
    uint32_t target_width = even_dimension(width);
    uint32_t target_height = even_dimension(height);
    if (target_width == 0 || target_height == 0) {
        if (error_buffer != NULL && error_capacity > 0) {
            snprintf(error_buffer, error_capacity, "invalid_dimensions");
        }
        return NULL;
    }
    uint32_t target_fps = fps > 0 ? fps : 30;

    NSError *error = nil;
    SCShareableContent *content = fetch_content(&error);
    if (content == nil) {
        if (error_buffer != NULL && error_capacity > 0) {
            snprintf(error_buffer, error_capacity, "shareable_content:%s",
                     error == nil ? "unknown" : error.localizedDescription.UTF8String);
        }
        return NULL;
    }

    SCDisplay *selected = nil;
    for (SCDisplay *display in content.displays) {
        if (display.displayID == display_id) {
            selected = display;
            break;
        }
    }
    if (selected == nil) {
        if (error_buffer != NULL && error_capacity > 0) {
            snprintf(error_buffer, error_capacity, "display_not_found");
        }
        return NULL;
    }

    SeSckFrameSlot *slot = [[SeSckFrameSlot alloc] init];
    SeSckStreamOutput *output = [[SeSckStreamOutput alloc] init];
    output.slot = slot;
    output.width = target_width;
    output.height = target_height;

    SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:selected
                                                     excludingWindows:(NSArray<SCWindow *> *)@[]];
    SCStreamConfiguration *config = make_configuration(target_width, target_height, target_fps);

    SCStream *stream = [[SCStream alloc] initWithFilter:filter configuration:config delegate:output];
    if (stream == nil) {
        if (error_buffer != NULL && error_capacity > 0) {
            snprintf(error_buffer, error_capacity, "stream_create");
        }
        return NULL;
    }

    NSError *add_error = nil;
    BOOL added = [stream addStreamOutput:output
                                    type:SCStreamOutputTypeScreen
                      sampleHandlerQueue:dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0)
                                   error:&add_error];
    if (!added) {
        if (error_buffer != NULL && error_capacity > 0) {
            snprintf(error_buffer, error_capacity, "add_output:%s",
                     add_error == nil ? "unknown" : add_error.localizedDescription.UTF8String);
        }
        return NULL;
    }

    SEL start = start_selector();
    if (start == NULL) {
        if (error_buffer != NULL && error_capacity > 0) {
            snprintf(error_buffer, error_capacity, "start_selector_missing");
        }
        return NULL;
    }
    dispatch_semaphore_t started = dispatch_semaphore_create(0);
    __block NSError *start_error = nil;
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Warc-performSelector-leaks"
    [stream performSelector:start withObject:^(NSError *err) {
        start_error = err;
        dispatch_semaphore_signal(started);
    }];
#pragma clang diagnostic pop
    dispatch_semaphore_wait(started, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC));
    if (start_error != nil || stream == nil) {
        if (error_buffer != NULL && error_capacity > 0) {
            snprintf(error_buffer, error_capacity, "start_capture:%s",
                     start_error == nil ? "timeout" : start_error.localizedDescription.UTF8String);
        }
        return NULL;
    }

    SeSckCapture *capture = (SeSckCapture *)calloc(1, sizeof(SeSckCapture));
    if (capture == NULL) {
        return NULL;
    }
    // Insert into the C struct as CFTypeRefs (the +1 transfer from ARC is
    // explicit); borrowing happens before every message send below.
    capture->stream = CFBridgingRetain(stream);
    capture->output = CFBridgingRetain(output);
    capture->slot = CFBridgingRetain(slot);
    capture->display_id = display_id;
    capture->width = target_width;
    capture->height = target_height;
    capture->fps = target_fps;
    return capture;
}

void se_sck_destroy(SeSckCapture *capture) {
    if (capture == NULL) {
        return;
    }
    SCStream *stream = (__bridge SCStream *)capture->stream;
    if (stream != nil) {
        __block NSError *stop_error = nil;
        dispatch_semaphore_t stopped = dispatch_semaphore_create(0);
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Warc-performSelector-leaks"
        [stream stopCaptureWithCompletionHandler:^(NSError *error) {
            stop_error = error;
            dispatch_semaphore_signal(stopped);
        }];
#pragma clang diagnostic pop
        (void)stop_error;
        dispatch_semaphore_wait(stopped, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC));
        CFRelease(capture->stream);
        capture->stream = NULL;
    }
    if (capture->output != NULL) {
        CFRelease(capture->output);
        capture->output = NULL;
    }
    if (capture->slot != NULL) {
        CFRelease(capture->slot);
        capture->slot = NULL;
    }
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
    [(__bridge SeSckFrameSlot *)capture->slot invalidate];
}

int se_sck_next_frame(SeSckCapture *capture, uint32_t timeout_ms, SeSckFrame *out_frame) {
    if (capture == NULL || out_frame == NULL) {
        return SE_SCK_FAILED;
    }
    return [(__bridge SeSckFrameSlot *)capture->slot takeNewFrame:out_frame timeoutMs:timeout_ms];
}
