//! `se-relay` — a standalone single-node relay that lets a Se host behind a
//! NAT or firewall be reached from outside.
//!
//! A host dials in once over QUIC (`se-relay/1`) and registers with a shared
//! secret. Afterwards the relay:
//!
//! * exposes a public QUIC (`se-wire/1`) endpoint that any client can dial;
//!   each client bidi stream is tunneled to the host over a fresh host bidi
//!   stream tagged [`ChannelKind::RelayClientStream`], and unreliable
//!   datagrams are wrapped with the [`se_transport`] relay envelope;
//! * exposes a TCP listener on the *same* port for clients that cannot speak
//!   QUIC. TCP streams are tunneled over [`ChannelKind::RelayTcpStream`], and
//!   `GET /relay-status` is answered directly with relay health JSON.
//!
//! One process, one port, two transports. The relay never holds terminal data:
//! it only forwards bytes and datagrams keyed by a per-connection client id.

pub mod config;
pub mod server;

#[cfg(test)]
mod tests;
