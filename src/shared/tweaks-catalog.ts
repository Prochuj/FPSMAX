// The data lives in catalog.json because the Rust backend (src-tauri/src/catalog.rs) reads it too.
import * as catalog from './catalog.json';
import type { DnsPreset, ManagedServiceDefinition, TelemetryTaskCatalogItem, ThemeDefinition, TweakDefinition, WingetAppCatalogItem } from './types';

export const GAMING_TWEAKS = catalog.GAMING_TWEAKS as TweakDefinition[];
export const DNS_PRESETS = catalog.DNS_PRESETS as DnsPreset[];
/** Colours: keep in sync with src/index.css */
export const THEMES = catalog.THEMES as ThemeDefinition[];
export const WINGET_APPS_CATALOG = catalog.WINGET_APPS_CATALOG as WingetAppCatalogItem[];
export const MANAGED_SERVICES_CATALOG = catalog.MANAGED_SERVICES_CATALOG as ManagedServiceDefinition[];
export const TELEMETRY_TASKS_CATALOG = catalog.TELEMETRY_TASKS_CATALOG as TelemetryTaskCatalogItem[];
