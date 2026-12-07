use std::sync::Arc;

use anyhow::{ensure, Context, Result};
use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::{database::Database, payload::PayloadRules, vault::Vault};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Protocol {
    Openai,
    Anthropic,
    Gemini,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Account {
    pub id: String,
    pub name: String,
    pub protocol: Protocol,
    pub base_url: String,
    pub models: Vec<String>,
    pub enabled: bool,
    pub note: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub payload: PayloadRules,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NewAccount {
    pub name: String,
    pub protocol: Protocol,
    pub base_url: String,
    pub models: Vec<String>,
    #[serde(deserialize_with = "deserialize_secret")]
    pub api_key: Zeroizing<String>,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub payload: PayloadRules,
}

fn deserialize_secret<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Zeroizing<String>, D::Error> {
    String::deserialize(deserializer).map(Zeroizing::new)
}

impl NewAccount {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            !self.name.trim().is_empty() && self.name.len() <= 200,
            "name is required (max 200 bytes)"
        );
        ensure!(!self.api_key.trim().is_empty(), "API key is required");
        ensure!(
            !self.models.is_empty() && self.models.len() <= 500,
            "provide 1 to 500 model IDs"
        );
        ensure!(
            self.models
                .iter()
                .all(|m| !m.is_empty() && m.len() <= 200 && !m.contains(['/', '?', '#', ':'])),
            "invalid model ID"
        );
        ensure!(!self.api_key.contains(['\r', '\n']), "invalid API key");
        self.payload.validate()?;
        Ok(())
    }
}

#[derive(Clone)]
pub struct Accounts {
    database: Database,
    vault: Arc<Vault>,
}

impl Accounts {
    pub fn new(database: Database, vault: Vault) -> Self {
        Self {
            database,
            vault: Arc::new(vault),
        }
    }

    pub async fn list(&self) -> Result<Vec<Account>> {
        self.database
            .run(|db| {
                let mut statement = db.prepare("SELECT metadata FROM accounts ORDER BY id")?;
                let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
                rows.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
            })
            .await
    }

    pub async fn create(&self, input: NewAccount) -> Result<Account> {
        input.validate()?;
        let now = Utc::now().timestamp_millis();
        let account = Account {
            id: Uuid::new_v4().to_string(),
            name: input.name.trim().into(),
            protocol: input.protocol,
            base_url: input.base_url.trim_end_matches('/').into(),
            models: input.models,
            enabled: true,
            note: input.note,
            created_at: now,
            updated_at: now,
            payload: input.payload,
        };
        let sealed = self.vault.seal(&account.id, input.api_key.as_bytes())?;
        let metadata = serde_json::to_string(&account)?;
        let id = account.id.clone();
        self.database
            .run(move |db| {
                db.execute(
                    "INSERT INTO accounts (id, metadata, secret) VALUES (?1, ?2, ?3)",
                    params![id, metadata, sealed],
                )?;
                Ok(())
            })
            .await?;
        Ok(account)
    }

    pub async fn set_enabled(&self, id: String, enabled: bool) -> Result<Option<Account>> {
        self.database
            .run(move |db| {
                let transaction = db.transaction()?;
                let metadata: Option<String> = transaction
                    .query_row("SELECT metadata FROM accounts WHERE id=?1", [&id], |r| {
                        r.get(0)
                    })
                    .optional()?;
                let Some(metadata) = metadata else {
                    return Ok(None);
                };
                let mut account: Account = serde_json::from_str(&metadata)?;
                account.enabled = enabled;
                account.updated_at = Utc::now().timestamp_millis();
                transaction.execute(
                    "UPDATE accounts SET metadata=?1 WHERE id=?2",
                    params![serde_json::to_string(&account)?, id],
                )?;
                transaction.commit()?;
                Ok(Some(account))
            })
            .await
    }

    pub async fn delete(&self, id: String) -> Result<bool> {
        self.database
            .run(move |db| Ok(db.execute("DELETE FROM accounts WHERE id=?1", [id])? > 0))
            .await
    }

    pub async fn secret(&self, id: String) -> Result<Zeroizing<String>> {
        let lookup = id.clone();
        let sealed = self
            .database
            .run(move |db| {
                db.query_row("SELECT secret FROM accounts WHERE id=?1", [lookup], |r| {
                    r.get::<_, Vec<u8>>(0)
                })
                .context("credential not found")
            })
            .await?;
        let plaintext = self.vault.open(&id, &sealed)?;
        Ok(Zeroizing::new(
            String::from_utf8(plaintext.to_vec()).context("invalid credential encoding")?,
        ))
    }
}
