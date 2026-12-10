use std::{net::SocketAddr, path::PathBuf};

use anyhow::{ensure, Context, Result};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Config {
    pub listen: SocketAddr,
    pub database: PathBuf,
    pub legacy_auth_dir: Option<PathBuf>,
    pub management_key_env: String,
    pub proxy_key_env: String,
    pub vault_key_env: String,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            listen: "127.0.0.1:8318".parse().expect("static address"),
            database: PathBuf::from("data/cpa-rust.sqlite"),
            legacy_auth_dir: None,
            management_key_env: "CPA_MANAGEMENT_KEY".into(),
            proxy_key_env: "CPA_PROXY_KEY".into(),
            vault_key_env: "CPA_VAULT_KEY".into(),
        }
    }
}

impl Config {
    pub fn load(path: &std::path::Path) -> Result<Self> {
        let text = std::fs::read_to_string(path).context("read Rust configuration")?;
        toml::from_str(&text).context("parse Rust configuration (legacy YAML is not accepted)")
    }

    pub fn required_env(name: &str) -> Result<String> {
        let value = std::env::var(name).with_context(|| format!("set {name}"))?;
        ensure!(!value.trim().is_empty(), "{name} cannot be empty");
        Ok(value)
    }
}
