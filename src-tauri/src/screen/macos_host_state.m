#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <Carbon/Carbon.h>
#import <IOKit/pwr_mgt/IOPMLib.h>
#include <os/lock.h>
#include <stdatomic.h>

void se_desktop_observe_power(void (*callback)(bool)) {
    @autoreleasepool {
        NSNotificationCenter *center = NSWorkspace.sharedWorkspace.notificationCenter;
        [center addObserverForName:NSWorkspaceWillSleepNotification object:nil queue:nil
                       usingBlock:^(__unused NSNotification *note) { callback(true); }];
        [center addObserverForName:NSWorkspaceDidWakeNotification object:nil queue:nil
                       usingBlock:^(__unused NSNotification *note) { callback(false); }];
    }
}

bool se_desktop_sleep(void) {
    io_connect_t port = IOPMFindPowerManagement(MACH_PORT_NULL);
    if (port == MACH_PORT_NULL) return false;
    IOPMAssertionID assertion;
    IOReturn acquired = IOPMAssertionCreateWithName(
        kIOPMAssertionTypePreventUserIdleSystemSleep, kIOPMAssertionLevelOn,
        CFSTR("Termul remote sleep request"), &assertion);
    IOReturn result = IOPMSleepSystem(port);
    if (acquired == kIOReturnSuccess) IOPMAssertionRelease(assertion);
    IOServiceClose(port);
    return result == kIOReturnSuccess;
}

static bool attribute_equals(AXUIElementRef element, CFStringRef attribute, CFStringRef expected) {
    CFTypeRef value = NULL;
    if (AXUIElementCopyAttributeValue(element, attribute, &value) != kAXErrorSuccess || !value)
        return false;
    bool match = CFEqual(value, expected);
    CFRelease(value);
    return match;
}

// Only admit a verified editable non-password text element; never read its text.
AXUIElementRef se_desktop_copy_dictation_focus(void) {
    if (!AXIsProcessTrusted() || IsSecureEventInputEnabled()) return NULL;
    AXUIElementRef root = AXUIElementCreateSystemWide();
    if (!root) return NULL;
    AXUIElementSetMessagingTimeout(root, 0.15f);
    CFTypeRef focused = NULL;
    AXError error = AXUIElementCopyAttributeValue(root, kAXFocusedUIElementAttribute, &focused);
    CFRelease(root);
    if (error != kAXErrorSuccess || !focused) return NULL;
    if (CFGetTypeID(focused) == AXUIElementGetTypeID()) {
        AXUIElementRef element = (AXUIElementRef)focused;
        Boolean editable = false;
        if ((attribute_equals(element, kAXRoleAttribute, kAXTextFieldRole) ||
             attribute_equals(element, kAXRoleAttribute, kAXTextAreaRole)) &&
            !attribute_equals(element, kAXSubroleAttribute, kAXSecureTextFieldSubrole) &&
            AXUIElementIsAttributeSettable(element, kAXSelectedTextAttribute, &editable) == kAXErrorSuccess &&
            editable && !IsSecureEventInputEnabled()) {
            return element;
        }
    }
    CFRelease(focused);
    return NULL;
}

#pragma mark - System cursor shape (separateV1 overlay)

// Maps NSCursor.currentSystemCursor to the frozen v1 shape index:
// 0 arrow, 1 iBeam, 2 crosshair, 3 pointingHand, 4 openHand, 5 closedHand,
// 6 resizeHorizontal, 7 resizeVertical. Unknown (or an app-specific cursor)
// is reported as arrow; no bitmap is ever transmitted.
//
// `currentSystemCursor` must be read on the main thread (AppKit rule). The
// system cursor object is a fresh instance on every call, so identity never
// matches; the shape is recognised by the cursor image's rendered bytes, which
// the standard cursors share only with themselves. The PNG render of one
// 32x32 cursor costs well under a millisecond and only happens on a sample.

static NSData *se_cursor_png(NSImage *image) {
    if (image == nil) return nil;
    NSBitmapImageRep *rep = [NSBitmapImageRep imageRepWithData:[image TIFFRepresentation]];
    if (rep == nil) return nil;
    return [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
}

static uint8_t se_cursor_shape_on_main(void) {
    @autoreleasepool {
        NSCursor *current = [NSCursor currentSystemCursor];
        if (current == nil) return 0;
        static NSArray<NSCursor *> *standard = nil;
        static NSArray<NSData *> *standardPng = nil;
        static dispatch_once_t once;
        dispatch_once(&once, ^{
            standard = @[[NSCursor arrowCursor], [NSCursor IBeamCursor], [NSCursor crosshairCursor],
                         [NSCursor pointingHandCursor], [NSCursor openHandCursor], [NSCursor closedHandCursor],
                         [NSCursor resizeLeftRightCursor], [NSCursor resizeUpDownCursor]];
            NSMutableArray<NSData *> *pngs = [NSMutableArray arrayWithCapacity:standard.count];
            for (NSCursor *cursor in standard) {
                [pngs addObject:se_cursor_png([cursor image]) ?: [NSData data]];
            }
            standardPng = pngs;
        });
        NSImage *image = [current image];
        NSSize size = [image size];
        NSPoint hotSpot = [current hotSpot];
        for (NSUInteger i = 0; i < standard.count; i++) {
            NSCursor *candidate = standard[i];
            // Cheap gate first: a different size or hotspot rules the shape out
            // without rendering the current cursor.
            if (!NSEqualSizes([[candidate image] size], size) || !NSEqualPoints([candidate hotSpot], hotSpot)) {
                continue;
            }
            NSData *currentPng = se_cursor_png(image);
            if (currentPng != nil && [currentPng isEqualToData:standardPng[i]]) {
                return (uint8_t)i;
            }
        }
        return 0;
    }
}

uint8_t se_desktop_cursor_shape(void) {
    static _Atomic(uint8_t) latest_shape = 0;
    static _Atomic(bool) lookup_pending = false;
    if ([NSThread isMainThread]) {
        uint8_t shape = se_cursor_shape_on_main();
        atomic_store(&latest_shape, shape);
        return shape;
    }
    // Cursor shape tolerates a one-sample lag. Reuse the last shape (initially
    // arrow) while the main thread looks up the current one. If the event loop
    // is stalled or absent, there is still only one queued block, not one per
    // sample or per connected viewer.
    bool expected = false;
    if (atomic_compare_exchange_strong(&lookup_pending, &expected, true)) {
        dispatch_async(dispatch_get_main_queue(), ^{
            atomic_store(&latest_shape, se_cursor_shape_on_main());
            atomic_store(&lookup_pending, false);
        });
    }
    return atomic_load(&latest_shape);
}

#pragma mark - Display wake, screensaver dismissal, and idle-sleep prevention

static BOOL se_is_screensaver_app(NSRunningApplication *app) {
    if (app == nil || app.terminated) return NO;
    NSString *bundleId = app.bundleIdentifier;
    if ([bundleId isEqualToString:@"com.apple.ScreenSaver.Engine"] ||
        [bundleId isEqualToString:@"com.apple.ScreenSaver.Engine.legacyScreenSaver"]) {
        return YES;
    }
    NSString *name = app.localizedName;
    if (name != nil &&
        [name rangeOfString:@"ScreenSaverEngine" options:NSCaseInsensitiveSearch].location != NSNotFound) {
        return YES;
    }
    NSString *execPath = app.executableURL.path;
    if (execPath != nil &&
        [execPath rangeOfString:@"ScreenSaverEngine" options:NSCaseInsensitiveSearch].location != NSNotFound) {
        return YES;
    }
    return NO;
}

static bool se_screensaver_running(void) {
    NSArray<NSRunningApplication *> *apps = [[NSWorkspace sharedWorkspace] runningApplications];
    for (NSRunningApplication *app in apps) {
        if (se_is_screensaver_app(app)) {
            return true;
        }
    }
    return false;
}

static bool se_post_wake_nudge(void) {
    // Only synthesize a HID nudge when Accessibility trust is already granted so
    // background/view-only wake checks never trigger an unwanted TCC prompt.
    if (!AXIsProcessTrusted()) return false;
    CGEventRef current = CGEventCreate(NULL);
    if (!current) return false;
    CGPoint location = CGEventGetLocation(current);
    CFRelease(current);
    CGEventRef move = CGEventCreateMouseEvent(NULL, kCGEventMouseMoved, location, kCGMouseButtonLeft);
    if (!move) return false;
    CGEventPost(kCGHIDEventTap, move);
    CFRelease(move);
    return true;
}

bool se_desktop_is_screensaver_or_display_asleep(void) {
    @autoreleasepool {
        if (CGDisplayIsAsleep(CGMainDisplayID())) {
            return true;
        }
        return se_screensaver_running();
    }
}

bool se_desktop_wake_display(bool dismiss_screensaver) {
    @autoreleasepool {
        IOPMAssertionID assertionID = kIOPMNullAssertionID;
        IOReturn declared = IOPMAssertionDeclareUserActivity(
            CFSTR("Termul remote wake display"),
            kIOPMUserActiveLocal,
            &assertionID
        );
        bool woke = (declared == kIOReturnSuccess);
        if (declared == kIOReturnSuccess && assertionID != kIOPMNullAssertionID) {
            IOPMAssertionRelease(assertionID);
        }
        if (dismiss_screensaver) {
            bool found_screensaver = false;
            NSArray<NSRunningApplication *> *apps = [[NSWorkspace sharedWorkspace] runningApplications];
            for (NSRunningApplication *app in apps) {
                if (se_is_screensaver_app(app)) {
                    found_screensaver = true;
                    [app terminate];
                    woke = true;
                }
            }
            if (found_screensaver || se_screensaver_running()) {
                if (se_post_wake_nudge()) {
                    woke = true;
                }
            }
        }
        return woke;
    }
}

void se_desktop_set_prevent_display_sleep(bool active) {
    @autoreleasepool {
        static os_unfair_lock lock = OS_UNFAIR_LOCK_INIT;
        static IOPMAssertionID assertionID = kIOPMNullAssertionID;
        os_unfair_lock_lock(&lock);
        if (active) {
            if (assertionID == kIOPMNullAssertionID) {
                IOPMAssertionID created = kIOPMNullAssertionID;
                if (IOPMAssertionCreateWithName(
                        kIOPMAssertionTypePreventUserIdleDisplaySleep,
                        kIOPMAssertionLevelOn,
                        CFSTR("Termul remote desktop session active"),
                        &created) == kIOReturnSuccess) {
                    assertionID = created;
                }
            }
        } else if (assertionID != kIOPMNullAssertionID) {
            IOPMAssertionRelease(assertionID);
            assertionID = kIOPMNullAssertionID;
        }
        os_unfair_lock_unlock(&lock);
    }
}
