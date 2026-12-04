//! Direct-path selection state machine (L1 LAN → L2 Tailnet → L3 P2P → L4 Relay).
//!
//! This module is pure and deterministic: every transition is driven by an
//! explicit `now: Duration` supplied by the caller, never by reading a wall
//! clock. The QUIC bridge owns the sockets and timers; the controller only
//! decides *what to do next* and reports it as a [`PathEvent`].
//!
//! ## Ladder
//!
//! Candidates are walked in the fixed order **LAN → Tailnet → P2P reflexive**,
//! with the relay as the always-available L4 fallback. Three consecutive
//! [`PathAck`](crate::datagram::DatagramKind::PathAck)s confirm a candidate;
//! among confirmed candidates the lowest measured RTT wins.
//!
//! ## Symmetric NAT
//!
//! If either peer's NAT is symmetric, an L3 P2P punch cannot succeed
//! (RustDesk-style: the mapping is per-destination, so the reflexive port the
//! relay observed is not the port the peer must dial). The controller drops the
//! P2P lane from the ladder entirely and stays on L1/L2 when available, else
//! relay.
//!
//! ## Liveness
//!
//! On a confirmed direct path the caller probes every
//! [`DEFAULT_DIRECT_PROBE_INTERVAL`] (500 ms). Two consecutive missed acks
//! (~1 s) trigger an immediate [`PathEvent::FallbackToRelay`]; in
//! [`PathState::RelayOnly`] discovery is retried every
//! [`DEFAULT_RELAY_RETRY_INTERVAL`] (30 s) or immediately on a network-change
//! event.
//!
//! ## ABR / FEC linkage
//!
//! [`PathController::stats`] exposes [`PathStats`] so the encoder can tune its
//! datagram budget and FEC baseline to the active path: a direct P2P path
//! allows a larger MTU and disables baseline FEC, while the relay stays
//! conservative (smaller MTU, baseline FEC on).

use std::time::Duration;

use crate::wire::{ControlPathSwitch, NatKind, ObservedEndpoint};

/// How often a confirmed direct path sends a liveness probe.
pub const DEFAULT_DIRECT_PROBE_INTERVAL: Duration = Duration::from_millis(500);
/// How often discovery is retried while stuck on the relay path.
pub const DEFAULT_RELAY_RETRY_INTERVAL: Duration = Duration::from_secs(30);
/// Consecutive acks that confirm a direct candidate.
pub const DIRECT_ACKS_TO_CONFIRM: u16 = 3;
/// Consecutive missed acks that fall back to the relay (~1 s at 500 ms).
pub const MISSED_ACKS_TO_FALLBACK: u16 = 2;

/// Upper bound on relay-path datagram chunks. The effective size is the
/// relay-reported per-client limit (`client_datagram_limit`, which follows
/// PMTU discovery on both legs); this only caps it.
pub const RELAY_RECOMMENDED_MTU: u16 = 1400;
/// MTU a LAN/Tailnet direct path advertises.
pub const DIRECT_RECOMMENDED_MTU: u16 = 1400;
/// MTU a P2P direct path advertises (no relay hop, widest budget).
pub const P2P_RECOMMENDED_MTU: u16 = 1452;

/// A direct candidate lane (L1 / L2 / L3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ActivePathKind {
    /// L1: same-LAN private address.
    Lan,
    /// L2: Tailnet (Tailscale/Headscale) address.
    Tailnet,
    /// L3: P2P reflexive address discovered through the relay.
    P2p,
}

impl ActivePathKind {
    /// Wire string for this path (`lan` / `tailnet` / `p2p`).
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Lan => "lan",
            Self::Tailnet => "tailnet",
            Self::P2p => "p2p",
        }
    }
}

/// One probeable direct address, in ladder order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PathCandidate {
    /// Lane class.
    pub kind: ActivePathKind,
    /// Reachable `ip:port`.
    pub addr: String,
}

/// Public state of the path controller.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathState {
    /// Only the relay path is usable.
    RelayOnly,
    /// Gathering candidates (transient; the controller moves to `Probing`
    /// when at least one lane is eligible).
    Discovering,
    /// Probes are in flight on the ladder; waiting for acks.
    Probing,
    /// A direct path is active.
    Direct(ActivePathKind),
}

/// An action the caller should take in response to a controller decision.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PathEvent {
    /// Send a `0x13` path probe for lane `candidate_idx` with `nonce`.
    SendProbe {
        /// Index into [`PathController::lanes`].
        candidate_idx: u16,
        /// Probe nonce to echo back in the `0x14` ack.
        nonce: u64,
    },
    /// A direct path was confirmed; stop treating the relay as active.
    DirectConfirmed {
        /// Winning lane class.
        kind: ActivePathKind,
        /// Winning `ip:port`.
        addr: String,
        /// Measured RTT in microseconds.
        rtt_us: u32,
    },
    /// The direct path failed; fall back to the relay.
    FallbackToRelay,
}

/// MTU / FEC guidance derived from the active path (Phase 2 ABR linkage).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PathStats {
    /// Active direct lane, or `None` while the relay is active.
    pub active_kind: Option<ActivePathKind>,
    /// Measured RTT on the active path (0 on relay / before measurement).
    pub rtt_us: u32,
    /// Recommended datagram payload budget in bytes.
    pub recommended_mtu: u16,
    /// Whether baseline FEC should stay enabled on this path.
    pub fec_baseline_enabled: bool,
}

impl PathStats {
    /// Conservative relay stats: smaller MTU, loss-triggered FEC only.
    ///
    /// Baseline FEC used to stay on for the relay, adding one parity datagram
    /// per 4 chunks (+25% bandwidth) even on a clean hop. On a bandwidth-bound
    /// relay that extra load deepened the send queue and inflated RTT; the
    /// `FecPolicy` hysteresis (on above 1.0% loss) still protects a lossy hop.
    pub const fn relay() -> Self {
        Self {
            active_kind: None,
            rtt_us: 0,
            recommended_mtu: RELAY_RECOMMENDED_MTU,
            fec_baseline_enabled: false,
        }
    }

    /// Stats for a `path_switch` path string (`relay` / `lan` / `tailnet` /
    /// `p2p`) with the measured RTT.
    pub fn for_path(path: &str, rtt_us: u32) -> Self {
        let kind = match path {
            "lan" => Some(ActivePathKind::Lan),
            "tailnet" => Some(ActivePathKind::Tailnet),
            "p2p" => Some(ActivePathKind::P2p),
            _ => None,
        };
        match kind {
            Some(ActivePathKind::P2p) => Self {
                active_kind: kind,
                rtt_us,
                recommended_mtu: P2P_RECOMMENDED_MTU,
                fec_baseline_enabled: false,
            },
            Some(_) => Self {
                active_kind: kind,
                rtt_us,
                recommended_mtu: DIRECT_RECOMMENDED_MTU,
                fec_baseline_enabled: false,
            },
            None => Self {
                active_kind: None,
                rtt_us,
                ..Self::relay()
            },
        }
    }
}

/// Classify a peer's NAT from relay-observed endpoints.
///
/// Two observations from the same local port with the **same** public port
/// mean endpoint-independent (cone) mapping; **different** public ports mean
/// address/port-dependent (symmetric) mapping. Fewer than two observations
/// cannot decide, so the verdict is [`NatKind::Unknown`].
pub fn classify_nat(observed: &[ObservedEndpoint]) -> NatKind {
    if observed.len() < 2 {
        return NatKind::Unknown;
    }
    let port = |addr: &str| addr.rsplit_once(':').and_then(|(_, p)| p.parse::<u16>().ok());
    match (port(&observed[0].addr), port(&observed[1].addr)) {
        (Some(a), Some(b)) if a == b => NatKind::Cone,
        (Some(_), Some(_)) => NatKind::Symmetric,
        _ => NatKind::Unknown,
    }
}

/// Deterministic direct-path state machine.
#[derive(Debug, Clone)]
pub struct PathController {
    state: PathState,
    lanes: Vec<PathCandidate>,
    relay_addr: Option<String>,
    /// Consecutive acks per lane, parallel to `lanes`.
    streaks: Vec<u16>,
    /// Last measured RTT per lane, parallel to `lanes`.
    rtts: Vec<Option<u32>>,
    active: Option<ActivePathKind>,
    active_addr: String,
    active_rtt_us: u32,
    last_ack_at: Option<Duration>,
    last_probe_at: Option<Duration>,
    missed_acks: u16,
    probe_started_at: Option<Duration>,
    last_discover_at: Option<Duration>,
    nonce: u64,
}

impl PathController {
    /// Build a controller from the discovered candidates.
    ///
    /// `local_nat`/`peer_nat` gate the L3 P2P lane: a symmetric verdict on
    /// either side drops P2P from the ladder. `lan`/`tailnet`/`p2p` are the
    /// candidate addresses (`ip:port`); the controller starts in
    /// [`PathState::RelayOnly`].
    pub fn new(
        local_nat: NatKind,
        peer_nat: NatKind,
        lan: Vec<String>,
        tailnet: Vec<String>,
        p2p: Vec<String>,
        relay_addr: Option<String>,
    ) -> Self {
        let symmetric =
            matches!(local_nat, NatKind::Symmetric) || matches!(peer_nat, NatKind::Symmetric);
        let mut lanes = Vec::with_capacity(lan.len() + tailnet.len() + p2p.len());
        lanes.extend(lan.into_iter().map(|addr| PathCandidate { kind: ActivePathKind::Lan, addr }));
        lanes.extend(
            tailnet
                .into_iter()
                .map(|addr| PathCandidate { kind: ActivePathKind::Tailnet, addr }),
        );
        if !symmetric {
            lanes.extend(
                p2p.into_iter()
                    .map(|addr| PathCandidate { kind: ActivePathKind::P2p, addr }),
            );
        }
        let count = lanes.len();
        Self {
            state: PathState::RelayOnly,
            lanes,
            relay_addr,
            streaks: vec![0; count],
            rtts: vec![None; count],
            active: None,
            active_addr: String::new(),
            active_rtt_us: 0,
            last_ack_at: None,
            last_probe_at: None,
            missed_acks: 0,
            probe_started_at: None,
            last_discover_at: None,
            nonce: 0,
        }
    }

    /// Current state.
    pub fn state(&self) -> PathState {
        self.state
    }

    /// Eligible direct lanes in ladder order (P2P absent under symmetric NAT).
    pub fn lanes(&self) -> &[PathCandidate] {
        &self.lanes
    }

    /// Whether the ladder dropped the P2P lane (symmetric NAT on either side).
    pub fn p2p_skipped_for_symmetric_nat(&self) -> bool {
        !self.lanes.iter().any(|lane| lane.kind == ActivePathKind::P2p)
            && self.relay_addr.is_some()
            && self.lanes.iter().all(|lane| lane.kind != ActivePathKind::P2p)
    }

    /// Address of the active direct path (`""` on relay).
    pub fn active_addr(&self) -> &str {
        &self.active_addr
    }

    /// ABR/FEC guidance for the active path.
    pub fn stats(&self) -> PathStats {
        match self.active {
            Some(kind) => {
                let (recommended_mtu, fec_baseline_enabled) = match kind {
                    ActivePathKind::Lan | ActivePathKind::Tailnet => (DIRECT_RECOMMENDED_MTU, false),
                    ActivePathKind::P2p => (P2P_RECOMMENDED_MTU, false),
                };
                PathStats {
                    active_kind: Some(kind),
                    rtt_us: self.active_rtt_us,
                    recommended_mtu,
                    fec_baseline_enabled,
                }
            }
            None => PathStats::relay(),
        }
    }

    /// Build the `path_switch` message announcing the relay fallback.
    pub fn relay_switch(&self) -> ControlPathSwitch {
        ControlPathSwitch {
            path: "relay".to_string(),
            addr: self.relay_addr.clone().unwrap_or_default(),
            rtt_us: 0,
            reason: "path_failed".to_string(),
        }
    }

    /// Build the `path_switch` message announcing a confirmed direct path.
    pub fn direct_switch(&self) -> Option<ControlPathSwitch> {
        self.active.map(|kind| ControlPathSwitch {
            path: kind.as_str().to_string(),
            addr: self.active_addr.clone(),
            rtt_us: self.active_rtt_us,
            reason: "upgrade".to_string(),
        })
    }

    /// Start (or retry) discovery if the pacing allows it.
    ///
    /// Only acts from [`PathState::RelayOnly`]. Discovery is allowed when it
    /// has never run, when [`DEFAULT_RELAY_RETRY_INTERVAL`] elapsed since the
    /// last attempt, or right after [`Self::on_network_change`]. When at least
    /// one lane is eligible the controller moves to [`PathState::Probing`] and
    /// returns one [`PathEvent::SendProbe`] per lane; with no eligible lanes it
    /// stays on the relay and returns nothing.
    pub fn begin(&mut self, now: Duration) -> Vec<PathEvent> {
        if self.state != PathState::RelayOnly {
            return Vec::new();
        }
        let due = match self.last_discover_at {
            None => true,
            Some(last) => now.saturating_sub(last) >= DEFAULT_RELAY_RETRY_INTERVAL,
        };
        if !due {
            return Vec::new();
        }
        self.last_discover_at = Some(now);
        self.reset_probe_accumulators();
        if self.lanes.is_empty() {
            self.state = PathState::RelayOnly;
            return Vec::new();
        }
        self.state = PathState::Probing;
        self.probe_started_at = Some(now);
        self.last_probe_at = Some(now);
        self.probe_all()
    }

    /// Feed a `0x14` path ack for lane `candidate_idx`.
    ///
    /// While probing, three consecutive acks confirm the lowest-RTT confirmed
    /// lane; while a direct path is active, an ack for that lane refreshes its
    /// RTT and resets the missed-ack counter.
    pub fn on_ack(
        &mut self,
        candidate_idx: u16,
        rtt_us: u32,
        now: Duration,
    ) -> Option<PathEvent> {
        let idx = candidate_idx as usize;
        if idx >= self.lanes.len() {
            return None;
        }
        match self.state {
            PathState::Probing => {
                self.streaks[idx] = self.streaks[idx].saturating_add(1);
                self.rtts[idx] = Some(rtt_us);
                if self.streaks[idx] < DIRECT_ACKS_TO_CONFIRM {
                    return None;
                }
                let winner = self.best_confirmed_lane()?;
                let (kind, addr, rtt) = (
                    self.lanes[winner].kind,
                    self.lanes[winner].addr.clone(),
                    self.rtts[winner].unwrap_or(rtt_us),
                );
                self.state = PathState::Direct(kind);
                self.active = Some(kind);
                self.active_addr = addr.clone();
                self.active_rtt_us = rtt;
                self.last_ack_at = Some(now);
                self.last_probe_at = Some(now);
                self.missed_acks = 0;
                self.probe_started_at = None;
                Some(PathEvent::DirectConfirmed {
                    kind,
                    addr,
                    rtt_us: rtt,
                })
            }
            PathState::Direct(active_kind) => {
                if self.lanes[idx].kind == active_kind {
                    self.active_rtt_us = rtt_us;
                    self.last_ack_at = Some(now);
                    self.missed_acks = 0;
                }
                None
            }
            _ => None,
        }
    }

    /// Periodic tick driving probing and liveness checks.
    ///
    /// * `Direct`: emits a probe every [`DEFAULT_DIRECT_PROBE_INTERVAL`]; two
    ///   consecutive probes without an ack return [`PathEvent::FallbackToRelay`].
    /// * `Probing`: re-probes the ladder every interval and falls back after
    ///   two intervals with no confirmation.
    /// * `RelayOnly`: retries discovery once every
    ///   [`DEFAULT_RELAY_RETRY_INTERVAL`].
    pub fn on_tick(&mut self, now: Duration) -> Vec<PathEvent> {
        match self.state {
            PathState::Direct(kind) => self.tick_direct(kind, now),
            PathState::Probing | PathState::Discovering => self.tick_probing(now),
            PathState::RelayOnly => self.begin(now),
        }
    }

    /// A network interface changed: forget discovery pacing and re-discover on
    /// the next [`Self::begin`] / [`Self::on_tick`].
    pub fn on_network_change(&mut self) {
        self.state = PathState::RelayOnly;
        self.active = None;
        self.active_addr.clear();
        self.active_rtt_us = 0;
        self.last_discover_at = None;
        self.last_ack_at = None;
        self.last_probe_at = None;
        self.missed_acks = 0;
        self.probe_started_at = None;
        self.reset_probe_accumulators();
    }

    // -- internals ---------------------------------------------------------

    fn tick_direct(&mut self, kind: ActivePathKind, now: Duration) -> Vec<PathEvent> {
        let Some(last_probe) = self.last_probe_at else {
            self.last_probe_at = Some(now);
            return Vec::new();
        };
        if now.saturating_sub(last_probe) < DEFAULT_DIRECT_PROBE_INTERVAL {
            return Vec::new();
        }
        // An ack at or after the last probe counts this interval as answered.
        let acked = self.last_ack_at.is_some_and(|ack| ack >= last_probe);
        if acked {
            self.missed_acks = 0;
        } else {
            self.missed_acks = self.missed_acks.saturating_add(1);
        }
        self.last_probe_at = Some(now);

        if self.missed_acks >= MISSED_ACKS_TO_FALLBACK {
            self.state = PathState::RelayOnly;
            self.active = None;
            self.active_addr.clear();
            self.active_rtt_us = 0;
            self.last_discover_at = Some(now);
            self.probe_started_at = None;
            self.reset_probe_accumulators();
            return vec![PathEvent::FallbackToRelay];
        }

        let Some(idx) = self.lanes.iter().position(|lane| lane.kind == kind) else {
            return Vec::new();
        };
        self.nonce = self.nonce.wrapping_add(1);
        vec![PathEvent::SendProbe {
            candidate_idx: idx as u16,
            nonce: self.nonce,
        }]
    }

    fn tick_probing(&mut self, now: Duration) -> Vec<PathEvent> {
        let start = self.probe_started_at.unwrap_or(now);
        if now.saturating_sub(start) >= DEFAULT_DIRECT_PROBE_INTERVAL.saturating_mul(2) {
            // No candidate confirmed within ~1 s: stay on the relay and retry
            // discovery on the normal 30 s cadence.
            self.state = PathState::RelayOnly;
            self.last_discover_at = Some(now);
            self.probe_started_at = None;
            self.last_probe_at = None;
            self.reset_probe_accumulators();
            return vec![PathEvent::FallbackToRelay];
        }
        let last = self.last_probe_at.unwrap_or(start);
        if now.saturating_sub(last) < DEFAULT_DIRECT_PROBE_INTERVAL {
            return Vec::new();
        }
        self.last_probe_at = Some(now);
        self.probe_all()
    }

    fn probe_all(&mut self) -> Vec<PathEvent> {
        let mut events = Vec::with_capacity(self.lanes.len());
        for idx in 0..self.lanes.len() {
            self.nonce = self.nonce.wrapping_add(1);
            events.push(PathEvent::SendProbe {
                candidate_idx: idx as u16,
                nonce: self.nonce,
            });
        }
        events
    }

    fn best_confirmed_lane(&self) -> Option<usize> {
        self.lanes
            .iter()
            .enumerate()
            .filter(|(idx, _)| self.streaks[*idx] >= DIRECT_ACKS_TO_CONFIRM)
            .filter_map(|(idx, _)| self.rtts[idx].map(|rtt| (idx, rtt)))
            .min_by_key(|(_, rtt)| *rtt)
            .map(|(idx, _)| idx)
    }

    fn reset_probe_accumulators(&mut self) {
        for streak in &mut self.streaks {
            *streak = 0;
        }
        for rtt in &mut self.rtts {
            *rtt = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lan_ladder() -> PathController {
        PathController::new(
            NatKind::Cone,
            NatKind::Cone,
            vec!["192.168.1.10:40000".to_string()],
            Vec::new(),
            Vec::new(),
            Some("relay.example:8443".to_string()),
        )
    }

    fn probes(events: &[PathEvent]) -> Vec<u16> {
        events
            .iter()
            .filter_map(|event| match event {
                PathEvent::SendProbe { candidate_idx, .. } => Some(*candidate_idx),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn nat_classifier_uses_public_port_stability() {
        let same = [
            ObservedEndpoint::new("relay", "203.0.113.5:50000"),
            ObservedEndpoint::new("relay", "203.0.113.5:50000"),
        ];
        assert_eq!(classify_nat(&same), NatKind::Cone);

        let different = [
            ObservedEndpoint::new("relay", "203.0.113.5:50000"),
            ObservedEndpoint::new("relay", "203.0.113.5:51000"),
        ];
        assert_eq!(classify_nat(&different), NatKind::Symmetric);

        assert_eq!(classify_nat(&[]), NatKind::Unknown);
        assert_eq!(classify_nat(&same[..1]), NatKind::Unknown);

        // Malformed address falls back to unknown rather than panicking.
        let malformed = [
            ObservedEndpoint::new("relay", "no-port"),
            ObservedEndpoint::new("relay", "203.0.113.5:1"),
        ];
        assert_eq!(classify_nat(&malformed), NatKind::Unknown);
    }

    #[test]
    fn lan_wins_when_its_three_acks_arrive_first() {
        let mut ctrl = lan_ladder();
        assert_eq!(ctrl.state(), PathState::RelayOnly);

        let events = ctrl.begin(Duration::from_secs(0));
        assert_eq!(probes(&events), vec![0]);
        assert_eq!(ctrl.state(), PathState::Probing);

        let now = Duration::from_millis(50);
        assert!(ctrl.on_ack(0, 900, now).is_none());
        assert!(ctrl.on_ack(0, 850, now).is_none());
        let confirmed = ctrl
            .on_ack(0, 800, now)
            .expect("third consecutive ack confirms LAN");
        match confirmed {
            PathEvent::DirectConfirmed { kind, ref addr, rtt_us } => {
                assert_eq!(kind, ActivePathKind::Lan);
                assert_eq!(addr, "192.168.1.10:40000");
                assert_eq!(rtt_us, 800);
            }
            other => panic!("unexpected event: {other:?}"),
        }
        assert_eq!(ctrl.state(), PathState::Direct(ActivePathKind::Lan));
        assert_eq!(ctrl.stats().active_kind, Some(ActivePathKind::Lan));
        assert_eq!(ctrl.direct_switch().unwrap().path, "lan");
    }

    #[test]
    fn tailnet_fallback_confirms_when_lan_never_acks() {
        let mut ctrl = PathController::new(
            NatKind::Cone,
            NatKind::Cone,
            vec!["192.168.1.10:40000".to_string()],
            vec!["100.64.0.4:40001".to_string()],
            Vec::new(),
            Some("relay.example:8443".to_string()),
        );
        let events = ctrl.begin(Duration::from_secs(0));
        assert_eq!(probes(&events), vec![0, 1], "LAN and Tailnet probe concurrently");

        // LAN (idx 0) never acks; Tailnet (idx 1) confirms.
        assert!(ctrl.on_ack(1, 4200, Duration::from_millis(100)).is_none());
        assert!(ctrl.on_ack(1, 4100, Duration::from_millis(100)).is_none());
        let confirmed = ctrl.on_ack(1, 4000, Duration::from_millis(100)).unwrap();
        assert!(matches!(
            confirmed,
            PathEvent::DirectConfirmed { kind: ActivePathKind::Tailnet, rtt_us: 4000, .. }
        ));
        assert_eq!(ctrl.state(), PathState::Direct(ActivePathKind::Tailnet));
    }

    #[test]
    fn cone_nat_allows_p2p_upgrade_after_lan_fails() {
        let mut ctrl = PathController::new(
            NatKind::Cone,
            NatKind::Cone,
            vec!["192.168.1.10:40000".to_string()],
            Vec::new(),
            vec!["203.0.113.7:55555".to_string()],
            Some("relay.example:8443".to_string()),
        );
        let lanes: Vec<ActivePathKind> = ctrl.lanes().iter().map(|l| l.kind).collect();
        assert_eq!(lanes, vec![ActivePathKind::Lan, ActivePathKind::P2p]);
        let events = ctrl.begin(Duration::from_secs(0));
        assert_eq!(probes(&events), vec![0, 1]);

        for _ in 0..DIRECT_ACKS_TO_CONFIRM {
            ctrl.on_ack(1, 2500, Duration::from_millis(10));
        }
        assert_eq!(ctrl.state(), PathState::Direct(ActivePathKind::P2p));
        let stats = ctrl.stats();
        assert_eq!(stats.active_kind, Some(ActivePathKind::P2p));
        assert_eq!(stats.recommended_mtu, P2P_RECOMMENDED_MTU);
        assert!(!stats.fec_baseline_enabled);
    }

    #[test]
    fn symmetric_nat_skips_p2p_lane_immediately() {
        // Peer symmetric, only a P2P candidate offered → ladder is empty.
        let mut ctrl = PathController::new(
            NatKind::Cone,
            NatKind::Symmetric,
            Vec::new(),
            Vec::new(),
            vec!["203.0.113.7:55555".to_string()],
            Some("relay.example:8443".to_string()),
        );
        assert!(ctrl.lanes().is_empty(), "P2P must be dropped under symmetric NAT");
        assert!(ctrl.p2p_skipped_for_symmetric_nat());
        assert!(ctrl.begin(Duration::from_secs(0)).is_empty());
        assert_eq!(ctrl.state(), PathState::RelayOnly);
        assert!(!ctrl.stats().fec_baseline_enabled, "relay FEC is loss-triggered only");

        // Symmetric on the LOCAL side skips P2P just the same, but LAN stays.
        let mut ctrl = PathController::new(
            NatKind::Symmetric,
            NatKind::Cone,
            vec!["192.168.1.10:40000".to_string()],
            Vec::new(),
            vec!["203.0.113.7:55555".to_string()],
            Some("relay.example:8443".to_string()),
        );
        let lanes: Vec<ActivePathKind> = ctrl.lanes().iter().map(|l| l.kind).collect();
        assert_eq!(lanes, vec![ActivePathKind::Lan], "only LAN survives");
        assert_eq!(probes(&ctrl.begin(Duration::from_secs(0))), vec![0]);
    }

    #[test]
    fn two_missed_acks_in_one_second_fall_back_to_relay() {
        let mut ctrl = lan_ladder();
        ctrl.begin(Duration::from_secs(0));
        for _ in 0..DIRECT_ACKS_TO_CONFIRM {
            ctrl.on_ack(0, 700, Duration::from_millis(10));
        }
        assert_eq!(ctrl.state(), PathState::Direct(ActivePathKind::Lan));

        // First 500 ms tick: the confirming ack covers this interval → probe.
        let events = ctrl.on_tick(Duration::from_millis(510));
        assert_eq!(probes(&events), vec![0], "a healthy path keeps probing");
        // Second tick: no ack since the last probe → miss #1.
        let events = ctrl.on_tick(Duration::from_millis(1010));
        assert_eq!(probes(&events), vec![0]);
        // Third tick: second consecutive miss → immediate relay fallback.
        let events = ctrl.on_tick(Duration::from_millis(1510));
        assert_eq!(events, vec![PathEvent::FallbackToRelay]);
        assert_eq!(ctrl.state(), PathState::RelayOnly);
        assert!(ctrl.stats().active_kind.is_none());
        assert_eq!(ctrl.relay_switch().reason, "path_failed");
        assert_eq!(ctrl.relay_switch().path, "relay");
    }

    #[test]
    fn ack_on_direct_path_resets_missed_counter() {
        let mut ctrl = lan_ladder();
        ctrl.begin(Duration::from_secs(0));
        for _ in 0..DIRECT_ACKS_TO_CONFIRM {
            ctrl.on_ack(0, 600, Duration::from_millis(10));
        }
        // One missed interval, then an ack clears the counter.
        ctrl.on_tick(Duration::from_millis(510));
        ctrl.on_tick(Duration::from_millis(1010));
        ctrl.on_ack(0, 650, Duration::from_millis(1100));
        // A fresh interval after the ack must NOT immediately fall back.
        let events = ctrl.on_tick(Duration::from_millis(1200));
        assert!(events.iter().all(|e| *e != PathEvent::FallbackToRelay));
        assert_eq!(ctrl.state(), PathState::Direct(ActivePathKind::Lan));
    }

    #[test]
    fn relay_only_retries_discovery_every_thirty_seconds_or_on_network_change() {
        let mut ctrl = lan_ladder();
        // First discovery at t=0, fails, falls back at t=1s.
        ctrl.begin(Duration::from_secs(0));
        ctrl.on_tick(Duration::from_millis(1000)); // probing timeout → fallback
        assert_eq!(ctrl.state(), PathState::RelayOnly);

        // Not due yet at +29 s.
        assert!(ctrl.begin(Duration::from_secs(29)).is_empty());
        // Due at +30 s (measured from the fallback at t=1s → 31s absolute).
        let events = ctrl.begin(Duration::from_secs(31));
        assert_eq!(probes(&events), vec![0], "30s retry re-probes the ladder");

        // Force back to relay, then a network change re-discovers immediately.
        ctrl.on_network_change();
        assert_eq!(ctrl.state(), PathState::RelayOnly);
        let events = ctrl.begin(Duration::from_secs(31));
        assert_eq!(probes(&events), vec![0], "network change bypasses the 30s wait");
    }

    #[test]
    fn path_stats_link_direct_p2p_to_larger_mtu_and_lighter_fec() {
        let relay_only = PathController::new(
            NatKind::Cone,
            NatKind::Cone,
            Vec::new(),
            Vec::new(),
            Vec::new(),
            Some("relay.example:8443".to_string()),
        )
        .stats();
        assert_eq!(relay_only.active_kind, None);
        assert_eq!(relay_only.recommended_mtu, RELAY_RECOMMENDED_MTU);
        assert!(!relay_only.fec_baseline_enabled, "relay FEC is loss-triggered only");

        let mut direct = PathController::new(
            NatKind::Cone,
            NatKind::Cone,
            Vec::new(),
            Vec::new(),
            vec!["203.0.113.7:55555".to_string()],
            Some("relay.example:8443".to_string()),
        );
        direct.begin(Duration::from_secs(0));
        for _ in 0..DIRECT_ACKS_TO_CONFIRM {
            direct.on_ack(0, 1200, Duration::from_millis(10));
        }
        let stats = direct.stats();
        assert_eq!(stats.active_kind, Some(ActivePathKind::P2p));
        assert!(
            stats.recommended_mtu > relay_only.recommended_mtu,
            "P2P must allow a larger datagram budget than the relay"
        );
        assert!(!stats.fec_baseline_enabled, "P2P drops baseline FEC");
    }
}
