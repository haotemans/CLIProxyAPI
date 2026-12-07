use std::path::PathBuf;

use anyhow::Result;
use clap::Parser;
use cpa_core::config::Config;

#[derive(Parser)]
#[command(version, about = "Rust account management and proxy service")]
struct Args {
    #[arg(long, default_value = "rust/config.toml")]
    config: PathBuf,
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();
    let args = Args::parse();
    let config = Config::load(&args.config)?;
    let state = cpa_server::AppState::from_config(&config).await?;
    let listener = tokio::net::TcpListener::bind(config.listen).await?;
    tracing::info!(address = %listener.local_addr()?, "Rust account service listening");
    axum::serve(listener, cpa_server::router(state))
        .with_graceful_shutdown(async {
            if let Err(error) = tokio::signal::ctrl_c().await {
                tracing::error!(%error, "shutdown signal failed");
            }
        })
        .await?;
    Ok(())
}
