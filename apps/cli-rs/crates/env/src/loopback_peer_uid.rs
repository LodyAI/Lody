use std::fmt::Write as _;
use std::net::{IpAddr, SocketAddr};

pub fn ip_to_proc_net_hexes(ip: IpAddr) -> Vec<String> {
    match ip {
        IpAddr::V4(v4) => {
            let octets = v4.octets();
            let v4_le = format!(
                "{:02X}{:02X}{:02X}{:02X}",
                octets[3], octets[2], octets[1], octets[0]
            );
            let mapped_v6 = format!("0000000000000000FFFF0000{v4_le}");
            vec![v4_le, mapped_v6]
        }
        IpAddr::V6(v6) => {
            let octets = v6.octets();
            let mut out = String::with_capacity(32);
            for chunk in octets.as_chunks::<4>().0 {
                if write!(
                    out,
                    "{:02X}{:02X}{:02X}{:02X}",
                    chunk[3], chunk[2], chunk[1], chunk[0]
                )
                .is_err()
                {
                    break;
                }
            }
            if let Some(v4) = v6.to_ipv4_mapped() {
                let o4 = v4.octets();
                let v4_hex = format!("{:02X}{:02X}{:02X}{:02X}", o4[3], o4[2], o4[1], o4[0]);
                return vec![out, v4_hex];
            }
            vec![out]
        }
    }
}

fn proc_addr_matches(proc_addr: &str, allowed_hexes: &[String], expected_port: u16) -> bool {
    let Some((hex_ip, hex_port)) = proc_addr.rsplit_once(':') else {
        return false;
    };
    let Ok(parsed_port) = u16::from_str_radix(hex_port, 16) else {
        return false;
    };
    if parsed_port != expected_port {
        return false;
    }
    allowed_hexes
        .iter()
        .any(|candidate| candidate.eq_ignore_ascii_case(hex_ip))
}

/// Parses Linux `/proc/net/tcp` or `/proc/net/tcp6` content to find the UID owning an
/// established (`01`) loopback connection matching `(peer_addr:peer_port -> server_addr:server_port)`.
pub fn find_peer_uid_in_proc_net_tcp(
    content: &str,
    peer_addr: IpAddr,
    peer_port: u16,
    server_addr: IpAddr,
    server_port: u16,
) -> Option<u32> {
    let peer_hexes = ip_to_proc_net_hexes(peer_addr);
    let server_hexes = ip_to_proc_net_hexes(server_addr);
    for line in content.lines().skip(1) {
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.len() <= 7 {
            continue;
        }
        if fields[3] != "01" {
            continue;
        }
        if !proc_addr_matches(fields[1], &peer_hexes, peer_port) {
            continue;
        }
        if !proc_addr_matches(fields[2], &server_hexes, server_port) {
            continue;
        }
        if let Ok(uid) = fields[7].parse::<u32>() {
            return Some(uid);
        }
    }
    None
}

/// Returns whether Linux `/proc/net/tcp` can be opened for peer-UID verification.
/// Always returns `true` on non-Linux platforms.
#[cfg(target_os = "linux")]
pub fn can_read_proc_net_tcp() -> bool {
    std::fs::File::open("/proc/net/tcp").is_ok()
}

#[cfg(not(target_os = "linux"))]
pub fn can_read_proc_net_tcp() -> bool {
    true
}

/// Verifies on Linux that a loopback TCP peer belongs to the same UID as this process.
/// Always returns `true` on non-Linux platforms.
#[cfg(target_os = "linux")]
pub fn verify_linux_loopback_peer_uid(peer: SocketAddr, server: SocketAddr) -> bool {
    let Ok(status_raw) = std::fs::read_to_string("/proc/self/status") else {
        return false;
    };
    let Some(my_uid) = status_raw.lines().find_map(|line| {
        let rest = line.strip_prefix("Uid:")?;
        rest.split_whitespace().next()?.parse::<u32>().ok()
    }) else {
        return false;
    };
    for table in ["/proc/net/tcp", "/proc/net/tcp6"] {
        let Ok(content) = std::fs::read_to_string(table) else {
            continue;
        };
        if let Some(peer_uid) = find_peer_uid_in_proc_net_tcp(
            &content,
            peer.ip(),
            peer.port(),
            server.ip(),
            server.port(),
        ) {
            return peer_uid == my_uid;
        }
    }
    false
}

#[cfg(not(target_os = "linux"))]
pub fn verify_linux_loopback_peer_uid(_peer: SocketAddr, _server: SocketAddr) -> bool {
    true
}
