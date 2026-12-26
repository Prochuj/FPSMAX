//! Totals counted by Windows since boot. The caller turns two readings into a speed.
use serde::Serialize;
use windows::Win32::Foundation::CloseHandle;
use windows::Win32::NetworkManagement::IpHelper::{FreeMibTable, GetIfTable2, MIB_IF_ROW2, MIB_IF_TABLE2};
use windows::Win32::Storage::FileSystem::{CreateFileW, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING};
use windows::Win32::System::IO::DeviceIoControl;
use windows::Win32::System::Ioctl::{DISK_PERFORMANCE, IOCTL_DISK_PERFORMANCE};
use windows::core::HSTRING;

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Net {
    id: u32,
    received: u64,
    sent: u64,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Disk {
    id: u32,
    read: i64,
    written: i64,
    /// Both in 100 ns units.
    idle_time: i64,
    query_time: i64,
}

/// Physical adapters only: VPN and virtual ones would count the same bytes again.
pub fn net() -> Vec<Net> {
    const HARDWARE: u8 = 1; // first bit of InterfaceAndOperStatusFlags
    let mut table: *mut MIB_IF_TABLE2 = std::ptr::null_mut();
    unsafe {
        if GetIfTable2(&mut table).is_err() || table.is_null() {
            return Vec::new();
        }
        // SAFETY: Windows allocated NumEntries rows behind the one-element array
        let rows = std::slice::from_raw_parts((&raw const (*table).Table).cast::<MIB_IF_ROW2>(), (*table).NumEntries as usize);
        let out = rows
            .iter()
            .filter(|r| r.InterfaceAndOperStatusFlags._bitfield & HARDWARE != 0)
            .map(|r| Net { id: r.InterfaceIndex, received: r.InOctets, sent: r.OutOctets })
            .collect();
        FreeMibTable(table.cast());
        out
    }
}

pub fn disks() -> Vec<Disk> {
    // ponytail: disks numbered 16 and up are left out; list the volumes if anyone has that many
    (0..16).filter_map(disk).collect()
}

/// Opening without any access right is enough for the counters and needs no administrator.
fn disk(id: u32) -> Option<Disk> {
    let mut p = DISK_PERFORMANCE::default();
    let mut len = 0;
    unsafe {
        let path = HSTRING::from(format!(r"\\.\PhysicalDrive{id}"));
        let h = CreateFileW(&path, 0, FILE_SHARE_READ | FILE_SHARE_WRITE, None, OPEN_EXISTING, Default::default(), None).ok()?;
        let size = size_of::<DISK_PERFORMANCE>() as u32;
        let done = DeviceIoControl(h, IOCTL_DISK_PERFORMANCE, None, 0, Some((&raw mut p).cast()), size, Some(&mut len), None);
        let _ = CloseHandle(h);
        done.ok()?;
    }
    Some(Disk { id, read: p.BytesRead, written: p.BytesWritten, idle_time: p.IdleTime, query_time: p.QueryTime })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn written_bytes_show_up_on_a_disk() {
        let total = || disks().iter().map(|d| d.written).sum::<i64>();
        let before = total();
        let path = std::env::temp_dir().join(format!("fpsmax-counters-{}", std::process::id()));
        let file = std::fs::File::create(&path).unwrap();
        std::io::Write::write_all(&mut &file, &vec![7u8; 8 << 20]).unwrap();
        file.sync_all().unwrap();
        let after = total();
        drop(file);
        std::fs::remove_file(path).unwrap();
        assert!(after - before >= 8 << 20, "{before} -> {after}");
        assert!(disks().iter().all(|d| d.query_time > 0 && d.idle_time >= 0));
    }
}
