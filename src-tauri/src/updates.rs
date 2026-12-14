//! One verified installer per process. A network request never holds up launch or shutdown.
use std::time::Duration;
use tauri::{AppHandle, Manager, State, async_runtime::Mutex};
use tauri_plugin_updater::{Update, UpdaterExt};

#[derive(Default)]
pub struct Updates(Mutex<Option<(Update, Vec<u8>)>>);

#[tauri::command]
pub async fn check_update(app: AppHandle, updates: State<'_, Updates>) -> Result<Option<String>, String> {
    // Dev builds and the separate desktop test profile must never update a real installation.
    if cfg!(debug_assertions) || app.config().identifier != "com.faamirali.margin" {
        return Ok(None);
    }
    let mut pending = updates.0.lock().await;
    if let Some((update, _)) = pending.as_ref() {
        return Ok(Some(update.version.clone()));
    }
    let updater = app.updater_builder()
        .timeout(Duration::from_secs(15))
        .restart_after_install(false)
        .build().map_err(|e| e.to_string())?;
    let Some(mut update) = updater.check().await.map_err(|e| e.to_string())? else {
        return Ok(None);
    };
    let version = update.version.clone();
    let expected = format!("https://github.com/f-aamir-ali/margin/releases/download/v{version}/Margin_{version}_x64-setup.exe");
    if update.download_url.as_str() != expected {
        return Err("Unexpected update location".into());
    }
    update.timeout = Some(Duration::from_secs(120));
    // The updater verifies both the binary and its signed version before returning.
    let bytes = update.download(|_, _| {}, || {}).await.map_err(|e| e.to_string())?;
    *pending = Some((update, bytes));
    Ok(Some(version))
}

/// Called only after the last window has flushed its drafts and been destroyed.
/// An unfinished download can retry next time. Never wait for the network on exit.
pub fn install_on_exit(app: &AppHandle) {
    if !app.webview_windows().is_empty() {
        return;
    }
    let state = app.state::<Updates>();
    let Ok(mut pending) = state.0.try_lock() else { return };
    if let Some((update, bytes)) = pending.take() {
        drop(pending);
        if let Err(error) = update.install(bytes) {
            eprintln!("Margin update will retry next time: {error}");
        }
    }
}
