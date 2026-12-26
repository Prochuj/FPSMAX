// Immutable safety whitelist — NEVER suspend, kill, or tamper with Anti-Cheat or critical Windows processes
export const PROTECTED_PROCESS_BASES = new Set([
  // Anti-cheat drivers & services
  'vgc',
  'vgk',
  'vgtray',
  'easyanticheat',
  'easyanticheat_eos',
  'beservice',
  'bedaisy',
  'faceit',
  'faceitclient',
  'faceitservice',
  'ricochet',
  'punkbuster',
  'pnkbstra',
  'pnkbstrb',
  'xhunter1',
  'mhyprot2',
  'equ8',
  'gameguard',
  'wellbia',
  'nprotect',
  // Critical Windows & shell processes
  'system',
  'idle',
  'registry',
  'smss',
  'csrss',
  'wininit',
  'services',
  'lsass',
  'lsaiso',
  'svchost',
  'fontdrvhost',
  'winlogon',
  'dwm',
  'explorer',
  'sihost',
  'taskhostw',
  'ctfmon',
  'runtimebroker',
  'searchhost',
  'startmenuexperiencehost',
  'shellexperiencehost',
  'audiodg',
  'spoolsv',
  'conhost',
  'wudfhost',
  'dashost',
  'dllhost',
  'msmpeng',
  'securityhealthservice',
  'securityhealthsystray',
  'ntoskrnl',
  'memcompression',
  'powershell',
  'pwsh',
  'cmd',
  // FPSMAX itself
  'fpsmax',
  'electron',
]);

const PROTECTED_PREFIXES = [
  'vgc',
  'vgk',
  'easyanticheat',
  'beservice',
  'bedaisy',
  'faceit',
  'fpsmax',
];

export function isProtectedProcess(exeName: string): boolean {
  const base = exeName.trim().toLowerCase().replace(/\.exe$/i, '');
  if (!base) return true;
  if (PROTECTED_PROCESS_BASES.has(base)) return true;
  for (const prefix of PROTECTED_PREFIXES) {
    if (base.startsWith(prefix)) return true;
  }
  return false;
}
