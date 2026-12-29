//! Program icons, read straight from .ico, .exe and .dll files.
use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, DIB_RGB_COLORS, DeleteObject, GetDC, GetDIBits, HBITMAP, ReleaseDC,
};
use windows::Win32::UI::WindowsAndMessaging::{DestroyIcon, GetIconInfo, HICON, ICONINFO, PrivateExtractIconsW};

pub const SIZE: usize = 48;

unsafe fn pixels(bitmap: HBITMAP) -> Option<Vec<u8>> {
    let mut info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: SIZE as i32,
            biHeight: -(SIZE as i32), // top row first
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut out = vec![0u8; SIZE * SIZE * 4];
    unsafe {
        let dc = GetDC(None::<HWND>);
        let rows = GetDIBits(dc, bitmap, 0, SIZE as u32, Some(out.as_mut_ptr().cast()), &mut info, DIB_RGB_COLORS);
        ReleaseDC(None, dc);
        (rows == SIZE as i32).then_some(out)
    }
}

/// 48x48 BGRA, or None if the file has no such icon.
/// A negative index is a resource id, as in the registry's "file.exe,-101".
pub fn read(path: &str, index: i32) -> Option<Vec<u8>> {
    let mut name = [0u16; 260];
    let wide: Vec<u16> = path.encode_utf16().collect();
    name.get_mut(..wide.len()).filter(|_| wide.len() < 260)?.copy_from_slice(&wide);
    unsafe {
        let mut icons = [HICON::default()];
        let found = PrivateExtractIconsW(&name, index, SIZE as i32, SIZE as i32, Some(&mut icons), None, 0);
        if found == 0 || found == u32::MAX || icons[0].is_invalid() {
            return None;
        }
        let mut info = ICONINFO::default();
        let ok = GetIconInfo(icons[0], &mut info).is_ok();
        let _ = DestroyIcon(icons[0]);
        if !ok {
            return None;
        }
        let (color, mask) = (pixels(info.hbmColor), pixels(info.hbmMask));
        let _ = DeleteObject(info.hbmColor.into());
        let _ = DeleteObject(info.hbmMask.into());
        let mut color = color?;
        // Icons from before Windows XP have no alpha channel, only a black and white mask
        if color.as_chunks::<4>().0.iter().all(|p| p[3] == 0) {
            for (p, m) in color.as_chunks_mut::<4>().0.iter_mut().zip(mask?.as_chunks::<4>().0) {
                p[3] = if m[0] == 0 { 255 } else { 0 };
            }
        }
        Some(color)
    }
}

/// An .ico file as a link the window can show. It needs no compression, unlike PNG.
pub fn data_url(bgra: &[u8]) -> String {
    let mask = SIZE.div_ceil(32) * 4 * SIZE;
    let image = (40 + bgra.len() + mask) as u32;
    let mut ico = vec![0, 0, 1, 0, 1, 0, SIZE as u8, SIZE as u8, 0, 0, 1, 0, 32, 0];
    // Size and offset of the image, then BITMAPINFOHEADER; its height counts the mask too
    for n in [image, 22, 40, SIZE as u32, SIZE as u32 * 2, 1 | 32 << 16, 0, 0, 0, 0, 0, 0] {
        ico.extend(n.to_le_bytes());
    }
    ico.extend(bgra.as_chunks::<{ SIZE * 4 }>().0.iter().rev().flatten()); // bottom row first
    ico.resize(ico.len() + mask, 0);
    format!("data:image/x-icon;base64,{}", crate::util::base64(&ico))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_real_icon_and_rejects_the_rest() {
        let root = std::env::var("SystemRoot").unwrap();
        let icon = read(&format!("{root}\\explorer.exe"), 0).unwrap();
        assert_eq!(icon.len(), SIZE * SIZE * 4);
        assert!(icon.as_chunks::<4>().0.iter().any(|p| p[3] == 255) && icon.as_chunks::<4>().0.iter().any(|p| p[3] == 0));
        assert!(data_url(&icon).starts_with("data:image/x-icon;base64,AAABAAEAMDAAAAEAIAC"));
        assert!(read(&format!("{root}\\win.ini"), 0).is_none());
        assert!(read("C:\\missing.exe", 0).is_none());
        assert!(read(&"x".repeat(400), 0).is_none());
    }
}
