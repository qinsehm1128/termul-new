//! macOS Symbolic Hotkeys scanner (P2-5).
//!
//! Reads `~/Library/Preferences/com.apple.symbolichotkeys.plist` via
//! `plutil -convert json -o -` on macOS and extracts enabled Mission Control
//! "Switch to Desktop 1..9" shortcuts (symbolic hotkey IDs `118..=126`) as
//! normalized chord strings (e.g. `"ctrl+1"`..`"ctrl+9"`) so shortcut settings
//! can highlight OS-level conflicts.
//!
//! Non-macOS platforms return an empty vector cleanly.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Symbolic hotkey IDs for macOS "Switch to Desktop 1..9".
pub const DESKTOP_SWITCH_HOTKEY_START: u32 = 118;
pub const DESKTOP_SWITCH_HOTKEY_END: u32 = 126;

// Carbon / AppKit modifier mask bits stored in `parameters[2]`.
const MOD_SHIFT: u64 = 0x0002_0000;
const MOD_CONTROL: u64 = 0x0004_0000;
const MOD_OPTION: u64 = 0x0008_0000;
const MOD_COMMAND: u64 = 0x0010_0000;

/// An active OS-level hotkey that may intercept app keyboard shortcuts.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SystemHotkeyConflict {
    pub id: u32,
    pub action: String,
    pub chord: String,
    pub enabled: bool,
    pub source: String,
}

/// Scan macOS symbolic hotkeys `118..=126` and return all enabled captured chords.
/// Returns an empty `Vec` on non-macOS platforms or when the plist cannot be read.
pub fn scan_system_hotkeys() -> Vec<SystemHotkeyConflict> {
    #[cfg(target_os = "macos")]
    {
        let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) else {
            return Vec::new();
        };
        let plist_path = std::path::PathBuf::from(home)
            .join("Library")
            .join("Preferences")
            .join("com.apple.symbolichotkeys.plist");
        if !plist_path.is_file() {
            return Vec::new();
        }
        let output = std::process::Command::new("plutil")
            .args(["-convert", "json", "-o", "-"])
            .arg(&plist_path)
            .output();
        match output {
            Ok(out) if out.status.success() => {
                let json_str = String::from_utf8_lossy(&out.stdout);
                parse_symbolic_hotkeys_json(&json_str).unwrap_or_default()
            }
            _ => Vec::new(),
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        Vec::new()
    }
}

/// Pure parser for the JSON output of
/// `plutil -convert json -o - ~/Library/Preferences/com.apple.symbolichotkeys.plist`.
///
/// Inspects symbolic hotkey IDs `118..=126` (Switch to Desktop 1..9) and returns
/// all entries with `enabled == true`.
pub fn parse_symbolic_hotkeys_json(json_str: &str) -> Result<Vec<SystemHotkeyConflict>, String> {
    let root: Value =
        serde_json::from_str(json_str).map_err(|e| format!("Invalid symbolichotkeys JSON: {e}"))?;
    let Some(hotkeys) = root
        .get("AppleSymbolicHotKeys")
        .and_then(Value::as_object)
    else {
        return Ok(Vec::new());
    };

    let mut conflicts = Vec::new();
    for id in DESKTOP_SWITCH_HOTKEY_START..=DESKTOP_SWITCH_HOTKEY_END {
        let key = id.to_string();
        let Some(entry) = hotkeys.get(&key) else {
            continue;
        };
        let enabled = entry
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !enabled {
            continue;
        }

        let desktop_num = id - DESKTOP_SWITCH_HOTKEY_START + 1;
        let params = entry
            .pointer("/value/parameters")
            .and_then(Value::as_array);

        let chord = match params {
            Some(arr) if arr.len() >= 3 => {
                let ascii = arr[0].as_u64().unwrap_or(65535);
                let keycode = arr[1].as_u64().unwrap_or(65535);
                let modifiers = arr[2].as_u64().unwrap_or(0);
                format_chord(ascii, keycode, modifiers, desktop_num)
            }
            _ => format!("ctrl+{desktop_num}"),
        };

        conflicts.push(SystemHotkeyConflict {
            id,
            action: format!("Switch to Desktop {desktop_num}"),
            chord,
            enabled: true,
            source: "macos-symbolic-hotkeys".to_string(),
        });
    }

    Ok(conflicts)
}

fn format_chord(ascii: u64, keycode: u64, modifiers: u64, desktop_num: u32) -> String {
    let mut parts: Vec<&str> = Vec::new();
    if modifiers & MOD_CONTROL != 0 {
        parts.push("ctrl");
    }
    if modifiers & MOD_OPTION != 0 {
        parts.push("alt");
    }
    if modifiers & MOD_SHIFT != 0 {
        parts.push("shift");
    }
    if modifiers & MOD_COMMAND != 0 {
        parts.push("meta");
    }

    let key_label = decode_macos_key(ascii, keycode)
        .unwrap_or_else(|| desktop_num.to_string());

    if parts.is_empty() {
        key_label
    } else {
        format!("{}+{key_label}", parts.join("+"))
    }
}

/// Decode macOS virtual keycode (or ASCII scalar) into a normalized key label.
fn decode_macos_key(ascii: u64, keycode: u64) -> Option<String> {
    let by_keycode = match keycode {
        18 => Some("1"),
        19 => Some("2"),
        20 => Some("3"),
        21 => Some("4"),
        23 => Some("5"),
        22 => Some("6"),
        26 => Some("7"),
        28 => Some("8"),
        25 => Some("9"),
        29 => Some("0"),
        123 => Some("left"),
        124 => Some("right"),
        125 => Some("down"),
        126 => Some("up"),
        _ => None,
    };
    if let Some(k) = by_keycode {
        return Some(k.to_string());
    }
    if (33..=126).contains(&ascii) {
        return char::from_u32(ascii as u32).map(|c| c.to_ascii_lowercase().to_string());
    }
    None
}

// ============================================================================
// Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_enabled_desktop_switch_hotkeys_and_skips_disabled() {
        let sample = r#"{
            "AppleSymbolicHotKeys": {
                "118": {
                    "enabled": true,
                    "value": { "parameters": [49, 18, 262144], "type": "standard" }
                },
                "119": {
                    "enabled": false,
                    "value": { "parameters": [50, 19, 262144], "type": "standard" }
                },
                "120": {
                    "enabled": true,
                    "value": { "parameters": [51, 20, 393216], "type": "standard" }
                },
                "126": {
                    "enabled": true,
                    "value": { "parameters": [57, 25, 1310720], "type": "standard" }
                },
                "64": {
                    "enabled": true,
                    "value": { "parameters": [32, 49, 1048576], "type": "standard" }
                }
            }
        }"#;

        let conflicts = parse_symbolic_hotkeys_json(sample).expect("parse plist json");
        assert_eq!(conflicts.len(), 3);

        assert_eq!(conflicts[0].id, 118);
        assert_eq!(conflicts[0].action, "Switch to Desktop 1");
        assert_eq!(conflicts[0].chord, "ctrl+1");

        // 393216 = 0x60000 = ctrl (0x40000) + shift (0x20000)
        assert_eq!(conflicts[1].id, 120);
        assert_eq!(conflicts[1].action, "Switch to Desktop 3");
        assert_eq!(conflicts[1].chord, "ctrl+shift+3");

        // 1310720 = 0x140000 = ctrl (0x40000) + meta (0x100000)
        assert_eq!(conflicts[2].id, 126);
        assert_eq!(conflicts[2].action, "Switch to Desktop 9");
        assert_eq!(conflicts[2].chord, "ctrl+meta+9");
    }

    #[test]
    fn handles_missing_or_empty_symbolic_hotkeys_section() {
        assert!(parse_symbolic_hotkeys_json("{}").unwrap().is_empty());
        assert!(parse_symbolic_hotkeys_json("not json").is_err());
    }
}
