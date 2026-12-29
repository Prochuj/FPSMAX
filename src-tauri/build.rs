fn main() {
    println!("cargo:rerun-if-changed=app.manifest");
    let mut windows = tauri_build::WindowsAttributes::new();
    // Development builds and tests run without administrator rights
    if std::env::var("PROFILE").as_deref() == Ok("release") {
        windows = windows.app_manifest(include_str!("app.manifest"));
    }
    tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(windows)).expect("tauri-build");
}
