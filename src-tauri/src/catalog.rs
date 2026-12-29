//! Texts and definitions shared with the window: src/shared/catalog.json.
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::sync::LazyLock;

#[derive(Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub struct Catalog {
    pub gaming_tweaks: Vec<Tweak>,
    pub network_tweaks: Vec<Tweak>,
    pub dns_presets: Vec<Dns>,
    pub profiles: Vec<Profile>,
    pub themes: Vec<Theme>,
    pub game_presets: Vec<GamePreset>,
    pub managed_services_catalog: Vec<Service>,
    pub debloat_apps_catalog: Vec<App>,
    pub winget_apps_catalog: Vec<WingetApp>,
    pub telemetry_tasks_catalog: Vec<TaskInfo>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Tweak {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub requires_admin: bool,
    #[serde(default)]
    pub requires_reboot: bool,
    #[serde(default)]
    pub recommended: bool,
    #[serde(flatten)]
    pub rest: Map<String, Value>,
}

#[derive(Deserialize)]
pub struct Dns {
    pub id: String,
    pub name: String,
    pub primary: String,
    pub secondary: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    pub id: String,
    pub name: String,
    pub power_plan: String,
    pub enabled_tweaks: Vec<String>,
    pub enabled_network_tweaks: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Theme {
    pub id: String,
    pub accent_hex: String,
    pub accent_soft_hex: String,
    pub bg_hex: String,
    pub surface_hex: String,
    pub glow_hex: [String; 2],
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GamePreset {
    pub name: String,
    pub match_keywords: Vec<String>,
    pub steam_app_id: Option<String>,
    pub exe_names: Vec<String>,
    pub recommended_launch_options: String,
    pub recommended_priority: String,
    pub recommended_affinity: String,
    pub fps_tip: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Service {
    pub name: String,
    pub display_name: String,
    #[serde(flatten)]
    pub rest: Map<String, Value>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct App {
    pub package_name: String,
    pub display_name: String,
    #[serde(default)]
    pub safe_to_remove: bool,
    #[serde(flatten)]
    pub rest: Map<String, Value>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct WingetApp {
    pub id: String,
    pub name: String,
    #[serde(flatten)]
    pub rest: Map<String, Value>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct TaskInfo {
    pub path: String,
    pub name: String,
    pub description: String,
}

pub static CATALOG: LazyLock<Catalog> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../src/shared/catalog.json")).expect("catalog.json does not match catalog.rs")
});

#[cfg(test)]
mod tests {
    #[test]
    fn catalog_matches_the_types() {
        assert!(super::CATALOG.gaming_tweaks.len() > 40);
        assert!(super::CATALOG.themes.iter().any(|t| t.id == "emerald-obsidian"));
    }
}
