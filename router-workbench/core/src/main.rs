use std::{error::Error, path::PathBuf};

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error + Send + Sync>> {
    let port: u16 = std::env::var("CLIPROXY_WORKBENCH_PORT")
        .unwrap_or_else(|_| "8320".into())
        .parse()?;
    let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).await?;
    let addr = listener.local_addr()?;
    let assets =
        PathBuf::from(std::env::var("CLIPROXY_WORKBENCH_ASSETS").unwrap_or_else(|_| "dist".into()));
    let app = router_workbench::app_for(addr, assets)?;
    println!("Router Workbench: http://{addr}");
    axum::serve(listener, app).await?;
    Ok(())
}
