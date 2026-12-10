use std::sync::Arc;

use anyhow::{ensure, Context, Result};
use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::{
    codex::{CodexProfile, CodexQuota, CodexTokens, CredentialKind},
    database::Database,
    payload::PayloadRules,
    vault::Vault,
};

#[derive(Debug)]
pub struct DuplicateCodexAccount;

impl std::fmt::Display for DuplicateCodexAccount {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("Codex account already imported")
    }
}

impl std::error::Error for DuplicateCodexAccount {}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Protocol {
    Openai,
    Anthropic,
    Gemini,
}

// Presentation metadata only. Protocol and credential kind are never inferred from it.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DisplayChannel {
    Antigravity,
    Codex,
    Xai,
    Openai,
    Anthropic,
    Gemini,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Account {
    pub id: String,
    pub name: String,
    pub protocol: Protocol,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_channel: Option<DisplayChannel>,
    pub base_url: String,
    pub models: Vec<String>,
    pub enabled: bool,
    #[serde(default = "legacy_pool_membership")]
    pub in_pool: bool,
    pub note: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub payload: PayloadRules,
    #[serde(default)]
    pub credential_kind: CredentialKind,
    #[serde(default)]
    pub credential_revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codex: Option<CodexProfile>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota: Option<CodexQuota>,
}

// Existing metadata without this field retains its previous routing behavior.
fn legacy_pool_membership() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NewAccount {
    pub name: String,
    pub protocol: Protocol,
    #[serde(default)]
    pub display_channel: Option<DisplayChannel>,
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
            display_channel: input.display_channel,
            base_url: input.base_url.trim_end_matches('/').into(),
            models: input.models,
            enabled: true,
            in_pool: false,
            note: input.note,
            created_at: now,
            updated_at: now,
            payload: input.payload,
            credential_kind: CredentialKind::ApiKey,
            credential_revision: 0,
            codex: None,
            quota: None,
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
                let transaction =
                    db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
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

    pub async fn set_api_key_display_channel(
        &self,
        id: String,
        channel: Option<DisplayChannel>,
    ) -> Result<Option<Account>> {
        self.update_api_key(id, move |account| account.display_channel = channel)
            .await
    }

    pub async fn set_pool_membership(&self, id: String, in_pool: bool) -> Result<Option<Account>> {
        self.update_api_key(id, move |account| account.in_pool = in_pool)
            .await
    }

    async fn update_api_key(
        &self,
        id: String,
        update: impl FnOnce(&mut Account) + Send + 'static,
    ) -> Result<Option<Account>> {
        self.database
            .run(move |db| {
                let transaction =
                    db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                let metadata: Option<String> = transaction
                    .query_row("SELECT metadata FROM accounts WHERE id=?1", [&id], |r| {
                        r.get(0)
                    })
                    .optional()?;
                let Some(metadata) = metadata else {
                    return Ok(None);
                };
                let mut account: Account = serde_json::from_str(&metadata)?;
                if account.credential_kind != CredentialKind::ApiKey {
                    return Ok(None);
                }
                update(&mut account);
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
                let (metadata, secret) = db
                    .query_row(
                        "SELECT metadata, secret FROM accounts WHERE id=?1",
                        [lookup],
                        |r| Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?)),
                    )
                    .context("credential not found")?;
                let account: Account = serde_json::from_str(&metadata)?;
                ensure!(
                    account.credential_kind == CredentialKind::ApiKey,
                    "not an API-key credential"
                );
                Ok(secret)
            })
            .await?;
        let plaintext = self.vault.open(&id, &sealed)?;
        Ok(Zeroizing::new(
            String::from_utf8(plaintext.to_vec()).context("invalid credential encoding")?,
        ))
    }

    pub async fn get(&self, id: String) -> Result<Option<Account>> {
        self.database
            .run(move |db| {
                let value: Option<String> = db
                    .query_row("SELECT metadata FROM accounts WHERE id=?1", [id], |r| {
                        r.get(0)
                    })
                    .optional()?;
                value
                    .map(|s| serde_json::from_str(&s).map_err(Into::into))
                    .transpose()
            })
            .await
    }

    pub async fn create_codex(
        &self,
        name: String,
        note: String,
        tokens: CodexTokens,
        profile: CodexProfile,
    ) -> Result<Account> {
        ensure!(
            !name.trim().is_empty() && name.len() <= 200,
            "invalid account name"
        );
        crate::codex::validate_tokens(&tokens)?;
        let now = Utc::now().timestamp_millis();
        let account = Account {
            id: Uuid::new_v4().to_string(),
            name: name.trim().into(),
            protocol: Protocol::Openai,
            display_channel: None,
            base_url: "https://chatgpt.com/backend-api/codex".into(),
            models: vec![],
            enabled: true,
            in_pool: false,
            note,
            created_at: now,
            updated_at: now,
            payload: PayloadRules::default(),
            credential_kind: CredentialKind::CodexOauth,
            credential_revision: 1,
            codex: Some(profile),
            quota: None,
        };
        let raw = Zeroizing::new(serde_json::to_vec(&tokens)?);
        let sealed = self.vault.seal(&account.id, &raw)?;
        let id = account.id.clone();
        let metadata = serde_json::to_string(&account)?;
        let identity = account
            .codex
            .as_ref()
            .context("missing Codex identity")?
            .account_id
            .clone();
        self.database.run(move |db| {
            let transaction = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let exists: bool = transaction.query_row("SELECT EXISTS(SELECT 1 FROM accounts WHERE json_extract(metadata,'$.credential_kind')='codex_oauth' AND json_extract(metadata,'$.codex.account_id')=?1)",[identity],|row|row.get(0))?;
            if exists { return Err(DuplicateCodexAccount.into()); }
            transaction.execute("INSERT INTO accounts (id,metadata,secret) VALUES (?1,?2,?3)",params![id,metadata,sealed])?;
            transaction.commit()?;
            Ok(())
        }).await?;
        Ok(account)
    }

    pub async fn codex_snapshot(&self, id: String) -> Result<Option<(Account, CodexTokens)>> {
        let result = self
            .database
            .run(move |db| {
                Ok(db
                    .query_row(
                        "SELECT metadata,secret FROM accounts WHERE id=?1",
                        [id],
                        |r| Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?)),
                    )
                    .optional()?)
            })
            .await?;
        let Some((metadata, sealed)) = result else {
            return Ok(None);
        };
        let account: Account = serde_json::from_str(&metadata)?;
        ensure!(
            account.credential_kind == CredentialKind::CodexOauth,
            "not a Codex OAuth account"
        );
        let raw = self.vault.open(&account.id, &sealed)?;
        let tokens: CodexTokens = serde_json::from_slice(&raw)?;
        Ok(Some((account, tokens)))
    }

    // Merge public metadata under the same transaction as the credential CAS.
    // Concurrent enable/disable edits survive; deleted accounts cannot reappear.
    pub async fn replace_codex(
        &self,
        id: String,
        revision: u64,
        tokens: CodexTokens,
        profile: CodexProfile,
        owner: String,
    ) -> Result<Option<Account>> {
        crate::codex::validate_tokens(&tokens)?;
        let raw = Zeroizing::new(serde_json::to_vec(&tokens)?);
        let sealed = self.vault.seal(&id, &raw)?;
        self.database.run(move |db| {
            let transaction = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let owns_lease: bool = transaction.query_row("SELECT EXISTS(SELECT 1 FROM credential_refresh_leases WHERE account_id=?1 AND owner=?2)",params![id,owner],|r|r.get(0))?;
            if !owns_lease { return Ok(None); }
            let current: Option<String> = transaction.query_row("SELECT metadata FROM accounts WHERE id=?1", [&id], |r|r.get(0)).optional()?;
            let Some(current) = current else { return Ok(None) };
            let mut account: Account = serde_json::from_str(&current)?;
            if account.credential_revision != revision || account.credential_kind != CredentialKind::CodexOauth { return Ok(None); }
            ensure!(account.codex.as_ref().is_some_and(|p| p.account_id == profile.account_id), "account identity mismatch");
            account.codex = Some(profile);
            account.credential_revision = revision.checked_add(1).context("credential revision overflow")?;
            account.updated_at = Utc::now().timestamp_millis();
            transaction.execute("UPDATE accounts SET metadata=?1,secret=?2 WHERE id=?3",params![serde_json::to_string(&account)?,sealed,id])?;
            transaction.commit()?;
            Ok(Some(account))
        }).await
    }

    pub async fn save_quota(
        &self,
        id: String,
        revision: u64,
        quota: CodexQuota,
    ) -> Result<Option<CodexQuota>> {
        self.database
            .run(move |db| {
                let transaction =
                    db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                let current: Option<String> = transaction
                    .query_row("SELECT metadata FROM accounts WHERE id=?1", [&id], |r| {
                        r.get(0)
                    })
                    .optional()?;
                let Some(current) = current else {
                    return Ok(None);
                };
                let mut account: Account = serde_json::from_str(&current)?;
                if account.credential_revision != revision
                    || account.credential_kind != CredentialKind::CodexOauth
                {
                    return Ok(None);
                }
                if let Some(latest) = account
                    .quota
                    .as_ref()
                    .filter(|q| q.observed_at > quota.observed_at)
                {
                    return Ok(Some(latest.clone()));
                }
                if let Some(profile) = account.codex.as_mut() {
                    if let Some(plan) = &quota.plan_type {
                        profile.plan_type = Some(plan.clone());
                    }
                }
                account.quota = Some(quota.clone());
                transaction.execute(
                    "UPDATE accounts SET metadata=?1 WHERE id=?2",
                    params![serde_json::to_string(&account)?, id],
                )?;
                transaction.commit()?;
                Ok(Some(quota))
            })
            .await
    }

    pub async fn acquire_refresh_lease(&self, id: String, now: i64) -> Result<Option<String>> {
        let owner = Uuid::new_v4().to_string();
        self.database.run(move |db| {
            let changed = db.execute("INSERT INTO credential_refresh_leases(account_id,owner,expires_at) SELECT id,?2,?3 FROM accounts WHERE id=?1 ON CONFLICT(account_id) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at WHERE credential_refresh_leases.expires_at<=?4",params![id,owner,now.saturating_add(60000),now])?;
            Ok(if changed == 1 { Some(owner) } else { None })
        }).await
    }

    pub async fn release_refresh_lease(&self, id: String, owner: String) -> Result<()> {
        self.database
            .run(move |db| {
                db.execute(
                    "DELETE FROM credential_refresh_leases WHERE account_id=?1 AND owner=?2",
                    params![id, owner],
                )?;
                Ok(())
            })
            .await
    }
}
