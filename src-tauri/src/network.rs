//! Adapters, DNS, latency tests, network tweaks, QoS rules and the telemetry block in the hosts file.
use crate::catalog::CATALOG;
use crate::os::{self, NET, key, reg_value};
use crate::tweaks::{Applied, State};
use crate::util::{Action, Cache, data_dir, env_dir, has_any, now_iso, num, parallel, text};
use crate::{admin, backup};
use serde::Serialize;
use serde_json::{Map, Value, json};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream, ToSocketAddrs, UdpSocket};
use std::time::{Duration, Instant};

const TTL: Duration = Duration::from_secs(20);
const INTERFACES: &str = r"HKLM\SYSTEM\CurrentControlSet\Services\Tcpip\Parameters\Interfaces";
const MULTIMEDIA: &str = r"HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Multimedia\SystemProfile";
const DNS_POLICY: &str = r"HKLM\SOFTWARE\Policies\Microsoft\Windows NT\DNSClient";
const TCPIP6: &str = r"HKLM\SYSTEM\CurrentControlSet\Services\Tcpip6\Parameters";

fn refused(details: &str) -> bool {
    has_any(details, &["access", "denied", "permission", "uprawnie", "odmowa"])
}

fn tenth(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

// --- Adapters ---

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Adapter {
    pub name: String,
    pub description: String,
    pub status: &'static str,
    pub mac_address: String,
    pub ipv4: String,
    pub speed_mbps: Option<u64>,
    pub dns_servers: Vec<String>,
    pub active_dns_preset: String,
    pub is_wireless: bool,
}

const UP: f64 = 1.0;
const DOWN: f64 = 2.0;
const NOT_PRESENT: f64 = 6.0;

fn adapter_rows() -> Vec<Value> {
    os::wmi(
        NET,
        "SELECT Name, InterfaceDescription, InterfaceIndex, InterfaceGuid, InterfaceOperationalStatus, InterfaceAdminStatus, \
         OperationalStatusDownDefaultPortNotAuthenticated, OperationalStatusDownMediaDisconnected, \
         OperationalStatusDownLowPowerState, NetworkAddresses, TransmitLinkSpeed, Virtual, HardwareInterface \
         FROM MSFT_NetAdapter WHERE Hidden = FALSE",
    )
    .unwrap_or_default()
}

/// "Down" means switched off or unplugged; a port waiting for authentication or asleep is "Unknown".
fn status(a: &Value) -> &'static str {
    match num(&a["InterfaceOperationalStatus"]) {
        Some(UP) => "Up",
        Some(DOWN) if num(&a["InterfaceAdminStatus"]) == Some(DOWN) => "Down",
        Some(DOWN)
            if a["OperationalStatusDownMediaDisconnected"] == true
                && a["OperationalStatusDownDefaultPortNotAuthenticated"] != true
                && a["OperationalStatusDownLowPowerState"] != true =>
        {
            "Down"
        }
        _ => "Unknown",
    }
}

fn detect_preset(servers: &[String]) -> String {
    let Some(first) = servers.first() else { return "dhcp".into() };
    if let Some(p) = CATALOG.dns_presets.iter().find(|p| !p.primary.is_empty() && p.primary == *first) {
        return p.id.clone();
    }
    // A router or provider address
    let private = first.parse::<Ipv4Addr>().is_ok_and(|ip| ip.is_private());
    if private { "dhcp" } else { "custom" }.into()
}

const VIRTUAL: [&str; 17] = [
    "vEthernet", "Hyper-V", "Virtual", "VMware", "VirtualBox", "Tailscale", "ZeroTier", "Loopback", "WSL", "TAP-", "WireGuard",
    "Radmin", "Hamachi", "NordLynx", "OpenVPN", "ProtonVPN", "Wintun",
];

static ADAPTERS: Cache<Vec<Adapter>> = Cache::new(TTL);

/// The most likely "real" connection first.
pub fn adapters() -> Vec<Adapter> {
    ADAPTERS.get(|| {
        let queries = [
            "SELECT InterfaceIndex, IPAddress FROM MSFT_NetIPAddress WHERE AddressFamily = 2",
            "SELECT InterfaceIndex, ServerAddresses FROM MSFT_DNSClientServerAddress WHERE AddressFamily = 2",
        ];
        let (rows, more) = std::thread::scope(|s| {
            let rows = s.spawn(adapter_rows);
            let more = parallel(&queries, |q| os::wmi(NET, q).unwrap_or_default());
            (rows.join().unwrap_or_default(), more)
        });
        let mut found: Vec<(u32, Adapter)> = rows
            .iter()
            .filter(|a| num(&a["InterfaceOperationalStatus"]) != Some(NOT_PRESENT))
            .map(|a| {
                let mine = |list: &'_ [Value]| list.iter().filter(|r| r["InterfaceIndex"] == a["InterfaceIndex"]).cloned().collect::<Vec<_>>();
                let (name, description) = (text(&a["Name"]), text(&a["InterfaceDescription"]));
                let both = format!("{name} {description}");
                let ipv4 = mine(&more[0]).iter().map(|r| text(&r["IPAddress"])).find(|ip| !ip.starts_with("169.254.")).unwrap_or_default();
                let servers = mine(&more[1]).first().map(|r| r["ServerAddresses"].clone()).unwrap_or_default();
                let dns_servers: Vec<String> = servers.as_array().into_iter().flatten().map(text).filter(|s| !s.is_empty()).collect();
                let mac = text(&a["NetworkAddresses"][0]);
                // Drivers without a link report 0 or the largest 64-bit number
                let speed = num(&a["TransmitLinkSpeed"]).map(|b| (b / 1e6).round() as u64).filter(|m| *m > 0 && *m < 1_000_000);
                let adapter = Adapter {
                    status: status(a),
                    mac_address: mac.as_bytes().chunks(2).map(String::from_utf8_lossy).collect::<Vec<_>>().join("-"),
                    speed_mbps: speed,
                    active_dns_preset: detect_preset(&dns_servers),
                    is_wireless: has_any(&both, &["wi-fi", "wifi", "wireless", "802.11", "wlan"]),
                    name, description, ipv4, dns_servers,
                };
                let real = a["Virtual"] != true && !has_any(&both, &VIRTUAL);
                let score = u32::from(adapter.status == "Up") * 8 + u32::from(real) * 4
                    + u32::from(!adapter.ipv4.is_empty()) * 2 + u32::from(!adapter.dns_servers.is_empty());
                (score, adapter)
            })
            .collect();
        found.sort_by_key(|(score, _)| std::cmp::Reverse(*score));
        found.into_iter().map(|(_, a)| a).collect()
    })
}

pub struct Connection {
    pub name: String,
    pub ip: Ipv4Addr,
    pub mac: String,
}

/// Connections with an IPv4 address, real adapters first. Quick, unlike `adapters`.
pub fn connections() -> Vec<Connection> {
    use windows::Win32::NetworkManagement::IpHelper::{
        GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER, GAA_FLAG_SKIP_MULTICAST, GetAdaptersAddresses, IP_ADAPTER_ADDRESSES_LH,
    };
    use windows::Win32::NetworkManagement::Ndis::IfOperStatusUp;
    use windows::Win32::Networking::WinSock::{AF_INET, SOCKADDR_IN};
    const LOOPBACK: u32 = 24;
    let mut buffer = vec![0u64; 8192]; // u64 keeps the structures aligned
    let mut out = Vec::new();
    unsafe {
        let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
        loop {
            let mut size = size_of_val(&buffer[..]) as u32;
            match GetAdaptersAddresses(AF_INET.0 as u32, flags, None, Some(buffer.as_mut_ptr().cast()), &mut size) {
                0 => break,
                111 => buffer.resize(size as usize / 8 + 1024, 0), // ERROR_BUFFER_OVERFLOW
                _ => return out,
            }
        }
        let mut next = buffer.as_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>();
        while let Some(a) = next.as_ref() {
            next = a.Next;
            let Some(address) = a.FirstUnicastAddress.as_ref().filter(|_| a.IfType != LOOPBACK && a.OperStatus == IfOperStatusUp) else { continue };
            let socket = &*address.Address.lpSockaddr.cast::<SOCKADDR_IN>();
            let mac = &a.PhysicalAddress[..a.PhysicalAddressLength.min(8) as usize];
            out.push(Connection {
                name: a.FriendlyName.to_string().unwrap_or_default(),
                ip: Ipv4Addr::from(u32::from_be(socket.sin_addr.S_un.S_addr)),
                mac: mac.iter().map(|b| format!("{b:02x}")).collect::<Vec<_>>().join(":"),
            });
        }
    }
    out.sort_by_key(|c| has_any(&c.name, &["vEthernet", "Loopback", "Virtual", "VMware", "Tailscale", "ZeroTier"]));
    out
}

// --- Ping ---

enum Echo {
    /// Round trip in ms.
    Reply(f64),
    TooBig,
    Nothing,
}

fn echo(ip: Ipv4Addr, payload: usize, dont_fragment: bool, timeout_ms: u32) -> Echo {
    use windows::Win32::NetworkManagement::IpHelper::{
        ICMP_ECHO_REPLY, IP_OPTION_INFORMATION, IP_PACKET_TOO_BIG, IP_SUCCESS, IcmpCloseHandle, IcmpCreateFile, IcmpSendEcho,
    };
    const DONT_FRAGMENT: u8 = 2;
    unsafe {
        let Ok(handle) = IcmpCreateFile() else { return Echo::Nothing };
        let data = vec![b'a'; payload];
        // Aligned for the reply structure, with room for the echoed data and an ICMP error
        let mut reply = vec![0u64; (size_of::<ICMP_ECHO_REPLY>() + payload + 8) / 8 + 8];
        let options = IP_OPTION_INFORMATION { Ttl: 128, Flags: if dont_fragment { DONT_FRAGMENT } else { 0 }, ..Default::default() };
        let started = Instant::now();
        let size = size_of_val(&reply[..]) as u32;
        let n = IcmpSendEcho(
            handle, u32::from_ne_bytes(ip.octets()), data.as_ptr().cast(), payload as u16, Some(&options), reply.as_mut_ptr().cast(), size, timeout_ms,
        );
        let took = started.elapsed().as_secs_f64() * 1000.0;
        let error = windows::Win32::Foundation::GetLastError().0;
        let _ = IcmpCloseHandle(handle);
        let status = if n > 0 { (*reply.as_ptr().cast::<ICMP_ECHO_REPLY>()).Status } else { error };
        match status {
            IP_SUCCESS if n > 0 => Echo::Reply(tenth(took)),
            IP_PACKET_TOO_BIG => Echo::TooBig,
            _ => Echo::Nothing,
        }
    }
}

fn resolve(host: &str) -> Option<Ipv4Addr> {
    (host, 0).to_socket_addrs().ok()?.find_map(|a| match a.ip() {
        IpAddr::V4(ip) => Some(ip),
        IpAddr::V6(_) => None,
    })
}

const PROBES: usize = 4;

fn ping_samples(ip: Ipv4Addr) -> Vec<f64> {
    let one = |i: usize| {
        if i > 0 {
            std::thread::sleep(Duration::from_millis(150));
        }
        if let Echo::Reply(ms) = echo(ip, 32, false, 1100) { Some(ms) } else { None }
    };
    (0..PROBES).filter_map(one).collect()
}

fn tcp_ms(ip: Ipv4Addr, port: u16, timeout_ms: u64) -> Option<f64> {
    let started = Instant::now();
    TcpStream::connect_timeout(&SocketAddr::from((ip, port)), Duration::from_millis(timeout_ms)).ok()?;
    Some(tenth(started.elapsed().as_secs_f64() * 1000.0))
}

/// One ping for the live view.
pub fn quick_ping(ip: Ipv4Addr) -> Option<f64> {
    if let Echo::Reply(ms) = echo(ip, 32, false, 1000) { Some(ms) } else { tcp_ms(ip, 443, 1000) }
}

struct Numbers {
    avg: Option<f64>,
    min: Option<f64>,
    max: Option<f64>,
    jitter: Option<f64>,
    loss: u32,
}

fn summarize(samples: &[f64]) -> Numbers {
    let n = samples.len();
    let loss = ((PROBES - n.min(PROBES)) as f64 / PROBES as f64 * 100.0).round() as u32;
    if n == 0 {
        return Numbers { avg: None, min: None, max: None, jitter: None, loss: 100 };
    }
    let diffs: f64 = samples.windows(2).map(|w| (w[1] - w[0]).abs()).sum();
    Numbers {
        avg: Some(tenth(samples.iter().sum::<f64>() / n as f64)),
        min: samples.iter().copied().reduce(f64::min),
        max: samples.iter().copied().reduce(f64::max),
        jitter: Some(if n > 1 { tenth(diffs / (n - 1) as f64) } else { 0.0 }),
        loss,
    }
}

pub fn test_latency() -> Value {
    // (id, name, host, region, answers to ping)
    const TARGETS: [(&str, &str, &str, &str, bool); 6] = [
        ("cloudflare", "Cloudflare DNS", "1.1.1.1", "Anycast EU", true),
        ("google", "Google DNS", "8.8.8.8", "Global EU", true),
        ("quad9", "Quad9 DNS", "9.9.9.9", "EU", true),
        ("steam-eu", "Steam / Valve EU", "steampowered.com", "EU Central", false),
        ("riot-eu", "Riot Games EU", "leagueoflegends.com", "Frankfurt / EUW", false),
        ("eu-frankfurt", "EU Central Frankfurt", "dynamodb.eu-central-1.amazonaws.com", "Frankfurt DE", false),
    ];
    let results = parallel(&TARGETS, |(.., host, _, icmp)| {
        let Some(ip) = resolve(host) else { return summarize(&[]) };
        let mut samples = if *icmp { ping_samples(ip) } else { vec![] };
        if samples.is_empty() {
            samples = (0..PROBES).filter_map(|_| tcp_ms(ip, 443, 1400)).collect();
        }
        summarize(&samples)
    });
    let average = |pick: fn(&Numbers) -> Option<f64>| {
        let v: Vec<f64> = results.iter().filter_map(pick).collect();
        (!v.is_empty()).then(|| tenth(v.iter().sum::<f64>() / v.len() as f64))
    };
    let (ping, jitter) = (average(|n| n.avg), average(|n| n.jitter));
    let rating = match ping {
        Some(p) if p < 25.0 && jitter.unwrap_or(0.0) < 6.0 => "excellent",
        Some(p) if p < 50.0 => "good",
        Some(p) if p < 90.0 => "fair",
        _ => "poor",
    };
    let target = |((id, name, host, region, _), n): (&(&str, &str, &str, &str, bool), &Numbers)| {
        let status = match n.avg {
            None => "timeout",
            Some(a) if a < 35.0 && n.loss == 0 => "good",
            Some(a) if a < 75.0 && n.loss <= 25 => "fair",
            _ => "poor",
        };
        json!({ "id": id, "name": name, "host": host, "region": region, "pingMs": n.avg, "minMs": n.min, "maxMs": n.max,
            "jitterMs": n.jitter, "packetLossPercent": n.loss, "status": status })
    };
    json!({ "targets": TARGETS.iter().zip(&results).map(target).collect::<Vec<_>>(), "averagePingMs": ping,
        "averageJitterMs": jitter, "rating": rating, "testedAt": now_iso() })
}

fn clean_host(raw: &str) -> Option<&str> {
    let host = raw.trim();
    let valid = (1..=253).contains(&host.len()) && host.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-');
    (valid && !host.starts_with('-') && !host.ends_with('-') && !host.contains("..")).then_some(host)
}

pub fn ping_host(host: &str) -> Value {
    let samples = clean_host(host).and_then(resolve).map(ping_samples).unwrap_or_default();
    let n = summarize(&samples);
    json!({ "host": host.trim(), "reachable": n.avg.is_some(), "avgMs": n.avg, "minMs": n.min, "maxMs": n.max,
        "jitterMs": n.jitter, "packetLoss": n.loss })
}

/// Largest payload in `lo..=hi` that fits, given that `lo` does.
fn largest(mut lo: usize, mut hi: usize, fits: impl Fn(usize) -> bool) -> usize {
    if fits(hi) {
        return hi;
    }
    while hi - lo > 1 {
        let mid = (lo + hi) / 2;
        if fits(mid) { lo = mid } else { hi = mid }
    }
    lo
}

pub fn test_mtu(host: Option<String>) -> Value {
    const HEADERS: usize = 28;
    let host = host.filter(|h| !h.is_empty()).unwrap_or_else(|| "1.1.1.1".into());
    let error = |message: String| json!({ "host": host, "optimalMtu": null, "maxPayloadBytes": null, "status": "error", "message": message });
    let Some(name) = clean_host(&host) else {
        return error("Nieprawidłowy adres hosta do testu MTU (dozwolone wyłącznie domeny i adresy IP).".into());
    };
    let ip = resolve(name);
    // One lost packet must not look like a smaller limit
    let fits = |payload: usize| (0..2).any(|_| ip.is_some_and(|ip| matches!(echo(ip, payload, true, 1200), Echo::Reply(_))));
    if !fits(1200) {
        return error(format!("Host {name} nie odpowiada na pakiety ICMP — nie można zmierzyć optymalnego MTU."));
    }
    let payload = largest(1200, 1472, fits);
    let mtu = payload + HEADERS;
    let good = mtu >= 1492;
    let message = if good {
        let standard = if mtu == 1500 { "Ethernet 1500" } else { "PPPoE 1492" };
        format!("Optymalne MTU: {mtu} (maks. payload bez fragmentacji: {payload} B + 28 B nagłówka). Twoje łącze obsługuje pełny standard {standard}.")
    } else {
        format!("Wykryto obniżone MTU: {mtu} (maks. payload: {payload} B + 28 B nagłówka) — prawdopodobnie przez tunel VPN lub ograniczenia routera/ISP.")
    };
    json!({ "host": name, "optimalMtu": mtu, "maxPayloadBytes": payload, "status": if good { "optimal" } else { "suboptimal" }, "message": message })
}

// --- DNS ---

/// A standard query for an A record.
fn dns_query(domain: &str, id: u16) -> Vec<u8> {
    let mut out = id.to_be_bytes().to_vec();
    out.extend([1, 0, 0, 1, 0, 0, 0, 0, 0, 0]); // recursion desired, one question
    for label in domain.split('.') {
        out.push(label.len() as u8);
        out.extend(label.as_bytes());
    }
    out.extend([0, 0, 1, 0, 1]);
    out
}

fn dns_ms(server: Ipv4Addr, domain: &str, id: u16) -> Option<f64> {
    let limit = Duration::from_millis(1100);
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect((server, 53)).ok()?;
    let started = Instant::now();
    socket.send(&dns_query(domain, id)).ok()?;
    let mut buf = [0u8; 1500];
    loop {
        let left = limit.checked_sub(started.elapsed()).filter(|d| !d.is_zero())?;
        socket.set_read_timeout(Some(left)).ok()?;
        let n = socket.recv(&mut buf).ok()?;
        if n >= 2 && buf[..2] == id.to_be_bytes() {
            return Some(tenth(started.elapsed().as_secs_f64() * 1000.0));
        }
    }
}

pub fn benchmark_dns() -> Value {
    let presets: Vec<_> = CATALOG.dns_presets.iter().filter(|p| p.id != "dhcp" && !p.primary.is_empty()).collect();
    let median = parallel(&presets, |p| {
        let ip: Ipv4Addr = p.primary.parse().ok()?;
        let domains = ["cloudflare.com", "google.com", "steampowered.com"];
        let mut samples: Vec<f64> = domains.iter().enumerate().filter_map(|(i, d)| dns_ms(ip, d, 0x4650 + i as u16)).collect();
        if samples.is_empty() {
            samples.extend(tcp_ms(ip, 443, 1200));
        }
        samples.sort_by(f64::total_cmp);
        samples.get(samples.len() / 2).copied()
    });
    let mut all: Vec<_> = presets.into_iter().zip(median).collect();
    all.sort_by(|a, b| a.1.unwrap_or(f64::MAX).total_cmp(&b.1.unwrap_or(f64::MAX)));
    let row = |(i, (p, ms)): (usize, &(&crate::catalog::Dns, Option<f64>))| {
        json!({ "presetId": p.id, "name": p.name, "server": p.primary, "pingMs": ms, "fastest": i == 0 && ms.is_some() })
    };
    all.iter().enumerate().map(row).collect()
}

/// An empty list hands DNS back to the router.
pub fn write_dns(adapter: &str, servers: &[&str]) -> Result<(), String> {
    let name = format!("name={adapter}");
    let Some(first) = servers.first() else {
        return os::run("netsh.exe", &["interface", "ip", "set", "dns", &name, "source=dhcp"], 6).map(|_| ());
    };
    let first = format!("address={first}");
    os::run("netsh.exe", &["interface", "ip", "set", "dns", &name, "source=static", &first, "validate=no"], 6)?;
    for (i, server) in servers.iter().enumerate().skip(1) {
        let (address, index) = (format!("address={server}"), format!("index={}", i + 1));
        let _ = os::run("netsh.exe", &["interface", "ip", "add", "dns", &name, &address, &index, "validate=no"], 6);
    }
    Ok(())
}

/// Windows reports DNS assigned by the router the same way as DNS typed in; only the registry tells them apart.
fn has_static_dns(adapter: &str) -> Option<bool> {
    let row = adapter_rows().into_iter().find(|a| a["Name"] == adapter)?;
    let settings = key(&format!(r"{INTERFACES}\{}", text(&row["InterfaceGuid"])))?;
    Some(!settings.str("NameServer").trim().is_empty())
}

pub fn set_dns_preset(adapter: &str, preset: &str) -> Action {
    if !admin::is_admin() {
        return Action::admin("Zmiana serwerów DNS wymaga uruchomienia FPSMAX jako Administrator.");
    }
    let all = adapters();
    let up = |a: &&Adapter| a.status == "Up" && !a.ipv4.is_empty();
    let Some(target) = all.iter().find(|a| a.name == adapter).or_else(|| all.iter().find(up)) else {
        return Action::fail(format!("Nie znaleziono aktywnej karty sieciowej „{adapter}”."));
    };
    let Some(preset) = CATALOG.dns_presets.iter().find(|p| p.id == preset) else {
        return Action::fail(format!("Nieznany profil DNS: {preset}."));
    };
    let name = &target.name;
    let old = if target.dns_servers.is_empty() { "DHCP".into() } else { target.dns_servers.join(", ") };
    let previous = json!({ "adapterName": name, "dnsServers": target.dns_servers, "isDhcp": has_static_dns(name) == Some(false),
        "activeDnsPreset": target.active_dns_preset });
    if let Err(e) = backup::record("dns", name, &format!("DNS ({name})"), &format!("Poprzedni DNS: {old}"), previous) {
        return Action::fail(e);
    }
    let dhcp = preset.id == "dhcp";
    let servers: Vec<&str> = if dhcp { vec![] } else { vec![&preset.primary, &preset.secondary] };
    if let Err(e) = write_dns(name, &servers) {
        return Action { requires_admin: refused(&e), ..Action::fail(format!("Nie udało się zastosować DNS dla karty „{name}”: {e}")) };
    }
    let _ = os::run("ipconfig.exe", &["/flushdns"], 5);
    ADAPTERS.clear();
    let message = if dhcp {
        format!("Przywrócono automatyczny DNS (DHCP) dla karty „{name}”.")
    } else {
        format!("Ustawiono DNS {} ({}, {}) dla karty „{name}”.", preset.name, preset.primary, preset.secondary)
    };
    backup::log("network", "Zmiana serwerów DNS", "success", &message);
    Action::ok(message)
}

pub fn flush_dns() -> Action {
    if let Err(e) = os::run("ipconfig.exe", &["/flushdns"], 8) {
        return Action::fail(format!("Nie udało się wyczyścić pamięci podręcznej DNS: {e}"));
    }
    backup::log("network", "Wyczyszczono pamięć DNS", "success", "ipconfig /flushdns");
    Action::ok("Pamięć podręczna DNS została pomyślnie wyczyszczona.")
}

// --- Tweaks ---

fn is_nic_power_saving(p: &Value) -> bool {
    has_any(&text(&p["RegistryKeyword"]), &["EEE", "GreenEthernet", "PowerSaving", "GigabitLite"])
        || has_any(&text(&p["DisplayName"]), &["Energy-Efficient", "Energy Efficient", "Green Ethernet", "Oszczędzanie energii"])
}

fn is_interrupt_moderation(p: &Value) -> bool {
    text(&p["RegistryKeyword"]).eq_ignore_ascii_case("*InterruptModeration")
        || has_any(&text(&p["DisplayName"]), &["Interrupt Moderation", "Moderacja przerwań"])
}

/// Advanced settings of the physical cards that are connected now.
fn nic_properties() -> Vec<Value> {
    let physical = |a: &Value| a["HardwareInterface"] == true && num(&a["InterfaceOperationalStatus"]) == Some(UP);
    let up: Vec<Value> = adapter_rows().into_iter().filter(physical).map(|a| a["Name"].clone()).collect();
    let query = "SELECT Name, DisplayName, DisplayValue, RegistryKeyword, RegistryValue FROM MSFT_NetAdapterAdvancedPropertySettingData";
    os::wmi(NET, query).unwrap_or_default().into_iter().filter(|p| up.contains(&p["Name"])).collect()
}

/// Interfaces with an address: (key, both values are set).
fn nagle_interfaces() -> Vec<(String, bool)> {
    let used = |v: &Map<String, Value>| {
        let address = |name: &str| match os::field(v, name) {
            Value::Array(a) => a.iter().map(text).collect::<String>(),
            other => text(other),
        };
        ["DhcpIPAddress", "IPAddress"].iter().any(|n| !["", "0.0.0.0"].contains(&address(n).as_str()))
    };
    let is_one = |v: &Map<String, Value>, name: &str| num(os::field(v, name)) == Some(1.0);
    let children = os::key_with_children(INTERFACES).unwrap_or_default().children;
    let one = |(name, v): (String, Map<String, Value>)| {
        used(&v).then(|| (format!(r"{INTERFACES}\{name}"), is_one(&v, "TCPNoDelay") && is_one(&v, "TcpAckFrequency")))
    };
    children.into_iter().filter_map(one).collect()
}

fn teredo_off() -> bool {
    let out = os::run_any("netsh.exe", &["interface", "teredo", "show", "state"], 8).unwrap_or_default().stdout.to_lowercase();
    out.lines().filter_map(|l| l.split_once(':')).any(|(name, value)| {
        ["type", "typ"].contains(&name.trim()) && has_any(value, &["disabled", "wyłączon"])
    })
}

static TWEAKS: Cache<Vec<State>> = Cache::new(TTL);

pub fn invalidate() {
    ADAPTERS.clear();
    TWEAKS.clear();
    RULES.clear();
}

pub fn tweaks() -> Vec<State> {
    TWEAKS.get(|| {
        let first = |query: &str, name: &str| os::wmi(NET, query).ok().and_then(|r| num(&r.first()?[name]));
        let (tuning, rss, props, teredo) = std::thread::scope(|s| {
            let tuning = s.spawn(|| first("SELECT AutoTuningLevelLocal FROM MSFT_NetTCPSetting WHERE SettingName = 'Internet'", "AutoTuningLevelLocal"));
            let rss = s.spawn(|| first("SELECT ReceiveSideScaling FROM MSFT_NetOffloadGlobalSetting", "ReceiveSideScaling"));
            let props = s.spawn(nic_properties);
            let teredo = teredo_off();
            (tuning.join().ok().flatten(), rss.join().ok().flatten(), props.join().unwrap_or_default(), teredo)
        });
        let nic = |wanted: fn(&Value) -> bool| {
            let mine: Vec<_> = props.iter().filter(|p| wanted(p)).collect();
            let off = |p: &&Value| {
                p["RegistryValue"].as_array().is_some_and(|v| v.iter().any(|v| v == "0")) || has_any(&text(&p["DisplayValue"]), &["Disabled", "Wyłącz"])
            };
            (!mine.is_empty() && mine.iter().all(off), !mine.is_empty())
        };
        let nagle = nagle_interfaces();
        let is = |key: &str, name: &str, want: u32| num(&reg_value(key, name)) == Some(want as f64);
        let state = |id: &str| match id {
            "disable-nagle" => (!nagle.is_empty() && nagle.iter().all(|(_, off)| *off), true),
            "disable-network-throttling" => (is(MULTIMEDIA, "NetworkThrottlingIndex", u32::MAX), true),
            "tcp-autotuning-normal" => (tuning == Some(3.0), true),
            "enable-rss" => (rss == Some(1.0), true),
            "disable-nic-power-saving" => nic(is_nic_power_saving),
            "disable-interrupt-moderation" => nic(is_interrupt_moderation),
            "disable-smart-name-resolution" => (is(DNS_POLICY, "DisableSmartNameResolution", 1) || is(DNS_POLICY, "EnableMulticast", 0), true),
            "prefer-ipv4" => (num(&reg_value(TCPIP6, "DisabledComponents")).unwrap_or(0.0) as u32 & 0x20 != 0, true),
            "disable-teredo" => (teredo, true),
            _ => (false, true),
        };
        let row = |tweak: &crate::catalog::Tweak| {
            let (enabled, supported) = state(&tweak.id);
            State { tweak: tweak.clone(), enabled, supported, last_changed: None }
        };
        CATALOG.network_tweaks.iter().map(row).collect()
    })
}

fn set_nic(wanted: fn(&Value) -> bool, on: bool, missing: &str) -> Result<(), String> {
    let props: Vec<_> = nic_properties().into_iter().filter(wanted).collect();
    if props.is_empty() {
        return Err(missing.into());
    }
    let one = |p: &Value| {
        let (name, keyword) = (os::quote(&text(&p["Name"])), os::quote(&text(&p["RegistryKeyword"])));
        let value = if on { 0 } else { 1 };
        format!("Set-NetAdapterAdvancedProperty -Name {name} -RegistryKeyword {keyword} -RegistryValue '{value}' -NoRestart")
    };
    let script = format!("$ErrorActionPreference = 'Stop'; {}", props.iter().map(one).collect::<Vec<_>>().join("; "));
    os::powershell(&script, 15).map(|_| ())
}

fn change(id: &str, on: bool) -> Result<(), String> {
    let set = |key: &str, name: &str, value: u32| os::reg_set(key, name, "REG_DWORD", &value.to_string());
    let clear = |key: &str, names: &[&str]| names.iter().for_each(|n| {
        let _ = os::reg_delete_value(key, n); // may be missing already
    });
    let netsh = |args: &[&str]| os::run("netsh.exe", args, 8).map(|_| ());
    match id {
        "disable-nagle" if on => nagle_interfaces().iter().try_for_each(|(key, _)| {
            set(key, "TCPNoDelay", 1)?;
            set(key, "TcpAckFrequency", 1)
        }),
        "disable-nagle" => {
            for (name, _) in os::key_with_children(INTERFACES).unwrap_or_default().children {
                clear(&format!(r"{INTERFACES}\{name}"), &["TCPNoDelay", "TcpAckFrequency"]);
            }
            Ok(())
        }
        "disable-network-throttling" => set(MULTIMEDIA, "NetworkThrottlingIndex", if on { u32::MAX } else { 10 }),
        "tcp-autotuning-normal" => netsh(&["int", "tcp", "set", "global", if on { "autotuninglevel=normal" } else { "autotuninglevel=restricted" }]),
        "enable-rss" => netsh(&["int", "tcp", "set", "global", if on { "rss=enabled" } else { "rss=disabled" }]),
        "disable-nic-power-saving" => set_nic(is_nic_power_saving, on, "Karta sieciowa nie udostępnia ustawień EEE / oszczędzania energii."),
        "disable-interrupt-moderation" => set_nic(is_interrupt_moderation, on, "Karta sieciowa nie obsługuje konfiguracji Interrupt Moderation."),
        "disable-smart-name-resolution" if on => {
            set(DNS_POLICY, "DisableSmartNameResolution", 1)?;
            set(DNS_POLICY, "EnableMulticast", 0)
        }
        "disable-smart-name-resolution" => {
            clear(DNS_POLICY, &["DisableSmartNameResolution", "EnableMulticast"]);
            Ok(())
        }
        "prefer-ipv4" if on => set(TCPIP6, "DisabledComponents", 32),
        "prefer-ipv4" => {
            clear(TCPIP6, &["DisabledComponents"]);
            Ok(())
        }
        "disable-teredo" => netsh(&["interface", "teredo", "set", "state", if on { "disabled" } else { "type=default" }]),
        _ => Err(format!("Nieobsługiwany identyfikator optymalizacji: {id}.")),
    }
}

pub fn set_tweak(id: &str, on: bool) -> Applied {
    let answer = |enabled, success, message| Applied { id: id.into(), enabled, success, message, ..Default::default() };
    let Some(tweak) = CATALOG.network_tweaks.iter().find(|t| t.id == id) else {
        return answer(on, false, format!("Nieznana optymalizacja sieci: {id}."));
    };
    let name = &tweak.name;
    if tweak.requires_admin && !admin::is_admin() {
        return Applied { requires_admin: true, ..answer(!on, false, format!("Zmiana „{name}” wymaga uprawnień administratora.")) };
    }
    let was = tweaks().iter().any(|t| t.tweak.id == id && t.enabled);
    let description = format!("Poprzedni stan: {}", if was { "Włączony" } else { "Wyłączony" });
    let done = backup::record("network", id, name, &description, json!({ "id": id, "enabled": was }))
        .and_then(|backup_id| change(id, on).map(|_| backup_id));
    match done {
        Err(e) => {
            TWEAKS.clear();
            answer(was, false, format!("Nie udało się zastosować „{name}”: {e}"))
        }
        Ok(backup_id) => {
            // Updated in place, so that a profile switching several does not read everything each time
            TWEAKS.update(|all| all.iter_mut().filter(|t| t.tweak.id == id).for_each(|t| t.enabled = on));
            let message = format!("{name}: {}.", if on { "włączono" } else { "wyłączono" });
            backup::log("network", "Optymalizacja sieci", "success", &message);
            Applied { backup_id: Some(backup_id), ..answer(on, true, message) }
        }
    }
}

// --- QoS rules ---

static RULES: Cache<Vec<Value>> = Cache::new(TTL);

pub fn qos_rules() -> Vec<Value> {
    let read = || -> Result<Vec<Value>, String> {
        let rows = os::wmi(NET, "SELECT * FROM MSFT_NetQosPolicySettingData")?;
        let rule = |r: &Value| {
            r["Name"].as_str().map(|name| {
                json!({ "name": name, "appPath": text(&r["AppPathNameMatchCondition"]), "dscpValue": num(&r["DSCPAction"]).unwrap_or(0.0) })
            })
        };
        Ok(rows.iter().filter_map(rule).collect())
    };
    RULES.try_get(read).unwrap_or_default()
}

pub fn add_qos_rule(app: &str, exe: &str) -> Action {
    if !admin::is_admin() {
        return Action::admin("Dodawanie reguł QoS DSCP 46 wymaga uprawnień administratora.");
    }
    let app: String = app.trim().chars().filter(|c| !"'\"`<>|&;$".contains(*c)).collect();
    let mut exe: String = exe.trim().trim_matches(['"', '\'']).chars().filter(|c| !"<>|&;$".contains(*c)).collect();
    if app.is_empty() || exe.is_empty() {
        return Action::fail("Podaj nazwę gry oraz plik wykonywalny (np. cs2.exe).");
    }
    if !exe.to_lowercase().ends_with(".exe") {
        exe.push_str(".exe");
    }
    let policy = os::quote(&if app.starts_with("FPSMAX") { app.clone() } else { format!("FPSMAX - {app}") });
    let script = format!(
        "Remove-NetQosPolicy -Name {policy} -Confirm:$false -ErrorAction SilentlyContinue; \
         New-NetQosPolicy -Name {policy} -AppPathNameMatchCondition {} -IPProtocolMatchCondition Both -DSCPAction 46 -NetworkProfile All -ErrorAction Stop | Out-Null",
        os::quote(&exe)
    );
    if let Err(e) = os::powershell(&script, 12) {
        return Action::fail(format!("Nie udało się utworzyć reguły QoS dla {app}: {e}"));
    }
    RULES.clear();
    let message = format!("Dodano priorytet pakietów QoS DSCP 46 dla „{app}” ({exe}).");
    backup::log("network", "Dodano regułę QoS DSCP 46", "success", &message);
    Action::ok(message)
}

pub fn remove_qos_rule(name: &str) -> Action {
    if !admin::is_admin() {
        return Action::admin("Usuwanie reguł QoS wymaga uprawnień administratora.");
    }
    let name = name.trim();
    if name.is_empty() {
        return Action::fail("Nie podano nazwy reguły QoS.");
    }
    if let Err(e) = os::powershell(&format!("Remove-NetQosPolicy -Name {} -Confirm:$false -ErrorAction Stop", os::quote(name)), 10) {
        return Action::fail(format!("Nie udało się usunąć reguły QoS „{name}”: {e}"));
    }
    RULES.clear();
    let message = format!("Usunięto regułę QoS „{name}”.");
    backup::log("network", "Usunięto regułę QoS", "info", &message);
    Action::ok(message)
}

// --- Repairs ---

pub fn reset_stack() -> Action {
    if !admin::is_admin() {
        return Action::admin("Reset stosu sieciowego (Winsock + TCP/IP) wymaga uprawnień administratora.");
    }
    let winsock = os::run("netsh.exe", &["winsock", "reset"], 15);
    let tcpip = os::run("netsh.exe", &["int", "ip", "reset"], 15);
    let _ = os::run("ipconfig.exe", &["/flushdns"], 8);
    invalidate();
    let ok = winsock.is_ok() || tcpip.is_ok();
    let message = if ok {
        "Zresetowano stos sieciowy Winsock i TCP/IP. Uruchom ponownie komputer, aby w pełni zastosować zmiany.".to_string()
    } else {
        format!("Nie udało się zresetować stosu sieciowego: {}", winsock.err().unwrap_or_default())
    };
    backup::log("network", "Reset stosu Winsock / TCP/IP", if ok { "success" } else { "error" }, &message);
    Action { requires_reboot: ok, ..Action::new(ok, message) }
}

pub fn renew_ip() -> Action {
    let _ = os::run("ipconfig.exe", &["/release"], 12);
    let renewed = os::run("ipconfig.exe", &["/renew"], 25);
    ADAPTERS.clear();
    let (ok, message) = match renewed {
        Ok(_) => (true, "Adres IP oraz dzierżawa DHCP zostały pomyślnie odnowione.".to_string()),
        Err(e) => (false, format!("Odnowienie adresu IP nie powiodło się: {e}")),
    };
    backup::log("network", "Odnowienie adresu IP", if ok { "success" } else { "warning" }, &message);
    Action::new(ok, message)
}

// --- Telemetry block in the hosts file ---

const BLOCK_START: &str = "# >>> FPSMAX TELEMETRY BLOCK START";
const BLOCK_END: &str = "# <<< FPSMAX TELEMETRY BLOCK END";
/// Only telemetry: Windows Update, Xbox and the Store keep working.
const BLOCKED: &str = "vortex.data.microsoft.com vortex-win.data.microsoft.com vortex-sandbox.data.microsoft.com \
telecommand.telemetry.microsoft.com telecommand.telemetry.microsoft.com.nsatc.net oca.telemetry.microsoft.com \
oca.telemetry.microsoft.com.nsatc.net sqm.telemetry.microsoft.com sqm.telemetry.microsoft.com.nsatc.net \
watson.telemetry.microsoft.com watson.telemetry.microsoft.com.nsatc.net watson.ppe.telemetry.microsoft.com \
watson.microsoft.com watson.live.com survey.watson.microsoft.com redir.metaservices.microsoft.com choice.microsoft.com \
choice.microsoft.com.nsatc.net df.telemetry.microsoft.com reports.wes.df.telemetry.microsoft.com \
wes.df.telemetry.microsoft.com services.wes.df.telemetry.microsoft.com sqm.df.telemetry.microsoft.com \
telemetry.microsoft.com telemetry.appex.bing.net telemetry.urs.microsoft.com settings-sandbox.data.microsoft.com \
diagnostics.support.microsoft.com feedback.windows.com feedback.microsoft-hohm.com feedback.search.microsoft.com \
statsfe1.ws.microsoft.com statsfe2.ws.microsoft.com compatexchange.cloudapp.net rad.msn.com ads.msn.com ads1.msn.com \
a.ads1.msn.com a.ads2.msn.com";

fn hosts_path() -> std::path::PathBuf {
    env_dir("SYSTEMROOT").join(r"System32\drivers\etc\hosts")
}

/// The file may be in an old code page; bytes outside our block must survive unchanged.
fn read_hosts() -> std::io::Result<Vec<u8>> {
    match std::fs::read(hosts_path()) {
        // Only a missing file may be treated as empty: anything else would wipe the user's own entries
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        other => other,
    }
}

fn find(haystack: &[u8], needle: &str) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle.as_bytes())
}

/// (before our block, the block, after it)
fn split_hosts(content: &[u8]) -> Option<(&[u8], &[u8], &[u8])> {
    let (start, end) = (find(content, BLOCK_START)?, find(content, BLOCK_END)? + BLOCK_END.len());
    (start < end).then(|| (&content[..start], &content[start..end], &content[end..]))
}

fn without_block(content: &[u8]) -> Vec<u8> {
    let Some((before, _, after)) = split_hosts(content) else { return content.to_vec() };
    let line_end = |b: &u8| *b == b'\r' || *b == b'\n';
    let before = &before[..before.iter().rposition(|b| !line_end(b)).map_or(0, |i| i + 1)];
    let after = &after[after.iter().position(|b| !line_end(b)).unwrap_or(after.len())..];
    match (before.is_empty(), after.is_empty()) {
        (true, true) => Vec::new(),
        (false, true) => [before, b"\r\n"].concat(),
        (true, false) => after.to_vec(),
        (false, false) => [before, b"\r\n\r\n", after].concat(),
    }
}

pub fn hosts_status() -> Value {
    let content = read_hosts().unwrap_or_default();
    let block = split_hosts(&content).map(|(_, b, _)| String::from_utf8_lossy(b).into_owned()).unwrap_or_default();
    let count = block.lines().filter(|l| l.trim().starts_with("0.0.0.0 ")).count();
    let mut out = json!({ "enabled": count > 0, "blockedDomainsCount": count });
    if let Some(at) = block.lines().find_map(|l| l.trim().strip_prefix("# Updated:")) {
        out["lastUpdated"] = json!(at.trim());
    }
    out
}

pub fn set_hosts_blocker(on: bool) -> Action {
    if !admin::is_admin() {
        return Action::admin("Modyfikacja pliku Hosts (blokada telemetrii) wymaga uprawnień administratora.");
    }
    let before = hosts_status();
    let Ok(content) = read_hosts() else {
        return Action::fail("Nie udało się odczytać pliku Hosts, więc nie został zmieniony.");
    };
    let mut next = without_block(&content);
    // The original is kept once, before the first change
    let copy = data_dir().join("hosts.original.backup");
    if !copy.exists() {
        let _ = crate::util::write_atomic(&copy, &next);
    }
    let old = if before["enabled"] == true { format!("Włączona ({} domen)", before["blockedDomainsCount"]) } else { "Wyłączona".into() };
    let previous = json!({ "enabled": before["enabled"], "backupPath": copy });
    let description = format!("Poprzedni stan: {old}");
    if let Err(e) = backup::record("network", "hosts-telemetry-blocker", "Blokada telemetrii (plik Hosts)", &description, previous) {
        return Action::fail(e);
    }
    let domains: Vec<&str> = BLOCKED.split_whitespace().collect();
    if on {
        while next.last().is_some_and(|b| *b == b'\r' || *b == b'\n') {
            next.pop();
        }
        if !next.is_empty() {
            next.extend(b"\r\n\r\n");
        }
        let lines: String = domains.iter().map(|d| format!("0.0.0.0 {d}\r\n")).collect();
        let note = "# Bezpieczna lista domen telemetrii Windows (nie blokuje WU, Xbox ani Sklepu)";
        next.extend(format!("{BLOCK_START}\r\n# Updated: {}\r\n{note}\r\n{lines}{BLOCK_END}\r\n", now_iso()).bytes());
    }
    // Not through a temporary file: the hosts file keeps its own permissions this way
    if let Err(e) = std::fs::write(hosts_path(), &next) {
        return Action::admin(format!("Nie udało się zapisać pliku Hosts ({e}). Sprawdź uprawnienia lub ochronę antywirusową pliku hosts."));
    }
    let _ = os::run("ipconfig.exe", &["/flushdns"], 5);
    let (action, message) = if on {
        ("Włączono blokadę telemetrii Hosts", format!("Włączono blokadę telemetrii w pliku Hosts ({} domen, własne wpisy zachowane).", domains.len()))
    } else {
        ("Wyłączono blokadę telemetrii Hosts", "Wyłączono blokadę telemetrii FPSMAX w pliku Hosts (własne wpisy zachowane).".into())
    };
    backup::log("network", action, "success", &message);
    Action::ok(message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::os::fake;

    #[test]
    fn hosts_blocker_is_undone_and_own_entries_stay() {
        let _turn = fake::turn();
        let hosts = hosts_path();
        let _ = std::fs::remove_dir_all(&hosts);
        std::fs::create_dir_all(hosts.parent().unwrap()).unwrap();
        // 0xB1 is a Polish letter in an old code page
        let own = b"127.0.0.1 moje # \xb1\r\n";
        std::fs::write(&hosts, own).unwrap();
        assert!(set_hosts_blocker(true).success);
        assert!(set_hosts_blocker(true).success);
        assert_eq!(hosts_status()["blockedDomainsCount"], 39);
        for b in backup::list().iter().filter(|b| b["targetId"] == "hosts-telemetry-blocker" && !backup::is_restored(b)) {
            assert!(backup::restore(b["id"].as_str().unwrap()).success);
        }
        assert_eq!(std::fs::read(&hosts).unwrap(), own);

        // An unreadable file is never overwritten; reading a directory fails
        std::fs::remove_file(&hosts).unwrap();
        std::fs::create_dir_all(&hosts).unwrap();
        assert!(!set_hosts_blocker(true).success);
        std::fs::remove_dir_all(&hosts).unwrap();
    }

    #[test]
    fn ping_reaches_this_computer_and_numbers_add_up() {
        assert!(matches!(echo(Ipv4Addr::LOCALHOST, 32, false, 1000), Echo::Reply(ms) if ms < 1000.0));
        let n = summarize(&[10.0, 20.0, 12.0]);
        assert_eq!((n.avg, n.min, n.max, n.jitter, n.loss), (Some(14.0), Some(10.0), Some(20.0), Some(9.0), 25));
        assert_eq!(summarize(&[]).loss, 100);
        assert_eq!(largest(1200, 1472, |p| p <= 1392), 1392);
        assert_eq!(largest(1200, 1472, |_| true), 1472);
    }

    #[test]
    fn only_plain_host_names_are_accepted() {
        assert_eq!(clean_host(" a.example.com "), Some("a.example.com"));
        for bad in ["", "-n", "a b", "a..b", "a;b", "a-"] {
            assert_eq!(clean_host(bad), None, "{bad}");
        }
    }

    #[test]
    fn dns_query_is_well_formed() {
        let q = dns_query("a.bc", 0x1234);
        assert_eq!(q, [0x12, 0x34, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, b'a', 2, b'b', b'c', 0, 0, 1, 0, 1]);
    }
}
