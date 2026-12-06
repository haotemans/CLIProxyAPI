#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

#[cfg(windows)]
fn main() {
    use tauri::{path::BaseDirectory, Manager, WebviewUrl, WebviewWindowBuilder};
    tauri::Builder::default()
        .setup(|app| {
            let assets = if cfg!(debug_assertions) {
                std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../dist")
            } else {
                app.path().resolve("web", BaseDirectory::Resource)?
            };
            let server = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))?;
            server.set_nonblocking(true)?;
            let addr = server.local_addr()?;
            let routes = router_workbench::app_for(addr, assets).map_err(std::io::Error::other)?;
            tauri::async_runtime::spawn(async move {
                if let Ok(listener) = tokio::net::TcpListener::from_std(server) {
                    let _ = axum::serve(listener, routes).await;
                }
            });
            WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::External(format!("http://{addr}").parse()?),
            )
            .title("CLIProxyAPI · Router Workbench")
            .inner_size(1150.0, 800.0)
            .on_navigation(move |url| {
                url.scheme() == "http"
                    && url.host_str() == Some("127.0.0.1")
                    && url.port() == Some(addr.port())
            })
            .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("could not launch Router Workbench");
}

#[cfg(not(windows))]
fn main() {
    eprintln!("The desktop wrapper targets Windows. Use the Web build on this operating system.");
}
