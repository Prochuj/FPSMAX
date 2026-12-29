use serde::Serialize;
use windows::Win32::UI::Shell::{
    IsUserAnAdmin, SHERB_NOCONFIRMATION, SHERB_NOPROGRESSUI, SHERB_NOSOUND, SHEmptyRecycleBinW, SHQUERYRBINFO, SHQueryRecycleBinW,
};
use windows::core::PCWSTR;

pub fn is_admin() -> bool {
    unsafe { IsUserAnAdmin() }.as_bool()
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Bin {
    pub size_bytes: u64,
    pub file_count: u64,
}

/// The user's recycle bins on all drives together.
pub fn bin() -> Result<Bin, String> {
    let mut info = SHQUERYRBINFO { cbSize: size_of::<SHQUERYRBINFO>() as u32, ..Default::default() };
    unsafe { SHQueryRecycleBinW(PCWSTR::null(), &mut info) }.map_err(|e| e.message().to_string())?;
    Ok(Bin { size_bytes: info.i64Size.max(0) as u64, file_count: info.i64NumItems.max(0) as u64 })
}

pub fn empty_bin() -> Result<(), String> {
    if bin()?.file_count == 0 {
        return Ok(()); // Windows reports an error for a bin that is already empty
    }
    let quiet = SHERB_NOCONFIRMATION | SHERB_NOPROGRESSUI | SHERB_NOSOUND;
    unsafe { SHEmptyRecycleBinW(None, PCWSTR::null(), quiet) }.map_err(|e| e.message().to_string())
}

/// Moves to the Recycle Bin. Where there is none (network and removable drives) Windows asks before it
/// deletes for good.
pub fn recycle(path: &std::path::Path) -> Result<(), String> {
    use windows::Win32::UI::Shell::{FO_DELETE, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_SILENT, FOF_WANTNUKEWARNING, SHFILEOPSTRUCTW, SHFileOperationW};
    // The list of files ends with a second zero
    let from: Vec<u16> = path.to_string_lossy().encode_utf16().chain([0, 0]).collect();
    let mut op = SHFILEOPSTRUCTW {
        wFunc: FO_DELETE,
        pFrom: PCWSTR(from.as_ptr()),
        fFlags: (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_WANTNUKEWARNING).0 as u16,
        ..Default::default()
    };
    match unsafe { SHFileOperationW(&mut op) } {
        0 if op.fAnyOperationsAborted.as_bool() => Err("anulowano.".into()),
        0 => Ok(()),
        code => Err(format!("kod błędu {code:#x}.")),
    }
}

/// Opens the folder with the item selected.
pub fn reveal(path: &std::path::Path) -> Result<(), String> {
    use windows::Win32::UI::Shell::{ILCreateFromPathW, ILFree, SHOpenFolderAndSelectItems};
    let _com = crate::system::Com::new();
    unsafe {
        let id = ILCreateFromPathW(&windows::core::HSTRING::from(path));
        if id.is_null() {
            return Err("nie znaleziono elementu.".into());
        }
        let done = SHOpenFolderAndSelectItems(id, None, 0);
        ILFree(Some(id));
        done.map_err(|e| e.message().to_string())
    }
}

/// Opens a file or program the way a double click would, with FPSMAX's own rights.
pub fn open(file: &str, args: &str) -> Result<(), String> {
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    use windows::core::HSTRING;
    let done = unsafe { ShellExecuteW(None, None, &HSTRING::from(file), &HSTRING::from(args), None, SW_SHOWNORMAL) };
    let code = done.0 as usize;
    if code > 32 { Ok(()) } else { Err(std::io::Error::from_raw_os_error(code as i32).to_string()) }
}

/// Asks where to save (with a proposed path) or which file to open. None when the user cancels.
pub fn pick_file(owner: Option<isize>, title: &str, types: &[(&str, &str)], save: Option<&std::path::Path>) -> Option<std::path::PathBuf> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize};
    use windows::Win32::UI::Shell::Common::COMDLG_FILTERSPEC;
    use windows::Win32::UI::Shell::{
        FileOpenDialog, FileSaveDialog, IFileDialog, IShellItem, SHCreateItemFromParsingName, SIGDN_FILESYSPATH,
    };
    use windows::core::HSTRING;

    let ask = || unsafe {
        let class = if save.is_some() { &FileSaveDialog } else { &FileOpenDialog };
        let dialog: IFileDialog = CoCreateInstance(class, None, CLSCTX_INPROC_SERVER)?;
        dialog.SetTitle(&HSTRING::from(title))?;
        let texts: Vec<_> = types.iter().map(|(name, ext)| (HSTRING::from(*name), HSTRING::from(format!("*.{ext}")))).collect();
        let specs: Vec<_> = texts.iter().map(|(n, e)| COMDLG_FILTERSPEC { pszName: PCWSTR(n.as_ptr()), pszSpec: PCWSTR(e.as_ptr()) }).collect();
        dialog.SetFileTypes(&specs)?;
        dialog.SetDefaultExtension(&HSTRING::from(types[0].1))?;
        if let Some(path) = save {
            dialog.SetFileName(&HSTRING::from(path.file_name().unwrap_or_default()))?;
            if let Some(folder) = path.parent()
                && let Ok(folder) = SHCreateItemFromParsingName::<_, _, IShellItem>(&HSTRING::from(folder), None)
            {
                dialog.SetFolder(&folder)?;
            }
        }
        dialog.Show(owner.map(|h| HWND(h as *mut _)))?;
        let chosen = dialog.GetResult()?.GetDisplayName(SIGDN_FILESYSPATH)?;
        let path = chosen.to_hstring().to_os_string().into();
        CoTaskMemFree(Some(chosen.0 as *const _));
        windows::core::Result::Ok(path)
    };
    // Dialogs need an apartment of their own, unlike the rest of the app
    std::thread::scope(|s| {
        s.spawn(|| unsafe {
            _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            let path = ask().ok();
            CoUninitialize();
            path
        })
        .join()
        .ok()?
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn reads_the_bin() {
        assert!(super::bin().is_ok());
    }
}
