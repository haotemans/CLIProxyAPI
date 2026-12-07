#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use anyhow::{ensure, Result};
use cpa_core::config::Config;

#[tokio::main]
async fn main() -> Result<()> {
    let path = std::env::var("CPA_CONFIG").unwrap_or_else(|_| "rust/config.toml".into());
    let mut config = Config::load(std::path::Path::new(&path))?;
    ensure!(
        config.listen.ip().is_loopback(),
        "desktop service must bind to loopback"
    );
    // Each desktop process owns its service and chooses a free local port.
    config.listen.set_port(0);
    let state = cpa_server::AppState::from_config(&config).await?;
    let listener = tokio::net::TcpListener::bind(config.listen).await?;
    let address = listener.local_addr()?;
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let service = tokio::spawn(async move {
        axum::serve(listener, cpa_server::router(state))
            .with_graceful_shutdown(async {
                let _ = stopped.await;
            })
            .await
    });
    let application = tauri::Builder::default()
        .setup(move |app| {
            let url: tauri::Url = format!("http://{address}").parse()?;
            let origin = url.origin();
            // The management UI has no native IPC privileges. Remote links are
            // rejected so an upstream website cannot replace the local UI.
            tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::External(url))
                .title("CPA Account Center")
                .inner_size(1280.0, 840.0)
                .min_inner_size(720.0, 540.0)
                .on_navigation(move |url| url.origin() == origin)
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!());
    let _ = stop.send(());
    // Explicit cancellation stops open upstream streams when the window exits.
    service.abort();
    application?;
    Ok(())
}
