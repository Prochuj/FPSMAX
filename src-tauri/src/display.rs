use serde::Serialize;
use std::collections::HashMap;
use windows::Win32::Devices::Display::{
    DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME, DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME, DISPLAYCONFIG_MODE_INFO, DISPLAYCONFIG_PATH_INFO,
    DISPLAYCONFIG_SOURCE_DEVICE_NAME, DISPLAYCONFIG_TARGET_DEVICE_NAME, DisplayConfigGetDeviceInfo, GetDisplayConfigBufferSizes,
    QDC_ONLY_ACTIVE_PATHS, QueryDisplayConfig,
};
use windows::Win32::Graphics::Gdi::{
    DEVMODEW, DISPLAY_DEVICE_ATTACHED_TO_DESKTOP, DISPLAY_DEVICE_PRIMARY_DEVICE, DISPLAY_DEVICEW, ENUM_CURRENT_SETTINGS,
    ENUM_DISPLAY_SETTINGS_MODE, EnumDisplayDevicesW, EnumDisplaySettingsW,
};
use windows::core::PCWSTR;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Display {
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub current_hz: u32,
    pub max_supported_hz: u32,
    /// A fast monitor left at a slow setting.
    pub is_refresh_rate_trap: bool,
    pub is_primary: bool,
}

/// Names from the monitors themselves ("DELL S2721DGF") by GDI device name ("\\\\.\\DISPLAY1").
fn friendly_names() -> HashMap<String, String> {
    let (mut paths, mut modes) = (0, 0);
    let wide = |s: &[u16]| String::from_utf16_lossy(&s[..s.iter().position(|c| *c == 0).unwrap_or(s.len())]);
    unsafe {
        if GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &mut paths, &mut modes).is_err() {
            return HashMap::new();
        }
        let mut path = vec![DISPLAYCONFIG_PATH_INFO::default(); paths as usize];
        let mut mode = vec![DISPLAYCONFIG_MODE_INFO::default(); modes as usize];
        if QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &mut paths, path.as_mut_ptr(), &mut modes, mode.as_mut_ptr(), None).is_err() {
            return HashMap::new();
        }
        path.truncate(paths as usize);
        path.iter()
            .filter_map(|p| {
                let mut source = DISPLAYCONFIG_SOURCE_DEVICE_NAME::default();
                source.header.r#type = DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME;
                source.header.size = size_of_val(&source) as u32;
                (source.header.adapterId, source.header.id) = (p.sourceInfo.adapterId, p.sourceInfo.id);
                let mut target = DISPLAYCONFIG_TARGET_DEVICE_NAME::default();
                target.header.r#type = DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME;
                target.header.size = size_of_val(&target) as u32;
                (target.header.adapterId, target.header.id) = (p.targetInfo.adapterId, p.targetInfo.id);
                let known = DisplayConfigGetDeviceInfo(&mut source.header) == 0 && DisplayConfigGetDeviceInfo(&mut target.header) == 0;
                let name = wide(&target.monitorFriendlyDeviceName).trim().to_string();
                (known && !name.is_empty()).then(|| (wide(&source.viewGdiDeviceName), name))
            })
            .collect()
    }
}

pub fn list() -> Vec<Display> {
    let mut out: Vec<Display> = Vec::new();
    let names = friendly_names();
    unsafe {
        for i in 0.. {
            let mut d = DISPLAY_DEVICEW { cb: size_of::<DISPLAY_DEVICEW>() as u32, ..Default::default() };
            if !EnumDisplayDevicesW(None, i, &mut d, 0).as_bool() {
                break;
            }
            let name = PCWSTR(d.DeviceName.as_ptr());
            let mode = |n| {
                let mut m = DEVMODEW { dmSize: size_of::<DEVMODEW>() as u16, ..Default::default() };
                EnumDisplaySettingsW(name, n, &mut m).as_bool().then_some(m)
            };
            if !d.StateFlags.contains(DISPLAY_DEVICE_ATTACHED_TO_DESKTOP) {
                continue;
            }
            let Some(cur) = mode(ENUM_CURRENT_SETTINGS) else { continue };
            let max = (0..)
                .map_while(|n| mode(ENUM_DISPLAY_SETTINGS_MODE(n)))
                .filter(|m| (m.dmPelsWidth, m.dmPelsHeight) == (cur.dmPelsWidth, cur.dmPelsHeight))
                .map(|m| m.dmDisplayFrequency)
                .max();
            let hz = if cur.dmDisplayFrequency > 1 { cur.dmDisplayFrequency } else { 60 }; // 0 and 1 mean "the default"
            let max = max.unwrap_or(0).max(hz);
            let is_primary = d.StateFlags.contains(DISPLAY_DEVICE_PRIMARY_DEVICE);
            let name = names.get(&name.to_string().unwrap_or_default()).cloned();
            out.push(Display {
                name: name.unwrap_or_else(|| format!("Monitor {}{}", out.len() + 1, if is_primary { " (Główny)" } else { "" })),
                width: cur.dmPelsWidth,
                height: cur.dmPelsHeight,
                current_hz: hz,
                max_supported_hz: max,
                is_refresh_rate_trap: (hz <= 60 && max >= 100) || max - hz >= 30,
                is_primary,
            });
        }
    }
    out
}
