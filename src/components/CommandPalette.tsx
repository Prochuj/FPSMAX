import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Bot,
  Check,
  Cpu,
  Crosshair,
  Download,
  Gamepad2,
  Gauge,
  HardDrive,
  Layers,
  MemoryStick,
  Palette,
  RefreshCw,
  ScanSearch,
  Search,
  Settings,
  Shield,
  Sliders,
  Wand2,
  Wifi,
  Wrench,
  Zap,
} from 'lucide-react';
import { GAMING_TWEAKS, THEMES } from '../shared/tweaks-catalog';
import type { ThemeId } from '../shared/types';
import { cn } from '../lib/format';
import type { NavSectionId } from './Sidebar';

export type PaletteActionId =
  | 'smart-scan'
  | 'boost-ram'
  | 'clean-shaders'
  | 'benchmark-dns'
  | 'restore-point'
  | 'toggle-overlay'
  | 'restart-explorer'
  | 'open-wizard';

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  activeTheme: ThemeId;
  overlayVisible: boolean;
  onNavigate: (page: NavSectionId, subTab?: string, searchHint?: string) => void;
  onRunAction: (actionId: PaletteActionId) => void;
  onThemeChange: (themeId: ThemeId) => void;
}

interface CommandItem {
  id: string;
  group: 'Szybkie akcje' | 'Nawigacja i moduły' | 'Optymalizacje' | 'Motywy';
  title: string;
  subtitle?: string;
  keywords: string;
  icon: React.ComponentType<{ className?: string }>;
  swatchHex?: string;
  active?: boolean;
  shortcut?: string;
  onSelect: () => void;
}

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ł/g, 'l');
}

function fuzzyMatch(haystack: string, query: string): boolean {
  if (!query) return true;
  const h = normalizeText(haystack);
  const tokens = normalizeText(query).split(/\s+/).filter(Boolean);
  return tokens.every((tok) => h.includes(tok));
}

export function CommandPalette({
  open,
  onClose,
  activeTheme,
  overlayVisible,
  onNavigate,
  onRunAction,
  onThemeChange,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const items = useMemo<CommandItem[]>(() => {
    const actions: CommandItem[] = [
      {
        id: 'act-smart-scan',
        group: 'Szybkie akcje',
        title: 'Inteligentny Skan',
        subtitle: 'Sprawdź wydajność, śmieci, ping i bezpieczeństwo',
        keywords: 'smart scan inteligentny skan analiza audyt',
        icon: ScanSearch,
        onSelect: () => onRunAction('smart-scan'),
      },
      {
        id: 'act-boost-ram',
        group: 'Szybkie akcje',
        title: 'Oczyść pamięć RAM',
        subtitle: 'Natychmiast zwolnij nieaktywną pamięć operacyjną',
        keywords: 'ram pamiec oczysc zwolnij boost',
        icon: MemoryStick,
        onSelect: () => onRunAction('boost-ram'),
      },
      {
        id: 'act-clean-shaders',
        group: 'Szybkie akcje',
        title: 'Wyczyść Shadery GPU',
        subtitle: 'Usuń stary cache DirectX, NVIDIA i AMD',
        keywords: 'shadery gpu cache directx nvidia amd stutter',
        icon: Layers,
        onSelect: () => onRunAction('clean-shaders'),
      },
      {
        id: 'act-dns-bench',
        group: 'Szybkie akcje',
        title: 'Zmierz najszybszy DNS',
        subtitle: 'Przejdź do testu serwerów Cloudflare, Google i Quad9',
        keywords: 'dns benchmark ping internet najszybszy',
        icon: Wifi,
        onSelect: () => onRunAction('benchmark-dns'),
      },
      {
        id: 'act-restore-point',
        group: 'Szybkie akcje',
        title: 'Utwórz punkt przywracania Windows',
        subtitle: 'Zapisz bezpieczny punkt powrotu przed zmianami',
        keywords: 'punkt przywracania backup kopia bezpieczenstwo',
        icon: Shield,
        onSelect: () => onRunAction('restore-point'),
      },
      {
        id: 'act-overlay',
        group: 'Szybkie akcje',
        title: overlayVisible ? 'Wyłącz nakładkę w grach' : 'Włącz nakładkę w grach',
        subtitle: 'Pasek HUD i celownik ekranowy',
        keywords: 'nakladka overlay hud crosshair celownik alt+i',
        icon: Crosshair,
        onSelect: () => onRunAction('toggle-overlay'),
      },
      {
        id: 'act-explorer',
        group: 'Szybkie akcje',
        title: 'Restart Eksploratora Windows',
        subtitle: 'Odśwież pasek zadań i powłokę systemu',
        keywords: 'explorer eksplorator restart pasek zadan ratunek',
        icon: RefreshCw,
        onSelect: () => onRunAction('restart-explorer'),
      },
      {
        id: 'act-winget-upgrade',
        group: 'Szybkie akcje',
        title: 'Aktualizuj wszystkie programy (WinGet)',
        subtitle: 'Otwórz menedżer WinGet i zaktualizuj przestarzałe aplikacje',
        keywords: 'winget upgrade aktualizuj programy aplikacje winutil',
        icon: Download,
        onSelect: () => onNavigate('apps', 'apps'),
      },
      {
        id: 'act-disable-ai',
        group: 'Szybkie akcje',
        title: 'Wyłącz Windows AI i Copilot',
        subtitle: 'Filtruj optymalizacje Copilot, Recall, Edge/Paint/Notatnik AI i Bing',
        keywords: 'windows ai copilot recall bing widzet widgets bloat',
        icon: Bot,
        onSelect: () => onNavigate('gaming', 'tweaks', '__cat:ai'),
      },
      {
        id: 'act-wizard',
        group: 'Szybkie akcje',
        title: 'Kreator konfiguracji',
        subtitle: 'Dobierz cel optymalizacji w 2 krokach',
        keywords: 'kreator wizard start konfiguracja cel',
        icon: Wand2,
        onSelect: () => onRunAction('open-wizard'),
      },
    ];

    const navItems: CommandItem[] = [
      {
        id: 'nav-dashboard',
        group: 'Nawigacja i moduły',
        title: 'Pulpit',
        subtitle: 'Inteligentny Skan, kondycja PC i telemetria',
        keywords: 'pulpit dashboard start home',
        icon: Gauge,
        shortcut: 'Ctrl+1',
        onSelect: () => onNavigate('dashboard'),
      },
      {
        id: 'nav-fps',
        group: 'Nawigacja i moduły',
        title: 'Płynność',
        subtitle: 'FPS na żywo, test zmiany i historia sesji',
        keywords: 'benchmark fps plynnosc klatki frametime 1% low test porownanie historia',
        icon: Activity,
        shortcut: 'Ctrl+2',
        onSelect: () => onNavigate('fps'),
      },
      {
        id: 'nav-gaming',
        group: 'Nawigacja i moduły',
        title: 'Gry i FPS — Optymalizacje',
        subtitle: 'Ustawienia Windows z oceną, czy coś dają',
        keywords: 'gry fps tweaki optymalizacje windows ai copilot msi',
        icon: Gamepad2,
        shortcut: 'Ctrl+3',
        onSelect: () => onNavigate('gaming', 'tweaks'),
      },
      {
        id: 'nav-games-lib',
        group: 'Nawigacja i moduły',
        title: 'Biblioteka gier',
        subtitle: 'Wykryte gry Steam, Epic, GOG i Riot',
        keywords: 'biblioteka gier steam epic riot launch options cs2 valorant',
        icon: Gamepad2,
        onSelect: () => onNavigate('gaming', 'games'),
      },
      {
        id: 'nav-autoboost',
        group: 'Nawigacja i moduły',
        title: 'Auto-Boost',
        subtitle: 'Automatyczne przyspieszanie gier i timer 0.5 ms',
        keywords: 'auto boost timer 0.5ms',
        icon: Crosshair,
        onSelect: () => onNavigate('gaming', 'autoboost'),
      },
      {
        id: 'nav-steam',
        group: 'Nawigacja i moduły',
        title: 'Interfejs Steam',
        subtitle: 'Wyłączanie okien Steam ręcznie lub na czas gry',
        keywords: 'steam webhelper steamwebhelper interfejs okna ram czat',
        icon: Gamepad2,
        onSelect: () => onNavigate('gaming', 'steam'),
      },
      {
        id: 'nav-rules',
        group: 'Nawigacja i moduły',
        title: 'Reguły programów',
        subtitle: 'Priorytet CPU, dysku i GPU oraz rdzenie dla wybranego programu',
        keywords: 'priorytet rdzenie cpu sets affinity ccd smt ht processx proces',
        icon: Cpu,
        onSelect: () => onNavigate('gaming', 'rules'),
      },
      {
        id: 'nav-overlay',
        group: 'Nawigacja i moduły',
        title: 'Nakładka i celownik',
        subtitle: 'Pasek wydajności i celownik ekranowy w grze',
        keywords: 'nakladka hud celownik crosshair overlay',
        icon: Crosshair,
        onSelect: () => onNavigate('gaming', 'overlay'),
      },
      {
        id: 'nav-mouse',
        group: 'Nawigacja i moduły',
        title: 'Czułość myszy',
        subtitle: 'Kalkulator cm/360° i eDPI',
        keywords: 'czulosc myszy cm 360 edpi dpi sens',
        icon: Crosshair,
        onSelect: () => onNavigate('gaming', 'mouse'),
      },
      {
        id: 'nav-debloat',
        group: 'Nawigacja i moduły',
        title: 'Zbędne aplikacje Windows',
        subtitle: 'Usuń preinstalowane aplikacje',
        keywords: 'debloat zbedne aplikacje bloatware usun',
        icon: HardDrive,
        onSelect: () => onNavigate('apps', 'debloat'),
      },
      {
        id: 'nav-storage',
        group: 'Nawigacja i moduły',
        title: 'Dysk — Czyszczenie śmieci',
        subtitle: 'TEMP, shadery GPU, przeglądarki i launchery',
        keywords: 'dysk miejsce czyszczenie smieci temp',
        icon: HardDrive,
        shortcut: 'Ctrl+6',
        onSelect: () => onNavigate('storage', 'clean'),
      },
      {
        id: 'nav-storage-analyze',
        group: 'Nawigacja i moduły',
        title: 'Duże pliki i Duplikaty',
        subtitle: 'Znajdź największe pliki i powielone kopie na dysku',
        keywords: 'duze pliki duplikaty analizator dysku',
        icon: HardDrive,
        onSelect: () => onNavigate('storage', 'analyze'),
      },
      {
        id: 'nav-storage-apps',
        group: 'Nawigacja i moduły',
        title: 'Aplikacje (WinGet) — Instalator i aktualizacje',
        subtitle: 'Instaluj gry, narzędzia i runtime jednym kliknięciem + WinGet Upgrade',
        keywords: 'winget aplikacje instalator steam discord obs afterburner aktualizacje winutil',
        icon: Download,
        onSelect: () => onNavigate('apps', 'apps'),
      },
      {
        id: 'nav-storage-uninstall',
        group: 'Nawigacja i moduły',
        title: 'Deinstalator programów',
        subtitle: 'Usuwanie aplikacji wraz ze skanowaniem pozostałości',
        keywords: 'deinstalator odinstaluj programy pozostalosci',
        icon: HardDrive,
        onSelect: () => onNavigate('apps', 'uninstall'),
      },
      {
        id: 'nav-storage-smart',
        group: 'Nawigacja i moduły',
        title: 'Kondycja dysków (SMART)',
        subtitle: 'Temperatura, zużycie SSD/NVMe i optymalizacja TRIM',
        keywords: 'smart kondycja dysku ssd nvme trim temperatura',
        icon: HardDrive,
        onSelect: () => onNavigate('storage', 'health'),
      },
      {
        id: 'nav-network',
        group: 'Nawigacja i moduły',
        title: 'Internet — Ping i Stabilność',
        subtitle: 'Test serwerów gamingowych EU, jitter i utrata pakietów',
        keywords: 'internet ping siec jitter utrata pakietow',
        icon: Wifi,
        shortcut: 'Ctrl+4',
        onSelect: () => onNavigate('network', 'ping'),
      },
      {
        id: 'nav-network-dns',
        group: 'Nawigacja i moduły',
        title: 'Przełącznik DNS',
        subtitle: 'Cloudflare 1.1.1.1, Google, Quad9, AdGuard',
        keywords: 'dns cloudflare google adguard quad9',
        icon: Wifi,
        onSelect: () => onNavigate('network', 'dns'),
      },
      {
        id: 'nav-network-ping-mtu',
        group: 'Nawigacja i moduły',
        title: 'Własny test Ping i MTU',
        subtitle: 'Sprawdź dowolny adres IP/domenę i znajdź optymalne MTU',
        keywords: 'ping mtu wlasny host ip serwer gry internet',
        icon: Activity,
        onSelect: () => onNavigate('network', 'ping'),
      },
      {
        id: 'nav-network-tweaks',
        group: 'Nawigacja i moduły',
        title: 'Blokada telemetrii (Hosts) i Optymalizacje TCP/QoS',
        subtitle: 'Plik Hosts przeciw telemetrii, Nagle, IPv4, Teredo i DSCP 46',
        keywords: 'tcp qos nagle dscp siec hosts blokada telemetrii reklamy ipv4 teredo',
        icon: Wifi,
        onSelect: () => onNavigate('network', 'tweaks'),
      },
      {
        id: 'nav-system-startup',
        group: 'Nawigacja i moduły',
        title: 'System — Autostart',
        subtitle: 'Zarządzaj programami uruchamianymi z Windows',
        keywords: 'system autostart uruchamianie start',
        icon: Cpu,
        shortcut: 'Ctrl+5',
        onSelect: () => onNavigate('system', 'startup'),
      },
      {
        id: 'nav-system-proc',
        group: 'Nawigacja i moduły',
        title: 'Procesy i pamięć RAM',
        subtitle: 'Najwięksi pożeracze RAM i kontrola procesów',
        keywords: 'procesy ram menedzer zadan pamiec',
        icon: Cpu,
        onSelect: () => onNavigate('system', 'processes'),
      },
      {
        id: 'nav-system-cleanup',
        group: 'Nawigacja i moduły',
        title: 'Zamykanie w tle — Aktualizatory i ciężkie procesy',
        subtitle: 'Zamknij zbędne aktualizatory i aplikacje w tle przed grą + oczyść RAM',
        keywords: 'zamykanie w tle aktualizatory updatery procesy ram zamknij batch kill',
        icon: Cpu,
        onSelect: () => onNavigate('system', 'cleanup'),
      },
      {
        id: 'nav-system-tasks',
        group: 'Nawigacja i moduły',
        title: 'Zadania telemetrii harmonogramu',
        subtitle: 'Wyłącz bezpiecznie 11 okresowych zadań diagnostycznych Microsoft',
        keywords: 'zadania harmonogram telemetria scheduled tasks ceip appraiser uslugi',
        icon: Cpu,
        onSelect: () => onNavigate('system', 'services'),
      },
      {
        id: 'nav-system-bios',
        group: 'Nawigacja i moduły',
        title: 'BIOS / UEFI i Monitor GPU',
        subtitle: 'Secure Boot, TPM 2.0, Anti-Cheat, XMP i live GPU',
        keywords: 'bios uefi secure boot tpm vanguard anti-cheat gpu xmp vbs',
        icon: Cpu,
        onSelect: () => onNavigate('system', 'bios'),
      },
      {
        id: 'nav-safety',
        group: 'Nawigacja i moduły',
        title: 'Bezpieczeństwo — Kopie zapasowe',
        subtitle: 'Historia zmian, punkt przywracania i Watchdog',
        keywords: 'bezpieczenstwo kopie zapasowe przywracanie backup watchdog',
        icon: Shield,
        shortcut: 'Ctrl+8',
        onSelect: () => onNavigate('safety', 'backups'),
      },
      {
        id: 'nav-safety-wu-reset',
        group: 'Nawigacja i moduły',
        title: 'Reset Windows Update i Naprawa WinGet',
        subtitle: 'Zestaw ratunkowy: SFC, DISM, reset Windows Update i naprawa WinGet',
        keywords: 'reset windows update naprawa winget sfc dism ratunek',
        icon: Wrench,
        onSelect: () => onNavigate('safety', 'rescue'),
      },
      {
        id: 'nav-safety-panels',
        group: 'Nawigacja i moduły',
        title: 'Klasyczne panele Windows',
        subtitle: 'Szybkie skróty do ncpa.cpl, powercfg.cpl, mmsys.cpl, appwiz.cpl i sysdm.cpl',
        keywords: 'klasyczne panele panel sterowania ncpa powercfg mmsys appwiz sysdm',
        icon: Sliders,
        onSelect: () => onNavigate('safety', 'rescue'),
      },
      {
        id: 'nav-safety-settings',
        group: 'Nawigacja i moduły',
        title: 'Ustawienia',
        subtitle: 'Autostart, motyw, skróty klawiszowe i profil',
        keywords: 'motywy wyglad ustawienia szklo glass',
        icon: Settings,
        shortcut: 'Ctrl+9',
        onSelect: () => onNavigate('settings', 'general'),
      },
    ];

    const tweakItems: CommandItem[] = GAMING_TWEAKS.map((tweak) => ({
      id: `tweak-${tweak.id}`,
      group: 'Optymalizacje',
      title: tweak.name,
      subtitle: tweak.sourceRef
        ? `${tweak.benefitBadge} · ${tweak.sourceRef}`
        : tweak.benefitBadge,
      keywords: `${tweak.name} ${tweak.description} ${tweak.benefitBadge} ${tweak.category} ${tweak.technicalDetails ?? ''} ${tweak.sourceRef ?? ''}`,
      icon: Zap,
      onSelect: () => onNavigate('gaming', 'tweaks', tweak.name),
    }));

    const themeItems: CommandItem[] = THEMES.map((t) => ({
      id: `theme-${t.id}`,
      group: 'Motywy',
      title: `Motyw: ${t.name}`,
      subtitle: t.description,
      keywords: `motyw theme kolor ${t.name} ${t.id}`,
      icon: Palette,
      swatchHex: t.accentHex,
      active: activeTheme === t.id,
      onSelect: () => onThemeChange(t.id),
    }));

    return [...actions, ...navItems, ...tweakItems, ...themeItems];
  }, [activeTheme, overlayVisible, onNavigate, onRunAction, onThemeChange]);

  const filtered = useMemo(() => {
    const q = query.trim();
    if (!q) {
      // Show curated default overview (all Quick Actions, top Navigation, all 5 Themes)
      return items.filter((item) => item.group !== 'Optymalizacje');
    }
    return items.filter((item) =>
      fuzzyMatch(`${item.title} ${item.subtitle ?? ''} ${item.keywords}`, q)
    );
  }, [items, query]);

  const grouped = useMemo(() => {
    const order: CommandItem['group'][] = [
      'Szybkie akcje',
      'Nawigacja i moduły',
      'Optymalizacje',
      'Motywy',
    ];
    return order
      .map((groupName) => ({
        groupName,
        entries: filtered.filter((item) => item.group === groupName),
      }))
      .filter((g) => g.entries.length > 0);
  }, [filtered]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setSelectedIndex(0);
    const id = window.setTimeout(() => {
      inputRef.current?.focus();
    }, 10);
    return () => window.clearTimeout(id);
  }, [open]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  useEffect(() => {
    const el = itemRefs.current[selectedIndex];
    if (el) {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [selectedIndex]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedIndex((prev) =>
          filtered.length === 0 ? 0 : (prev + 1) % filtered.length
        );
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedIndex((prev) =>
          filtered.length === 0
            ? 0
            : (prev - 1 + filtered.length) % filtered.length
        );
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const item = filtered[selectedIndex];
        if (item) {
          onClose();
          item.onSelect();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, filtered, selectedIndex, onClose]);

  if (!open) return null;

  let flatCursor = 0;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/65 backdrop-blur-sm px-4 pt-[11vh]"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Paleta poleceń"
    >
      <div
        className="animate-modal-enter flex w-full max-w-2xl flex-col overflow-hidden rounded-2xl glass-strong"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Search Header */}
        <div className="flex items-center gap-3 border-b border-[var(--border-subtle)] px-5 py-4">
          <Search className="h-5 w-5 shrink-0 text-[var(--text-muted)]" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Szukaj akcji, modułu, optymalizacji lub motywu…"
            className="flex-1 bg-transparent text-[15px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
          />
          <kbd className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 font-mono-nums text-xs text-[var(--text-muted)]">
            Esc
          </kbd>
        </div>

        {/* Results */}
        <div className="max-h-[58vh] overflow-y-auto p-2.5">
          {grouped.length === 0 ? (
            <div className="py-12 text-center text-sm text-[var(--text-muted)]">
              Brak wyników dla „{query}”.
            </div>
          ) : (
            grouped.map((section) => (
              <div key={section.groupName} className="mb-2 last:mb-0">
                <div className="px-3 py-2 text-xs font-medium text-[var(--text-muted)]">
                  {section.groupName}
                </div>
                <div className="flex flex-col gap-0.5">
                  {section.entries.map((item) => {
                    const idx = flatCursor;
                    flatCursor += 1;
                    const Icon = item.icon;
                    const isSelected = idx === selectedIndex;

                    return (
                      <button
                        key={item.id}
                        ref={(el) => {
                          itemRefs.current[idx] = el;
                        }}
                        type="button"
                        onMouseEnter={() => setSelectedIndex(idx)}
                        onClick={() => {
                          onClose();
                          item.onSelect();
                        }}
                        className={cn(
                          'flex w-full items-center justify-between gap-3 rounded-xl px-3.5 py-2.5 text-left transition-colors duration-100',
                          isSelected
                            ? 'bg-white/[0.07] text-[var(--text-primary)]'
                            : 'text-[var(--text-secondary)] hover:bg-white/[0.04]'
                        )}
                      >
                        <div className="flex min-w-0 items-center gap-3">
                          {item.swatchHex ? (
                            <span
                              className="h-4 w-4 shrink-0 rounded-full border border-white/20"
                              style={{ backgroundColor: item.swatchHex }}
                            />
                          ) : (
                            <Icon
                              className={cn(
                                'h-4 w-4 shrink-0',
                                isSelected
                                  ? 'text-[var(--accent-soft)]'
                                  : 'text-[var(--text-muted)]'
                              )}
                            />
                          )}
                          <div className="min-w-0">
                            <div className="truncate text-sm font-medium text-[var(--text-primary)]">
                              {item.title}
                            </div>
                            {item.subtitle && (
                              <div className="truncate text-xs text-[var(--text-muted)]">
                                {item.subtitle}
                              </div>
                            )}
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-2">
                          {item.active && (
                            <Check className="h-4 w-4 text-[var(--accent-soft)]" />
                          )}
                          {item.shortcut && (
                            <kbd className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 font-mono-nums text-xs text-[var(--text-muted)]">
                              {item.shortcut}
                            </kbd>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>

        {/* Quiet Footer Hints */}
        <div className="flex items-center justify-between border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-5 py-2.5 text-xs text-[var(--text-muted)]">
          <span>↑↓ Nawigacja · Enter Wybierz</span>
          <span>Ctrl+K otwiera z dowolnego miejsca</span>
        </div>
      </div>
    </div>
  );
}
