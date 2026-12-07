use std::{
    collections::HashMap,
    sync::{Arc, Weak},
    time::Duration,
};

use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use cpa_core::{
    accounts::{Account, Accounts},
    codex::{self, CodexQuota, CodexTokens, CredentialKind},
};
use serde::Deserialize;
use serde_json::Value;
use tokio::sync::Mutex;
use zeroize::Zeroizing;

use crate::{error::ApiError, AppState};

pub(crate) const CLIENT_ID: &str = "app_EMoamEEZ73f0CkXaXp7hrann";
pub(crate) const TOKEN_URL: &str = "https://auth.openai.com/oauth/token";
const USAGE_URL: &str = "https://chatgpt.com/backend-api/wham/usage";
const MAX_RESPONSE_BYTES: usize = 128 * 1024;

type RefreshLock = Weak<Mutex<()>>;
type RefreshLocks = Arc<Mutex<HashMap<String, RefreshLock>>>;

#[derive(Clone)]
pub struct CodexService {
    accounts: Accounts,
    client: reqwest::Client,
    token_url: String,
    usage_url: String,
    locks: RefreshLocks,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
}

impl CodexService {
    pub fn new(accounts: Accounts, client: reqwest::Client) -> Self {
        Self {
            accounts,
            client,
            token_url: TOKEN_URL.into(),
            usage_url: USAGE_URL.into(),
            locks: Arc::new(Mutex::new(HashMap::new())),
            now: Arc::new(|| chrono::Utc::now().timestamp_millis()),
        }
    }

    // Only loopback endpoints may replace pinned production URLs in mock tests.
    pub fn for_loopback(
        accounts: Accounts,
        client: reqwest::Client,
        base: &str,
        now: Arc<dyn Fn() -> i64 + Send + Sync>,
    ) -> anyhow::Result<Self> {
        let url = crate::proxy::validate_base_url(base)?;
        anyhow::ensure!(
            url.host_str().is_some_and(|h| h
                .parse::<std::net::IpAddr>()
                .is_ok_and(|ip| ip.is_loopback())),
            "mock endpoint must be a loopback IP"
        );
        let base = base.trim_end_matches('/');
        Ok(Self {
            accounts,
            client,
            token_url: format!("{base}/oauth/token"),
            usage_url: format!("{base}/wham/usage"),
            locks: Arc::new(Mutex::new(HashMap::new())),
            now,
        })
    }

    async fn snapshot(&self, id: &str) -> Result<(Account, CodexTokens), ApiError> {
        let account = self
            .accounts
            .get(id.into())
            .await
            .map_err(ApiError::internal)?
            .ok_or(ApiError(StatusCode::NOT_FOUND, "account not found"))?;
        if account.credential_kind != CredentialKind::CodexOauth {
            return Err(ApiError(
                StatusCode::CONFLICT,
                "operation requires a Codex OAuth account",
            ));
        }
        self.accounts
            .codex_snapshot(id.into())
            .await
            .map_err(ApiError::internal)?
            .ok_or(ApiError(StatusCode::NOT_FOUND, "account not found"))
    }

    async fn refresh_lock(&self, id: &str) -> Arc<Mutex<()>> {
        let mut locks = self.locks.lock().await;
        locks.retain(|_, lock| lock.strong_count() > 0);
        if let Some(lock) = locks.get(id).and_then(Weak::upgrade) {
            return lock;
        }
        let lock = Arc::new(Mutex::new(()));
        locks.insert(id.into(), Arc::downgrade(&lock));
        lock
    }

    pub async fn refresh(&self, id: String) -> Result<Account, ApiError> {
        let (account, _) = self.snapshot(&id).await?;
        self.refresh_revision(id, account.credential_revision).await
    }

    async fn refresh_revision(&self, id: String, revision: u64) -> Result<Account, ApiError> {
        let service = self.clone();
        // A disconnected management client must not discard a rotated token.
        tokio::spawn(async move { service.refresh_locked(id, revision).await })
            .await
            .map_err(|_| {
                ApiError(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "credential refresh worker failed",
                )
            })?
    }

    async fn refresh_locked(&self, id: String, revision: u64) -> Result<Account, ApiError> {
        let lock = self.refresh_lock(&id).await;
        let _guard = lock.lock().await;
        let (account, tokens) = self.snapshot(&id).await?;
        if account.credential_revision != revision {
            return Ok(account);
        }
        if tokens.refresh_token.is_empty() {
            return Err(ApiError(
                StatusCode::CONFLICT,
                "no refresh token; import a fresh Codex credential",
            ));
        }
        let owner = self
            .accounts
            .acquire_refresh_lease(id.clone(), (self.now)())
            .await
            .map_err(ApiError::internal)?
            .ok_or(ApiError(
                StatusCode::CONFLICT,
                "another process is refreshing this account; retry later",
            ))?;
        let result = self
            .refresh_token(&id, revision, &tokens, &account, &owner)
            .await;
        if let Err(error) = self.accounts.release_refresh_lease(id, owner).await {
            tracing::error!(%error,"release credential refresh lease failed");
        }
        result
    }

    async fn refresh_token(
        &self,
        id: &str,
        revision: u64,
        tokens: &CodexTokens,
        account: &Account,
        owner: &str,
    ) -> Result<Account, ApiError> {
        let response = self
            .client
            .post(&self.token_url)
            .form(&[
                ("client_id", CLIENT_ID),
                ("grant_type", "refresh_token"),
                ("refresh_token", tokens.refresh_token.as_str()),
                ("scope", "openid profile email"),
            ])
            .header("accept", "application/json")
            // This timeout is limited to credential acquisition, never quota or inference.
            .timeout(Duration::from_secs(30))
            .send()
            .await
            .map_err(|_| ApiError(StatusCode::BAD_GATEWAY, "Codex token service unavailable"))?;
        if matches!(
            response.status(),
            StatusCode::BAD_REQUEST | StatusCode::UNAUTHORIZED
        ) {
            return Err(ApiError(
                StatusCode::CONFLICT,
                "Codex authorization rejected; import a fresh credential",
            ));
        }
        if !response.status().is_success() {
            return Err(ApiError(
                StatusCode::BAD_GATEWAY,
                "Codex token service rejected refresh",
            ));
        }
        let value = read_json(response).await?;
        let profile = account.codex.as_ref().ok_or(ApiError(
            StatusCode::CONFLICT,
            "Codex account identity missing",
        ))?;
        let (tokens, profile) =
            codex::refreshed(&value, tokens, profile, (self.now)()).map_err(|_| {
                ApiError(
                    StatusCode::BAD_GATEWAY,
                    "invalid Codex token response or changed account identity",
                )
            })?;
        self.accounts
            .replace_codex(id.into(), revision, tokens, profile, owner.into())
            .await
            .map_err(ApiError::internal)?
            .ok_or(ApiError(
                StatusCode::CONFLICT,
                "account changed during refresh; reload before retrying",
            ))
    }

    pub async fn quota(&self, id: String) -> Result<CodexQuota, ApiError> {
        let (mut account, mut tokens) = self.snapshot(&id).await?;
        if account
            .codex
            .as_ref()
            .and_then(|p| p.expires_at)
            .is_some_and(|t| t <= (self.now)().saturating_add(60000))
        {
            self.refresh_revision(id.clone(), account.credential_revision)
                .await?;
            (account, tokens) = self.snapshot(&id).await?;
        }
        let mut response = self.quota_request(&account, &tokens).await?;
        // GET is read-only, so an authentication rejection may be retried once
        // after token acquisition. Inference requests never enter this path.
        if response.status() == StatusCode::UNAUTHORIZED && !tokens.refresh_token.is_empty() {
            self.refresh_revision(id.clone(), account.credential_revision)
                .await?;
            (account, tokens) = self.snapshot(&id).await?;
            response = self.quota_request(&account, &tokens).await?;
        }
        if matches!(
            response.status(),
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
        ) {
            return Err(ApiError(
                StatusCode::CONFLICT,
                "Codex quota authorization rejected; reauthorize the account",
            ));
        }
        if response.status() == StatusCode::TOO_MANY_REQUESTS {
            return Err(ApiError(
                StatusCode::TOO_MANY_REQUESTS,
                "Codex quota query rate limited",
            ));
        }
        if !response.status().is_success() {
            return Err(ApiError(
                StatusCode::BAD_GATEWAY,
                "Codex quota service unavailable",
            ));
        }
        let value = read_json(response).await?;
        let quota = CodexQuota::parse(&value, (self.now)())
            .map_err(|_| ApiError(StatusCode::BAD_GATEWAY, "invalid Codex quota response"))?;
        self.accounts
            .save_quota(id, account.credential_revision, quota)
            .await
            .map_err(ApiError::internal)?
            .ok_or(ApiError(
                StatusCode::CONFLICT,
                "account changed during quota query; reload before retrying",
            ))
    }

    async fn quota_request(
        &self,
        account: &Account,
        tokens: &CodexTokens,
    ) -> Result<reqwest::Response, ApiError> {
        let profile = account.codex.as_ref().ok_or(ApiError(
            StatusCode::CONFLICT,
            "Codex account identity missing",
        ))?;
        self.client
            .get(&self.usage_url)
            .bearer_auth(&tokens.access_token)
            .header("chatgpt-account-id", &profile.account_id)
            .header("accept", "application/json")
            .header("user-agent", "CLIProxyAPI-Rust/0.1")
            .send()
            .await
            .map_err(|_| ApiError(StatusCode::BAD_GATEWAY, "Codex quota connection failed"))
    }
}

pub(crate) async fn read_json(mut response: reqwest::Response) -> Result<Value, ApiError> {
    let mut bytes = Zeroizing::new(Vec::new());
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| ApiError(StatusCode::BAD_GATEWAY, "upstream response interrupted"))?
    {
        if bytes.len().saturating_add(chunk.len()) > MAX_RESPONSE_BYTES {
            return Err(ApiError(
                StatusCode::BAD_GATEWAY,
                "upstream credential response too large",
            ));
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes)
        .map_err(|_| ApiError(StatusCode::BAD_GATEWAY, "invalid upstream JSON response"))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ImportRequest {
    pub name: String,
    #[serde(default)]
    pub note: String,
    pub credentials: Value,
}

pub async fn import_account(
    State(state): State<AppState>,
    Json(input): Json<ImportRequest>,
) -> Result<(StatusCode, Json<Account>), ApiError> {
    if input.name.trim().is_empty() || input.name.len() > 200 {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "account name is required (max 200 bytes)",
        ));
    }
    let (tokens, profile) = codex::import(&input.credentials).map_err(|_| {
        ApiError(
            StatusCode::BAD_REQUEST,
            "invalid Codex auth.json or legacy credential; SIWC is not supported",
        )
    })?;
    let account = state
        .accounts
        .create_codex(input.name, input.note, tokens, profile)
        .await
        .map_err(|error| {
            if error.is::<cpa_core::accounts::DuplicateCodexAccount>() {
                ApiError(
                    StatusCode::CONFLICT,
                    "this Codex account is already imported",
                )
            } else {
                ApiError::internal(error)
            }
        })?;
    Ok((StatusCode::CREATED, Json(account)))
}

pub async fn refresh_account(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Account>, ApiError> {
    Ok(Json(state.codex.refresh(id).await?))
}

pub async fn fetch_quota(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<CodexQuota>, ApiError> {
    Ok(Json(state.codex.quota(id).await?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::post, Router};
    use base64::{engine::general_purpose::STANDARD, Engine};
    use cpa_core::{database::Database, vault::Vault};
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn disconnected_callers_do_not_lose_rotations_and_refreshes_are_deduplicated() {
        let database = Database::open(":memory:").await.unwrap();
        let accounts = Accounts::new(
            database,
            Vault::from_base64(&STANDARD.encode([4; 32])).unwrap(),
        );
        let (tokens, profile) = codex::import(
            &json!({"access_token":"old","refresh_token":"refresh","account_id":"account"}),
        )
        .unwrap();
        let account = accounts
            .create_codex("Codex".into(), "".into(), tokens, profile)
            .await
            .unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let entered = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Semaphore::new(0));
        let (count, notification, permit) = (calls.clone(), entered.clone(), release.clone());
        let app = Router::new().route("/oauth/token",post(move || {
            let (count,notification,permit)=(count.clone(),notification.clone(),permit.clone());
            async move {
                count.fetch_add(1,Ordering::SeqCst);
                notification.notify_one();
                permit.acquire().await.unwrap().forget();
                Json(json!({"access_token":"rotated","refresh_token":"rotated-refresh","expires_in":3600}))
            }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let provider = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let service = CodexService::for_loopback(
            accounts.clone(),
            reqwest::Client::new(),
            &base,
            Arc::new(|| 1000),
        )
        .unwrap();
        let background_service = service.clone();
        let id = account.id.clone();
        let caller = tokio::spawn(async move { background_service.refresh_revision(id, 1).await });
        entered.notified().await;
        // Another process has a separate in-memory lock map, but the database
        // lease still prevents it from spending the same refresh token twice.
        let other = CodexService::for_loopback(
            accounts.clone(),
            reqwest::Client::new(),
            &base,
            Arc::new(|| 1000),
        )
        .unwrap();
        assert_eq!(
            other
                .refresh_revision(account.id.clone(), 1)
                .await
                .unwrap_err()
                .0,
            StatusCode::CONFLICT
        );
        caller.abort();
        release.add_permits(1);
        let updated = service
            .refresh_revision(account.id.clone(), 1)
            .await
            .unwrap();
        assert_eq!(updated.credential_revision, 2);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        let (_, tokens) = accounts.codex_snapshot(account.id).await.unwrap().unwrap();
        assert_eq!(tokens.refresh_token, "rotated-refresh");
        provider.abort();
    }
}
