use std::{
    path::Path,
    sync::{Arc, Mutex},
};

use anyhow::{anyhow, Context, Result};
use rusqlite::Connection;

#[derive(Clone)]
pub struct Database(Arc<Mutex<Connection>>);

impl Database {
    pub async fn open(path: impl AsRef<Path>) -> Result<Self> {
        let path = path.as_ref().to_path_buf();
        tokio::task::spawn_blocking(move || {
            if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
                std::fs::create_dir_all(parent).context("create database directory")?;
            }
            let connection = Connection::open(path).context("open SQLite database")?;
            connection.execute_batch(include_str!("schema.sql"))?;
            Ok(Self(Arc::new(Mutex::new(connection))))
        })
        .await
        .context("database worker failed")?
    }

    pub async fn run<F, T>(&self, action: F) -> Result<T>
    where
        F: FnOnce(&mut Connection) -> Result<T> + Send + 'static,
        T: Send + 'static,
    {
        let inner = self.0.clone();
        tokio::task::spawn_blocking(move || {
            let mut connection = inner
                .lock()
                .map_err(|_| anyhow!("database lock poisoned"))?;
            action(&mut connection)
        })
        .await
        .context("database worker failed")?
    }
}
