//! Stand-in for a game: presents frames from a tiny window behind all others at a known pace, with a hitch every 100 frames.
use std::time::{Duration, Instant};
use windows::Win32::Foundation::HMODULE;
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
use windows::Win32::Graphics::Direct3D11::{D3D11_CREATE_DEVICE_FLAG, D3D11_SDK_VERSION, D3D11CreateDeviceAndSwapChain};
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_MODE_DESC, DXGI_SAMPLE_DESC};
use windows::Win32::Graphics::Dxgi::{DXGI_PRESENT, DXGI_SWAP_CHAIN_DESC, DXGI_SWAP_EFFECT_FLIP_DISCARD, DXGI_USAGE_RENDER_TARGET_OUTPUT};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, HWND_BOTTOM, SWP_NOACTIVATE, SWP_SHOWWINDOW, SetWindowPos, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_POPUP,
};
use windows::core::w;

fn main() -> windows::core::Result<()> {
    let arg = |i, d| std::env::args().nth(i).and_then(|a| a.parse().ok()).unwrap_or(d);
    let (seconds, ms) = (arg(1, 10), arg(2, 10));
    unsafe {
        let hwnd = CreateWindowExW(WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW, w!("STATIC"), w!("presenter"), WS_POPUP, 0, 0, 64, 64, None, None, None, None)?;
        SetWindowPos(hwnd, Some(HWND_BOTTOM), 0, 0, 64, 64, SWP_NOACTIVATE | SWP_SHOWWINDOW)?;
        let desc = DXGI_SWAP_CHAIN_DESC {
            BufferDesc: DXGI_MODE_DESC { Width: 64, Height: 64, Format: DXGI_FORMAT_B8G8R8A8_UNORM, ..Default::default() },
            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            BufferUsage: DXGI_USAGE_RENDER_TARGET_OUTPUT,
            BufferCount: 2,
            OutputWindow: hwnd,
            Windowed: true.into(),
            SwapEffect: DXGI_SWAP_EFFECT_FLIP_DISCARD,
            ..Default::default()
        };
        let mut chain = None;
        D3D11CreateDeviceAndSwapChain(
            None, D3D_DRIVER_TYPE_HARDWARE, HMODULE::default(), D3D11_CREATE_DEVICE_FLAG(0), None, D3D11_SDK_VERSION,
            Some(&desc), Some(&mut chain), None, None, None,
        )?;
        let chain = chain.unwrap();
        let end = Instant::now() + Duration::from_secs(seconds);
        let mut n = 0u32;
        while Instant::now() < end {
            let hr = chain.Present(0, DXGI_PRESENT(0));
            hr.ok()?;
            if n == 50 { eprintln!("status {hr:?}"); }
            n += 1;
            let next = Instant::now() + Duration::from_millis(if n % 100 == 0 { ms * 5 } else { ms });
            while Instant::now() < next {
                std::hint::spin_loop();
            }
        }
    }
    Ok(())
}
