import { app } from 'electron';
import { execFile } from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { DNS_PRESETS, NETWORK_TWEAKS } from '../../src/shared/tweaks-catalog';
import type {
  ActionResult,
  CustomPingResult,
  DnsBenchmarkResult,
  DnsPresetId,
  HostsBlockerStatus,
  LatencyTargetResult,
  LatencyTestResult,
  MtuTestResult,
  NetworkAdapterInfo,
  NetworkTweakState,
  QosRuleInfo,
  TweakApplyResult,
} from '../../src/shared/types';
import { getAdminStatus } from './admin';
import { addActionLog, recordBackup } from './backup-manager';

const execFileAsync = promisify(execFile);

interface PsResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

async function runPowerShell(script: string, timeoutMs = 15000): Promise<PsResult> {
  const fullScript = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$OutputEncoding = [System.Text.Encoding]::UTF8',
    "$ProgressPreference = 'SilentlyContinue'",
    script,
  ].join('\n');

  const encoded = Buffer.from(fullScript, 'utf16le').toString('base64');
  try {
    const { stdout, stderr } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      }
    );
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: (e.stdout ?? '').trim(),
      stderr: (e.stderr ?? e.message ?? 'PowerShell error').trim(),
    };
  }
}

async function runExe(
  file: string,
  args: string[],
  timeoutMs = 15000
): Promise<PsResult> {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: (e.stdout ?? '').trim(),
      stderr: (e.stderr ?? e.message ?? 'Command error').trim(),
    };
  }
}

function escapePsSingle(str: string): string {
  return str.replace(/'/g, "''");
}

function parseLinkSpeedMbps(linkSpeedRaw: string): number | null {
  const match = linkSpeedRaw.match(/([\d.,]+)\s*(Gbps|Mbps|Kbps|bps)/i);
  if (!match) return null;
  const num = Number(match[1].replace(',', '.'));
  if (!Number.isFinite(num) || num <= 0) return null;
  const unit = match[2].toLowerCase();
  if (unit === 'gbps') return Math.round(num * 1000);
  if (unit === 'mbps') return Math.round(num);
  if (unit === 'kbps') return Math.round(num / 1000);
  return null;
}

function detectDnsPreset(dnsServers: string[]): DnsPresetId | 'custom' {
  if (!dnsServers || dnsServers.length === 0) return 'dhcp';
  const primary = dnsServers[0].trim();
  const matched = DNS_PRESETS.find((p) => p.primary && p.primary === primary);
  if (matched) return matched.id;
  // Private router/ISP DHCP resolvers (192.168.x.x, 10.x.x.x, 172.16-31.x.x)
  if (
    primary.startsWith('192.168.') ||
    primary.startsWith('10.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(primary)
  ) {
    return 'dhcp';
  }
  return 'custom';
}

const NETWORK_CACHE_TTL_MS = 20_000;
let adaptersCache: { data: NetworkAdapterInfo[]; at: number } | null = null;
let adaptersInFlight: Promise<NetworkAdapterInfo[]> | null = null;

let networkTweaksCache: { data: NetworkTweakState[]; at: number } | null = null;
let networkTweaksInFlight: Promise<NetworkTweakState[]> | null = null;

let qosRulesCache: { data: QosRuleInfo[]; at: number } | null = null;
let qosRulesInFlight: Promise<QosRuleInfo[]> | null = null;

let latencyInFlight: Promise<LatencyTestResult> | null = null;
let dnsBenchmarkInFlight: Promise<DnsBenchmarkResult[]> | null = null;

export function invalidateNetworkCaches(): void {
  adaptersCache = null;
  networkTweaksCache = null;
  qosRulesCache = null;
}

export async function getNetworkAdapters(): Promise<NetworkAdapterInfo[]> {
  if (adaptersCache && Date.now() - adaptersCache.at < NETWORK_CACHE_TTL_MS) {
    return adaptersCache.data.map((a) => ({ ...a, dnsServers: [...a.dnsServers] }));
  }
  if (adaptersInFlight) {
    const res = await adaptersInFlight;
    return res.map((a) => ({ ...a, dnsServers: [...a.dnsServers] }));
  }

  adaptersInFlight = fetchNetworkAdaptersInternal().finally(() => {
    adaptersInFlight = null;
  });

  const list = await adaptersInFlight;
  return list.map((a) => ({ ...a, dnsServers: [...a.dnsServers] }));
}

async function fetchNetworkAdaptersInternal(): Promise<NetworkAdapterInfo[]> {
  const script = `
    $adapters = @(Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { $_.Status -ne 'Not Present' })
    $result = New-Object System.Collections.Generic.List[object]
    foreach ($a in $adapters) {
      $ipObj = Get-NetIPAddress -InterfaceIndex $a.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -notlike '169.254.*' } | Select-Object -First 1
      $dnsObj = Get-DnsClientServerAddress -InterfaceIndex $a.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue | Select-Object -First 1
      $dnsList = @()
      if ($dnsObj -and $dnsObj.ServerAddresses) {
        $dnsList = @($dnsObj.ServerAddresses | ForEach-Object { [string]$_ })
      }
      $result.Add([PSCustomObject]@{
        name = [string]$a.Name
        description = [string]$a.InterfaceDescription
        status = [string]$a.Status
        macAddress = [string]$a.MacAddress
        ipv4 = if ($ipObj) { [string]$ipObj.IPAddress } else { '' }
        linkSpeed = [string]$a.LinkSpeed
        dnsServers = $dnsList
        mediaType = [string]$a.NdisPhysicalMedium
        isVirtual = [bool]$a.Virtual
      })
    }
    $result | ConvertTo-Json -Depth 4 -Compress
  `;

  const res = await runPowerShell(script, 10000);
  if (!res.ok || !res.stdout) return [];

  const VIRTUAL_ADAPTER_RE =
    /vEthernet|Hyper-V|Virtual|VMware|VirtualBox|Tailscale|ZeroTier|Loopback|WSL|TAP-|WireGuard|Radmin|Hamachi|NordLynx|OpenVPN/i;

  try {
    const raw = JSON.parse(res.stdout) as unknown;
    const list = Array.isArray(raw) ? raw : [raw];

    const scored = list
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .map((item) => {
        const name = String(item.name ?? '');
        const description = String(item.description ?? '');
        const rawStatus = String(item.status ?? 'Unknown');
        const status: NetworkAdapterInfo['status'] =
          rawStatus === 'Up' ? 'Up' : rawStatus === 'Disconnected' || rawStatus === 'Disabled' ? 'Down' : 'Unknown';
        const dnsServers = Array.isArray(item.dnsServers)
          ? item.dnsServers.map((d) => String(d)).filter(Boolean)
          : [];
        const mediaType = String(item.mediaType ?? '');
        const isWireless =
          /wi-?fi|wireless|802\.11|wlan/i.test(name) ||
          /wi-?fi|wireless|802\.11|wlan/i.test(description) ||
          /802\.11|wireless/i.test(mediaType);
        const isVirtual =
          Boolean(item.isVirtual) ||
          VIRTUAL_ADAPTER_RE.test(name) ||
          VIRTUAL_ADAPTER_RE.test(description);

        const adapter: NetworkAdapterInfo = {
          name,
          description,
          status,
          macAddress: String(item.macAddress ?? ''),
          ipv4: String(item.ipv4 ?? ''),
          speedMbps: parseLinkSpeedMbps(String(item.linkSpeed ?? '')),
          dnsServers,
          activeDnsPreset: detectDnsPreset(dnsServers),
          isWireless,
        };

        const score =
          (status === 'Up' ? 8 : 0) +
          (isVirtual ? 0 : 4) +
          (adapter.ipv4 ? 2 : 0) +
          (dnsServers.length > 0 ? 1 : 0);

        return { adapter, score };
      });

    // Sort active physical adapters with IPv4 & DNS first (deprioritize virtual/Hyper-V/VPN switches)
    scored.sort((a, b) => b.score - a.score);

    const adapters = scored.map((s) => s.adapter);
    adaptersCache = { data: adapters, at: Date.now() };
    return adapters;
  } catch {
    return [];
  }
}

async function pingIcmpSamples(host: string, count = 4): Promise<number[]> {
  const res = await runExe('ping.exe', ['-n', String(count), '-w', '1100', host], 8000);
  const output = res.stdout;
  if (!output) return [];

  const samples: number[] = [];
  const regex = /(?:time|czas|zeit|temps)\s*([=<])\s*(\d+(?:[.,]\d+)?)\s*ms/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(output)) !== null) {
    const val = match[1] === '<' ? 0.5 : Number(match[2].replace(',', '.'));
    if (Number.isFinite(val)) {
      samples.push(val);
    }
  }
  return samples;
}

function tcpConnectOnce(ip: string, port: number, timeoutMs = 1500): Promise<number | null> {
  return new Promise((resolve) => {
    const start = performance.now();
    const socket = net.createConnection({ host: ip, port });
    let settled = false;

    const done = (val: number | null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(val);
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      done(Math.round((performance.now() - start) * 10) / 10);
    });
    socket.once('timeout', () => done(null));
    socket.once('error', () => done(null));
  });
}

async function tcpSamples(host: string, port: number, count = 4): Promise<number[]> {
  let targetIp = host;
  if (!net.isIP(host)) {
    try {
      const lookup = await dns.lookup(host, { family: 4 });
      targetIp = lookup.address;
    } catch {
      return [];
    }
  }

  const samples: number[] = [];
  for (let i = 0; i < count; i++) {
    const ms = await tcpConnectOnce(targetIp, port, 1400);
    if (ms !== null) {
      samples.push(ms);
    }
  }
  return samples;
}

function summarizeLatencySamples(
  meta: { id: string; name: string; host: string; region: string },
  samples: number[],
  totalProbes: number
): LatencyTargetResult {
  const received = samples.length;
  const packetLossPercent = Math.round(((totalProbes - received) / totalProbes) * 100);

  if (received === 0) {
    return {
      ...meta,
      pingMs: null,
      minMs: null,
      maxMs: null,
      jitterMs: null,
      packetLossPercent: 100,
      status: 'timeout',
    };
  }

  const avg = Math.round((samples.reduce((a, b) => a + b, 0) / received) * 10) / 10;
  const min = Math.round(Math.min(...samples) * 10) / 10;
  const max = Math.round(Math.max(...samples) * 10) / 10;

  let jitter = 0;
  if (received > 1) {
    let diffSum = 0;
    for (let i = 1; i < received; i++) {
      diffSum += Math.abs(samples[i] - samples[i - 1]);
    }
    jitter = Math.round((diffSum / (received - 1)) * 10) / 10;
  }

  let status: LatencyTargetResult['status'] = 'poor';
  if (avg < 35 && packetLossPercent === 0) status = 'good';
  else if (avg < 75 && packetLossPercent <= 25) status = 'fair';

  return {
    ...meta,
    pingMs: avg,
    minMs: min,
    maxMs: max,
    jitterMs: jitter,
    packetLossPercent,
    status,
  };
}

export async function testLatency(): Promise<LatencyTestResult> {
  if (latencyInFlight) return latencyInFlight;
  latencyInFlight = testLatencyInternal().finally(() => {
    latencyInFlight = null;
  });
  return latencyInFlight;
}

async function testLatencyInternal(): Promise<LatencyTestResult> {
  const probeCount = 4;
  const targetsSpec = [
    { id: 'cloudflare', name: 'Cloudflare DNS', host: '1.1.1.1', region: 'Anycast EU', mode: 'icmp' as const, port: 443 },
    { id: 'google', name: 'Google DNS', host: '8.8.8.8', region: 'Global EU', mode: 'icmp' as const, port: 443 },
    { id: 'quad9', name: 'Quad9 DNS', host: '9.9.9.9', region: 'EU', mode: 'icmp' as const, port: 443 },
    { id: 'steam-eu', name: 'Steam / Valve EU', host: 'steampowered.com', region: 'EU Central', mode: 'tcp' as const, port: 443 },
    { id: 'riot-eu', name: 'Riot Games EU', host: 'leagueoflegends.com', region: 'Frankfurt / EUW', mode: 'tcp' as const, port: 443 },
    { id: 'eu-frankfurt', name: 'EU Central Frankfurt', host: 'dynamodb.eu-central-1.amazonaws.com', region: 'Frankfurt DE', mode: 'tcp' as const, port: 443 },
  ];

  const targets = await Promise.all(
    targetsSpec.map(async (spec) => {
      let samples =
        spec.mode === 'icmp'
          ? await pingIcmpSamples(spec.host, probeCount)
          : await tcpSamples(spec.host, spec.port, probeCount);

      // Fallback to TCP if ICMP was blocked by firewall/ISP
      if (samples.length === 0 && spec.mode === 'icmp') {
        samples = await tcpSamples(spec.host, spec.port, probeCount);
      }

      return summarizeLatencySamples(
        { id: spec.id, name: spec.name, host: spec.host, region: spec.region },
        samples,
        probeCount
      );
    })
  );

  const validPings = targets.map((t) => t.pingMs).filter((v): v is number => v !== null);
  const validJitters = targets.map((t) => t.jitterMs).filter((v): v is number => v !== null);

  const averagePingMs =
    validPings.length > 0
      ? Math.round((validPings.reduce((a, b) => a + b, 0) / validPings.length) * 10) / 10
      : null;
  const averageJitterMs =
    validJitters.length > 0
      ? Math.round((validJitters.reduce((a, b) => a + b, 0) / validJitters.length) * 10) / 10
      : null;

  let rating: LatencyTestResult['rating'] = 'poor';
  if (averagePingMs !== null) {
    if (averagePingMs < 25 && (averageJitterMs ?? 0) < 6) rating = 'excellent';
    else if (averagePingMs < 50) rating = 'good';
    else if (averagePingMs < 90) rating = 'fair';
  }

  return {
    targets,
    averagePingMs,
    averageJitterMs,
    rating,
    testedAt: new Date().toISOString(),
  };
}

function buildDnsQueryPacket(domain: string, txId: number): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(txId & 0xffff, 0);
  header.writeUInt16BE(0x0100, 2); // Standard query with recursion desired
  header.writeUInt16BE(1, 4); // QDCOUNT = 1

  const labels = domain.split('.').map((part) => {
    const buf = Buffer.from(part, 'ascii');
    return Buffer.concat([Buffer.from([buf.length]), buf]);
  });
  const qname = Buffer.concat([...labels, Buffer.from([0])]);
  const footer = Buffer.from([0x00, 0x01, 0x00, 0x01]); // QTYPE=A, QCLASS=IN
  return Buffer.concat([header, qname, footer]);
}

function measureUdpDnsOnce(serverIp: string, domain: string, timeoutMs = 1100): Promise<number | null> {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    const txId = Math.floor(Math.random() * 65535);
    const packet = buildDnsQueryPacket(domain, txId);
    let settled = false;

    const timer = setTimeout(() => done(null), timeoutMs);
    const done = (val: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // Ignore
      }
      resolve(val);
    };

    const start = performance.now();
    socket.once('message', (msg) => {
      if (msg.length >= 2 && msg.readUInt16BE(0) === txId) {
        done(Math.round((performance.now() - start) * 10) / 10);
      } else {
        done(Math.round((performance.now() - start) * 10) / 10);
      }
    });
    socket.once('error', () => done(null));
    socket.send(packet, 53, serverIp, (err) => {
      if (err) done(null);
    });
  });
}

export async function benchmarkDns(): Promise<DnsBenchmarkResult[]> {
  if (dnsBenchmarkInFlight) return dnsBenchmarkInFlight;
  dnsBenchmarkInFlight = benchmarkDnsInternal().finally(() => {
    dnsBenchmarkInFlight = null;
  });
  return dnsBenchmarkInFlight;
}

async function benchmarkDnsInternal(): Promise<DnsBenchmarkResult[]> {
  const candidates = DNS_PRESETS.filter((p) => p.id !== 'dhcp' && p.primary);
  const testDomains = ['cloudflare.com', 'google.com', 'steampowered.com'];

  const results: DnsBenchmarkResult[] = await Promise.all(
    candidates.map(async (preset) => {
      const samples: number[] = [];
      for (const domain of testDomains) {
        const ms = await measureUdpDnsOnce(preset.primary, domain, 1100);
        if (ms !== null) samples.push(ms);
      }

      if (samples.length === 0) {
        const tcpFallback = await tcpConnectOnce(preset.primary, 443, 1200);
        if (tcpFallback !== null) samples.push(tcpFallback);
      }

      samples.sort((a, b) => a - b);
      const median =
        samples.length > 0 ? samples[Math.floor(samples.length / 2)] : null;

      return {
        presetId: preset.id,
        name: preset.name,
        server: preset.primary,
        pingMs: median,
        fastest: false,
      };
    })
  );

  results.sort((a, b) => {
    if (a.pingMs === null && b.pingMs === null) return 0;
    if (a.pingMs === null) return 1;
    if (b.pingMs === null) return -1;
    return a.pingMs - b.pingMs;
  });

  if (results.length > 0 && results[0].pingMs !== null) {
    results[0].fastest = true;
  }

  return results;
}

export async function setDnsPreset(
  adapterName: string,
  presetId: DnsPresetId
): Promise<ActionResult> {
  const admin = await getAdminStatus().catch(() => ({ isAdmin: false }));
  if (!admin.isAdmin) {
    return {
      success: false,
      requiresAdmin: true,
      message: 'Zmiana serwerów DNS wymaga uruchomienia FPSMAX jako Administrator.',
    };
  }

  const adapters = await getNetworkAdapters();
  const target =
    adapters.find((a) => a.name === adapterName) ??
    adapters.find((a) => a.status === 'Up' && a.ipv4);

  if (!target) {
    return {
      success: false,
      message: `Nie znaleziono aktywnej karty sieciowej „${adapterName}”.`,
    };
  }

  const preset = DNS_PRESETS.find((p) => p.id === presetId);
  if (!preset) {
    return { success: false, message: `Nieznany profil DNS: ${presetId}.` };
  }

  // Windows reports router-assigned DNS the same way as manual; only the registry tells them apart
  const staticDns = await runPowerShell(
    `(Get-ItemProperty "HKLM:\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters\\Interfaces\\$((Get-NetAdapter -Name '${escapePsSingle(target.name)}' -ErrorAction Stop).InterfaceGuid)" -ErrorAction Stop).NameServer`,
    8000
  );

  await recordBackup({
    type: 'dns',
    targetId: target.name,
    label: `DNS (${target.name})`,
    description: `Poprzedni DNS: ${target.dnsServers.length > 0 ? target.dnsServers.join(', ') : 'DHCP'}`,
    previousState: {
      adapterName: target.name,
      dnsServers: target.dnsServers,
      isDhcp: staticDns.ok && staticDns.stdout.trim() === '',
      activeDnsPreset: target.activeDnsPreset,
    },
  }).catch(() => {});

  const escapedAlias = escapePsSingle(target.name);
  const script =
    presetId === 'dhcp'
      ? `Set-DnsClientServerAddress -InterfaceAlias '${escapedAlias}' -ResetServerAddresses -ErrorAction Stop`
      : `Set-DnsClientServerAddress -InterfaceAlias '${escapedAlias}' -ServerAddresses @('${preset.primary}','${preset.secondary}') -ErrorAction Stop`;

  const res = await runPowerShell(script, 12000);
  if (!res.ok) {
    return {
      success: false,
      requiresAdmin: /access|denied|permission|uprawnie/i.test(res.stderr),
      message: `Nie udało się zastosować DNS dla karty „${target.name}”: ${res.stderr || 'błąd systemu'}`,
    };
  }

  await runExe('ipconfig.exe', ['/flushdns'], 5000);
  adaptersCache = null;

  const msg =
    presetId === 'dhcp'
      ? `Przywrócono automatyczny DNS (DHCP) dla karty „${target.name}”.`
      : `Ustawiono DNS ${preset.name} (${preset.primary}, ${preset.secondary}) dla karty „${target.name}”.`;

  await addActionLog({
    module: 'network',
    action: 'Zmiana serwerów DNS',
    status: 'success',
    details: msg,
  }).catch(() => {});

  return { success: true, message: msg };
}

export async function getNetworkTweaks(): Promise<NetworkTweakState[]> {
  if (networkTweaksCache && Date.now() - networkTweaksCache.at < NETWORK_CACHE_TTL_MS) {
    return networkTweaksCache.data.map((t) => ({ ...t }));
  }
  if (networkTweaksInFlight) {
    const res = await networkTweaksInFlight;
    return res.map((t) => ({ ...t }));
  }

  networkTweaksInFlight = fetchNetworkTweaksInternal().finally(() => {
    networkTweaksInFlight = null;
  });

  const list = await networkTweaksInFlight;
  return list.map((t) => ({ ...t }));
}

async function fetchNetworkTweaksInternal(): Promise<NetworkTweakState[]> {
  const script = `
    # 1. Nagle (TCPNoDelay & TcpAckFrequency on active IPv4 interfaces)
    $nagleEnabled = $false
    $activeIfs = @(Get-ChildItem 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters\\Interfaces' -ErrorAction SilentlyContinue | Where-Object {
      $p = Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue
      ($p.DhcpIPAddress -and $p.DhcpIPAddress -ne '0.0.0.0') -or ($p.IPAddress -and ($p.IPAddress -join '') -ne '0.0.0.0')
    })
    if ($activeIfs.Count -gt 0) {
      $allOff = $true
      foreach ($iface in $activeIfs) {
        $p = Get-ItemProperty $iface.PSPath -ErrorAction SilentlyContinue
        if ($p.TCPNoDelay -ne 1 -or $p.TcpAckFrequency -ne 1) { $allOff = $false; break }
      }
      $nagleEnabled = $allOff
    }

    # 2. NetworkThrottlingIndex
    $mmProfile = Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Multimedia\\SystemProfile' -ErrorAction SilentlyContinue
    $throttlingOff = $false
    if ($null -ne $mmProfile -and $null -ne $mmProfile.NetworkThrottlingIndex) {
      $val = [uint32]([int64]$mmProfile.NetworkThrottlingIndex -band 0xFFFFFFFF)
      $throttlingOff = ($val -eq 4294967295)
    }

    # 3 & 5. TCP Auto-Tuning & RSS (via netsh / Get-NetTCPSetting)
    $autoTuningNormal = $true
    $rssEnabled = $true
    try {
      $tcpInternet = Get-NetTCPSetting -SettingName Internet -ErrorAction Stop
      $autoTuningNormal = ([string]$tcpInternet.AutoTuningLevelLocal -eq 'Normal')
    } catch {
      $netshOut = (netsh int tcp show global) -join "\`n"
      $autoTuningNormal = ($netshOut -match 'normal')
    }
    try {
      $offload = Get-NetOffloadGlobalSetting -ErrorAction Stop
      $rssEnabled = ([string]$offload.ReceiveSideScaling -eq 'Enabled')
    } catch {
      $netshOut = (netsh int tcp show global) -join "\`n"
      $rssEnabled = ($netshOut -match 'enabled|włączony')
    }

    # 4 & 6. NIC Advanced Properties (EEE & Interrupt Moderation)
    $upAdapters = @(Get-NetAdapter -Physical -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'Up' })
    $eeeSupported = $false
    $eeeDisabled = $false
    $imSupported = $false
    $imDisabled = $false

    if ($upAdapters.Count -gt 0) {
      $advProps = @(Get-NetAdapterAdvancedProperty -Name $upAdapters.Name -ErrorAction SilentlyContinue)
      $eeeProps = @($advProps | Where-Object {
        $_.RegistryKeyword -match 'EEE|GreenEthernet|PowerSaving|GigabitLite' -or $_.DisplayName -match 'Energy[- ]Efficient|Green Ethernet|Oszczędzanie energii'
      })
      if ($eeeProps.Count -gt 0) {
        $eeeSupported = $true
        $eeeDisabled = (@($eeeProps | Where-Object { $_.RegistryValue -eq '0' -or $_.DisplayValue -match 'Disabled|Wyłącz' }).Count -eq $eeeProps.Count)
      }

      $imProps = @($advProps | Where-Object {
        $_.RegistryKeyword -eq '*InterruptModeration' -or $_.DisplayName -match 'Interrupt Moderation|Moderacja przerwań'
      })
      if ($imProps.Count -gt 0) {
        $imSupported = $true
        $imDisabled = (@($imProps | Where-Object { $_.RegistryValue -eq '0' -or $_.DisplayValue -match 'Disabled|Wyłącz' }).Count -eq $imProps.Count)
      }
    }

    # 7. Disable Smart Multi-Homed Name Resolution / LLMNR
    $dnsPolicy = Get-ItemProperty 'HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\DNSClient' -ErrorAction SilentlyContinue
    $smartDnsDisabled = $false
    if ($null -ne $dnsPolicy) {
      if ($dnsPolicy.DisableSmartNameResolution -eq 1 -or $dnsPolicy.EnableMulticast -eq 0) {
        $smartDnsDisabled = $true
      }
    }

    # 8. Prefer IPv4 over IPv6 (DisabledComponents = 0x20 / 32)
    $tcpip6 = Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\Tcpip6\\Parameters' -ErrorAction SilentlyContinue
    $preferIpv4 = $false
    if ($null -ne $tcpip6 -and $null -ne $tcpip6.DisabledComponents) {
      $dc = [int]$tcpip6.DisabledComponents
      $preferIpv4 = (($dc -band 0x20) -eq 0x20)
    }

    # 9. Disable Teredo Tunneling
    $teredoDisabled = $false
    try {
      $teredoOut = (netsh interface teredo show state 2>$null) -join "\`n"
      if ($teredoOut -match '(?:Type|Typ)\s*:\s*(?:disabled|wyłączony|wylaczony)') {
        $teredoDisabled = $true
      }
    } catch {}

    @{
      'disable-nagle' = @{ enabled = $nagleEnabled; supported = $true }
      'disable-network-throttling' = @{ enabled = $throttlingOff; supported = $true }
      'tcp-autotuning-normal' = @{ enabled = $autoTuningNormal; supported = $true }
      'disable-nic-power-saving' = @{ enabled = $eeeDisabled; supported = $eeeSupported }
      'enable-rss' = @{ enabled = $rssEnabled; supported = $true }
      'disable-interrupt-moderation' = @{ enabled = $imDisabled; supported = $imSupported }
      'disable-smart-name-resolution' = @{ enabled = $smartDnsDisabled; supported = $true }
      'prefer-ipv4' = @{ enabled = $preferIpv4; supported = $true }
      'disable-teredo' = @{ enabled = $teredoDisabled; supported = $true }
    } | ConvertTo-Json -Depth 3 -Compress
  `;

  const res = await runPowerShell(script, 12000);
  let stateMap: Record<string, { enabled: boolean; supported: boolean }> = {};

  if (res.ok && res.stdout) {
    try {
      stateMap = JSON.parse(res.stdout) as Record<
        string,
        { enabled: boolean; supported: boolean }
      >;
    } catch {
      stateMap = {};
    }
  }

  const result = NETWORK_TWEAKS.map((tweak) => ({
    ...tweak,
    enabled: Boolean(stateMap[tweak.id]?.enabled),
    supported: stateMap[tweak.id]?.supported ?? true,
  }));
  networkTweaksCache = { data: result, at: Date.now() };
  return result;
}

export async function setNetworkTweak(
  id: string,
  enabled: boolean
): Promise<TweakApplyResult> {
  const def = NETWORK_TWEAKS.find((t) => t.id === id);
  if (!def) {
    return {
      id,
      enabled,
      success: false,
      message: `Nieznana optymalizacja sieci: ${id}.`,
    };
  }

  const admin = await getAdminStatus().catch(() => ({ isAdmin: false }));
  if (def.requiresAdmin && !admin.isAdmin) {
    return {
      id,
      enabled: !enabled,
      success: false,
      requiresAdmin: true,
      message: `Zmiana „${def.name}” wymaga uprawnień administratora.`,
    };
  }

  const currentTweaks = await getNetworkTweaks();
  const prevState = currentTweaks.find((t) => t.id === id);

  let script = '';
  let nativeExec: (() => Promise<PsResult>) | null = null;
  switch (id) {
    case 'disable-nagle':
      script = enabled
        ? `
          $ifs = @(Get-ChildItem 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters\\Interfaces' -ErrorAction Stop | Where-Object {
            $p = Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue
            ($p.DhcpIPAddress -and $p.DhcpIPAddress -ne '0.0.0.0') -or ($p.IPAddress -and ($p.IPAddress -join '') -ne '0.0.0.0')
          })
          foreach ($iface in $ifs) {
            Set-ItemProperty -Path $iface.PSPath -Name 'TCPNoDelay' -Value 1 -Type DWord -Force
            Set-ItemProperty -Path $iface.PSPath -Name 'TcpAckFrequency' -Value 1 -Type DWord -Force
          }
        `
        : `
          $ifs = @(Get-ChildItem 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters\\Interfaces' -ErrorAction Stop)
          foreach ($iface in $ifs) {
            Remove-ItemProperty -Path $iface.PSPath -Name 'TCPNoDelay' -ErrorAction SilentlyContinue
            Remove-ItemProperty -Path $iface.PSPath -Name 'TcpAckFrequency' -ErrorAction SilentlyContinue
          }
        `;
      break;

    case 'disable-network-throttling':
      nativeExec = () =>
        runExe(
          'reg.exe',
          [
            'add',
            'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Multimedia\\SystemProfile',
            '/v',
            'NetworkThrottlingIndex',
            '/t',
            'REG_DWORD',
            '/d',
            enabled ? '4294967295' : '10',
            '/f',
          ],
          5000
        );
      break;

    case 'tcp-autotuning-normal':
      nativeExec = () =>
        runExe(
          'netsh.exe',
          ['int', 'tcp', 'set', 'global', `autotuninglevel=${enabled ? 'normal' : 'restricted'}`],
          8000
        );
      break;

    case 'enable-rss':
      nativeExec = () =>
        runExe(
          'netsh.exe',
          ['int', 'tcp', 'set', 'global', `rss=${enabled ? 'enabled' : 'disabled'}`],
          8000
        );
      break;

    case 'disable-nic-power-saving':
      script = `
        $upAdapters = @(Get-NetAdapter -Physical -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'Up' })
        $props = @(Get-NetAdapterAdvancedProperty -Name $upAdapters.Name -ErrorAction SilentlyContinue | Where-Object {
          $_.RegistryKeyword -match 'EEE|GreenEthernet|PowerSaving|GigabitLite' -or $_.DisplayName -match 'Energy[- ]Efficient|Green Ethernet|Oszczędzanie energii'
        })
        if ($props.Count -eq 0) { throw 'Karta sieciowa nie udostępnia ustawień EEE / oszczędzania energii.' }
        foreach ($p in $props) {
          Set-NetAdapterAdvancedProperty -Name $p.Name -RegistryKeyword $p.RegistryKeyword -RegistryValue '${enabled ? '0' : '1'}' -NoRestart -ErrorAction Stop
        }
      `;
      break;

    case 'disable-interrupt-moderation':
      script = `
        $upAdapters = @(Get-NetAdapter -Physical -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'Up' })
        $props = @(Get-NetAdapterAdvancedProperty -Name $upAdapters.Name -ErrorAction SilentlyContinue | Where-Object {
          $_.RegistryKeyword -eq '*InterruptModeration' -or $_.DisplayName -match 'Interrupt Moderation|Moderacja przerwań'
        })
        if ($props.Count -eq 0) { throw 'Karta sieciowa nie obsługuje konfiguracji Interrupt Moderation.' }
        foreach ($p in $props) {
          Set-NetAdapterAdvancedProperty -Name $p.Name -RegistryKeyword $p.RegistryKeyword -RegistryValue '${enabled ? '0' : '1'}' -NoRestart -ErrorAction Stop
        }
      `;
      break;

    case 'disable-smart-name-resolution':
      nativeExec = async () => {
        const key = 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\DNSClient';
        if (enabled) {
          const r1 = await runExe(
            'reg.exe',
            ['add', key, '/v', 'DisableSmartNameResolution', '/t', 'REG_DWORD', '/d', '1', '/f'],
            5000
          );
          if (!r1.ok) return r1;
          return runExe(
            'reg.exe',
            ['add', key, '/v', 'EnableMulticast', '/t', 'REG_DWORD', '/d', '0', '/f'],
            5000
          );
        }
        await runExe('reg.exe', ['delete', key, '/v', 'DisableSmartNameResolution', '/f'], 5000);
        await runExe('reg.exe', ['delete', key, '/v', 'EnableMulticast', '/f'], 5000);
        return { ok: true, stdout: '', stderr: '' };
      };
      break;

    case 'prefer-ipv4':
      nativeExec = async () => {
        const key = 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\Tcpip6\\Parameters';
        if (enabled) {
          return runExe(
            'reg.exe',
            ['add', key, '/v', 'DisabledComponents', '/t', 'REG_DWORD', '/d', '32', '/f'],
            5000
          );
        }
        await runExe('reg.exe', ['delete', key, '/v', 'DisabledComponents', '/f'], 5000);
        return { ok: true, stdout: '', stderr: '' };
      };
      break;

    case 'disable-teredo':
      nativeExec = () =>
        runExe(
          'netsh.exe',
          ['interface', 'teredo', 'set', 'state', enabled ? 'disabled' : 'type=default'],
          8000
        );
      break;

    default:
      return {
        id,
        enabled: !enabled,
        success: false,
        message: `Nieobsługiwany identyfikator optymalizacji: ${id}.`,
      };
  }

  const backup = await recordBackup({
    type: 'network',
    targetId: id,
    label: def.name,
    description: `Poprzedni stan: ${prevState?.enabled ? 'Włączony' : 'Wyłączony'}`,
    previousState: { id, enabled: prevState?.enabled ?? false },
  }).catch(() => undefined);

  const res = nativeExec ? await nativeExec() : await runPowerShell(script, 15000);
  if (!res.ok) {
    return {
      id,
      enabled: prevState?.enabled ?? !enabled,
      success: false,
      message: `Nie udało się zastosować „${def.name}”: ${res.stderr || 'błąd systemu'}`,
    };
  }

  // Update cache in-place or invalidate so rapid sequential calls (e.g. applyProfile) don't re-spawn PS
  if (networkTweaksCache) {
    networkTweaksCache = {
      at: Date.now(),
      data: networkTweaksCache.data.map((t) => (t.id === id ? { ...t, enabled } : t)),
    };
  }

  const msg = `${def.name}: ${enabled ? 'włączono' : 'wyłączono'}.`;
  await addActionLog({
    module: 'network',
    action: 'Optymalizacja sieci',
    status: 'success',
    details: msg,
  }).catch(() => {});

  return {
    id,
    enabled,
    success: true,
    message: msg,
    backupId: backup?.id,
  };
}

export async function getQosRules(): Promise<QosRuleInfo[]> {
  if (qosRulesCache && Date.now() - qosRulesCache.at < NETWORK_CACHE_TTL_MS) {
    return qosRulesCache.data.map((r) => ({ ...r }));
  }
  if (qosRulesInFlight) {
    const res = await qosRulesInFlight;
    return res.map((r) => ({ ...r }));
  }

  qosRulesInFlight = fetchQosRulesInternal().finally(() => {
    qosRulesInFlight = null;
  });

  const list = await qosRulesInFlight;
  return list.map((r) => ({ ...r }));
}

async function fetchQosRulesInternal(): Promise<QosRuleInfo[]> {
  const script = `
    $rules = @(Get-NetQosPolicy -ErrorAction SilentlyContinue)
    $out = New-Object System.Collections.Generic.List[object]
    foreach ($r in $rules) {
      $out.Add([PSCustomObject]@{
        name = [string]$r.Name
        appPath = [string]$r.AppPathNameMatchCondition
        dscpValue = [int]$r.DSCPAction
      })
    }
    $out | ConvertTo-Json -Depth 3 -Compress
  `;
  const res = await runPowerShell(script, 10000);
  if (!res.ok || !res.stdout) return [];

  try {
    const raw = JSON.parse(res.stdout) as unknown;
    const list = Array.isArray(raw) ? raw : [raw];
    const rules = list
      .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object' && r.name))
      .map((r) => ({
        name: String(r.name),
        appPath: String(r.appPath ?? ''),
        dscpValue: Number(r.dscpValue) || 0,
      }));
    qosRulesCache = { data: rules, at: Date.now() };
    return rules;
  } catch {
    return [];
  }
}

export async function addGameQosRule(
  appName: string,
  exeName: string
): Promise<ActionResult> {
  const admin = await getAdminStatus().catch(() => ({ isAdmin: false }));
  if (!admin.isAdmin) {
    return {
      success: false,
      requiresAdmin: true,
      message: 'Dodawanie reguł QoS DSCP 46 wymaga uprawnień administratora.',
    };
  }

  const cleanApp = appName.trim().replace(/['"`<>|&;$]/g, '');
  let cleanExe = exeName.trim().replace(/^["']|["']$/g, '').replace(/[<>|&;$]/g, '');
  if (!cleanApp || !cleanExe) {
    return {
      success: false,
      message: 'Podaj nazwę gry oraz plik wykonywalny (np. cs2.exe).',
    };
  }
  if (!cleanExe.toLowerCase().endsWith('.exe')) {
    cleanExe = `${cleanExe}.exe`;
  }

  const policyName = cleanApp.startsWith('FPSMAX')
    ? cleanApp
    : `FPSMAX - ${cleanApp}`;

  const script = `
    $existing = Get-NetQosPolicy -Name '${escapePsSingle(policyName)}' -ErrorAction SilentlyContinue
    if ($existing) {
      Remove-NetQosPolicy -Name '${escapePsSingle(policyName)}' -Confirm:$false -ErrorAction SilentlyContinue
    }
    New-NetQosPolicy -Name '${escapePsSingle(policyName)}' -AppPathNameMatchCondition '${escapePsSingle(cleanExe)}' -IPProtocolMatchCondition Both -DSCPAction 46 -NetworkProfile All -ErrorAction Stop | Out-Null
  `;

  const res = await runPowerShell(script, 12000);
  if (!res.ok) {
    return {
      success: false,
      message: `Nie udało się utworzyć reguły QoS dla ${cleanApp}: ${res.stderr || 'błąd systemu'}`,
    };
  }

  qosRulesCache = null;
  const msg = `Dodano priorytet pakietów QoS DSCP 46 dla „${cleanApp}” (${cleanExe}).`;
  await addActionLog({
    module: 'network',
    action: 'Dodano regułę QoS DSCP 46',
    status: 'success',
    details: msg,
  }).catch(() => {});

  return { success: true, message: msg };
}

export async function removeGameQosRule(ruleName: string): Promise<ActionResult> {
  const admin = await getAdminStatus().catch(() => ({ isAdmin: false }));
  if (!admin.isAdmin) {
    return {
      success: false,
      requiresAdmin: true,
      message: 'Usuwanie reguł QoS wymaga uprawnień administratora.',
    };
  }

  const trimmed = ruleName.trim();
  if (!trimmed) {
    return { success: false, message: 'Nie podano nazwy reguły QoS.' };
  }

  const script = `Remove-NetQosPolicy -Name '${escapePsSingle(trimmed)}' -Confirm:$false -ErrorAction Stop`;
  const res = await runPowerShell(script, 10000);
  if (!res.ok) {
    return {
      success: false,
      message: `Nie udało się usunąć reguły QoS „${trimmed}”: ${res.stderr || 'błąd systemu'}`,
    };
  }

  qosRulesCache = null;
  const msg = `Usunięto regułę QoS „${trimmed}”.`;
  await addActionLog({
    module: 'network',
    action: 'Usunięto regułę QoS',
    status: 'info',
    details: msg,
  }).catch(() => {});

  return { success: true, message: msg };
}

export async function flushDns(): Promise<ActionResult> {
  const res = await runExe('ipconfig.exe', ['/flushdns'], 8000);
  if (!res.ok) {
    return {
      success: false,
      message: `Nie udało się wyczyścić pamięci podręcznej DNS: ${res.stderr || 'błąd'}`,
    };
  }

  await addActionLog({
    module: 'network',
    action: 'Wyczyszczono pamięć DNS',
    status: 'success',
    details: 'ipconfig /flushdns',
  }).catch(() => {});

  return {
    success: true,
    message: 'Pamięć podręczna DNS została pomyślnie wyczyszczona.',
  };
}

export async function resetNetworkStack(): Promise<ActionResult> {
  const admin = await getAdminStatus().catch(() => ({ isAdmin: false }));
  if (!admin.isAdmin) {
    return {
      success: false,
      requiresAdmin: true,
      message: 'Reset stosu sieciowego (Winsock + TCP/IP) wymaga uprawnień administratora.',
    };
  }

  const winsock = await runExe('netsh.exe', ['winsock', 'reset'], 15000);
  const tcpip = await runExe('netsh.exe', ['int', 'ip', 'reset'], 15000);
  await runExe('ipconfig.exe', ['/flushdns'], 8000);

  const ok = winsock.ok || tcpip.ok;
  if (ok) {
    invalidateNetworkCaches();
  }
  const msg = ok
    ? 'Zresetowano stos sieciowy Winsock i TCP/IP. Uruchom ponownie komputer, aby w pełni zastosować zmiany.'
    : `Nie udało się zresetować stosu sieciowego: ${winsock.stderr || tcpip.stderr}`;

  await addActionLog({
    module: 'network',
    action: 'Reset stosu Winsock / TCP/IP',
    status: ok ? 'success' : 'error',
    details: msg,
  }).catch(() => {});

  return {
    success: ok,
    requiresReboot: ok,
    message: msg,
  };
}

export async function renewIp(): Promise<ActionResult> {
  const release = await runExe('ipconfig.exe', ['/release'], 12000);
  const renew = await runExe('ipconfig.exe', ['/renew'], 25000);

  const ok = renew.ok;
  if (ok) {
    adaptersCache = null;
  }
  const msg = ok
    ? 'Adres IP oraz dzierżawa DHCP zostały pomyślnie odnowione.'
    : `Odnowienie adresu IP nie powiodło się: ${renew.stderr || release.stderr || 'sprawdź połączenie sieciowe'}`;

  await addActionLog({
    module: 'network',
    action: 'Odnowienie adresu IP',
    status: ok ? 'success' : 'warning',
    details: msg,
  }).catch(() => {});

  return {
    success: ok,
    message: msg,
  };
}

// ============================================================================
// Hosts-File Telemetry Blocker (Strictly Fenced Block — Safe for WU/Store/Games)
// ============================================================================

const HOSTS_START_MARKER = '# >>> FPSMAX TELEMETRY BLOCK START';
const HOSTS_END_MARKER = '# <<< FPSMAX TELEMETRY BLOCK END';

const TELEMETRY_BLOCK_DOMAINS: string[] = [
  'vortex.data.microsoft.com',
  'vortex-win.data.microsoft.com',
  'vortex-sandbox.data.microsoft.com',
  'telecommand.telemetry.microsoft.com',
  'telecommand.telemetry.microsoft.com.nsatc.net',
  'oca.telemetry.microsoft.com',
  'oca.telemetry.microsoft.com.nsatc.net',
  'sqm.telemetry.microsoft.com',
  'sqm.telemetry.microsoft.com.nsatc.net',
  'watson.telemetry.microsoft.com',
  'watson.telemetry.microsoft.com.nsatc.net',
  'watson.ppe.telemetry.microsoft.com',
  'watson.microsoft.com',
  'watson.live.com',
  'survey.watson.microsoft.com',
  'redir.metaservices.microsoft.com',
  'choice.microsoft.com',
  'choice.microsoft.com.nsatc.net',
  'df.telemetry.microsoft.com',
  'reports.wes.df.telemetry.microsoft.com',
  'wes.df.telemetry.microsoft.com',
  'services.wes.df.telemetry.microsoft.com',
  'sqm.df.telemetry.microsoft.com',
  'telemetry.microsoft.com',
  'telemetry.appex.bing.net',
  'telemetry.urs.microsoft.com',
  'settings-sandbox.data.microsoft.com',
  'diagnostics.support.microsoft.com',
  'feedback.windows.com',
  'feedback.microsoft-hohm.com',
  'feedback.search.microsoft.com',
  'statsfe1.ws.microsoft.com',
  'statsfe2.ws.microsoft.com',
  'compatexchange.cloudapp.net',
  'rad.msn.com',
  'ads.msn.com',
  'ads1.msn.com',
  'a.ads1.msn.com',
  'a.ads2.msn.com',
];

function getHostsFilePath(): string {
  const sysRoot = process.env.SYSTEMROOT || 'C:\\Windows';
  return path.join(sysRoot, 'System32', 'drivers', 'etc', 'hosts');
}

function getHostsBackupFilePath(): string {
  const base = app?.getPath
    ? path.join(app.getPath('appData'), 'FPSMAX')
    : path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'FPSMAX');
  if (!fs.existsSync(base)) {
    fs.mkdirSync(base, { recursive: true });
  }
  return path.join(base, 'hosts.original.backup');
}

function stripFpsmaxHostsBlock(content: string): string {
  const startIdx = content.indexOf(HOSTS_START_MARKER);
  const endIdx = content.indexOf(HOSTS_END_MARKER);
  if (startIdx < 0 || endIdx < 0 || endIdx < startIdx) {
    return content;
  }
  const before = content.slice(0, startIdx).replace(/[\r\n]+$/, '');
  const after = content.slice(endIdx + HOSTS_END_MARKER.length).replace(/^[\r\n]+/, '');
  if (!after) return before ? `${before}\r\n` : '';
  return `${before}\r\n\r\n${after}`;
}

export async function getHostsBlockerStatus(): Promise<HostsBlockerStatus> {
  const hostsPath = getHostsFilePath();
  try {
    const content = await fsp.readFile(hostsPath, 'utf-8');
    const startIdx = content.indexOf(HOSTS_START_MARKER);
    const endIdx = content.indexOf(HOSTS_END_MARKER);
    if (startIdx < 0 || endIdx < 0 || endIdx < startIdx) {
      return { enabled: false, blockedDomainsCount: 0 };
    }

    const block = content.slice(startIdx, endIdx + HOSTS_END_MARKER.length);
    const lines = block.split(/\r?\n/);
    let count = 0;
    let lastUpdated: string | undefined;

    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('0.0.0.0 ')) {
        count += 1;
      } else if (trimmed.startsWith('# Updated:')) {
        lastUpdated = trimmed.slice('# Updated:'.length).trim();
      }
    }

    return {
      enabled: count > 0,
      blockedDomainsCount: count,
      lastUpdated,
    };
  } catch {
    return { enabled: false, blockedDomainsCount: 0 };
  }
}

export async function setHostsBlocker(enabled: boolean): Promise<ActionResult> {
  const admin = await getAdminStatus().catch(() => ({ isAdmin: false }));
  if (!admin.isAdmin) {
    return {
      success: false,
      requiresAdmin: true,
      message: 'Modyfikacja pliku Hosts (blokada telemetrii) wymaga uprawnień administratora.',
    };
  }

  const hostsPath = getHostsFilePath();
  const prevStatus = await getHostsBlockerStatus();

  let currentContent = '';
  try {
    currentContent = await fsp.readFile(hostsPath, 'utf-8');
  } catch (err: unknown) {
    // Only a missing file may be treated as empty: anything else would wipe the user's own entries
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      return {
        success: false,
        message: 'Nie udało się odczytać pliku Hosts, więc nie został zmieniony.',
      };
    }
  }

  // Save a pristine copy of the original hosts file (without FPSMAX fence) once
  const backupPath = getHostsBackupFilePath();
  if (!fs.existsSync(backupPath)) {
    try {
      await fsp.writeFile(backupPath, stripFpsmaxHostsBlock(currentContent), 'utf-8');
    } catch {
      // Non-fatal
    }
  }

  await recordBackup({
    type: 'network',
    targetId: 'hosts-telemetry-blocker',
    label: 'Blokada telemetrii (plik Hosts)',
    description: `Poprzedni stan: ${prevStatus.enabled ? `Włączona (${prevStatus.blockedDomainsCount} domen)` : 'Wyłączona'}`,
    previousState: { enabled: prevStatus.enabled, backupPath },
  }).catch(() => {});

  const cleaned = stripFpsmaxHostsBlock(currentContent).replace(/[\r\n]+$/, '');
  let nextContent: string;

  if (enabled) {
    const updatedAt = new Date().toISOString();
    const blockLines = [
      HOSTS_START_MARKER,
      `# Updated: ${updatedAt}`,
      '# Bezpieczna lista domen telemetrii Windows (nie blokuje WU, Xbox ani Sklepu)',
      ...TELEMETRY_BLOCK_DOMAINS.map((d) => `0.0.0.0 ${d}`),
      HOSTS_END_MARKER,
    ];
    nextContent = cleaned
      ? `${cleaned}\r\n\r\n${blockLines.join('\r\n')}\r\n`
      : `${blockLines.join('\r\n')}\r\n`;
  } else {
    nextContent = cleaned ? `${cleaned}\r\n` : '';
  }

  try {
    await fsp.writeFile(hostsPath, nextContent, 'utf-8');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'odmowa dostępu';
    return {
      success: false,
      requiresAdmin: true,
      message: `Nie udało się zapisać pliku Hosts (${msg}). Sprawdź uprawnienia lub ochronę antywirusową pliku hosts.`,
    };
  }

  await runExe('ipconfig.exe', ['/flushdns'], 5000);
  adaptersCache = null;

  const message = enabled
    ? `Włączono blokadę telemetrii w pliku Hosts (${TELEMETRY_BLOCK_DOMAINS.length} domen, własne wpisy zachowane).`
    : 'Wyłączono blokadę telemetrii FPSMAX w pliku Hosts (własne wpisy zachowane).';

  await addActionLog({
    module: 'network',
    action: enabled ? 'Włączono blokadę telemetrii Hosts' : 'Wyłączono blokadę telemetrii Hosts',
    status: 'success',
    details: message,
  }).catch(() => {});

  return { success: true, message };
}

// ============================================================================
// Custom Host Ping & Optimal MTU Discovery
// ============================================================================

function sanitizeHostInput(raw: string): string | null {
  const cleaned = raw.trim();
  if (!cleaned || cleaned.startsWith('-') || cleaned.endsWith('-')) return null;
  if (!/^[a-zA-Z0-9.-]{1,253}$/.test(cleaned)) return null;
  if (cleaned.includes('..')) return null;
  return cleaned;
}

export async function pingCustomHost(host: string): Promise<CustomPingResult> {
  const cleanHost = sanitizeHostInput(host);
  if (!cleanHost) {
    return {
      host: host.trim(),
      reachable: false,
      avgMs: null,
      minMs: null,
      maxMs: null,
      jitterMs: null,
      packetLoss: 100,
    };
  }

  const probeCount = 4;
  const res = await runExe(
    'ping.exe',
    ['-n', String(probeCount), '-w', '1500', cleanHost],
    10000
  );

  const output = res.stdout;
  const samples: number[] = [];
  if (output) {
    const regex = /(?:time|czas|zeit|temps)\s*([=<])\s*(\d+(?:[.,]\d+)?)\s*ms/gi;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(output)) !== null) {
      const val = match[1] === '<' ? 0.5 : Number(match[2].replace(',', '.'));
      if (Number.isFinite(val)) {
        samples.push(val);
      }
    }
  }

  const received = samples.length;
  const packetLoss = Math.round(((probeCount - received) / probeCount) * 100);

  if (received === 0) {
    return {
      host: cleanHost,
      reachable: false,
      avgMs: null,
      minMs: null,
      maxMs: null,
      jitterMs: null,
      packetLoss: 100,
    };
  }

  const avgMs = Math.round((samples.reduce((a, b) => a + b, 0) / received) * 10) / 10;
  const minMs = Math.round(Math.min(...samples) * 10) / 10;
  const maxMs = Math.round(Math.max(...samples) * 10) / 10;

  let jitterMs = 0;
  if (received > 1) {
    let diffSum = 0;
    for (let i = 1; i < received; i++) {
      diffSum += Math.abs(samples[i] - samples[i - 1]);
    }
    jitterMs = Math.round((diffSum / (received - 1)) * 10) / 10;
  }

  return {
    host: cleanHost,
    reachable: true,
    avgMs,
    minMs,
    maxMs,
    jitterMs,
    packetLoss,
  };
}

async function pingMtuPayloadFits(host: string, payloadBytes: number): Promise<boolean> {
  const res = await runExe(
    'ping.exe',
    ['-n', '1', '-f', '-l', String(payloadBytes), '-w', '1200', host],
    4000
  );
  if (!res.ok) return false;
  const out = res.stdout;
  if (/fragment|defragment|too big|za duży|za duzy|100%\s*(?:loss|strat)/i.test(out)) {
    return false;
  }
  return /(?:time|czas|zeit|temps)\s*[=<]\s*\d+/i.test(out) || /TTL=\d+/i.test(out);
}

export async function testOptimalMtu(host = '1.1.1.1'): Promise<MtuTestResult> {
  const cleanHost = sanitizeHostInput(host || '1.1.1.1');
  if (!cleanHost) {
    return {
      host,
      optimalMtu: null,
      maxPayloadBytes: null,
      status: 'error',
      message: 'Nieprawidłowy adres hosta do testu MTU (dozwolone wyłącznie domeny i adresy IP).',
    };
  }

  const minPayload = 1200;
  const maxPayload = 1472;

  // Verify basic reachability at minimum payload
  const baseFits = await pingMtuPayloadFits(cleanHost, minPayload);
  if (!baseFits) {
    return {
      host: cleanHost,
      optimalMtu: null,
      maxPayloadBytes: null,
      status: 'error',
      message: `Host ${cleanHost} nie odpowiada na pakiety ICMP — nie można zmierzyć optymalnego MTU.`,
    };
  }

  // Fast path: check standard Ethernet 1500 MTU (1472 payload + 28 header) first
  let bestPayload = minPayload;
  if (await pingMtuPayloadFits(cleanHost, maxPayload)) {
    bestPayload = maxPayload;
  } else {
    let lo = minPayload;
    let hi = maxPayload - 1;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (await pingMtuPayloadFits(cleanHost, mid)) {
        bestPayload = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
  }

  const optimalMtu = bestPayload + 28;
  const isOptimal = optimalMtu >= 1492;
  const status: MtuTestResult['status'] = isOptimal ? 'optimal' : 'suboptimal';

  const message = isOptimal
    ? `Optymalne MTU: ${optimalMtu} (maks. payload bez fragmentacji: ${bestPayload} B + 28 B nagłówka). Twoje łącze obsługuje pełny standard ${optimalMtu === 1500 ? 'Ethernet 1500' : 'PPPoE 1492'}.`
    : `Wykryto obniżone MTU: ${optimalMtu} (maks. payload: ${bestPayload} B + 28 B nagłówka) — prawdopodobnie przez tunel VPN lub ograniczenia routera/ISP.`;

  return {
    host: cleanHost,
    optimalMtu,
    maxPayloadBytes: bestPayload,
    status,
    message,
  };
}
