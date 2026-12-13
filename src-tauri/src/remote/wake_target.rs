//! Discover a same-subnet WoL target. The caller must enforce local opt-in and
//! paired direct admission before including it in desktop info.

#[cfg(any(target_os = "macos", test))]
use std::net::Ipv4Addr;

use serde::Serialize;

#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WakeTarget {
    pub mac_address: String,
    #[serde(rename = "lanIPv4")]
    pub lan_ipv4: String,
    pub prefix_length: u8,
    pub udp_port: u16,
}

#[must_use]
pub fn discover_wake_target() -> Option<WakeTarget> {
    #[cfg(target_os = "macos")]
    {
        let target = macos::discover();
        // Desktop info may be polled frequently. Do not log interface details.
        log::debug!(
            "op=desktop_wake_target code={}",
            if target.is_some() {
                "OK"
            } else {
                "WAKE_NOT_AVAILABLE"
            }
        );
        target
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

#[cfg(any(target_os = "macos", test))]
fn physical_interface(name: &[u8]) -> bool {
    // macOS Ethernet/Wi-Fi devices are en0, en1, ... . Reject loopback,
    // point-to-point tunnels, AWDL, bridges, VLANs and software Ethernet.
    name.strip_prefix(b"en")
        .is_some_and(|suffix| !suffix.is_empty() && suffix.iter().all(u8::is_ascii_digit))
}

#[cfg(any(target_os = "macos", test))]
fn candidate(mac: [u8; 6], ip: Ipv4Addr, mask: Ipv4Addr) -> Option<WakeTarget> {
    if mac == [0; 6] || mac[0] & 1 != 0 || !super::lan::is_usable_lan_v4(ip) {
        return None;
    }
    let mask = u32::from(mask);
    let prefix = mask.leading_ones();
    // A /31 or /32 has no usable subnet broadcast. Reject malformed masks
    // and records naming the subnet itself rather than a host.
    if !(1..=30).contains(&prefix) || mask != u32::MAX << (32 - prefix) {
        return None;
    }
    let host = u32::from(ip) & !mask;
    if host == 0 || host == !mask {
        return None;
    }
    let [a, b, c, d, e, f] = mac;
    Some(WakeTarget {
        mac_address: format!("{a:02x}:{b:02x}:{c:02x}:{d:02x}:{e:02x}:{f:02x}"),
        lan_ipv4: ip.to_string(),
        prefix_length: prefix as u8,
        udp_port: 9,
    })
}

#[cfg(target_os = "macos")]
mod macos {
    use std::collections::BTreeMap;
    use std::ffi::CStr;
    use std::mem::offset_of;
    use std::ptr;

    use super::*;

    struct IfAddrs(*mut libc::ifaddrs);

    impl Drop for IfAddrs {
        fn drop(&mut self) {
            // SAFETY: the successful getifaddrs call owns this whole list.
            unsafe { libc::freeifaddrs(self.0) };
        }
    }

    #[derive(Default)]
    struct Interface {
        mac: Option<[u8; 6]>,
        ipv4: Vec<(Ipv4Addr, Ipv4Addr)>,
    }

    pub(super) fn discover() -> Option<WakeTarget> {
        let mut head = ptr::null_mut();
        // SAFETY: head is a writable out-pointer; entries below live until the
        // RAII guard releases the list. Copy addresses before dropping it.
        let mut interfaces = BTreeMap::<Vec<u8>, Interface>::new();
        unsafe {
            if libc::getifaddrs(&mut head) != 0 || head.is_null() {
                return None;
            }
            let addrs = IfAddrs(head);
            let mut next = addrs.0;
            while let Some(record) = next.as_ref() {
                next = record.ifa_next;
                if record.ifa_name.is_null() || record.ifa_addr.is_null() {
                    continue;
                }
                let name = CStr::from_ptr(record.ifa_name).to_bytes();
                let required = (libc::IFF_UP | libc::IFF_RUNNING | libc::IFF_BROADCAST) as u32;
                let excluded = (libc::IFF_LOOPBACK | libc::IFF_POINTOPOINT) as u32;
                if !physical_interface(name)
                    || record.ifa_flags & required != required
                    || record.ifa_flags & excluded != 0
                {
                    continue;
                }
                match (*record.ifa_addr).sa_family.into() {
                    libc::AF_LINK => {
                        if let Some(mac) = link_mac(record.ifa_addr) {
                            interfaces.entry(name.to_vec()).or_default().mac = Some(mac);
                        }
                    }
                    libc::AF_INET => {
                        if let (Some(ip), Some(mask)) =
                            (ipv4(record.ifa_addr, false), ipv4(record.ifa_netmask, true))
                        {
                            interfaces
                                .entry(name.to_vec())
                                .or_default()
                                .ipv4
                                .push((ip, mask));
                        }
                    }
                    _ => {}
                }
            }
        }
        // Prefer an RFC1918 target over an address on a directly attached WAN;
        // interfaces in the same class are ordered by BSD interface name.
        interfaces
            .into_values()
            .filter_map(|interface| Some((interface.mac?, interface.ipv4)))
            .flat_map(|(mac, ipv4)| ipv4.into_iter().map(move |(ip, mask)| (mac, ip, mask)))
            .filter_map(|(mac, ip, mask)| Some((!ip.is_private(), candidate(mac, ip, mask)?)))
            .min_by_key(|(not_private, _)| *not_private)
            .map(|(_, target)| target)
    }

    // Darwin sockaddr lengths can be shorter than the full Rust struct; read
    // fields by offset only after checking the kernel-provided length.
    unsafe fn link_mac(addr: *const libc::sockaddr) -> Option<[u8; 6]> {
        let bytes = addr.cast::<u8>();
        // SAFETY: Caller passes a valid non-null Darwin `sockaddr_dl` pointer from `getifaddrs`;
        // the leading byte (`sa_len`) is always present and bounds subsequent offset reads.
        let len = usize::from(unsafe { *bytes });
        let data = offset_of!(libc::sockaddr_dl, sdl_data);
        if len < data {
            return None;
        }
        // SAFETY: `len >= offset_of!(sockaddr_dl, sdl_data)` guarantees header fields
        // `sdl_type`, `sdl_nlen`, and `sdl_alen` lie within the kernel-provided buffer.
        let (link_type, name_len, mac_len) = unsafe {
            (
                *bytes.add(offset_of!(libc::sockaddr_dl, sdl_type)),
                usize::from(*bytes.add(offset_of!(libc::sockaddr_dl, sdl_nlen))),
                usize::from(*bytes.add(offset_of!(libc::sockaddr_dl, sdl_alen))),
            )
        };
        // Darwin IFT_ETHER and IFT_IEEE80211 from <net/if_types.h>.
        let start = data + name_len;
        if !matches!(link_type, 0x06 | 0x47) || mac_len != 6 || start + mac_len > len {
            return None;
        }
        // SAFETY: `start + mac_len <= len` and `mac_len == 6` guarantee 6 readable bytes.
        Some(unsafe { bytes.add(start).cast::<[u8; 6]>().read() })
    }

    unsafe fn ipv4(addr: *const libc::sockaddr, is_mask: bool) -> Option<Ipv4Addr> {
        if addr.is_null() {
            return None;
        }
        let bytes = addr.cast::<u8>();
        // SAFETY: Non-null Darwin `sockaddr_in` pointer from `getifaddrs`; byte 0 is `sin_len`.
        let len = usize::from(unsafe { *bytes });
        let start = offset_of!(libc::sockaddr_in, sin_addr);
        if len <= start || (!is_mask && len < start + 4) {
            return None;
        }
        // Netmasks may omit trailing zero octets on Darwin.
        let mut octets = [0u8; 4];
        let copy_len = (len - start).min(4);
        // SAFETY: `start + copy_len <= len` and `octets` is a distinct 4-byte stack buffer.
        unsafe {
            ptr::copy_nonoverlapping(bytes.add(start), octets.as_mut_ptr(), copy_len);
        }
        Some(Ipv4Addr::from(octets))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MAC: [u8; 6] = [0x02, 0x1a, 0x01, 0x96, 0x00, 0xff];
    const IP: Ipv4Addr = Ipv4Addr::new(192, 168, 32, 17);
    const MASK: Ipv4Addr = Ipv4Addr::new(255, 255, 252, 0);

    #[test]
    fn physical_names_exclude_tunnels_bridges_and_peer_networks() {
        assert!(physical_interface(b"en0"));
        assert!(physical_interface(b"en12"));
        for name in [
            "utun0",
            "lo0",
            "awdl0",
            "llw0",
            "bridge100",
            "vlan0",
            "feth0",
            "en",
            "en2.1",
        ] {
            assert!(!physical_interface(name.as_bytes()));
        }
    }

    #[test]
    fn serializes_frozen_wake_target_wire_keys() {
        let target = candidate(MAC, IP, MASK).unwrap();
        assert_eq!(
            serde_json::to_value(target).unwrap(),
            serde_json::json!({
                "macAddress": "02:1a:01:96:00:ff",
                "lanIPv4": "192.168.32.17",
                "prefixLength": 22,
                "udpPort": 9,
            })
        );
    }

    #[test]
    fn rejects_unusable_addresses_and_non_broadcast_subnets() {
        for ip in [
            Ipv4Addr::LOCALHOST,
            Ipv4Addr::new(169, 254, 1, 1),
            Ipv4Addr::new(192, 168, 32, 0),
            Ipv4Addr::new(192, 168, 35, 255),
        ] {
            assert!(candidate(MAC, ip, MASK).is_none());
        }
        for mask in [
            Ipv4Addr::UNSPECIFIED,
            Ipv4Addr::BROADCAST,
            Ipv4Addr::new(255, 255, 255, 254),
            Ipv4Addr::new(255, 254, 255, 0),
        ] {
            assert!(candidate(MAC, IP, mask).is_none());
        }
        for mac in [[0; 6], [0xff; 6], [1, 0, 0, 0, 0, 1]] {
            assert!(candidate(mac, IP, MASK).is_none());
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "requires an active physical macOS LAN; does not send any packets"]
    fn native_lan_discovery_without_sending_packets() {
        assert!(
            discover_wake_target().is_some(),
            "no active physical LAN WoL target"
        );
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn unsupported_platform_does_not_advertise_a_target() {
        assert!(discover_wake_target().is_none());
    }
}
