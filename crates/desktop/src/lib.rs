use nsh_core::prelude::*;

#[module]
pub struct DesktopServer;

#[module]
impl DesktopServer {
    /// Starts the loopback Rust service and returns its local origin.
    pub async fn start() -> Result<String, String> {
        #[cfg(target_arch = "wasm32")]
        {
            Err("The embedded Rust service is only available in the desktop app.".into())
        }

        #[cfg(not(target_arch = "wasm32"))]
        {
            blocking(start_local_server)
                .await
                .map_err(|error| format!("run local service startup task: {error}"))?
        }
    }
}

#[native_module("cpa-desktop")]
fn native(registry: &mut Registry) {
    registry.module::<DesktopServer>();
}

#[cfg(not(target_arch = "wasm32"))]
fn start_local_server() -> Result<String, String> {
    use std::{
        path::Path,
        sync::{mpsc, OnceLock},
        thread,
        time::Duration,
    };

    use anyhow::{ensure, Context};
    use cpa_core::config::Config;

    static SERVER_ORIGIN: OnceLock<Result<String, String>> = OnceLock::new();

    SERVER_ORIGIN
        .get_or_init(|| {
            let (ready, started) = mpsc::sync_channel(1);
            thread::Builder::new()
                .name("cpa-local-server".into())
                .spawn(move || {
                    let runtime = match tokio::runtime::Builder::new_multi_thread()
                        .enable_all()
                        .build()
                    {
                        Ok(runtime) => runtime,
                        Err(error) => {
                            let _ =
                                ready.send(Err(format!("create Rust service runtime: {error}")));
                            return;
                        }
                    };

                    let setup = runtime.block_on(async {
                        let path = std::env::var("CPA_CONFIG")
                            .unwrap_or_else(|_| "rust/config.toml".into());
                        let mut config = Config::load(Path::new(&path))?;
                        ensure!(
                            config.listen.ip().is_loopback(),
                            "desktop service must bind to loopback"
                        );
                        // Each desktop process owns its service and chooses a free local port.
                        config.listen.set_port(0);
                        let state = cpa_server::AppState::from_config(&config).await?;
                        let listener = tokio::net::TcpListener::bind(config.listen)
                            .await
                            .context("bind desktop service to loopback")?;
                        Ok::<_, anyhow::Error>((listener.local_addr()?, listener, state))
                    });

                    let (address, listener, state) = match setup {
                        Ok(setup) => setup,
                        Err(error) => {
                            let _ = ready.send(Err(format!("start Rust service: {error:#}")));
                            return;
                        }
                    };

                    if ready.send(Ok(format!("http://{address}"))).is_ok() {
                        if let Err(error) = runtime.block_on(async {
                            axum::serve(listener, cpa_server::router(state)).await
                        }) {
                            eprintln!("CPA desktop service stopped: {error}");
                        }
                    }
                })
                .map_err(|error| format!("start Rust service thread: {error}"))?;

            started
                .recv_timeout(Duration::from_secs(45))
                .map_err(|error| format!("wait for Rust service startup: {error}"))?
        })
        .clone()
}
