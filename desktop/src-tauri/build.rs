fn main() {
    println!("cargo:rerun-if-env-changed=ALPHA_HARNESS_VERSION");
    if let Ok(version) = std::env::var("ALPHA_HARNESS_VERSION") {
        assert!(
            !version.starts_with('v'),
            "ALPHA_HARNESS_VERSION must be bare, as 2026.10.21, not {version}"
        );
    }
    println!("cargo:rerun-if-env-changed=ALPHA_HARNESS_WHEEL_SHA256");
    if let Ok(hash) = std::env::var("ALPHA_HARNESS_WHEEL_SHA256") {
        assert!(
            hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()),
            "ALPHA_HARNESS_WHEEL_SHA256 must be the wheel's SHA-256 in hex, not {hash:?}"
        );
    }
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&["startup_status", "open_brain"]),
        ),
    )
    .expect("the app's commands could not be declared");
}
