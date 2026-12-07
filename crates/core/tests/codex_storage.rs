use base64::{engine::general_purpose::STANDARD, Engine};
use cpa_core::{
    accounts::Accounts,
    codex::{self, CredentialKind},
    database::Database,
    vault::Vault,
};
use serde_json::json;

async fn fixture() -> (Accounts, Database) {
    let db = Database::open(":memory:").await.unwrap();
    let accounts = Accounts::new(
        db.clone(),
        Vault::from_base64(&STANDARD.encode([1; 32])).unwrap(),
    );
    (accounts, db)
}

fn credential(access: &str) -> (codex::CodexTokens, codex::CodexProfile) {
    codex::import(&json!({"access_token":access,"refresh_token":"private-refresh-token","account_id":"account-1"})).unwrap()
}

#[tokio::test]
async fn encrypted_oauth_storage_cannot_be_read_as_an_api_key() {
    let (accounts, db) = fixture().await;
    let (tokens, profile) = credential("private-access-token");
    let account = accounts
        .create_codex("Codex".into(), "".into(), tokens, profile)
        .await
        .unwrap();
    assert!(accounts.secret(account.id.clone()).await.is_err());
    let metadata = serde_json::to_string(&accounts.list().await.unwrap()).unwrap();
    assert!(!metadata.contains("private-access-token"));
    assert!(!metadata.contains("private-refresh-token"));
    let sealed: Vec<u8> = db
        .run(|db| Ok(db.query_row("SELECT secret FROM accounts", [], |r| r.get(0))?))
        .await
        .unwrap();
    assert!(!sealed.windows(20).any(|w| w == b"private-access-token"));
    let (_, tokens) = accounts.codex_snapshot(account.id).await.unwrap().unwrap();
    assert_eq!(tokens.access_token, "private-access-token");
}

#[tokio::test]
async fn expired_leases_cannot_overwrite_rotated_tokens_or_restore_deleted_accounts() {
    let (accounts, _) = fixture().await;
    let (tokens, profile) = credential("old");
    let account = accounts
        .create_codex("Codex".into(), "".into(), tokens, profile)
        .await
        .unwrap();
    let first = accounts
        .acquire_refresh_lease(account.id.clone(), 1000)
        .await
        .unwrap()
        .unwrap();
    assert!(accounts
        .acquire_refresh_lease(account.id.clone(), 1001)
        .await
        .unwrap()
        .is_none());
    let second = accounts
        .acquire_refresh_lease(account.id.clone(), 61001)
        .await
        .unwrap()
        .unwrap();
    accounts
        .release_refresh_lease(account.id.clone(), first.clone())
        .await
        .unwrap();
    let (tokens, profile) = credential("stale");
    assert!(accounts
        .replace_codex(account.id.clone(), 1, tokens, profile, first)
        .await
        .unwrap()
        .is_none());
    accounts
        .set_enabled(account.id.clone(), false)
        .await
        .unwrap();
    let (tokens, profile) = credential("current");
    let updated = accounts
        .replace_codex(account.id.clone(), 1, tokens, profile, second.clone())
        .await
        .unwrap()
        .unwrap();
    assert!(!updated.enabled);
    assert_eq!(updated.credential_revision, 2);
    let (tokens, profile) = credential("outdated");
    assert!(accounts
        .replace_codex(account.id.clone(), 1, tokens, profile, second.clone())
        .await
        .unwrap()
        .is_none());
    accounts.delete(account.id.clone()).await.unwrap();
    let (tokens, profile) = credential("resurrected");
    assert!(accounts
        .replace_codex(account.id, 2, tokens, profile, second)
        .await
        .unwrap()
        .is_none());
    assert!(accounts.list().await.unwrap().is_empty());
}

#[tokio::test]
async fn pre_migration_api_key_metadata_remains_readable() {
    let (accounts, db) = fixture().await;
    let input = serde_json::from_value(json!({"name":"Legacy","protocol":"openai","base_url":"http://127.0.0.1:1/v1","models":["test"],"api_key":"old-key"})).unwrap();
    let account = accounts.create(input).await.unwrap();
    db.run(|db| {db.execute("UPDATE accounts SET metadata=json_remove(metadata,'$.credential_kind','$.credential_revision','$.codex','$.quota')",[])?;Ok(())}).await.unwrap();
    assert_eq!(
        accounts.list().await.unwrap()[0].credential_kind,
        CredentialKind::ApiKey
    );
    assert_eq!(&*accounts.secret(account.id).await.unwrap(), "old-key");
}
