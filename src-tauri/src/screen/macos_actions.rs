//! macOS actions evaluated by the same scope, rate and revocation gates as input.
use serde::Deserialize;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SystemKey {
    Spotlight,
    AllWindows,
    SpaceLeft,
    SpaceRight,
    Sleep,
}

impl SystemKey {
    pub const ALL: [Self; 5] = [
        Self::Spotlight,
        Self::AllWindows,
        Self::SpaceLeft,
        Self::SpaceRight,
        Self::Sleep,
    ];

    pub(crate) fn wire(self) -> &'static str {
        match self {
            Self::Spotlight => "spotlight",
            Self::AllWindows => "all_windows",
            Self::SpaceLeft => "space_left",
            Self::SpaceRight => "space_right",
            Self::Sleep => "sleep",
        }
    }
}

pub(crate) fn valid_dictation(text: &str) -> bool {
    !text.is_empty() && text.len() <= 2048 && !text.chars().any(char::is_control)
}

#[cfg(target_os = "macos")]
mod native {
    use super::SystemKey;
    use std::ffi::c_void;
    use std::ptr::NonNull;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventCreateKeyboardEvent(source: *const c_void, key: u16, down: bool)
            -> *const c_void;
        fn CGEventSetFlags(event: *const c_void, flags: u64);
        fn CGEventPost(tap: u32, event: *const c_void);
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(value: *const c_void);
        fn CFEqual(left: *const c_void, right: *const c_void) -> u8;
    }
    extern "C" {
        fn se_desktop_sleep() -> bool;
        fn se_desktop_copy_dictation_focus() -> *mut c_void;
    }

    pub(crate) struct Focus(NonNull<c_void>);
    // Owned immutable AX reference; each query runs on the worker that uses it.
    unsafe impl Send for Focus {}
    impl Focus {
        pub fn current() -> Option<Self> {
            NonNull::new(unsafe { se_desktop_copy_dictation_focus() }).map(Self)
        }
        pub fn still_current(&self) -> bool {
            Self::current()
                .is_some_and(|current| unsafe { CFEqual(self.0.as_ptr(), current.0.as_ptr()) != 0 })
        }
    }
    impl Drop for Focus {
        fn drop(&mut self) {
            unsafe {
                CFRelease(self.0.as_ptr());
            }
        }
    }

    pub(crate) fn perform(key: SystemKey) -> bool {
        const CONTROL: u64 = 1 << 18;
        const COMMAND: u64 = 1 << 20;
        let (key, flags) = match key {
            SystemKey::Spotlight => (49, COMMAND),
            SystemKey::AllWindows => (126, CONTROL),
            SystemKey::SpaceLeft => (123, CONTROL),
            SystemKey::SpaceRight => (124, CONTROL),
            SystemKey::Sleep => return unsafe { se_desktop_sleep() },
        };
        // Prepare both edges before posting to avoid leaving a key held down.
        unsafe {
            let down = CGEventCreateKeyboardEvent(std::ptr::null(), key, true);
            let up = CGEventCreateKeyboardEvent(std::ptr::null(), key, false);
            let ready = !down.is_null() && !up.is_null();
            if ready {
                for event in [down, up] {
                    CGEventSetFlags(event, flags);
                    CGEventPost(0, event);
                }
            }
            for event in [down, up] {
                if !event.is_null() {
                    CFRelease(event);
                }
            }
            ready
        }
    }
}

#[cfg(target_os = "macos")]
pub(crate) use native::{perform, Focus};

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dictation_limit_is_utf8_bytes_and_never_allows_return() {
        assert!(valid_dictation(&"二".repeat(682)));
        assert!(!valid_dictation(&"二".repeat(683)));
        for control in ['\r', '\n', '\0', '\t', '\u{7f}'] {
            assert!(!valid_dictation(&format!("text{control}")));
        }
    }
}
