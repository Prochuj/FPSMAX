use serde::Serialize;
use windows::Win32::Graphics::Gdi::{
    DEVMODEW, DISPLAY_DEVICE_ATTACHED_TO_DESKTOP, DISPLAY_DEVICE_PRIMARY_DEVICE, DISPLAY_DEVICEW, ENUM_CURRENT_SETTINGS,
    ENUM_DISPLAY_SETTINGS_MODE, EnumDisplayDevicesW, EnumDisplaySettingsW,
};
use windows::core::PCWSTR;

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Display {
    device_name: String,
    width: u32,
    height: u32,
    current_hz: u32,
    max_hz: u32,
    is_primary: bool,
}

pub fn list() -> Vec<Display> {
    let mut out = Vec::new();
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
            out.push(Display {
                device_name: name.to_string().unwrap_or_default(),
                width: cur.dmPelsWidth,
                height: cur.dmPelsHeight,
                current_hz: cur.dmDisplayFrequency,
                max_hz: max.unwrap_or(0).max(cur.dmDisplayFrequency),
                is_primary: d.StateFlags.contains(DISPLAY_DEVICE_PRIMARY_DEVICE),
            });
        }
    }
    out
}
