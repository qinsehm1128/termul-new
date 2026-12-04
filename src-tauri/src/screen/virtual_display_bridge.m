//! macOS virtual display bridge (private `CGVirtualDisplay`, runtime lookup).
//!
//! Compiled by `build.rs` with `clang -fobjc-arc`. The CoreGraphics virtual
//! display classes are private API: they are resolved with `NSClassFromString`
//! and every selector is checked with `respondsToSelector`, so nothing is
//! statically linked (`nm` must show no `OBJC_CLASS_$_CGVirtualDisplay`), the
//! binary loads on every macOS, and an OS that lacks the classes reports
//! `unavailable` with a stable code instead of failing to start.
//!
//! Lease contract: one display per process. `se_vd_create` succeeds after the
//! window server accepts settings, the display is enumerated and an IOPM
//! assertion is held. `se_vd_release` destroys the display, restores the
//! windows it moved (only those still on the virtual display at the exact
//! position the bridge put them) and drops the IOPM assertion.
//!
//! Nothing is logged here except stable codes; window titles are never read.

#import <Foundation/Foundation.h>
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ApplicationServices/ApplicationServices.h>
#import <IOKit/pwr_mgt/IOPMLib.h>

#include <stdint.h>
#include <stdbool.h>
#include <math.h>
#include <time.h>
#include <unistd.h>

// Stable codes shared with src/screen/virtual_display.rs.
#define SE_VD_OK 0
#define SE_VD_UNAVAILABLE 1     // classes/selectors missing on this OS
#define SE_VD_CREATE_FAILED 2   // applySettings failed or display never appeared
#define SE_VD_BUSY 3            // a lease already exists
#define SE_VD_AX_DENIED 4       // moveWindows requested without AX trust
#define SE_VD_INVALID 5
#define SE_VD_MOVE_FAILED 6     // display created but window move failed (partial)

#define SE_VD_MAX_WINDOWS 128
#define SE_VD_AX_TIMEOUT 0.05f   // seconds, per remote AX message
#define SE_VD_AX_BUDGET_NS NSEC_PER_SEC // additional wall-time budget per move/restore pass

#pragma mark - Private class interfaces (declarations only; never linked)

@interface CGVirtualDisplayMode : NSObject
- (instancetype)initWithWidth:(uint32_t)width height:(uint32_t)height refreshRate:(double)rate;
@end

@interface CGVirtualDisplaySettings : NSObject
- (void)setHiDPI:(uint32_t)hiDPI;
- (void)setModes:(NSArray<CGVirtualDisplayMode *> *)modes;
@end

@interface CGVirtualDisplayDescriptor : NSObject
- (instancetype)initWithDispatchQueue:(dispatch_queue_t)queue;
- (void)setDispatchQueue:(dispatch_queue_t)queue;
- (void)setMaxPixelsWide:(uint32_t)width;
- (void)setMaxPixelsHigh:(uint32_t)height;
- (void)setSizeInMillimeters:(CGSize)size;
- (void)setProductID:(uint32_t)productID;
- (void)setVendorID:(uint32_t)vendorID;
- (void)setSerialNum:(uint32_t)serial;
- (void)setName:(NSString *)name;
@end

@interface CGVirtualDisplay : NSObject
- (instancetype)initWithDescriptor:(CGVirtualDisplayDescriptor *)descriptor;
- (CGDirectDisplayID)displayID;
- (BOOL)applySettings:(CGVirtualDisplaySettings *)settings;
@end

#pragma mark - Moved window bookkeeping

typedef struct {
    AXUIElementRef window; // retained exact element; never re-match by PID or frame on restore
    CGPoint originalPosition;
    CGRect placedBounds;
} SeVdMovedWindow;

#pragma mark - Lease state

static CGVirtualDisplay *g_display = nil;
static CGVirtualDisplayDescriptor *g_descriptor = nil;
static dispatch_queue_t g_queue = nil;
static IOPMAssertionID g_pmAssertion = kIOPMNullAssertionID;
static SeVdMovedWindow g_moved[SE_VD_MAX_WINDOWS];
static uint32_t g_movedCount = 0;
static CGDirectDisplayID g_displayID = 0;
static uint32_t g_width = 0;
static uint32_t g_height = 0;
static NSLock *g_lock = nil;
static dispatch_semaphore_t g_reconfigured = nil;

static NSLock *vd_lock(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        g_lock = [[NSLock alloc] init];
        g_reconfigured = dispatch_semaphore_create(0);
    });
    return g_lock;
}

static bool class_can_construct(Class cls, SEL initializer) {
    return cls != Nil && [cls respondsToSelector:@selector(alloc)] &&
           [cls instancesRespondToSelector:initializer];
}

static bool descriptor_uses_queue_initializer(Class cls) {
    return class_can_construct(cls, @selector(initWithDispatchQueue:));
}

/// Guard every private message sent by create. No static references to the classes.
bool se_vd_available(void) {
    Class descriptor = NSClassFromString(@"CGVirtualDisplayDescriptor");
    Class settings = NSClassFromString(@"CGVirtualDisplaySettings");
    Class display = NSClassFromString(@"CGVirtualDisplay");
    Class mode = NSClassFromString(@"CGVirtualDisplayMode");
    return (descriptor_uses_queue_initializer(descriptor) ||
            (class_can_construct(descriptor, @selector(init)) &&
             [descriptor instancesRespondToSelector:@selector(setDispatchQueue:)])) &&
           [descriptor instancesRespondToSelector:@selector(setMaxPixelsWide:)] &&
           [descriptor instancesRespondToSelector:@selector(setMaxPixelsHigh:)] &&
           [descriptor instancesRespondToSelector:@selector(setSizeInMillimeters:)] &&
           [descriptor instancesRespondToSelector:@selector(setProductID:)] &&
           [descriptor instancesRespondToSelector:@selector(setVendorID:)] &&
           [descriptor instancesRespondToSelector:@selector(setSerialNum:)] &&
           [descriptor instancesRespondToSelector:@selector(setName:)] &&
           class_can_construct(settings, @selector(init)) &&
           [settings instancesRespondToSelector:@selector(setHiDPI:)] &&
           [settings instancesRespondToSelector:@selector(setModes:)] &&
           class_can_construct(mode, @selector(initWithWidth:height:refreshRate:)) &&
           class_can_construct(display, @selector(initWithDescriptor:)) &&
           [display instancesRespondToSelector:@selector(applySettings:)] &&
           [display instancesRespondToSelector:@selector(displayID)];
}

static bool display_exists(CGDirectDisplayID target, uint32_t *width, uint32_t *height) {
    uint32_t count = 16;
    CGDirectDisplayID ids[16];
    if (CGGetActiveDisplayList(count, ids, &count) != kCGErrorSuccess) {
        return false;
    }
    for (uint32_t i = 0; i < count; i++) {
        if (ids[i] != target) continue;
        if (width != NULL && height != NULL) {
            CGDisplayModeRef mode = CGDisplayCopyDisplayMode(target);
            if (mode == NULL) return false;
            *width = (uint32_t)CGDisplayModeGetPixelWidth(mode);
            *height = (uint32_t)CGDisplayModeGetPixelHeight(mode);
            CGDisplayModeRelease(mode);
            return *width != 0 && *height != 0;
        }
        return true;
    }
    return false;
}

static void release_pm_assertion(void) {
    if (g_pmAssertion != kIOPMNullAssertionID) {
        IOPMAssertionRelease(g_pmAssertion);
        g_pmAssertion = kIOPMNullAssertionID;
    }
}

static bool acquire_pm_assertion(void) {
    IOPMAssertionID id = kIOPMNullAssertionID;
    if (IOPMAssertionCreateWithName(kIOPMAssertionTypePreventUserIdleDisplaySleep,
                                   kIOPMAssertionLevelOn, CFSTR("termul virtual display lease"),
                                   &id) != kIOReturnSuccess || id == kIOPMNullAssertionID) {
        return false;
    }
    g_pmAssertion = id;
    return true;
}

static uint64_t ax_deadline(void) {
    return clock_gettime_nsec_np(CLOCK_UPTIME_RAW) + SE_VD_AX_BUDGET_NS;
}

static bool ax_time_remaining(uint64_t deadline) {
    return clock_gettime_nsec_np(CLOCK_UPTIME_RAW) < deadline;
}

// AX returns a +1 CF object, not the structure it wraps. Check both tags
// before decoding, and release even when the remote app returned a bad value.
static bool ax_read_value(AXUIElementRef window, CFStringRef attr, AXValueType type,
                          void *result, uint64_t deadline) {
    if (!ax_time_remaining(deadline)) return false;
    CFTypeRef value = NULL;
    AXError rc = AXUIElementCopyAttributeValue(window, attr, &value);
    bool ok = rc == kAXErrorSuccess && value != NULL && CFGetTypeID(value) == AXValueGetTypeID() &&
              AXValueGetType((AXValueRef)value) == type && AXValueGetValue((AXValueRef)value, type, result);
    if (value != NULL) CFRelease(value);
    return ok;
}

static bool ax_window_bounds(AXUIElementRef window, CGRect *bounds, uint64_t deadline) {
    CGPoint position;
    CGSize size;
    if (!ax_read_value(window, kAXPositionAttribute, kAXValueCGPointType, &position, deadline) ||
        !ax_read_value(window, kAXSizeAttribute, kAXValueCGSizeType, &size, deadline) ||
        !isfinite(position.x) || !isfinite(position.y) || !isfinite(size.width) ||
        !isfinite(size.height) || size.width <= 0 || size.height <= 0) return false;
    *bounds = (CGRect){position, size};
    return true;
}

static AXError ax_set_position(AXUIElementRef window, CGPoint position, uint64_t deadline) {
    if (!ax_time_remaining(deadline)) return kAXErrorCannotComplete;
    AXValueRef value = AXValueCreate(kAXValueCGPointType, &position);
    if (value == NULL) return kAXErrorFailure;
    AXError rc = AXUIElementSetAttributeValue(window, kAXPositionAttribute, value);
    CFRelease(value);
    return rc;
}

static bool ax_window_is_standard(AXUIElementRef window, uint64_t deadline) {
    if (!ax_time_remaining(deadline)) return false;
    CFTypeRef subrole = NULL;
    AXError rc = AXUIElementCopyAttributeValue(window, kAXSubroleAttribute, &subrole);
    bool normal = rc == kAXErrorSuccess && subrole != NULL && CFEqual(subrole, kAXStandardWindowSubrole);
    if (subrole != NULL) CFRelease(subrole);
    return normal;
}

static bool bounds_on_display(CGRect bounds, CGRect displayBounds) {
    return CGRectContainsPoint(displayBounds, CGPointMake(CGRectGetMidX(bounds), CGRectGetMidY(bounds)));
}

/// Moves the uniquely matching, movable AX window; geometry alone is never used to restore.
static int move_windows(CGDirectDisplayID source, CGDirectDisplayID target) {
    if (!AXIsProcessTrusted()) return SE_VD_AX_DENIED;
    if (source == target || !display_exists(source, NULL, NULL)) return SE_VD_MOVE_FAILED;
    NSArray *list = CFBridgingRelease(CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
    if (list == nil) return SE_VD_MOVE_FAILED;
    uint64_t deadline = ax_deadline();
    CGRect targetBounds = CGDisplayBounds(target);
    CGRect sourceBounds = CGDisplayBounds(source);
    bool failed = false;
    for (NSDictionary *info in list) {
        if (g_movedCount >= SE_VD_MAX_WINDOWS || !ax_time_remaining(deadline)) return SE_VD_MOVE_FAILED;
        if ([info[(__bridge NSString *)kCGWindowLayer] integerValue] != 0 ||
            [info[(__bridge NSString *)kCGWindowAlpha] doubleValue] <= 0.01) continue;
        pid_t pid = (pid_t)[info[(__bridge NSString *)kCGWindowOwnerPID] intValue];
        if (pid <= 0 || pid == getpid()) continue;
        CGRect original;
        NSDictionary *bounds = info[(__bridge NSString *)kCGWindowBounds];
        if (bounds == nil || !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bounds, &original) ||
            !bounds_on_display(original, sourceBounds)) continue;
        NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
        if (app == nil || app.activationPolicy != NSApplicationActivationPolicyRegular) continue;

        AXUIElementRef application = AXUIElementCreateApplication(pid);
        if (application == NULL) { failed = true; continue; }
        CFTypeRef windows = NULL;
        AXUIElementRef match = NULL; // borrowed until the array is released below
        if (AXUIElementSetMessagingTimeout(application, SE_VD_AX_TIMEOUT) == kAXErrorSuccess &&
            ax_time_remaining(deadline) &&
            AXUIElementCopyAttributeValue(application, kAXWindowsAttribute, &windows) == kAXErrorSuccess &&
            windows != NULL && CFGetTypeID(windows) == CFArrayGetTypeID()) {
            CFArrayRef array = (CFArrayRef)windows;
            CFIndex count = CFArrayGetCount(array);
            for (CFIndex i = 0; i < count; i++) {
                if (!ax_time_remaining(deadline)) { match = NULL; break; }
                AXUIElementRef window = (AXUIElementRef)CFArrayGetValueAtIndex(array, i);
                if (CFGetTypeID(window) != AXUIElementGetTypeID() ||
                    AXUIElementSetMessagingTimeout(window, SE_VD_AX_TIMEOUT) != kAXErrorSuccess) continue;
                CGRect frame;
                if (!ax_window_bounds(window, &frame, deadline) || !CGRectEqualToRect(original, frame)) continue;
                if (match != NULL) { match = NULL; break; } // ambiguous same-PID/same-frame match
                match = window;
            }
        }
        Boolean settable = false;
        if (match != NULL && ax_window_is_standard(match, deadline) && ax_time_remaining(deadline) &&
            AXUIElementIsAttributeSettable(match, kAXPositionAttribute, &settable) == kAXErrorSuccess && settable) {
            // Recheck after enumeration: leave a window the local user moved alone.
            CGRect current;
            if (ax_window_bounds(match, &current, deadline) && CGRectEqualToRect(current, original)) {
                CGPoint placed = CGPointMake(CGRectGetMinX(targetBounds) + CGRectGetMinX(original) - CGRectGetMinX(sourceBounds),
                                              CGRectGetMinY(targetBounds) + CGRectGetMinY(original) - CGRectGetMinY(sourceBounds));
                // Preserve size; if larger than the panel, keep its centre on the panel.
                placed.x = fmin(fmax(placed.x, CGRectGetMinX(targetBounds)), CGRectGetMaxX(targetBounds) - original.size.width);
                placed.y = fmin(fmax(placed.y, CGRectGetMinY(targetBounds)), CGRectGetMaxY(targetBounds) - original.size.height);
                if (original.size.width > targetBounds.size.width) placed.x = CGRectGetMidX(targetBounds) - original.size.width / 2;
                if (original.size.height > targetBounds.size.height) placed.y = CGRectGetMidY(targetBounds) - original.size.height / 2;
                AXError rc = ax_set_position(match, placed, deadline);
                if (rc == kAXErrorSuccess || rc == kAXErrorCannotComplete) {
                    // A timed-out mutation may have reached the app. Retain the exact
                    // element and on release only restore if it is at our destination.
                    g_moved[g_movedCount++] = (SeVdMovedWindow){
                        (AXUIElementRef)CFRetain(match), original.origin, (CGRect){placed, original.size}
                    };
                }
                if (rc != kAXErrorSuccess) failed = true;
            } else { failed = true; }
        } else { failed = true; }
        if (windows != NULL) CFRelease(windows);
        CFRelease(application);
    }
    return failed ? SE_VD_MOVE_FAILED : SE_VD_OK;
}

/// Always drop retained AX references, even if trust/target vanished or AX stalls.
static void restore_moved_windows(CGDirectDisplayID target) {
    if (g_movedCount == 0) return;
    uint64_t deadline = ax_deadline();
    bool restore = AXIsProcessTrusted() && display_exists(target, NULL, NULL);
    CGRect targetBounds = restore ? CGDisplayBounds(target) : CGRectNull;
    for (uint32_t i = 0; i < g_movedCount; i++) {
        SeVdMovedWindow *moved = &g_moved[i];
        CGRect current;
        if (restore && ax_window_bounds(moved->window, &current, deadline) &&
            CGRectEqualToRect(current, moved->placedBounds) && bounds_on_display(current, targetBounds)) {
            (void)ax_set_position(moved->window, moved->originalPosition, deadline);
        }
        CFRelease(moved->window);
        *moved = (SeVdMovedWindow){0};
    }
    g_movedCount = 0;
}

static void display_reconfigured(CGDirectDisplayID display, CGDisplayChangeSummaryFlags flags, void *context) {
    (void)display;
    (void)context;
    if (!(flags & kCGDisplayBeginConfigurationFlag)) dispatch_semaphore_signal(g_reconfigured);
}

static bool wait_for_display(CGDirectDisplayID id, uint32_t *width, uint32_t *height) {
    uint64_t deadline = clock_gettime_nsec_np(CLOCK_UPTIME_RAW) + 3 * NSEC_PER_SEC;
    while (true) {
        if (display_exists(id, width, height)) return true;
        uint64_t now = clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
        if (now >= deadline) return false;
        uint64_t wait = MIN(deadline - now, 20 * NSEC_PER_MSEC);
        dispatch_semaphore_wait(g_reconfigured, dispatch_time(DISPATCH_TIME_NOW, (int64_t)wait));
    }
}

// Internal caller holds vd_lock. Failed attempt objects are local and released
// before unlocking; publish globals only after enumeration and power assertion.
static int create_display(uint32_t widthPt, uint32_t heightPt, uint32_t scale) {
    Class descriptorClass = NSClassFromString(@"CGVirtualDisplayDescriptor");
    Class settingsClass = NSClassFromString(@"CGVirtualDisplaySettings");
    Class modeClass = NSClassFromString(@"CGVirtualDisplayMode");
    Class displayClass = NSClassFromString(@"CGVirtualDisplay");

    dispatch_queue_t queue = dispatch_queue_create("termul.virtual-display", DISPATCH_QUEUE_SERIAL);
    CGVirtualDisplayDescriptor *descriptor;
    if (descriptor_uses_queue_initializer(descriptorClass)) {
        descriptor = [[descriptorClass alloc] initWithDispatchQueue:queue];
    } else {
        descriptor = [[descriptorClass alloc] init];
        [descriptor setDispatchQueue:queue];
    }
    if (descriptor == nil) return SE_VD_CREATE_FAILED;
    [descriptor setMaxPixelsWide:widthPt * scale];
    [descriptor setMaxPixelsHigh:heightPt * scale];
    [descriptor setSizeInMillimeters:CGSizeMake(widthPt / 3.78, heightPt / 3.78)];
    [descriptor setProductID:0x544D]; // 'TM'
    [descriptor setVendorID:0x54];   // 'T'
    [descriptor setSerialNum:arc4random_uniform(UINT32_MAX) + 1];
    [descriptor setName:@"termul virtual display"];

    CGVirtualDisplaySettings *settings = [[settingsClass alloc] init];
    CGVirtualDisplayMode *mode = [[modeClass alloc] initWithWidth:widthPt height:heightPt refreshRate:60.0];
    if (settings == nil || mode == nil) return SE_VD_CREATE_FAILED;
    [settings setHiDPI:scale == 2]; // flag, not the backing scale factor
    [settings setModes:@[mode]];
    CGVirtualDisplay *display = [[displayClass alloc] initWithDescriptor:descriptor];
    if (display == nil || ![display applySettings:settings]) return SE_VD_CREATE_FAILED;
    CGDirectDisplayID id = [display displayID];
    uint32_t width, height;
    if (id == 0 || !wait_for_display(id, &width, &height) || !acquire_pm_assertion()) return SE_VD_CREATE_FAILED;
    g_display = display;
    g_descriptor = descriptor;
    g_queue = queue;
    g_displayID = id;
    g_width = width;
    g_height = height;
    return SE_VD_OK;
}

/// Creates and enumerates a display. Mode dimensions are logical points;
/// a HiDPI mode has twice the backing pixels. Returns only stable codes.
int se_vd_create(uint32_t widthPt, uint32_t heightPt, uint32_t scale) {
    if (scale < 1 || scale > 2 || widthPt == 0 || heightPt == 0 ||
        widthPt > 8192 / scale || heightPt > 8192 / scale) return SE_VD_INVALID;
    @autoreleasepool {
        if (!se_vd_available()) return SE_VD_UNAVAILABLE;
        [vd_lock() lock];
        if (g_display != nil) {
            [vd_lock() unlock];
            return SE_VD_BUSY;
        }
        while (dispatch_semaphore_wait(g_reconfigured, DISPATCH_TIME_NOW) == 0) {}
        bool observing = CGDisplayRegisterReconfigurationCallback(display_reconfigured, NULL) == kCGErrorSuccess;
        int result;
        @autoreleasepool {
            result = create_display(widthPt, heightPt, scale);
        }
        if (observing) CGDisplayRemoveReconfigurationCallback(display_reconfigured, NULL);
        [vd_lock() unlock];
        return result;
    }
}

// Called only after Rust rechecks admission following native creation.
int se_vd_move_windows(CGDirectDisplayID source) {
    @autoreleasepool {
        [vd_lock() lock];
        int rc = g_displayID != 0 && g_movedCount == 0 ? move_windows(source, g_displayID) : SE_VD_MOVE_FAILED;
        [vd_lock() unlock];
        return rc;
    }
}

/// Restores AX windows before destroying the display, and drops the assertion.
/// Idempotent, including after AX revocation or window-server display loss.
void se_vd_release(void) {
    @autoreleasepool {
        [vd_lock() lock];
        restore_moved_windows(g_displayID);
        g_display = nil;
        g_descriptor = nil;
        g_queue = nil;
        release_pm_assertion();
        g_displayID = 0;
        g_width = 0;
        g_height = 0;
        [vd_lock() unlock];
    }
}

CGDirectDisplayID se_vd_display_id(void) {
    [vd_lock() lock];
    CGDirectDisplayID id = g_displayID;
    [vd_lock() unlock];
    return id;
}

bool se_vd_active(void) {
    return se_vd_display_id() != 0;
}

// The Rust smoke queries this exact IOPM assertion before and after release.
IOPMAssertionID se_vd_pm_assertion_id(void) {
    [vd_lock() lock];
    IOPMAssertionID id = g_pmAssertion;
    [vd_lock() unlock];
    return id;
}

bool se_vd_display_size(uint32_t *width, uint32_t *height) {
    [vd_lock() lock];
    bool active = g_displayID != 0;
    *width = g_width;
    *height = g_height;
    [vd_lock() unlock];
    return active;
}

bool se_vd_display_present(void) {
    [vd_lock() lock];
    bool present = g_displayID != 0 && display_exists(g_displayID, NULL, NULL);
    [vd_lock() unlock];
    return present;
}

bool se_vd_ax_trusted(void) {
    return AXIsProcessTrusted();
}
