import type {
  DebloatAppDefinition,
  DnsPreset,
  GamePresetDefinition,
  ManagedServiceDefinition,
  NetworkTweakDefinition,
  ProfileDefinition,
  TelemetryTaskCatalogItem,
  ThemeDefinition,
  TweakDefinition,
  WingetAppCatalogItem,
} from './types';

// ============================================================================
// 43 Curated, Safe & Reversible Gaming / AI / Windows / Power / Win11 Tweaks
// ============================================================================

export const GAMING_TWEAKS: TweakDefinition[] = [
  // --- Windows AI & Bloat Killer (4) ---
  {
    id: 'disable-windows-copilot',
    name: 'Wyłącz Windows Copilot i Click-to-Do',
    description:
      'Dezaktywuje asystenta Copilot w Windows 11, usuwa przycisk Copilota z paska zadań i wyłącza nakładkę Click-to-Do.',
    category: 'ai',
    evidence: 'cosmetic',
    risk: 'safe',
    requiresAdmin: true,
    recommended: true,
    benefitBadge: 'Zero AI w tle',
    technicalDetails:
      'HKCU/HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsCopilot (TurnOffWindowsCopilot=1), Explorer\\ShowCopilotButton=0, DisableClickToDo=1. Kompromis: brak wbudowanego panelu Copilot.',
    sourceRef: 'optimizerDuck / Win11Debloat',
  },
  {
    id: 'disable-windows-recall',
    name: 'Wyłącz Windows Recall (zrzuty ekranu AI)',
    description:
      'Blokuje systemowe nagrywanie zrzutów aktywności przez Windows Recall za pomocą oficjalnej polityki WindowsAI.',
    category: 'ai',
    evidence: 'cosmetic',
    risk: 'safe',
    requiresAdmin: true,
    recommended: true,
    benefitBadge: 'Prywatność + Dysk',
    technicalDetails:
      'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsAI\\AllowRecallEnablement=0. Zapobiega cyklicznemu wykonywaniu i indeksowaniu zrzutów ekranu na SSD.',
    sourceRef: 'optimizerDuck / Win11Debloat',
  },
  {
    id: 'disable-apps-ai',
    name: 'Wyłącz funkcje AI w Edge, Paint i Notatniku',
    description:
      'Wyłącza pasek boczny Copilot w Edge, generowanie AI w Paint i Notatniku oraz przestawia usługę WSAIFabricSvc w tryb ręczny.',
    category: 'ai',
    evidence: 'cosmetic',
    risk: 'safe',
    requiresAdmin: true,
    recommended: true,
    benefitBadge: 'Lżejsze aplikacje',
    technicalDetails:
      'Polityki Edge (HubsSidebarEnabled=0, CopilotPageContext=0, NewTabPageBingChatEnabled=0, GenAILocalFoundationalModelSettings=1), Paint (DisableCocreator/GenerativeFill/ImageCreator=1), Notepad (DisableAIFeatures=1), usługa WSAIFabricSvc → Manual (bezpieczne dla systemu).',
    sourceRef: 'optimizerDuck / Win11Debloat',
  },
  {
    id: 'disable-bing-widgets',
    name: 'Wyłącz wyszukiwanie Bing w Start i Widżety',
    description:
      'Usuwa zapytania sieciowe Bing z menu Start oraz dezaktywuje panel Widżetów / Wiadomości na pasku zadań.',
    category: 'ai',
    evidence: 'cosmetic',
    risk: 'safe',
    requiresAdmin: true,
    recommended: true,
    benefitBadge: 'Czystszy Start',
    technicalDetails:
      'HKCU\\...\\Explorer (DisableSearchBoxSuggestions=1), Search (BingSearchEnabled=0), HKLM\\SOFTWARE\\Policies\\Microsoft\\Dsh (AllowNewsAndInterests=0), Advanced\\TaskbarDa=0.',
    sourceRef: 'Win11Debloat / WinUtil',
  },

  // --- Power & CPU (5) ---
  {
    id: 'ultimate-power-plan',
    name: 'Plan zasilania „Najwyższa wydajność”',
    description:
      'Aktywuje plan Ultimate Performance (lub Wysoka wydajność), w którym procesor nie zwalnia zegara w przerwach. Na nowych procesorach zysk bywa zerowy, a pobór prądu i temperatura w spoczynku rosną.',
    category: 'power',
    evidence: 'depends',
    risk: 'safe',
    requiresAdmin: true,
    recommended: false,
    benefitBadge: 'Stałe taktowanie CPU',
    technicalDetails:
      'powercfg /duplicatescheme e9a42b02-d5df-448d-aa00-03f14749eb61 i powercfg /setactive. Kompromis: nieco wyższy pobór mocy w spoczynku (na laptopie użyj profilu Zbalansowany).',
    sourceRef: 'WinUtil / optimizerDuck',
  },
  {
    id: 'cpu-core-unparking',
    name: 'Wyłącz parkowanie rdzeni CPU (Core Unparking)',
    description:
      'Trzyma wszystkie rdzenie aktywne (CPMINCORES=100%). Może pomóc na starszych procesorach. Na Ryzenach X3D z dwoma blokami rdzeni szkodzi, bo Windows celowo parkuje tam wolniejszą połowę.',
    category: 'power',
    evidence: 'depends',
    risk: 'safe',
    requiresAdmin: true,
    recommended: false,
    benefitBadge: 'Mniej wybudzeń rdzeni',
    technicalDetails:
      'powercfg /setacvalueindex SCHEME_CURRENT SUB_PROCESSOR CPMINCORES 100. Utrzymuje wszystkie rdzenie gotowe do natychmiastowego obciążenia grą.',
    sourceRef: 'GamingPCSetup / AtlasOS',
  },
  {
    id: 'disable-usb-selective-suspend',
    name: 'Wyłącz wstrzymywanie selektywne USB',
    description:
      'Nie pozwala Windows usypiać portów USB. Pomaga, jeśli mysz, pad lub słuchawki czasem na chwilę zanikają.',
    category: 'power',
    evidence: 'depends',
    risk: 'safe',
    requiresAdmin: true,
    recommended: true,
    benefitBadge: 'Stabilne USB',
    technicalDetails:
      'powercfg /setacvalueindex SCHEME_CURRENT 2a737441-1930-4402-8d77-b2bebba308a3 48e6b7a6-50f5-4782-a5d4-53bb8f07e226 0.',
    sourceRef: 'GamingPCSetup / optimizerDuck',
  },
  {
    id: 'disable-pcie-aspm',
    name: 'Wyłącz oszczędzanie energii PCIe (ASPM)',
    description:
      'Wyłącza oszczędzanie energii magistrali PCIe. Pod obciążeniem łącze i tak pracuje z pełną prędkością, więc zmiana ma sens głównie przy problemach ze stabilnością.',
    category: 'power',
    evidence: 'depends',
    risk: 'safe',
    requiresAdmin: true,
    recommended: false,
    benefitBadge: 'Pełna moc PCIe',
    technicalDetails:
      'powercfg /setacvalueindex SCHEME_CURRENT SUB_PCIEXPRESS ASPM 0. Zapobiega przełączaniu magistrali PCIe w stany niskiego poboru mocy.',
    sourceRef: 'optimizerDuck / AtlasOS',
  },
  {
    id: 'disable-hibernation',
    name: 'Wyłącz Hibernację (zwolnij 6–16 GB na SSD)',
    description:
      'Wyłącza hibernację i usuwa ukryty plik C:\\hiberfil.sys, natychmiast odzyskując gigabajty na dysku systemowym oraz zmniejszając zużycie SSD.',
    category: 'power',
    evidence: 'works',
    risk: 'safe',
    requiresAdmin: true,
    recommended: false,
    benefitBadge: 'Odzyskaj 6–16 GB SSD',
    warning:
      'Na laptopach wyłączenie hibernacji usuwa opcję „Hibernacja” i Szybkie uruchamianie. Na PC stacjonarnym w pełni zalecane.',
    technicalDetails:
      'Wykonuje powercfg /hibernate off (przywracanie: powercfg /hibernate on). Natychmiast zwalnia miejsce zajmowane przez C:\\hiberfil.sys.',
    sourceRef: 'WinUtil / optimizerDuck',
  },

  // --- Gaming & Input Lag (15) ---
  {
    id: 'game-mode',
    name: 'Tryb gry Windows (Game Mode)',
    description:
      'Włącza systemowy Tryb gry: Windows wstrzymuje instalację aktualizacji i część zadań w tle podczas gry. Najwięcej daje na słabszych procesorach.',
    category: 'gaming',
    evidence: 'depends',
    risk: 'safe',
    requiresAdmin: false,
    recommended: true,
    benefitBadge: 'Priorytet dla gier',
    technicalDetails:
      'HKCU\\Software\\Microsoft\\GameBar\\AutoGameModeEnabled=1 oraz AllowAutoGameMode=1.',
    sourceRef: 'Microsoft / WinUtil',
  },
  {
    id: 'disable-game-dvr',
    name: 'Wyłącz Game DVR i nagrywanie w tle',
    description:
      'Wyłącza ciągłe nagrywanie rozgrywki przez Xbox Game Bar. Odciąża kartę graficzną tylko wtedy, gdy nagrywanie w tle było włączone.',
    category: 'gaming',
    evidence: 'depends',
    risk: 'safe',
    requiresAdmin: false,
    recommended: true,
    benefitBadge: 'Bez nagrywania w tle',
    technicalDetails:
      'HKCU\\System\\GameConfigStore\\GameDVR_Enabled=0, HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\GameDVR\\AppCaptureEnabled=0.',
    sourceRef: 'WinUtil / optimizerDuck',
  },
  {
    id: 'hardware-gpu-scheduling',
    name: 'Planowanie GPU przyspieszane sprzętowo (HAGS)',
    description:
      'Przekazuje kolejkowanie zadań karcie graficznej (HwSchMode=2). Wymagane przez DLSS Frame Generation; poza tym różnica w FPS jest zwykle niewielka i zależy od karty oraz sterownika.',
    category: 'gaming',
    evidence: 'depends',
    risk: 'safe',
    requiresAdmin: true,
    requiresReboot: true,
    recommended: true,
    benefitBadge: 'Wymagane przez Frame Gen',
    technicalDetails:
      'HKLM\\SYSTEM\\CurrentControlSet\\Control\\GraphicsDrivers\\HwSchMode=2 (wymagane m.in. do DLSS 3 Frame Generation; wymaga restartu).',
    sourceRef: 'optimizerDuck / GamingPCSetup',
  },
  {
    id: 'mmcss-gaming-priority',
    name: 'Priorytet harmonogramu MMCSS i GPU dla gier',
    description:
      'Zmienia profil Games usługi Multimedia Class Scheduler. Działa tylko w grach, które same zgłaszają się do tej usługi, a większość tego nie robi.',
    category: 'gaming',
    evidence: 'depends',
    risk: 'safe',
    requiresAdmin: true,
    recommended: false,
    benefitBadge: 'Tylko niektóre gry',
    technicalDetails:
      'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Multimedia\\SystemProfile (SystemResponsiveness=10) oraz Tasks\\Games (GPU Priority=8, Priority=6, Scheduling Category=High).',
    sourceRef: 'AtlasOS / optimizerDuck',
  },
  {
    id: 'disable-power-throttling',
    name: 'Wyłącz Power Throttling (EcoQoS)',
    description:
      'Wyłącza Power Throttling. Windows ogranicza w ten sposób programy w tle, a nie grę na pierwszym planie, więc w grach zwykle nic się nie zmienia.',
    category: 'gaming',
    evidence: 'cosmetic',
    risk: 'safe',
    requiresAdmin: true,
    recommended: false,
    benefitBadge: 'Głównie laptopy',
    technicalDetails:
      'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Power\\PowerThrottling\\PowerThrottlingOff=1. Kompromis: nieznacznie wyższe zużycie baterii na laptopach.',
    sourceRef: 'AtlasOS / optimizerDuck',
  },
  {
    id: 'win32-priority-separation',
    name: 'Priorytet okna pierwszoplanowego (Win32PrioritySeparation)',
    description:
      'Ustawia krótkie, zmienne kwanty czasu z przewagą dla aktywnego okna (0x26). Zwykły Windows zachowuje się tak samo od razu po instalacji; zmiana pomaga tylko, gdy inny program to przestawił.',
    category: 'gaming',
    evidence: 'cosmetic',
    risk: 'safe',
    requiresAdmin: true,
    recommended: false,
    benefitBadge: 'Jak domyślnie w Windows',
    technicalDetails:
      'HKLM\\SYSTEM\\CurrentControlSet\\Control\\PriorityControl\\Win32PrioritySeparation=0x26 (38 dec; domyślnie 0x02). Popularne ustawienie e-sportowe.',
    sourceRef: 'AtlasOS / GamingPCSetup',
  },
  {
    id: 'disable-mpo',
    name: 'Wyłącz Multi-Plane Overlay (MPO)',
    description:
      'Wyłącza Multiplane Overlay. Pomaga, jeśli masz migotanie, czarny ekran lub przycięcia przy Alt+Tab. Bez takich objawów zostaw domyślnie.',
    category: 'gaming',
    evidence: 'depends',
    risk: 'safe',
    requiresAdmin: true,
    requiresReboot: true,
    recommended: false,
    benefitBadge: 'Na migotanie obrazu',
    technicalDetails:
      'HKLM\\SOFTWARE\\Microsoft\\Windows\\Dwm\\OverlayTestMode=5. Oficjalne obejście NVIDIA/AMD na stuttering nakładek DWM; wymaga restartu.',
    sourceRef: 'optimizerDuck / GamingPCSetup',
  },
  {
    id: 'gpu-msi-mode',
    name: 'Tryb MSI (Message Signaled Interrupts) dla GPU',
    description:
      'Przełącza przerwania karty graficznej w tryb MSI (MSISupported=1). Nowe sterowniki NVIDIA i AMD zwykle robią to same.',
    category: 'gaming',
    evidence: 'depends',
    risk: 'moderate',
    requiresAdmin: true,
    requiresReboot: true,
    recommended: false,
    benefitBadge: 'Starsze sterowniki',
    warning: 'Wymaga ponownego uruchomienia komputera. Większość nowoczesnych GPU obsługuje MSI natywnie.',
    technicalDetails:
      'HKLM\\SYSTEM\\CurrentControlSet\\Enum\\<GPU_PNP_ID>\\Device Parameters\\Interrupt Management\\MessageSignaledInterruptProperties\\MSISupported=1.',
    sourceRef: 'GamingPCSetup / AtlasOS',
  },
  {
    id: 'disable-sticky-keys',
    name: 'Wyłącz Klawisze trwałe i skróty ułatwień (Shift x5)',
    description:
      'Blokuje irytujące wyskakujące okienko „Czy chcesz włączyć Klawisze trwałe?” po wielokrotnym naciśnięciu Shift w trakcie gry.',
    category: 'gaming',
    evidence: 'cosmetic',
    risk: 'safe',
    requiresAdmin: false,
    recommended: true,
    benefitBadge: 'Koniec z Shift x5',
    technicalDetails:
      'HKCU\\Control Panel\\Accessibility\\StickyKeys (Flags=506), Keyboard Response (Flags=122), ToggleKeys (Flags=58). Wyłącza skróty aktywujące bez usuwania funkcji z Ustawień.',
    sourceRef: 'optimizerDuck / WinUtil',
  },
  {
    id: 'optimize-keyboard-latency',
    name: 'Szybsza reakcja i powtarzanie klawiatury',
    description:
      'Skraca czas, po którym przytrzymany klawisz zaczyna się powtarzać. Ułatwia pisanie; nie zmienia opóźnienia pojedynczego naciśnięcia w grze.',
    category: 'gaming',
    evidence: 'cosmetic',
    risk: 'safe',
    requiresAdmin: false,
    recommended: false,
    benefitBadge: 'Szybsze powtarzanie',
    technicalDetails:
      'HKCU\\Control Panel\\Keyboard\\KeyboardDelay="0", KeyboardSpeed="31" (domyślnie "1" i "31").',
    sourceRef: 'optimizerDuck',
  },
  {
    id: 'amd-disable-ulps',
    name: 'AMD Radeon: Wyłącz ULPS (Ultra Low Power State)',
    description:
      'Wyłącza głębokie usypianie układów AMD Radeon (EnableULPS=0), eliminując skoki taktowania i czarne ekrany po wybudzeniu. Tylko dla kart AMD.',
    category: 'gaming',
    evidence: 'depends',
    risk: 'safe',
    requiresAdmin: true,
    requiresReboot: true,
    recommended: false,
    benefitBadge: 'Stabilny zegar AMD',
    technicalDetails:
      'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\000x\\EnableULPS=0. Aktywne wyłącznie po wykryciu karty AMD Radeon.',
    sourceRef: 'optimizerDuck (Gpu.cs)',
  },
  {
    id: 'disable-mouse-acceleration',
    name: 'Wyłącz akcelerację myszy (Raw Input 1:1)',
    description:
      'Wyłącza „Zwiększ precyzję wskaźnika” w Windows (MouseSpeed=0), zapewniając liniowe i powtarzalne celowanie w strzelankach.',
    category: 'gaming',
    evidence: 'works',
    risk: 'safe',
    requiresAdmin: false,
    recommended: true,
    benefitBadge: 'Precyzja 1:1',
    technicalDetails:
      'HKCU\\Control Panel\\Mouse\\MouseSpeed="0", MouseThreshold1="0", MouseThreshold2="0".',
    sourceRef: 'WinUtil / optimizerDuck',
  },
  {
    id: 'disable-fullscreen-optimizations',
    name: 'Wyłącz optymalizacje pełnoekranowe (FSO)',
    description:
      'Wyłącza optymalizacje pełnego ekranu Windows. Pomaga w pojedynczych starszych tytułach, w nowych może wydłużyć przełączanie okien.',
    category: 'gaming',
    evidence: 'depends',
    risk: 'safe',
    requiresAdmin: false,
    recommended: false,
    benefitBadge: 'Starsze gry DX9/DX11',
    technicalDetails:
      'HKCU\\System\\GameConfigStore\\GameDVR_FSEBehaviorMode=2, GameDVR_HonorUserFSEBehaviorMode=1, GameDVR_DXGIHonorFSEWindowsCompatible=1.',
    sourceRef: 'optimizerDuck / GamingPCSetup',
  },
  {
    id: 'kernel-timer-resolution',
    name: 'Zegar jądra 0.5 ms (Timer Resolution)',
    description:
      'Zwiększa dokładność zegara Windows do 0,5 ms. Pomaga grom z niedokładnym limiterem FPS; wiele nowych gier ustawia to samodzielnie. Zwiększa pobór prądu.',
    category: 'gaming',
    evidence: 'depends',
    risk: 'safe',
    requiresAdmin: true,
    recommended: false,
    benefitBadge: 'Dokładniejszy limiter',
    technicalDetails:
      'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\kernel\\GlobalTimerResolutionRequests=1 (wymagane od Windows 11 22H2 dla globalnego 0.5 ms).',
    sourceRef: 'GamingPCSetup / SmoothWizard',
  },
  {
    id: 'disable-xbox-services',
    name: 'Wstrzymaj usługi Xbox w tle',
    description:
      'Przełącza usługi Xbox Live w tryb ręczny, oszczędzając RAM i procesy tła. Nie zalecane, jeśli korzystasz z Xbox Game Pass lub Minecraft.',
    category: 'gaming',
    evidence: 'cosmetic',
    risk: 'moderate',
    requiresAdmin: true,
    recommended: false,
    benefitBadge: 'Mniej usług w tle',
    warning: 'Może wpłynąć na logowanie w Xbox Game Pass, Microsoft Store oraz Minecraft.',
    technicalDetails:
      'Ustawia StartType=Manual dla usług XblAuthManager, XblGameSave, XboxGipSvc, XboxNetApiSvc.',
    sourceRef: 'WinUtil / SmoothWizard',
  },

  // --- System & Memory (5) ---
  {
    id: 'disable-ram-compression',
    name: 'Wyłącz kompresję pamięci RAM (dla >=16 GB)',
    description:
      'Wyłącza kompresję pamięci. Gdy RAM się kończy, Windows szybciej sięga po dysk i przycięcia rosną, więc zmiana ma sens tylko z dużym zapasem pamięci.',
    category: 'system',
    evidence: 'depends',
    risk: 'safe',
    requiresAdmin: true,
    recommended: false,
    benefitBadge: 'Tylko przy zapasie RAM',
    warning: 'Zalecane wyłącznie dla komputerów z co najmniej 16 GB pamięci RAM.',
    technicalDetails:
      'PowerShell Disable-MMAgent -MemoryCompression (przywracanie: Enable-MMAgent -MemoryCompression).',
    sourceRef: 'optimizerDuck / SmoothWizard',
  },
  {
    id: 'disable-fast-startup',
    name: 'Wyłącz Szybkie uruchamianie (Fast Startup)',
    description:
      'Przy każdym wyłączeniu zamyka też jądro i sterowniki. Pomaga, gdy po wielu dniach pracy pojawiają się problemy, które znikają po restarcie. Start trwa nieco dłużej.',
    category: 'system',
    evidence: 'depends',
    risk: 'safe',
    requiresAdmin: true,
    recommended: true,
    benefitBadge: 'Czysty start systemu',
    technicalDetails:
      'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Power\\HiberbootEnabled=0.',
    sourceRef: 'WinUtil / optimizerDuck',
  },
  {
    id: 'disable-background-apps',
    name: 'Ogranicz aplikacje UWP działające w tle',
    description:
      'Zatrzymuje aplikacje ze sklepu Microsoft działające bezczynnie w tle, uwalniając RAM i cykle procesora.',
    category: 'system',
    evidence: 'depends',
    risk: 'safe',
    requiresAdmin: false,
    recommended: true,
    benefitBadge: 'Więcej wolnego RAM',
    technicalDetails:
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\BackgroundAccessApplications\\GlobalUserDisabled=1.',
    sourceRef: 'WinUtil / Win11Debloat',
  },
  {
    id: 'disable-explorer-startup-delay',
    name: 'Usuń opóźnienie startu aplikacji po zalogowaniu',
    description:
      'Usuwa opóźnienie, z jakim Windows uruchamia programy startowe po zalogowaniu (StartupDelayInMSec=0).',
    category: 'system',
    evidence: 'cosmetic',
    risk: 'safe',
    requiresAdmin: false,
    recommended: true,
    benefitBadge: 'Szybszy start pulpitu',
    technicalDetails:
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Serialize\\StartupDelayInMSec=0.',
    sourceRef: 'optimizerDuck / Sophia Script',
  },
  {
    id: 'enable-long-paths',
    name: 'Włącz obsługę długich ścieżek NTFS (>260 znaków)',
    description:
      'Znosi przestarzały limit 260 znaków dla ścieżek plików w Windows, zapobiegając błędom modów gier i narzędzi deweloperskich.',
    category: 'system',
    evidence: 'cosmetic',
    risk: 'safe',
    requiresAdmin: true,
    recommended: true,
    benefitBadge: 'Brak błędów ścieżek',
    technicalDetails:
      'HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem\\LongPathsEnabled=1.',
    sourceRef: 'optimizerDuck / WinUtil',
  },

  // --- Windows 11 & Explorer UX (5) ---
  {
    id: 'win11-classic-context-menu',
    name: 'Klasyczne menu kontekstowe Windows 11',
    description:
      'Przywraca natychmiastowe, pełne menu prawego przycisku myszy z Windows 10 bez konieczności klikania „Pokaż więcej opcji”.',
    category: 'win11',
    evidence: 'cosmetic',
    risk: 'safe',
    requiresAdmin: false,
    recommended: true,
    benefitBadge: 'Szybsza praca w Win11',
    technicalDetails:
      'HKCU\\Software\\Classes\\CLSID\\{86ca1aa0-34aa-4e8b-a509-50c905bae2a2}\\InprocServer32="(puste)".',
    sourceRef: 'Win11Debloat / WinUtil',
  },
  {
    id: 'win11-taskbar-end-task',
    name: '„Zakończ zadanie” na pasku zadań Windows 11',
    description:
      'Dodaje natywną opcję szybkiego zabijania zawieszonej gry lub aplikacji bezpośrednio z menu PPM na pasku zadań.',
    category: 'win11',
    evidence: 'cosmetic',
    risk: 'safe',
    requiresAdmin: false,
    recommended: true,
    benefitBadge: 'Błyskawiczny Kill',
    technicalDetails:
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced\\TaskbarDeveloperSettings\\TaskbarEndTask=1.',
    sourceRef: 'Win11Debloat / optimizerDuck',
  },
  {
    id: 'show-file-extensions',
    name: 'Pokazuj rozszerzenia nazw plików w Eksploratorze',
    description:
      'Wyświetla pełne rozszerzenia plików (.exe, .cfg, .ini), ułatwiając edycję plików konfiguracyjnych gier i poprawiając bezpieczeństwo.',
    category: 'win11',
    evidence: 'cosmetic',
    risk: 'safe',
    requiresAdmin: false,
    recommended: true,
    benefitBadge: 'Pełna kontrola plików',
    technicalDetails:
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced\\HideFileExt=0.',
    sourceRef: 'WinUtil / Win11Debloat',
  },
  {
    id: 'show-hidden-files',
    name: 'Pokazuj ukryte pliki i foldery (np. AppData)',
    description:
      'Uwidacznia ukryte katalogi takie jak AppData, gdzie gry przechowują zapisy oraz pliki konfiguracyjne.',
    category: 'win11',
    evidence: 'cosmetic',
    risk: 'safe',
    requiresAdmin: false,
    recommended: false,
    benefitBadge: 'Dostęp do AppData',
    technicalDetails:
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced\\Hidden=1.',
    sourceRef: 'WinUtil / optimizerDuck',
  },
  {
    id: 'disable-explorer-folder-discovery',
    name: 'Wyłącz automatyczne wykrywanie typu folderów',
    description:
      'Przyspiesza otwieranie dużych folderów (Pobrane, Zdjęcia, Wideo) w Eksploratorze Windows przez wyłączenie skanowania zawartości.',
    category: 'win11',
    evidence: 'cosmetic',
    risk: 'safe',
    requiresAdmin: false,
    recommended: true,
    benefitBadge: 'Szybszy Eksplorator',
    technicalDetails:
      'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\Shell\\Bags\\AllFolders\\Shell\\FolderType="NotSpecified".',
    sourceRef: 'optimizerDuck / Win11Debloat',
  },

  // --- Visual (2) ---
  {
    id: 'reduce-visual-effects',
    name: 'Zoptymalizuj efekty wizualne i przezroczystość',
    description:
      'Wyłącza przezroczystość powłoki i zbędne animacje okien DWM przy zachowaniu ostrego wygładzania czcionek i podglądu miniatur.',
    category: 'visual',
    evidence: 'cosmetic',
    risk: 'safe',
    requiresAdmin: false,
    recommended: true,
    benefitBadge: 'Płynniejszy pulpit',
    technicalDetails:
      'HKCU\\...\\Themes\\Personalize\\EnableTransparency=0 oraz HKCU\\Control Panel\\Desktop\\WindowMetrics\\MinAnimate="0".',
    sourceRef: 'WinUtil / optimizerDuck',
  },
  {
    id: 'reduce-menu-show-delay',
    name: 'Skróć opóźnienie otwierania menu Windows (20 ms)',
    description:
      'Zmniejsza domyślne opóźnienie otwierania podmenu z 400 ms do 20 ms, sprawiając że interfejs Windows reaguje błyskawicznie.',
    category: 'visual',
    evidence: 'cosmetic',
    risk: 'safe',
    requiresAdmin: false,
    recommended: true,
    benefitBadge: '20 ms zamiast 400 ms',
    technicalDetails:
      'HKCU\\Control Panel\\Desktop\\MenuShowDelay="20" (domyślnie "400").',
    sourceRef: 'optimizerDuck / Sophia Script',
  },

  // --- Privacy & Telemetry (3) ---
  {
    id: 'disable-telemetry',
    name: 'Ogranicz telemetrię i diagnostykę Windows',
    description:
      'Ustawia minimalny poziom telemetrii (AllowTelemetry=0) oraz ogranicza zbieranie danych diagnostycznych w tle.',
    category: 'privacy',
    evidence: 'cosmetic',
    risk: 'safe',
    requiresAdmin: true,
    recommended: true,
    benefitBadge: 'Prywatność + CPU',
    technicalDetails:
      'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\DataCollection\\AllowTelemetry=0 oraz DoNotShowFeedbackNotifications=1.',
    sourceRef: 'WinUtil / optimizerDuck',
  },
  {
    id: 'disable-advertising-id',
    name: 'Wyłącz ID reklamowe i sugestie w menu Start',
    description:
      'Usuwa śledzenie reklamowe aplikacji oraz niechciane rekomendacje i podpowiedzi Windows na ekranie blokady i w menu Start.',
    category: 'privacy',
    evidence: 'cosmetic',
    risk: 'safe',
    requiresAdmin: false,
    recommended: true,
    benefitBadge: 'Zero reklam w UI',
    technicalDetails:
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\AdvertisingInfo\\Enabled=0 oraz ContentDeliveryManager (SubscribedContent-* = 0).',
    sourceRef: 'Win11Debloat / optimizerDuck',
  },
  {
    id: 'disable-telemetry-tasks',
    name: 'Wyłącz zadania Harmonogramu telemetrii (11 zadań)',
    description:
      'Dezaktywuje okresowe zadania diagnostyczne Microsoft (Compatibility Appraiser, CEIP, Consolidator, Feedback, DiskDiagnostic) zużywające CPU i dysk.',
    category: 'privacy',
    evidence: 'cosmetic',
    risk: 'safe',
    requiresAdmin: true,
    recommended: true,
    benefitBadge: 'Zero skoków CPU w tle',
    technicalDetails:
      'Disable-ScheduledTask dla 11 zweryfikowanych zadań telemetrii i raportowania w Harmonogramie Zadań Windows. W pełni odwracalne 1 kliknięciem.',
    sourceRef: 'WinUtil / optimizerDuck / Sophia Script',
  },

  // --- Windows Update (4) ---
  {
    id: 'disable-delivery-optimization',
    name: 'Wyłącz Delivery Optimization P2P',
    description:
      'Blokuje wysyłanie aktualizacji Windows do innych komputerów w sieci (DODownloadMode=0), chroniąc Twój upload i ping podczas gry.',
    category: 'update',
    evidence: 'works',
    risk: 'safe',
    requiresAdmin: true,
    recommended: true,
    benefitBadge: 'Wolny upload',
    technicalDetails:
      'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\DeliveryOptimization\\DODownloadMode=0.',
    sourceRef: 'WinUtil / optimizerDuck',
  },
  {
    id: 'defer-windows-update-reboots',
    name: 'Blokuj wymuszone restarty podczas sesji',
    description:
      'Zapobiega automatycznemu ponownemu uruchamianiu komputera przez Windows Update, gdy użytkownik jest zalogowany.',
    category: 'update',
    evidence: 'cosmetic',
    risk: 'safe',
    requiresAdmin: true,
    recommended: true,
    benefitBadge: 'Bez niespodzianek',
    technicalDetails:
      'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsUpdate\\AU\\NoAutoRebootWithLoggedOnUsers=1.',
    sourceRef: 'WinUtil / optimizerDuck',
  },
  {
    id: 'wu-security-only',
    name: 'Windows Update: Tylko poprawki bezpieczeństwa (WinUtil)',
    description:
      'Odracza duże aktualizacje funkcji Windows o 365 dni i poprawki jakości o 4 dni, pozostawiając natychmiastowe łatki bezpieczeństwa.',
    category: 'update',
    evidence: 'cosmetic',
    risk: 'safe',
    requiresAdmin: true,
    recommended: false,
    benefitBadge: 'Stabilny build Windows',
    technicalDetails:
      'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsUpdate (DeferFeatureUpdates=1, DeferFeatureUpdatesPeriodInDays=365, DeferQualityUpdates=1, DeferQualityUpdatesPeriodInDays=4, AU\\AUOptions=3).',
    sourceRef: 'ChrisTitusTech/winutil',
  },
  {
    id: 'wu-exclude-drivers',
    name: 'Blokuj nadpisywanie sterowników przez Windows Update',
    description:
      'Zapobiega automatycznemu zastępowaniu sterowników GPU NVIDIA/AMD starszymi wersjami z Windows Update oraz pobieraniu zbędnego oprogramowania OEM.',
    category: 'update',
    evidence: 'works',
    risk: 'safe',
    requiresAdmin: true,
    recommended: true,
    benefitBadge: 'Ochrona sterowników GPU',
    technicalDetails:
      'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsUpdate\\ExcludeWUDriversInQualityUpdate=1 oraz Device Metadata\\PreventDeviceMetadataFromNetwork=1.',
    sourceRef: 'Win11Debloat / optimizerDuck',
  },
];

// ============================================================================
// 9 Network & Gaming Latency Tweaks
// ============================================================================

export const NETWORK_TWEAKS: NetworkTweakDefinition[] = [
  {
    id: 'disable-nagle',
    name: 'Wyłącz algorytm Nagle’a (TCPNoDelay)',
    description:
      'Wyłącza łączenie małych pakietów TCP. Większość gier akcji używa UDP i nic nie zyska; różnicę mogą dać tytuły oparte na TCP, np. część MMO.',
    evidence: 'depends',
    requiresAdmin: true,
    recommended: false,
    benefitBadge: 'Tylko gry po TCP',
    technicalDetails:
      'HKLM\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters\\Interfaces\\<GUID>\\TCPNoDelay=1, TcpAckFrequency=1.',
    sourceRef: 'GamingPCSetup / optimizer',
  },
  {
    id: 'disable-network-throttling',
    name: 'Wyłącz dławienie sieci (NetworkThrottlingIndex)',
    description:
      'Usuwa limit pakietów, który Windows nakłada na sieć podczas odtwarzania multimediów. Gra wysyła dużo mniej pakietów niż wynosi ten limit, więc ping zwykle się nie zmienia.',
    evidence: 'depends',
    requiresAdmin: true,
    recommended: false,
    benefitBadge: 'Tylko szybkie sieci',
    technicalDetails:
      'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Multimedia\\SystemProfile\\NetworkThrottlingIndex=0xFFFFFFFF.',
    sourceRef: 'AtlasOS / optimizerDuck',
  },
  {
    id: 'tcp-autotuning-normal',
    name: 'Zoptymalizuj TCP Auto-Tuning',
    description:
      'Przywraca domyślne dostrajanie okna TCP. Naprawia wolne pobieranie, jeśli inny program optymalizujący wyłączył tę funkcję.',
    evidence: 'cosmetic',
    requiresAdmin: true,
    recommended: true,
    benefitBadge: 'Domyślne w Windows',
    technicalDetails: 'netsh int tcp set global autotuninglevel=normal.',
    sourceRef: 'Microsoft / GamingPCSetup',
  },
  {
    id: 'disable-nic-power-saving',
    name: 'Wyłącz oszczędzanie energii karty sieciowej (EEE)',
    description:
      'Wyłącza Energy-Efficient Ethernet na karcie sieciowej. Pomaga, jeśli połączenie kablowe chwilowo zanika lub ping skacze.',
    evidence: 'depends',
    requiresAdmin: true,
    recommended: true,
    benefitBadge: 'Stabilniejsze łącze',
    technicalDetails:
      'Set-NetAdapterAdvancedProperty (EEE / GreenEthernet / PowerSaving = 0) dla aktywnej fizycznej karty sieciowej.',
    sourceRef: 'GamingPCSetup / optimizerDuck',
  },
  {
    id: 'enable-rss',
    name: 'Włącz Receive Side Scaling (RSS)',
    description:
      'Rozdziela obsługę pakietów na wiele rdzeni. Windows włącza to domyślnie; przydatne, jeśli inny program to wyłączył.',
    evidence: 'cosmetic',
    requiresAdmin: true,
    recommended: true,
    benefitBadge: 'Domyślne w Windows',
    technicalDetails: 'netsh int tcp set global rss=enabled.',
    sourceRef: 'Microsoft / AtlasOS',
  },
  {
    id: 'disable-interrupt-moderation',
    name: 'Wyłącz moderację przerwań karty sieciowej',
    description:
      'Karta sieciowa zgłasza każdy pakiet od razu. Zyskiem są ułamki milisekundy, kosztem większe obciążenie procesora.',
    evidence: 'depends',
    requiresAdmin: true,
    recommended: false,
    benefitBadge: 'Kosztem CPU',
    technicalDetails:
      'Set-NetAdapterAdvancedProperty -RegistryKeyword "*InterruptModeration" -RegistryValue 0.',
    sourceRef: 'GamingPCSetup / AtlasOS',
  },
  {
    id: 'disable-smart-name-resolution',
    name: 'Wyłącz Smart Multi-Homed Name Resolution',
    description:
      'Zapobiega równoległemu rozsyłaniu zapytań DNS przez wszystkie karty sieciowe (wycieki DNS i opóźnienia przy VPN/wirtualnych kartach).',
    evidence: 'cosmetic',
    requiresAdmin: true,
    recommended: true,
    benefitBadge: 'Czystszy routing DNS',
    technicalDetails:
      'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\DNSClient\\DisableSmartNameResolution=1.',
    sourceRef: 'optimizerDuck / hellzerg/optimizer',
  },
  {
    id: 'prefer-ipv4',
    name: 'Preferuj IPv4 nad IPv6',
    description:
      'Ustawia priorytet dla protokołu IPv4 w stosie sieciowym bez wyłączania IPv6, eliminując opóźnienia fallbacku na części polskich łączy ISP.',
    evidence: 'depends',
    requiresAdmin: true,
    recommended: false,
    benefitBadge: 'Szybsze łączenie',
    technicalDetails:
      'HKLM\\SYSTEM\\CurrentControlSet\\Services\\Tcpip6\\Parameters\\DisabledComponents=0x20 (32 dec — zalecane przez Microsoft do preferowania IPv4).',
    sourceRef: 'ChrisTitusTech/winutil',
  },
  {
    id: 'disable-teredo',
    name: 'Wyłącz tunelowanie Teredo',
    description:
      'Wyłącza przestarzały adapter tunelowania IPv6 Teredo. Uwaga: wymagany przez część starszych gier Xbox Live / Forza Horizon online.',
    evidence: 'cosmetic',
    requiresAdmin: true,
    recommended: false,
    benefitBadge: 'Mniej narzutu sieci',
    warning:
      'Niektóre gry z Xbox Game Pass (np. starsze części Forza Horizon / Xbox Party) korzystają z Teredo do połączeń P2P.',
    technicalDetails:
      'netsh interface teredo set state disabled (przywracanie: set state type=default).',
    sourceRef: 'WinUtil / hellzerg/optimizer',
  },
];

export const NETWORK_TWEAKS_CATALOG = NETWORK_TWEAKS;

// ============================================================================
// DNS Presets (6 presets)
// ============================================================================

export const DNS_PRESETS: DnsPreset[] = [
  {
    id: 'cloudflare',
    name: 'Cloudflare',
    description: 'Najniższe czasy odpowiedzi DNS na świecie, idealny do gier online.',
    primary: '1.1.1.1',
    secondary: '1.0.0.1',
    badge: 'Gaming',
  },
  {
    id: 'google',
    name: 'Google Public DNS',
    description: 'Globalna infrastruktura o maksymalnej niezawodności i stabilności.',
    primary: '8.8.8.8',
    secondary: '8.8.4.4',
    badge: 'Stabilny',
  },
  {
    id: 'quad9',
    name: 'Quad9',
    description: 'Szybki serwer DNS z wbudowanym blokowaniem złośliwych domen.',
    primary: '9.9.9.9',
    secondary: '149.112.112.112',
    badge: 'Bezpieczny',
  },
  {
    id: 'adguard',
    name: 'AdGuard DNS',
    description: 'Blokuje reklamy, trackery oraz uciążliwe skrypty na poziomie DNS.',
    primary: '94.140.14.14',
    secondary: '94.140.15.15',
    badge: 'AdBlock',
  },
  {
    id: 'opendns',
    name: 'Cisco OpenDNS',
    description: 'Sprawdzony DNS z ochroną przed phishingiem i stabilnym routingiem EU.',
    primary: '208.67.222.222',
    secondary: '208.67.220.220',
    badge: 'Ochrona',
  },
  {
    id: 'dhcp',
    name: 'Automatyczny (DHCP)',
    description: 'Przywraca domyślne serwery DNS przypisane przez router lub dostawcę ISP.',
    primary: '',
    secondary: '',
    badge: 'Domyślny',
  },
];

// ============================================================================
// Quick Optimization Profiles
// ============================================================================

export const PROFILES: ProfileDefinition[] = [
  {
    id: 'gaming',
    name: 'Tryb Gier',
    subtitle: 'Więcej mocy dla gry, mniej zadań w tle',
    description:
      'Włącza plan Najwyższa wydajność i Tryb gry, wyłącza nagrywanie w tle, akcelerację myszy oraz zbędne aplikacje i zadania w tle.',
    badge: 'Rekomendowany',
    powerPlan: 'ultimate',
    enabledTweaks: [
      'disable-windows-copilot',
      'disable-windows-recall',
      'disable-apps-ai',
      'disable-bing-widgets',
      'ultimate-power-plan',
      'disable-usb-selective-suspend',
      'game-mode',
      'disable-game-dvr',
      'hardware-gpu-scheduling',
      'disable-sticky-keys',
      'disable-mouse-acceleration',
      'disable-fast-startup',
      'disable-background-apps',
      'reduce-visual-effects',
      'disable-telemetry',
      'disable-telemetry-tasks',
      'disable-delivery-optimization',
      'wu-exclude-drivers',
    ],
    enabledNetworkTweaks: [
      'tcp-autotuning-normal',
      'disable-nic-power-saving',
      'enable-rss',
      'disable-smart-name-resolution',
    ],
  },
  {
    id: 'balanced',
    name: 'Zbalansowany',
    subtitle: 'Wydajność i kultura pracy na co dzień',
    description:
      'Utrzymuje zrównoważony plan zasilania i estetykę Windows, zachowując kluczowe poprawki gier, prywatności, AI oraz sieci.',
    badge: 'Codzienny',
    powerPlan: 'balanced',
    enabledTweaks: [
      'disable-windows-copilot',
      'disable-windows-recall',
      'disable-bing-widgets',
      'game-mode',
      'disable-game-dvr',
      'hardware-gpu-scheduling',
      'disable-sticky-keys',
      'disable-telemetry',
      'disable-delivery-optimization',
      'defer-windows-update-reboots',
      'wu-exclude-drivers',
    ],
    enabledNetworkTweaks: ['tcp-autotuning-normal', 'enable-rss'],
  },
  {
    id: 'battery',
    name: 'Oszczędzanie',
    subtitle: 'Cicha praca i dłuższy czas na baterii',
    description:
      'Przełącza Windows na profil oszczędzania energii, wygasza zbędne procesy AI i tła oraz ogranicza aktywność sieciową systemu.',
    badge: 'Mobilny',
    powerPlan: 'power_saver',
    enabledTweaks: [
      'disable-windows-copilot',
      'disable-windows-recall',
      'disable-apps-ai',
      'disable-background-apps',
      'reduce-visual-effects',
      'disable-telemetry',
      'disable-advertising-id',
      'disable-telemetry-tasks',
      'disable-delivery-optimization',
    ],
    enabledNetworkTweaks: [],
  },
];

// ============================================================================
// UI Themes (colours: keep in sync with src/index.css)
// ============================================================================

export const THEMES: ThemeDefinition[] = [
  {
    id: 'emerald-obsidian',
    name: 'Cobalt',
    description: 'Elektryczny niebieski (domyślny)',
    accentHex: '#5B8CFF',
    accentSoftHex: '#8DB0FF',
    bgHex: '#080D1C',
    surfaceHex: '#1747A8',
    glowHex: ['#0B5F7D', '#3A2A8F'],
  },
  {
    id: 'dusk',
    name: 'Zmierzch',
    description: 'Ciepłe szkło z lawendowym akcentem',
    accentHex: '#C4B0FF',
    accentSoftHex: '#DCCFFF',
    bgHex: '#3B3230',
    surfaceHex: '#6D4D38',
    glowHex: ['#59605C', '#56485B'],
  },
  {
    id: 'onyx',
    name: 'Onyx',
    description: 'Prawie czarne szkło z jasnoszarym akcentem',
    accentHex: '#E4E4E7',
    accentSoftHex: '#FAFAFA',
    bgHex: '#0C0C0E',
    surfaceHex: '#232327',
    glowHex: ['#1B1B1F', '#29292E'],
  },
  {
    id: 'aurora',
    name: 'Limonka',
    description: 'Leśne szkło z limonkowym akcentem',
    accentHex: '#C8F135',
    accentSoftHex: '#D6F76A',
    bgHex: '#1A1F1A',
    surfaceHex: '#3A4A22',
    glowHex: ['#23463E', '#30363A'],
  },
  {
    id: 'ember',
    name: 'Ember',
    description: 'Rdzawe szkło z pomarańczowym akcentem',
    accentHex: '#FF8A5A',
    accentSoftHex: '#FFAB85',
    bgHex: '#241A17',
    surfaceHex: '#6A3420',
    glowHex: ['#4E3A2A', '#472A34'],
  },
  {
    id: 'glacier',
    name: 'Fiolet',
    description: 'Nocne szkło z fioletowym akcentem',
    accentHex: '#A994FF',
    accentSoftHex: '#C3B4FF',
    bgHex: '#1C1930',
    surfaceHex: '#45368A',
    glowHex: ['#2B3F6B', '#533260'],
  },
];

// ============================================================================
// Popular Games Optimization Presets (20 Titles)
// ============================================================================

export const GAME_PRESETS: GamePresetDefinition[] = [
  {
    id: 'cs2',
    name: 'Counter-Strike 2',
    matchKeywords: ['counter-strike 2', 'cs2', 'counter-strike global offensive'],
    steamAppId: '730',
    exeNames: ['cs2.exe'],
    recommendedLaunchOptions: '+fps_max 0',
    recommendedPriority: 'high',
    recommendedAffinity: 'default',
    fpsTip: 'CS2 najmocniej obciąża procesor. Zostaw włączony NVIDIA Reflex i ustaw limit FPS tuż pod odświeżaniem, jeśli używasz G-Sync lub FreeSync.',
  },
  {
    id: 'valorant',
    name: 'VALORANT',
    matchKeywords: ['valorant'],
    exeNames: ['VALORANT-Win64-Shipping.exe', 'VALORANT.exe'],
    recommendedLaunchOptions: '',
    recommendedPriority: 'high',
    recommendedAffinity: 'default',
    fpsTip: 'Vanguard wymaga Secure Boot i TPM 2.0. FPS ogranicza tu zwykle procesor i szybkość pamięci RAM.',
  },
  {
    id: 'fortnite',
    name: 'Fortnite',
    matchKeywords: ['fortnite'],
    exeNames: ['FortniteClient-Win64-Shipping.exe'],
    recommendedLaunchOptions: '',
    recommendedPriority: 'high',
    recommendedAffinity: 'default',
    fpsTip: 'Tryb Performance daje największy przyrost FPS w ustawieniach gry. Po aktualizacji pierwsze mecze mogą przycinać, bo gra buduje shadery.',
  },
  {
    id: 'lol',
    name: 'League of Legends',
    matchKeywords: ['league of legends'],
    exeNames: ['League of Legends.exe'],
    recommendedLaunchOptions: '',
    recommendedPriority: 'above_normal',
    recommendedAffinity: 'default',
    fpsTip: 'Gra zależy głównie od jednego rdzenia procesora. Zamknięcie ciężkich programów w tle pomaga na słabszych komputerach.',
  },
  {
    id: 'apex',
    name: 'Apex Legends',
    matchKeywords: ['apex legends'],
    steamAppId: '1172470',
    exeNames: ['r5apex.exe', 'r5apex_dx12.exe'],
    recommendedLaunchOptions: '+fps_max unlimited',
    recommendedPriority: 'high',
    recommendedAffinity: 'default',
    fpsTip: 'Limit +fps_max unlimited usuwa domyślny limit klatek. Sprawdź test A/B, bo zbyt wysoki limit potrafi pogorszyć 1% low.',
  },
  {
    id: 'gtav',
    name: 'Grand Theft Auto V / FiveM',
    matchKeywords: ['grand theft auto v', 'gta v', 'fivem'],
    steamAppId: '271590',
    exeNames: ['GTA5.exe', 'FiveM.exe', 'FiveM_GTAProcess.exe'],
    recommendedLaunchOptions: '',
    recommendedPriority: 'high',
    recommendedAffinity: 'default',
    fpsTip: 'Na serwerach RP najwięcej pamięci zabierają skrypty i tekstury serwera. Wyłącz rozszerzone odległości w ustawieniach gry.',
  },
  {
    id: 'minecraft',
    name: 'Minecraft',
    matchKeywords: ['minecraft'],
    exeNames: ['javaw.exe', 'Minecraft.Windows.exe'],
    recommendedLaunchOptions: '',
    recommendedPriority: 'high',
    recommendedAffinity: 'default',
    fpsTip: 'Największy zysk daje mniejsza odległość renderowania i mod Sodium. W Javie sprawdź też przydział pamięci.',
  },
  {
    id: 'roblox',
    name: 'Roblox',
    matchKeywords: ['roblox'],
    exeNames: ['RobloxPlayerBeta.exe'],
    recommendedLaunchOptions: '',
    recommendedPriority: 'above_normal',
    recommendedAffinity: 'default',
    fpsTip: 'Ustaw limit klatek w ustawieniach gry na wartość odświeżania monitora.',
  },
  {
    id: 'r6siege',
    name: 'Tom Clancy’s Rainbow Six Siege',
    matchKeywords: ['rainbow six siege', 'rainbowsix'],
    steamAppId: '359550',
    exeNames: ['RainbowSix.exe', 'RainbowSix_DX12.exe'],
    recommendedLaunchOptions: '',
    recommendedPriority: 'high',
    recommendedAffinity: 'default',
    fpsTip: 'Nakładki innych programów potrafią pogarszać 1% low. Wyłącz te, których nie używasz.',
  },
  {
    id: 'rust',
    name: 'Rust',
    matchKeywords: ['rust'],
    steamAppId: '252490',
    exeNames: ['RustClient.exe'],
    recommendedLaunchOptions: '-gc.buffer 2048',
    recommendedPriority: 'high',
    recommendedAffinity: 'default',
    fpsTip: 'Większy bufor GC zmniejsza częstotliwość przycięć, ale zajmuje więcej RAM. Ustaw 2048 przy co najmniej 16 GB.',
  },
  {
    id: 'overwatch2',
    name: 'Overwatch 2',
    matchKeywords: ['overwatch'],
    steamAppId: '2357570',
    exeNames: ['Overwatch.exe'],
    recommendedLaunchOptions: '',
    recommendedPriority: 'high',
    recommendedAffinity: 'default',
    fpsTip: 'Włącz NVIDIA Reflex lub „Zmniejsz buforowanie” w ustawieniach grafiki.',
  },
  {
    id: 'cyberpunk2077',
    name: 'Cyberpunk 2077',
    matchKeywords: ['cyberpunk 2077'],
    steamAppId: '1091500',
    exeNames: ['Cyberpunk2077.exe'],
    recommendedLaunchOptions: '--launcher-skip',
    recommendedPriority: 'above_normal',
    recommendedAffinity: 'default',
    fpsTip: '--launcher-skip pomija REDlauncher. Frame Generation wymaga włączonego planowania GPU (HAGS).',
  },
  {
    id: 'pubg',
    name: 'PUBG: BATTLEGROUNDS',
    matchKeywords: ['pubg', 'battlegrounds'],
    steamAppId: '578080',
    exeNames: ['TslGame.exe'],
    recommendedLaunchOptions: '',
    recommendedPriority: 'high',
    recommendedAffinity: 'default',
    fpsTip: 'Spadki przy lądowaniu wynikają głównie z doczytywania mapy. Zainstaluj grę na SSD.',
  },
  {
    id: 'rocketleague',
    name: 'Rocket League',
    matchKeywords: ['rocket league'],
    steamAppId: '252950',
    exeNames: ['RocketLeague.exe'],
    recommendedLaunchOptions: '-nomovie',
    recommendedPriority: 'high',
    recommendedAffinity: 'default',
    fpsTip: '-nomovie pomija filmy startowe. Gra działa równo, gdy FPS stale przekracza odświeżanie monitora.',
  },
  {
    id: 'warzone',
    name: 'Call of Duty / Warzone',
    matchKeywords: ['call of duty', 'warzone'],
    steamAppId: '1938090',
    exeNames: ['cod.exe'],
    recommendedLaunchOptions: '',
    recommendedPriority: 'high',
    recommendedAffinity: 'default',
    fpsTip: 'Po aktualizacji gry lub sterownika poczekaj w menu, aż skończy się kompilacja shaderów.',
  },
  {
    id: 'tarkov',
    name: 'Escape from Tarkov',
    matchKeywords: ['escape from tarkov', 'tarkov'],
    exeNames: ['EscapeFromTarkov.exe'],
    recommendedLaunchOptions: '',
    recommendedPriority: 'high',
    recommendedAffinity: 'default',
    fpsTip: 'Gra zużywa bardzo dużo RAM, szczególnie na Streets. Przy 16 GB zamknij przeglądarkę przed rajdem.',
  },
  {
    id: 'marvelrivals',
    name: 'Marvel Rivals',
    matchKeywords: ['marvel rivals'],
    steamAppId: '2767030',
    exeNames: ['Marvel-Win64-Shipping.exe'],
    recommendedLaunchOptions: '',
    recommendedPriority: 'high',
    recommendedAffinity: 'default',
    fpsTip: 'Kompilacja shaderów po aktualizacji powoduje przycięcia w pierwszych meczach. Potem powinny ustąpić.',
  },
  {
    id: 'dota2',
    name: 'Dota 2',
    matchKeywords: ['dota 2'],
    steamAppId: '570',
    exeNames: ['dota2.exe'],
    recommendedLaunchOptions: '-novid -map dota',
    recommendedPriority: 'high',
    recommendedAffinity: 'default',
    fpsTip: '-map dota ładuje mapę od razu przy starcie, więc pierwszy mecz wczytuje się szybciej.',
  },
  {
    id: 'helldivers2',
    name: 'HELLDIVERS 2',
    matchKeywords: ['helldivers 2'],
    steamAppId: '553850',
    exeNames: ['helldivers2.exe'],
    recommendedLaunchOptions: '--use-d3d11',
    recommendedPriority: 'above_normal',
    recommendedAffinity: 'default',
    fpsTip: 'Tryb DX11 na części kart działa równiej, na innych wolniej. Sprawdź go testem A/B.',
  },
  {
    id: 'deadlock',
    name: 'Deadlock',
    matchKeywords: ['deadlock'],
    steamAppId: '1422450',
    exeNames: ['project8.exe'],
    recommendedLaunchOptions: '-novid',
    recommendedPriority: 'high',
    recommendedAffinity: 'default',
    fpsTip: 'Gra jest rozwijana i wydajność zmienia się z aktualizacjami. Porównuj wyniki z tej samej wersji.',
  },
];

// ============================================================================
// Curated Windows Services Manager Catalog (10 Safe Services)
// ============================================================================

export const MANAGED_SERVICES_CATALOG: ManagedServiceDefinition[] = [
  {
    name: 'DiagTrack',
    displayName: 'Telemetria i środowiska połączonych użytkowników',
    description: 'Zbiera i wysyła dane diagnostyczne do Microsoftu w tle.',
    recommendedStartType: 'Disabled',
    risk: 'safe',
    category: 'telemetry',
  },
  {
    name: 'dmwappushservice',
    displayName: 'Usługa routingu komunikatów wypychanych WAP',
    description: 'Wspiera przekazywanie telemetrii i danych diagnostycznych systemu.',
    recommendedStartType: 'Disabled',
    risk: 'safe',
    category: 'telemetry',
  },
  {
    name: 'SysMain',
    displayName: 'SysMain (dawniej Superfetch)',
    description:
      'Wstępnie ładuje aplikacje do RAM. Na szybkich dyskach SSD/NVMe często niepotrzebnie obciąża dysk podczas gry.',
    recommendedStartType: 'Disabled',
    risk: 'safe',
    category: 'gaming',
  },
  {
    name: 'WerSvc',
    displayName: 'Usługa raportowania błędów systemu Windows',
    description: 'Tworzy i wysyła raporty po awariach aplikacji.',
    recommendedStartType: 'Manual',
    risk: 'safe',
    category: 'telemetry',
  },
  {
    name: 'MapsBroker',
    displayName: 'Menedżer pobranych map',
    description: 'Aktualizuje w tle mapy offline Windows, zbędne na PC do gier.',
    recommendedStartType: 'Manual',
    risk: 'safe',
    category: 'system',
  },
  {
    name: 'Fax',
    displayName: 'Faks',
    description: 'Obsługa wysyłania i odbierania faksów.',
    recommendedStartType: 'Disabled',
    risk: 'safe',
    category: 'system',
  },
  {
    name: 'RetailDemo',
    displayName: 'Usługa trybu demonstracyjnego',
    description: 'Tryb sklepowy dla komputerów wystawowych.',
    recommendedStartType: 'Disabled',
    risk: 'safe',
    category: 'system',
  },
  {
    name: 'RemoteRegistry',
    displayName: 'Rejestr zdalny',
    description: 'Umożliwia zdalną modyfikację rejestru — wyłączenie poprawia bezpieczeństwo.',
    recommendedStartType: 'Disabled',
    risk: 'safe',
    category: 'system',
  },
  {
    name: 'XblAuthManager',
    displayName: 'Menedżer uwierzytelniania Xbox Live',
    description: 'Uwierzytelnianie konta Xbox Live w tle.',
    recommendedStartType: 'Manual',
    risk: 'moderate',
    warning: 'Wymagana przez Xbox Game Pass, aplikację Xbox oraz Minecraft.',
    category: 'xbox',
  },
  {
    name: 'XblGameSave',
    displayName: 'Zapisywanie gier na Xbox Live',
    description: 'Synchronizacja zapisów gier z chmurą Xbox.',
    recommendedStartType: 'Manual',
    risk: 'moderate',
    warning: 'Wymagana do zapisów w chmurze dla gier z Microsoft Store / Game Pass.',
    category: 'xbox',
  },
];

// ============================================================================
// Safe UWP / AppX Debloat Catalog (19 Packages — Store & Xbox Protected)
// ============================================================================

export const DEBLOAT_APPS_CATALOG: DebloatAppDefinition[] = [
  {
    id: 'copilot',
    packageName: 'Microsoft.Copilot',
    displayName: 'Microsoft Copilot',
    publisher: 'Microsoft',
    description: 'Preinstalowana aplikacja asystenta AI Copilot dla Windows 11.',
    category: 'telemetry',
    safeToRemove: true,
  },
  {
    id: 'bing-search',
    packageName: 'Microsoft.BingSearch',
    displayName: 'Microsoft Bing Search',
    publisher: 'Microsoft',
    description: 'Komponent wyszukiwania internetowego Bing w menu Start.',
    category: 'telemetry',
    safeToRemove: true,
  },
  {
    id: 'widgets-webexperience',
    packageName: 'MicrosoftWindows.Client.WebExperience',
    displayName: 'Widżety Windows (Web Experience Pack)',
    publisher: 'Microsoft',
    description: 'Panel widżetów i wiadomości MSN działający w tle na pasku zadań.',
    category: 'bloat',
    safeToRemove: true,
  },
  {
    id: 'dev-home',
    packageName: 'Microsoft.Windows.DevHome',
    displayName: 'Dev Home',
    publisher: 'Microsoft',
    description: 'Preinstalowany panel deweloperski z widgetami monitorującymi.',
    category: 'bloat',
    safeToRemove: true,
  },
  {
    id: 'outlook-new',
    packageName: 'Microsoft.OutlookForWindows',
    displayName: 'Nowy Outlook dla Windows',
    publisher: 'Microsoft',
    description: 'Webowy klient poczty Microsoft z reklamami w wersji darmowej.',
    category: 'communication',
    safeToRemove: true,
  },
  {
    id: 'todos',
    packageName: 'Microsoft.Todos',
    displayName: 'Microsoft To Do',
    publisher: 'Microsoft',
    description: 'Preinstalowana aplikacja list zadań Microsoft.',
    category: 'bloat',
    safeToRemove: true,
  },
  {
    id: 'your-phone',
    packageName: 'Microsoft.YourPhone',
    displayName: 'Łącze z telefonem (Phone Link)',
    publisher: 'Microsoft',
    description: 'Usługa synchronizacji ze smartfonem działająca w tle.',
    category: 'communication',
    safeToRemove: true,
  },
  {
    id: 'bing-news',
    packageName: 'Microsoft.BingNews',
    displayName: 'Microsoft News (Wiadomości)',
    publisher: 'Microsoft',
    description: 'Wbudowany agregator wiadomości działający w tle.',
    category: 'bloat',
    safeToRemove: true,
  },
  {
    id: 'bing-weather',
    packageName: 'Microsoft.BingWeather',
    displayName: 'Pogoda MSN',
    publisher: 'Microsoft',
    description: 'Aplikacja pogodowa powiązana z widżetami paska zadań.',
    category: 'bloat',
    safeToRemove: true,
  },
  {
    id: 'solitaire',
    packageName: 'Microsoft.MicrosoftSolitaireCollection',
    displayName: 'Microsoft Solitaire Collection',
    publisher: 'Microsoft',
    description: 'Preinstalowany pakiet gier pasjans z reklamami.',
    category: 'bloat',
    safeToRemove: true,
  },
  {
    id: 'clipchamp',
    packageName: 'Clipchamp.Clipchamp',
    displayName: 'Clipchamp',
    publisher: 'Microsoft',
    description: 'Preinstalowany edytor wideo oparty o przeglądarkę.',
    category: 'media',
    safeToRemove: true,
  },
  {
    id: 'cortana',
    packageName: 'Microsoft.549981C3F5F10',
    displayName: 'Cortana',
    publisher: 'Microsoft',
    description: 'Wycofany asystent głosowy Windows.',
    category: 'telemetry',
    safeToRemove: true,
  },
  {
    id: 'feedback-hub',
    packageName: 'Microsoft.WindowsFeedbackHub',
    displayName: 'Centrum opinii (Feedback Hub)',
    publisher: 'Microsoft',
    description: 'Aplikacja do wysyłania opinii i raportów do Microsoft.',
    category: 'telemetry',
    safeToRemove: true,
  },
  {
    id: 'get-help',
    packageName: 'Microsoft.GetHelp',
    displayName: 'Uzyskaj pomoc (Get Help)',
    publisher: 'Microsoft',
    description: 'Wbudowana aplikacja pomocy technicznej.',
    category: 'bloat',
    safeToRemove: true,
  },
  {
    id: 'get-started',
    packageName: 'Microsoft.Getstarted',
    displayName: 'Porady Windows (Tips)',
    publisher: 'Microsoft',
    description: 'Powiadomienia i podpowiedzi startowe systemu.',
    category: 'bloat',
    safeToRemove: true,
  },
  {
    id: 'office-hub',
    packageName: 'Microsoft.MicrosoftOfficeHub',
    displayName: 'Microsoft 365 (Office Hub)',
    publisher: 'Microsoft',
    description: 'Skrót promocyjny pakietu Microsoft 365.',
    category: 'bloat',
    safeToRemove: true,
  },
  {
    id: 'people',
    packageName: 'Microsoft.People',
    displayName: 'Kontakty (People)',
    publisher: 'Microsoft',
    description: 'Starsza aplikacja kontaktów powiązana z kontem Microsoft.',
    category: 'communication',
    safeToRemove: true,
  },
  {
    id: 'maps',
    packageName: 'Microsoft.WindowsMaps',
    displayName: 'Mapy Windows',
    publisher: 'Microsoft',
    description: 'Preinstalowane mapy offline.',
    category: 'bloat',
    safeToRemove: true,
  },
  {
    id: 'zune-video',
    packageName: 'Microsoft.ZuneVideo',
    displayName: 'Filmy i TV',
    publisher: 'Microsoft',
    description: 'Sklep i odtwarzacz filmów Microsoft.',
    category: 'media',
    safeToRemove: true,
  },
];

// ============================================================================
// WinGet Curated Gaming & Essential PC Apps Catalog (20 Packages)
// ============================================================================

export const WINGET_APPS_CATALOG: WingetAppCatalogItem[] = [
  // Gaming & Streaming
  {
    id: 'Valve.Steam',
    name: 'Steam',
    category: 'gaming',
    description: 'Największa platforma z grami PC, warsztatem i biblioteką Valve.',
    badge: 'Gaming',
  },
  {
    id: 'Discord.Discord',
    name: 'Discord',
    category: 'gaming',
    description: 'Komunikator głosowy i tekstowy dla graczy z niskim opóźnieniem.',
    badge: 'Gaming',
  },
  {
    id: 'EpicGames.EpicGamesLauncher',
    name: 'Epic Games Launcher',
    category: 'gaming',
    description: 'Launcher dla Fortnite, Unreal Engine i darmowych gier tygodnia.',
  },
  {
    id: 'OBSProject.OBSStudio',
    name: 'OBS Studio',
    category: 'gaming',
    description: 'Darmowy program do nagrywania rozgrywki i streamingu z obsługą NVENC/AMF.',
  },
  {
    id: 'Spotify.Spotify',
    name: 'Spotify',
    category: 'gaming',
    description: 'Odtwarzacz muzyki w tle podczas sesji gamingowych.',
  },

  // Hardware Monitoring & Tuning
  {
    id: 'Guru3D.Afterburner',
    name: 'MSI Afterburner',
    category: 'monitoring',
    description: 'Podkręcanie GPU, krzywa wentylatorów i statystyki RTSS w grach.',
    badge: 'Pro',
  },
  {
    id: 'REALiX.HWiNFO',
    name: 'HWiNFO64',
    category: 'monitoring',
    description: 'Najdokładniejszy monitor temperatur, napięć, zegarów i czujników PC.',
    badge: 'Pro',
  },
  {
    id: 'TechPowerUp.GPU-Z',
    name: 'GPU-Z',
    category: 'monitoring',
    description: 'Szczegółowa diagnostyka karty graficznej, VRAM, PCIe i ReBAR.',
  },
  {
    id: 'CPUID.CPU-Z',
    name: 'CPU-Z',
    category: 'monitoring',
    description: 'Weryfikacja procesora, płyty głównej, BIOS oraz taktowania RAM XMP.',
  },

  // Essential Utilities
  {
    id: '7zip.7zip',
    name: '7-Zip',
    category: 'utilities',
    description: 'Lekki i ultraszybki archiwizator plików ZIP, RAR i 7Z.',
    badge: 'Niezbędnik',
  },
  {
    id: 'VideoLAN.VLC',
    name: 'VLC Media Player',
    category: 'utilities',
    description: 'Uniwersalny odtwarzacz wideo obsługujący wszystkie kodeki.',
  },
  {
    id: 'ShareX.ShareX',
    name: 'ShareX',
    category: 'utilities',
    description: 'Błyskawiczne zrzuty ekranu, nagrywanie GIF/MP4 i edycja.',
  },
  {
    id: 'Notepad++.Notepad++',
    name: 'Notepad++',
    category: 'utilities',
    description: 'Szybki edytor plików konfiguracyjnych (.cfg, .ini, .json).',
  },
  {
    id: 'Microsoft.PowerToys',
    name: 'Microsoft PowerToys',
    category: 'utilities',
    description: 'Zestaw narzędzi dla zaawansowanych (FancyZones, Color Picker, Awake).',
  },

  // Browsers
  {
    id: 'Brave.Brave',
    name: 'Brave Browser',
    category: 'browsers',
    description: 'Szybka przeglądarka z wbudowaną blokadą reklam i trackerów.',
    badge: 'Prywatność',
  },
  {
    id: 'Mozilla.Firefox',
    name: 'Mozilla Firefox',
    category: 'browsers',
    description: 'Niezależna przeglądarka dbająca o prywatność i niższe zużycie RAM.',
  },
  {
    id: 'Google.Chrome',
    name: 'Google Chrome',
    category: 'browsers',
    description: 'Najpopularniejsza przeglądarka internetowa z synchronizacją Google.',
  },

  // Required Gaming Runtimes
  {
    id: 'Microsoft.VCRedist.2015+.x64',
    name: 'Visual C++ Redistributable (x64)',
    category: 'runtimes',
    description: 'Wymagane biblioteki uruchomieniowe C++ (2015–2022) dla niemal każdej gry PC.',
    badge: 'Wymagane',
  },
  {
    id: 'Microsoft.DirectX',
    name: 'DirectX End-User Runtime',
    category: 'runtimes',
    description: 'Komplet bibliotek DirectX 9/10/11 naprawiający błędy brakujących plików DLL.',
    badge: 'Wymagane',
  },
  {
    id: 'Microsoft.DotNet.DesktopRuntime.8',
    name: '.NET 8 Desktop Runtime',
    category: 'runtimes',
    description: 'Środowisko uruchomieniowe wymagane przez nowoczesne narzędzia i mody gier.',
  },
];

// ============================================================================
// Curated Telemetry Scheduled Tasks Catalog (11 Safe Reversible Tasks)
// ============================================================================

export const TELEMETRY_TASKS_CATALOG: TelemetryTaskCatalogItem[] = [
  {
    path: '\\Microsoft\\Windows\\Application Experience\\Microsoft Compatibility Appraiser',
    name: 'Microsoft Compatibility Appraiser',
    description: 'Skanuje dysk i aplikacje w tle pod kątem telemetrii zgodności Windows (częste skoki CPU/SSD).',
    category: 'telemetry',
  },
  {
    path: '\\Microsoft\\Windows\\Application Experience\\ProgramDataUpdater',
    name: 'ProgramDataUpdater',
    description: 'Zbiera informacje o zainstalowanych programach dla programu poprawy jakości.',
    category: 'telemetry',
  },
  {
    path: '\\Microsoft\\Windows\\Application Experience\\MareBackup',
    name: 'MareBackup',
    description: 'Kopia danych analitycznych zgodności aplikacji Microsoft.',
    category: 'telemetry',
  },
  {
    path: '\\Microsoft\\Windows\\Application Experience\\StartupAppTask',
    name: 'StartupAppTask',
    description: 'Skanuje aplikacje startowe i raportuje ich czas uruchamiania do Microsoft.',
    category: 'telemetry',
  },
  {
    path: '\\Microsoft\\Windows\\Customer Experience Improvement Program\\Consolidator',
    name: 'CEIP Consolidator',
    description: 'Agreguje i wysyła dane użycia systemu w ramach Customer Experience Improvement Program.',
    category: 'telemetry',
  },
  {
    path: '\\Microsoft\\Windows\\Customer Experience Improvement Program\\UsbCeip',
    name: 'USB CEIP',
    description: 'Zbiera statystyki statystyczne dotyczące podłączonych urządzeń USB.',
    category: 'telemetry',
  },
  {
    path: '\\Microsoft\\Windows\\Feedback\\Siuf\\DmClient',
    name: 'Feedback Siuf DmClient',
    description: 'Zarządza powiadomieniami i prośbami o opinie na temat systemu Windows.',
    category: 'feedback',
  },
  {
    path: '\\Microsoft\\Windows\\Feedback\\Siuf\\DmClientOnScenarioDownload',
    name: 'Feedback DmClientOnScenarioDownload',
    description: 'Pobiera scenariusze ankiet i opinii systemu Windows w tle.',
    category: 'feedback',
  },
  {
    path: '\\Microsoft\\Windows\\Windows Error Reporting\\QueueReporting',
    name: 'Windows Error Reporting Queue',
    description: 'Okresowo wysyła raporty o błędach aplikacji do serwerów Microsoft.',
    category: 'diagnostic',
  },
  {
    path: '\\Microsoft\\Windows\\DiskDiagnostic\\Microsoft-Windows-DiskDiagnosticDataCollector',
    name: 'Disk Diagnostic Data Collector',
    description: 'Raportuje okresowe statystyki diagnostyczne dysków do Microsoft.',
    category: 'diagnostic',
  },
  {
    path: '\\Microsoft\\Windows\\Maps\\MapsUpdateTask',
    name: 'MapsUpdateTask',
    description: 'Sprawdza aktualizacje map offline w tle.',
    category: 'diagnostic',
  },
];
