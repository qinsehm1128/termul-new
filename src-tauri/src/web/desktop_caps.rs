//! Optional additive Desktop v1 capabilities; never part of auth_ok or start.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub(crate) const VERSION: u32 = 1;

#[derive(Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Capabilities {
    pub cursor_modes: Vec<String>,
    pub system_keys: Vec<String>,
    pub audio_codecs: Vec<String>,
    pub virtual_display_modes: Vec<String>,
    pub host_state: bool,
    pub dictation: bool,
    pub unlock: bool,
    pub wake_on_lan: bool,
    pub clipboard_image: bool,
    pub disconnect_lock: bool,
    pub path_stats: bool,
    pub visibility_pause: bool,
}

impl Capabilities {
    pub fn intersection(self, offered: Self, datagrams: bool) -> Self {
        fn intersect(requested: Vec<String>, offered: Vec<String>) -> Vec<String> {
            offered
                .into_iter()
                .filter(|name| requested.contains(name))
                .collect()
        }
        let mut cursor_modes = intersect(self.cursor_modes, offered.cursor_modes);
        if !datagrams {
            cursor_modes.retain(|mode| mode != "separateV1");
        }
        Self {
            cursor_modes,
            system_keys: intersect(self.system_keys, offered.system_keys),
            audio_codecs: if datagrams {
                intersect(self.audio_codecs, offered.audio_codecs)
            } else {
                Vec::new()
            },
            virtual_display_modes: intersect(
                self.virtual_display_modes,
                offered.virtual_display_modes,
            ),
            host_state: self.host_state && offered.host_state,
            dictation: self.dictation && offered.dictation,
            unlock: false,
            wake_on_lan: self.wake_on_lan && offered.wake_on_lan,
            clipboard_image: self.clipboard_image && offered.clipboard_image,
            disconnect_lock: self.disconnect_lock && offered.disconnect_lock,
            path_stats: self.path_stats && offered.path_stats,
            visibility_pause: self.visibility_pause && offered.visibility_pause,
        }
    }

    pub fn reliable_cursor(&self) -> bool {
        self.cursor_modes
            .iter()
            .any(|mode| mode == "positionReliableV1")
    }

    /// True when the 0x17 cursor datagram was negotiated (datagram carrier only).
    pub fn separate_cursor(&self) -> bool {
        self.cursor_modes.iter().any(|mode| mode == "separateV1")
    }

    /// True when Opus audio datagrams were negotiated (datagram carrier only).
    pub fn audio_opus(&self) -> bool {
        self.audio_codecs.iter().any(|codec| codec == "opus")
    }
}

pub(crate) fn action_result(
    request_id: &str,
    action: &'static str,
    result: Result<Option<&'static str>, &'static str>,
) -> Value {
    let mut value = json!({"type":"desktop_action_result","requestId":request_id,"action":action,"ok":result.is_ok()});
    if let Ok(Some(code)) | Err(code) = result {
        value["code"] = json!(code);
    }
    value
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caps_intersect_known_values_and_datagrams_require_trusted_carrier() {
        let request = || {
            serde_json::from_str::<Capabilities>(
                r#"{
            "cursorModes":["separateV1","unknown","positionReliableV1","separateV1"],
            "audioCodecs":["opus"],"unlock":true,"pathStats":true,"future":42
        }"#,
            )
            .unwrap()
        };
        let mut offered = request();
        offered.cursor_modes = vec!["positionReliableV1".into(), "separateV1".into()];
        let ws = request().intersection(offered, false);
        assert_eq!(ws.cursor_modes, ["positionReliableV1"]);
        assert!(ws.audio_codecs.is_empty());
        assert!(!ws.unlock && ws.path_stats && !ws.host_state);
        assert_eq!(
            action_result("r", "copy_image_to_clipboard", Ok(Some("clipboardOnly"))),
            json!({"type":"desktop_action_result","requestId":"r","action":"copy_image_to_clipboard","ok":true,"code":"clipboardOnly"})
        );
    }
}
