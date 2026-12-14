//! Run after packaging, and again with MARGIN_VERIFY_PUBLISHED=1 after release.
//! Uses the real updater verifier without running an installer or touching user data.
#![cfg(windows)]
use std::{fs, path::Path, time::Duration};
use tauri::test::{mock_builder, mock_context, noop_assets};
use tauri_plugin_updater::UpdaterExt;

#[test]
#[ignore = "needs a signed Windows installer in release/"]
fn signed_release() {
    let mut context = mock_context(noop_assets());
    let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    context.config_mut().plugins = serde_json::from_value(config["plugins"].clone()).unwrap();
    context.package_info_mut().version = "0.3.1".parse().unwrap();
    let app = mock_builder()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .build(context).unwrap();
    let updater = app.updater_builder().timeout(Duration::from_secs(45)).build().unwrap();
    let dir = Path::new("../release");
    let manifest: serde_json::Value = serde_json::from_slice(&fs::read(dir.join("latest.json")).unwrap()).unwrap();
    let version = env!("CARGO_PKG_VERSION");
    let name = format!("Margin_{version}_x64-setup.exe");
    let mut bytes = fs::read(dir.join(&name)).unwrap();
    let update = updater.restore_update(manifest.clone()).unwrap().unwrap();
    assert_eq!(update.version, version);
    assert_eq!(update.download_url.as_str(), format!("https://github.com/f-aamir-ali/margin/releases/download/v{version}/{name}"));
    update.verify(&bytes).unwrap();
    if std::env::var("MARGIN_VERIFY_PUBLISHED").as_deref() == Ok("1") {
        tauri::async_runtime::block_on(async {
            let online = updater.check().await.unwrap().expect("no newer release");
            assert_eq!(online.version, version);
            assert_eq!(online.download_url, update.download_url);
            let downloaded = online.download(|_, _| {}, || {}).await.unwrap();
            assert!(bytes == downloaded, "published installer differs from the build");
        });
    }
    let mut wrong = manifest;
    wrong["version"] = serde_json::json!("99.0.0");
    assert!(updater.restore_update(wrong).unwrap().unwrap().verify(&bytes).is_err());
    bytes[0] ^= 1;
    assert!(update.verify(&bytes).is_err());
}
