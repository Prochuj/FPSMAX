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
    size_bytes: i64,
    file_count: i64,
}

/// The user's recycle bins on all drives together.
pub fn bin() -> Result<Bin, String> {
    let mut info = SHQUERYRBINFO { cbSize: size_of::<SHQUERYRBINFO>() as u32, ..Default::default() };
    unsafe { SHQueryRecycleBinW(PCWSTR::null(), &mut info) }.map_err(|e| e.message().to_string())?;
    Ok(Bin { size_bytes: info.i64Size, file_count: info.i64NumItems })
}

pub fn empty_bin() -> Result<(), String> {
    if bin()?.file_count == 0 {
        return Ok(()); // Windows reports an error for a bin that is already empty
    }
    let quiet = SHERB_NOCONFIRMATION | SHERB_NOPROGRESSUI | SHERB_NOSOUND;
    unsafe { SHEmptyRecycleBinW(None, PCWSTR::null(), quiet) }.map_err(|e| e.message().to_string())
}

#[cfg(test)]
mod tests {
    #[test]
    fn reads_the_bin() {
        let bin = super::bin().unwrap();
        assert!(bin.size_bytes >= 0 && bin.file_count >= 0);
    }
}
