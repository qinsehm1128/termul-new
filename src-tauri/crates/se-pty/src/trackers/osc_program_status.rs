//! OSC 7501 program status capture from PTY output.
//!
//! Provides a dual-channel status mechanism alongside managed agent hooks:
//! when hooks are missing, running over SSH remote, or silent for > 120s,
//! programs and agents can emit `OSC 7501 ; ...` sequences directly on the
//! PTY stream to report live status and a single-line progress message.
//!
//! Supported sequences (terminated by BEL `\x07` or ST `\x1b\\`):
//! - Query probe: `ESC ] 7501 ; ? ST` -> replies with `OSC_7501_CAPABILITY_ACK`
//! - Status update: `ESC ] 7501 ; status=working|idle|blocked|done|failed[;blocked=permission|question|auth][;msg=...] ST`
//! - Clear status: `ESC ] 7501 ; clear ST` or `ESC ] 7501 ; ST`

use super::{TerminalEvent, TerminalEventHub};
use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

const ESC: u8 = 0x1b;
const BEL: u8 = 0x07;

/// Hard cap on one OSC 7501 body so an unterminated sequence cannot grow unbounded.
const MAX_BODY_BYTES: usize = 4096;

/// Cap on the retained single-line progress message.
const MAX_MSG_CHARS: usize = 256;

/// Default managed-hook silence window (120 seconds) after which OSC 7501
/// program status becomes authoritative.
pub const HOOK_SILENCE_FALLBACK_MS: u64 = 120_000;

/// Capability acknowledgement written back to the PTY when a program probes
/// OSC 7501 support with `ESC ] 7501 ; ? (BEL|ST)`.
pub const OSC_7501_CAPABILITY_ACK: &[u8] = b"\x1b]7501;ok;version=1\x1b\\";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProgramStatus {
    Working,
    Idle,
    Blocked,
    Done,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProgramBlockedReason {
    Permission,
    Question,
    Auth,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgramStatusUpdate {
    pub status: ProgramStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked: Option<ProgramBlockedReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub msg: Option<String>,
    pub observed_at_ms: u64,
}

/// Returns true when OSC 7501 program status should drive the displayed agent
/// status: managed hooks are absent, the session is SSH remote, or managed
/// hooks have been silent for longer than `HOOK_SILENCE_FALLBACK_MS` (120s).
#[must_use]
pub fn should_use_osc_program_status(
    has_managed_hook: bool,
    is_ssh_remote: bool,
    last_hook_event_age_ms: Option<u64>,
) -> bool {
    !has_managed_hook
        || is_ssh_remote
        || last_hook_event_age_ms.is_some_and(|age| age > HOOK_SILENCE_FALLBACK_MS)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum OscScanState {
    #[default]
    Ground,
    Escape,
    Body,
    BodyEscape,
    IgnoringString,
    IgnoringStringEscape,
    Discarding,
    DiscardingEscape,
}

fn is_string_intro(byte: u8) -> bool {
    matches!(byte, b'P' | b'_' | b'^' | b'X')
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ParsedOsc7501 {
    Probe,
    Clear,
    Update {
        status: ProgramStatus,
        blocked: Option<ProgramBlockedReason>,
        msg: Option<String>,
    },
}

/// Incrementally scans raw PTY output bytes for OSC 7501 sequences, emits
/// `TerminalEvent::ProgramStatusChanged` on updates, and replies to `?`
/// capability probes through the caller-supplied responder closure.
pub struct OscProgramStatusTracker {
    terminal_id: String,
    events: TerminalEventHub,
    state: OscScanState,
    body: Vec<u8>,
    last_status: Option<ProgramStatusUpdate>,
}

impl OscProgramStatusTracker {
    pub fn new(terminal_id: String, events: TerminalEventHub) -> Self {
        Self {
            terminal_id,
            events,
            state: OscScanState::default(),
            body: Vec::new(),
            last_status: None,
        }
    }

    /// Feeds one raw PTY chunk. Parse state carries across calls so sequences
    /// split across read boundaries are handled reliably.
    pub fn observe<F>(&mut self, bytes: &[u8], mut respond: F)
    where
        F: FnMut(&[u8]),
    {
        for &byte in bytes {
            match self.state {
                OscScanState::Ground => {
                    if byte == ESC {
                        self.state = OscScanState::Escape;
                    }
                }
                OscScanState::Escape => match byte {
                    b']' => {
                        self.body.clear();
                        self.state = OscScanState::Body;
                    }
                    ESC => {}
                    byte if is_string_intro(byte) => self.state = OscScanState::IgnoringString,
                    _ => self.state = OscScanState::Ground,
                },
                OscScanState::Body => match byte {
                    BEL => self.finish_body(&mut respond),
                    ESC => self.state = OscScanState::BodyEscape,
                    _ => self.push_body(byte),
                },
                OscScanState::BodyEscape => match byte {
                    b'\\' => self.finish_body(&mut respond),
                    ESC => {
                        self.push_body(ESC);
                        if self.state == OscScanState::Body {
                            self.state = OscScanState::BodyEscape;
                        }
                    }
                    BEL => {
                        self.push_body(ESC);
                        if self.state == OscScanState::Body {
                            self.finish_body(&mut respond);
                        } else {
                            self.state = OscScanState::Ground;
                        }
                    }
                    _ => {
                        self.push_body(ESC);
                        if self.state == OscScanState::Body {
                            self.push_body(byte);
                        }
                    }
                },
                OscScanState::IgnoringString => match byte {
                    BEL => self.state = OscScanState::Ground,
                    ESC => self.state = OscScanState::IgnoringStringEscape,
                    _ => {}
                },
                OscScanState::IgnoringStringEscape => {
                    if byte == b'\\' {
                        self.state = OscScanState::Ground;
                    } else if byte != ESC {
                        self.state = OscScanState::IgnoringString;
                    }
                }
                OscScanState::Discarding => match byte {
                    BEL => self.state = OscScanState::Ground,
                    ESC => self.state = OscScanState::DiscardingEscape,
                    _ => {}
                },
                OscScanState::DiscardingEscape => {
                    if byte == b'\\' {
                        self.state = OscScanState::Ground;
                    } else if byte != ESC {
                        self.state = OscScanState::Discarding;
                    }
                }
            }
        }
    }

    /// Latest retained OSC 7501 status for this terminal, if any.
    #[must_use]
    pub fn current_status(&self) -> Option<&ProgramStatusUpdate> {
        self.last_status.as_ref()
    }

    fn push_body(&mut self, byte: u8) {
        self.body.push(byte);
        if self.body.len() > MAX_BODY_BYTES {
            self.body.clear();
            self.state = OscScanState::Discarding;
        } else {
            self.state = OscScanState::Body;
        }
    }

    fn finish_body<F>(&mut self, respond: &mut F)
    where
        F: FnMut(&[u8]),
    {
        self.state = OscScanState::Ground;
        let body = std::mem::take(&mut self.body);
        if let Some(parsed) = parse_osc_7501_body(&body) {
            match parsed {
                ParsedOsc7501::Probe => {
                    respond(OSC_7501_CAPABILITY_ACK);
                }
                ParsedOsc7501::Clear => {
                    if self.last_status.take().is_some() {
                        self.events.emit(TerminalEvent::ProgramStatusChanged {
                            terminal_id: self.terminal_id.clone(),
                            update: None,
                        });
                    }
                }
                ParsedOsc7501::Update {
                    status,
                    blocked,
                    msg,
                } => {
                    let unchanged = self.last_status.as_ref().is_some_and(|prev| {
                        prev.status == status && prev.blocked == blocked && prev.msg == msg
                    });
                    let update = ProgramStatusUpdate {
                        status,
                        blocked,
                        msg,
                        observed_at_ms: now_epoch_ms(),
                    };
                    self.last_status = Some(update.clone());
                    if !unchanged {
                        self.events.emit(TerminalEvent::ProgramStatusChanged {
                            terminal_id: self.terminal_id.clone(),
                            update: Some(update),
                        });
                    }
                }
            }
        }
        self.body = body;
        self.body.clear();
    }
}

fn parse_osc_7501_body(body: &[u8]) -> Option<ParsedOsc7501> {
    let sep = body.iter().position(|&b| b == b';')?;
    if &body[..sep] != b"7501" {
        return None;
    }
    let payload = std::str::from_utf8(&body[sep + 1..]).ok()?.trim();
    if payload == "?" {
        return Some(ParsedOsc7501::Probe);
    }
    if payload.is_empty()
        || payload.eq_ignore_ascii_case("clear")
        || payload.eq_ignore_ascii_case("none")
    {
        return Some(ParsedOsc7501::Clear);
    }

    let mut status: Option<ProgramStatus> = None;
    let mut blocked: Option<ProgramBlockedReason> = None;
    let mut msg_parts: Vec<&str> = Vec::new();
    let mut reading_msg = false;

    for segment in payload.split(';') {
        if let Some((raw_key, raw_val)) = segment.split_once('=') {
            let key = raw_key.trim();
            if key.eq_ignore_ascii_case("status") {
                reading_msg = false;
                let parsed = parse_status(raw_val.trim())?;
                status = Some(parsed);
                continue;
            }
            if key.eq_ignore_ascii_case("blocked") {
                reading_msg = false;
                let parsed = parse_blocked(raw_val.trim())?;
                blocked = Some(parsed);
                continue;
            }
            if key.eq_ignore_ascii_case("msg") {
                reading_msg = true;
                msg_parts.clear();
                msg_parts.push(raw_val);
                continue;
            }
        }
        if reading_msg {
            // Preserve semicolons inside `msg=...` when they don't introduce a known key.
            msg_parts.push(segment);
        }
    }

    let status = match (status, blocked) {
        (Some(s), _) => s,
        (None, Some(_)) => ProgramStatus::Blocked,
        (None, None) => return None,
    };
    let blocked = if status == ProgramStatus::Blocked {
        blocked
    } else {
        None
    };
    let msg = if msg_parts.is_empty() {
        None
    } else {
        let joined = msg_parts.join(";");
        let cleaned = sanitize_msg(&joined);
        (!cleaned.is_empty()).then_some(cleaned)
    };

    Some(ParsedOsc7501::Update {
        status,
        blocked,
        msg,
    })
}

fn parse_status(value: &str) -> Option<ProgramStatus> {
    if value.eq_ignore_ascii_case("working") {
        Some(ProgramStatus::Working)
    } else if value.eq_ignore_ascii_case("idle") {
        Some(ProgramStatus::Idle)
    } else if value.eq_ignore_ascii_case("blocked") {
        Some(ProgramStatus::Blocked)
    } else if value.eq_ignore_ascii_case("done") {
        Some(ProgramStatus::Done)
    } else if value.eq_ignore_ascii_case("failed") {
        Some(ProgramStatus::Failed)
    } else {
        None
    }
}

fn parse_blocked(value: &str) -> Option<ProgramBlockedReason> {
    if value.eq_ignore_ascii_case("permission") {
        Some(ProgramBlockedReason::Permission)
    } else if value.eq_ignore_ascii_case("question") {
        Some(ProgramBlockedReason::Question)
    } else if value.eq_ignore_ascii_case("auth") {
        Some(ProgramBlockedReason::Auth)
    } else {
        None
    }
}

fn sanitize_msg(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(MAX_MSG_CHARS));
    let mut chars = 0usize;
    let mut last_was_space = false;
    for ch in raw.chars() {
        let mapped = if ch == '\n' || ch == '\r' || ch == '\t' {
            ' '
        } else if ch.is_control() {
            continue;
        } else {
            ch
        };
        if mapped == ' ' {
            if out.is_empty() || last_was_space {
                continue;
            }
            last_was_space = true;
        } else {
            last_was_space = false;
        }
        out.push(mapped);
        chars += 1;
        if chars >= MAX_MSG_CHARS {
            break;
        }
    }
    out.trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn next_update(
        rx: &mut tokio::sync::broadcast::Receiver<TerminalEvent>,
    ) -> Option<Option<ProgramStatusUpdate>> {
        match rx.try_recv() {
            Ok(TerminalEvent::ProgramStatusChanged { update, .. }) => Some(update),
            Ok(other) => panic!("unexpected event: {other:?}"),
            Err(_) => None,
        }
    }

    #[test]
    fn parses_all_statuses_blocked_reasons_and_messages() {
        let hub = TerminalEventHub::standalone();
        let mut rx = hub.subscribe();
        let mut tracker = OscProgramStatusTracker::new("term-1".into(), hub.clone());
        let mut replies: Vec<Vec<u8>> = Vec::new();

        tracker.observe(
            b"\x1b]7501;status=working;msg=Running cargo test\x07",
            |r| replies.push(r.to_vec()),
        );
        let first = next_update(&mut rx).unwrap().unwrap();
        assert_eq!(first.status, ProgramStatus::Working);
        assert_eq!(first.blocked, None);
        assert_eq!(first.msg.as_deref(), Some("Running cargo test"));
        assert!(replies.is_empty());

        tracker.observe(
            b"\x1b]7501;status=blocked;blocked=permission;msg=Allow bash?\x1b\\",
            |r| replies.push(r.to_vec()),
        );
        let second = next_update(&mut rx).unwrap().unwrap();
        assert_eq!(second.status, ProgramStatus::Blocked);
        assert_eq!(second.blocked, Some(ProgramBlockedReason::Permission));
        assert_eq!(second.msg.as_deref(), Some("Allow bash?"));

        // blocked= alone implies status=blocked
        tracker.observe(b"\x1b]7501;blocked=question;msg=Pick one\x07", |_| {});
        let third = next_update(&mut rx).unwrap().unwrap();
        assert_eq!(third.status, ProgramStatus::Blocked);
        assert_eq!(third.blocked, Some(ProgramBlockedReason::Question));

        tracker.observe(b"\x1b]7501;status=blocked;blocked=auth\x07", |_| {});
        let fourth = next_update(&mut rx).unwrap().unwrap();
        assert_eq!(fourth.blocked, Some(ProgramBlockedReason::Auth));

        tracker.observe(b"\x1b]7501;status=done;msg=All green\x07", |_| {});
        assert_eq!(
            next_update(&mut rx).unwrap().unwrap().status,
            ProgramStatus::Done
        );

        tracker.observe(b"\x1b]7501;status=failed;msg=Exit 1\x07", |_| {});
        assert_eq!(
            next_update(&mut rx).unwrap().unwrap().status,
            ProgramStatus::Failed
        );

        tracker.observe(b"\x1b]7501;status=idle\x07", |_| {});
        let idle = next_update(&mut rx).unwrap().unwrap();
        assert_eq!(idle.status, ProgramStatus::Idle);
        assert_eq!(hub.snapshot("term-1").program_status, Some(idle));
    }

    #[test]
    fn probe_replies_with_capability_ack_without_mutating_status() {
        let hub = TerminalEventHub::standalone();
        let mut rx = hub.subscribe();
        let mut tracker = OscProgramStatusTracker::new("term-probe".into(), hub);
        let mut replies: Vec<Vec<u8>> = Vec::new();

        tracker.observe(b"\x1b]7501;?\x07", |r| replies.push(r.to_vec()));
        tracker.observe(b"\x1b]7501;?\x1b\\", |r| replies.push(r.to_vec()));

        assert_eq!(replies.len(), 2);
        assert_eq!(replies[0], OSC_7501_CAPABILITY_ACK);
        assert_eq!(replies[1], OSC_7501_CAPABILITY_ACK);
        assert!(tracker.current_status().is_none());
        assert!(next_update(&mut rx).is_none());
    }

    #[test]
    fn handles_chunk_boundaries_semicolons_in_msg_clear_and_dedup() {
        let hub = TerminalEventHub::standalone();
        let mut rx = hub.subscribe();
        let mut tracker = OscProgramStatusTracker::new("term-split".into(), hub);

        // Split one OSC sequence across single-byte chunks, including UTF-8 and ';' in msg.
        let seq = "\x1b]7501;status=working;msg=Step 1; building 🚀\x1b\\";
        for byte in seq.as_bytes() {
            tracker.observe(&[*byte], |_| {});
        }
        let update = next_update(&mut rx).unwrap().unwrap();
        assert_eq!(update.status, ProgramStatus::Working);
        assert_eq!(update.msg.as_deref(), Some("Step 1; building 🚀"));

        // Identical repeat does not re-emit an event.
        tracker.observe(seq.as_bytes(), |_| {});
        assert!(next_update(&mut rx).is_none());

        // Clear resets status and emits None.
        tracker.observe(b"\x1b]7501;clear\x07", |_| {});
        assert_eq!(next_update(&mut rx).unwrap(), None);
        assert!(tracker.current_status().is_none());
    }

    #[test]
    fn ignores_non_7501_oversized_and_malformed_sequences() {
        let hub = TerminalEventHub::standalone();
        let mut rx = hub.subscribe();
        let mut tracker = OscProgramStatusTracker::new("term-bad".into(), hub);

        // Non-7501 OSC, DCS containing `]7501;...`, malformed status, oversized body
        tracker.observe(b"\x1b]2;Window Title\x07", |_| {});
        tracker.observe(b"\x1bPignored ]7501;status=working\x1b\\", |_| {});
        tracker.observe(b"\x1b]7501;status=bogus\x07", |_| {});
        let mut huge = b"\x1b]7501;status=working;msg=".to_vec();
        huge.extend(vec![b'a'; MAX_BODY_BYTES + 128]);
        huge.push(BEL);
        tracker.observe(&huge, |_| {});

        assert!(tracker.current_status().is_none());
        assert!(next_update(&mut rx).is_none());

        // Tracker recovers cleanly after oversized sequence.
        tracker.observe(b"\x1b]7501;status=working;msg=recovered\x07", |_| {});
        let update = next_update(&mut rx).unwrap().unwrap();
        assert_eq!(update.msg.as_deref(), Some("recovered"));
    }

    #[test]
    fn dual_channel_fallback_policy_activates_for_missing_ssh_or_stale_hooks() {
        assert!(should_use_osc_program_status(false, false, None));
        assert!(should_use_osc_program_status(true, true, Some(500)));
        assert!(!should_use_osc_program_status(true, false, Some(60_000)));
        assert!(!should_use_osc_program_status(true, false, Some(120_000)));
        assert!(should_use_osc_program_status(true, false, Some(120_001)));
    }
}
