pub mod codex;
mod error;
mod legacy_accounts;
pub mod oauth;
mod proxy;
mod stream;

use std::{
    hash::RandomState,
    path::PathBuf,
    sync::{atomic::AtomicUsize, Arc},
};

use anyhow::{ensure, Result};
use axum::{
    extract::{DefaultBodyLimit, Path, Query, Request, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{Html, IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use cpa_core::{
    accounts::{Accounts, DisplayChannel, NewAccount},
    config::Config,
    database::Database,
    usage::{Usage, UsageQuery},
    vault::Vault,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

pub use error::ApiError;

#[derive(Clone)]
pub struct AppState {
    pub accounts: Accounts,
    pub usage: Usage,
    pub codex: codex::CodexService,
    pub oauth: oauth::OAuthService,
    client: reqwest::Client,
    management_hash: [u8; 32],
    proxy_hash: [u8; 32],
    sequence: Arc<AtomicUsize>,
    affinity: RandomState,
    legacy_auth_dir: Option<PathBuf>,
}

impl AppState {
    pub async fn from_config(config: &Config) -> Result<Self> {
        let management_key = Zeroizing::new(Config::required_env(&config.management_key_env)?);
        let proxy_key = Zeroizing::new(Config::required_env(&config.proxy_key_env)?);
        let vault_key = Zeroizing::new(Config::required_env(&config.vault_key_env)?);
        ensure!(
            management_key.len() >= 16 && proxy_key.len() >= 16,
            "management and proxy keys require at least 16 bytes"
        );
        ensure!(
            *management_key != *proxy_key,
            "management and proxy keys must differ"
        );
        let database = Database::open(&config.database).await?;
        let vault = Vault::from_base64(&vault_key)?;
        let mut state = Self::new(database, vault, &management_key, &proxy_key)?;
        state.legacy_auth_dir = config.legacy_auth_dir.clone();
        Ok(state)
    }

    pub fn new(
        database: Database,
        vault: Vault,
        management_key: &str,
        proxy_key: &str,
    ) -> Result<Self> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        let accounts = Accounts::new(database.clone(), vault);
        let codex = codex::CodexService::new(accounts.clone(), client.clone());
        let oauth = oauth::OAuthService::new(accounts.clone(), client.clone());
        Ok(Self {
            accounts,
            codex,
            oauth,
            usage: Usage(database),
            // Redirects could disclose the upstream credential to a different origin.
            // No request/read timeout: streams can run until completion or cancellation.
            client,
            management_hash: Sha256::digest(management_key.as_bytes()).into(),
            proxy_hash: Sha256::digest(proxy_key.as_bytes()).into(),
            sequence: Arc::new(AtomicUsize::new(0)),
            affinity: RandomState::new(),
            legacy_auth_dir: None,
        })
    }
}

fn authorized(headers: &HeaderMap, expected: &[u8; 32]) -> bool {
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "));
    token.is_some_and(|token| {
        bool::from(Sha256::digest(token.as_bytes()).as_slice().ct_eq(expected))
    })
}

async fn management_auth(State(state): State<AppState>, request: Request, next: Next) -> Response {
    if !authorized(request.headers(), &state.management_hash) {
        return ApiError(
            StatusCode::UNAUTHORIZED,
            "management authentication required",
        )
        .into_response();
    }
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn proxy_auth(State(state): State<AppState>, request: Request, next: Next) -> Response {
    if !authorized(request.headers(), &state.proxy_hash) {
        return ApiError(StatusCode::UNAUTHORIZED, "proxy authentication required").into_response();
    }
    next.run(request).await
}

pub fn router(state: AppState) -> Router {
    let management = Router::new()
        .route("/accounts", get(list_accounts).post(create_account))
        .route("/accounts/legacy-inventory", get(list_legacy_accounts))
        .route("/accounts/import/codex", post(codex::import_account))
        .route("/accounts/{id}/display-channel", post(set_display_channel))
        .route(
            "/accounts/{id}/pool",
            axum::routing::patch(set_pool_membership),
        )
        .route("/accounts/{id}/refresh", post(codex::refresh_account))
        .route("/accounts/{id}/quota", post(codex::fetch_quota))
        .route("/oauth/codex", post(oauth::start_login))
        .route(
            "/oauth/codex/{id}",
            get(oauth::login_status).delete(oauth::cancel_login),
        )
        .route("/oauth/codex/{id}/callback", post(oauth::submit_callback))
        .route(
            "/accounts/{id}",
            axum::routing::delete(delete_account).patch(set_enabled),
        )
        .route("/usage/summary", get(summary))
        .route("/usage/series", get(series))
        .route("/usage/events", get(events))
        .route("/capabilities", get(capabilities))
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            management_auth,
        ));
    let proxy_routes = Router::new()
        .route("/v1/models", get(proxy::models))
        .route("/v1/chat/completions", post(proxy::openai_chat))
        .route("/v1/responses", post(proxy::openai_responses))
        .route("/v1/messages", post(proxy::anthropic_messages))
        .route("/v1/messages/count_tokens", post(proxy::anthropic_count))
        .route("/v1beta/models/{action}", post(proxy::gemini));
    let pinned_api = proxy_routes
        .clone()
        .route_layer(middleware::from_fn(proxy::pin_account))
        .route_layer(middleware::from_fn_with_state(state.clone(), proxy_auth));
    let api = proxy_routes.route_layer(middleware::from_fn_with_state(state.clone(), proxy_auth));
    Router::new()
        .route(
            "/healthz",
            get(|| async { Json(json!({"status":"ok","backend":"rust"})) }),
        )
        .route(
            "/",
            get(|| async { Html(include_str!("../../../rust/ui/dist/index.html")) }),
        )
        .route(
            "/app.js",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
                    include_str!("../../../rust/ui/dist/app.js"),
                )
            }),
        )
        .route(
            "/app.css",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/css; charset=utf-8")],
                    include_str!("../../../rust/ui/dist/app.css"),
                )
            }),
        )
        .nest("/api/v1", management)
        .merge(api)
        .nest("/by-account/{account_id}", pinned_api)
        .layer(DefaultBodyLimit::max(8 * 1024 * 1024))
        .layer(middleware::from_fn(response_headers))
        .with_state(state)
}

async fn response_headers(request: Request, next: Next) -> Response {
    let static_asset = matches!(request.uri().path(), "/" | "/app.js" | "/app.css");
    let mut response = next.run(request).await;
    if static_asset {
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    }
    for (name, value) in [
        ("x-content-type-options", "nosniff"),
        ("referrer-policy", "no-referrer"),
        ("x-frame-options", "DENY"),
        ("content-security-policy", "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"),
    ] {
        response.headers_mut().insert(name, HeaderValue::from_static(value));
    }
    response
}

async fn list_legacy_accounts(State(state): State<AppState>) -> Result<Json<Value>, ApiError> {
    let Some(dir) = state.legacy_auth_dir else {
        return Ok(Json(json!({"configured":false,"accounts":[],"skipped":0})));
    };
    let (accounts, skipped) = tokio::task::spawn_blocking(move || legacy_accounts::scan(&dir))
        .await
        .map_err(|_| legacy_inventory_unavailable())?
        .map_err(|_| legacy_inventory_unavailable())?;
    Ok(Json(
        json!({"configured":true,"accounts":accounts,"skipped":skipped}),
    ))
}

fn legacy_inventory_unavailable() -> ApiError {
    ApiError(
        StatusCode::SERVICE_UNAVAILABLE,
        "legacy account inventory unavailable",
    )
}

async fn list_accounts(State(state): State<AppState>) -> Result<Json<Value>, ApiError> {
    Ok(Json(
        json!({"accounts":state.accounts.list().await.map_err(ApiError::internal)?}),
    ))
}

async fn create_account(
    State(state): State<AppState>,
    Json(input): Json<NewAccount>,
) -> Result<impl IntoResponse, ApiError> {
    input.validate().map_err(|_| {
        ApiError(
            StatusCode::BAD_REQUEST,
            "invalid account fields or payload rules",
        )
    })?;
    proxy::validate_base_url(&input.base_url).map_err(|_| {
        ApiError(
            StatusCode::BAD_REQUEST,
            "base URL must be HTTPS or loopback HTTP, without credentials, query, or fragment",
        )
    })?;
    let account = state
        .accounts
        .create(input)
        .await
        .map_err(ApiError::internal)?;
    Ok((StatusCode::CREATED, Json(account)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EnabledPatch {
    enabled: bool,
}

async fn set_enabled(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(patch): Json<EnabledPatch>,
) -> Result<Json<Value>, ApiError> {
    let account = state
        .accounts
        .set_enabled(id, patch.enabled)
        .await
        .map_err(ApiError::internal)?
        .ok_or(ApiError(StatusCode::NOT_FOUND, "account not found"))?;
    Ok(Json(json!(account)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PoolPatch {
    in_pool: bool,
}

async fn set_pool_membership(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(patch): Json<PoolPatch>,
) -> Result<Json<Value>, ApiError> {
    let account = state
        .accounts
        .set_pool_membership(id, patch.in_pool)
        .await
        .map_err(ApiError::internal)?
        .ok_or(ApiError(StatusCode::NOT_FOUND, "API-key account not found"))?;
    Ok(Json(json!(account)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DisplayChannelInput {
    #[serde(deserialize_with = "Deserialize::deserialize")]
    display_channel: Option<DisplayChannel>,
}

async fn set_display_channel(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(input): Json<DisplayChannelInput>,
) -> Result<Json<Value>, ApiError> {
    let account = state
        .accounts
        .set_api_key_display_channel(id, input.display_channel)
        .await
        .map_err(ApiError::internal)?
        .ok_or(ApiError(StatusCode::NOT_FOUND, "API-key account not found"))?;
    Ok(Json(json!(account)))
}

async fn delete_account(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    if state
        .accounts
        .delete(id)
        .await
        .map_err(ApiError::internal)?
    {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(ApiError(StatusCode::NOT_FOUND, "account not found"))
    }
}

fn usage_query(query: UsageQuery) -> Result<UsageQuery, ApiError> {
    query
        .normalize(chrono::Utc::now().timestamp_millis())
        .map_err(|_| {
            ApiError(
                StatusCode::BAD_REQUEST,
                "invalid time window; use Unix milliseconds and at most 366 days",
            )
        })
}

async fn summary(
    State(state): State<AppState>,
    Query(query): Query<UsageQuery>,
) -> Result<Json<Value>, ApiError> {
    let query = usage_query(query)?;
    if !matches!(
        query.group_by.as_deref().unwrap_or("provider"),
        "provider" | "model" | "auth_file" | "api_key" | "day"
    ) {
        return Err(ApiError(StatusCode::BAD_REQUEST, "invalid group_by"));
    }
    Ok(Json(
        state
            .usage
            .summary(query)
            .await
            .map_err(ApiError::internal)?,
    ))
}

async fn series(
    State(state): State<AppState>,
    Query(query): Query<UsageQuery>,
) -> Result<Json<Value>, ApiError> {
    let query = usage_query(query)?;
    if !matches!(
        query.group_by.as_deref().unwrap_or("provider"),
        "provider" | "model" | "auth_file"
    ) || !matches!(query.interval.as_deref().unwrap_or("day"), "day" | "hour")
    {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "invalid series grouping or interval",
        ));
    }
    Ok(Json(
        state
            .usage
            .series(query)
            .await
            .map_err(ApiError::internal)?,
    ))
}

async fn events(
    State(state): State<AppState>,
    Query(query): Query<UsageQuery>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(
        state
            .usage
            .events(usage_query(query)?)
            .await
            .map_err(ApiError::internal)?,
    ))
}

async fn capabilities() -> Json<Value> {
    Json(
        json!({"backend":"rust","version":env!("CARGO_PKG_VERSION"),"account_kinds":["api_key","codex_oauth"],"protocols":["openai","anthropic","gemini"],"streaming":true,"quota_providers":["codex"],"quota":true,"pricing":false,"oauth":true,"oauth_import_providers":["codex"],"oauth_refresh_providers":["codex"],"oauth_browser_login":true,"oauth_browser_providers":["codex"],"oauth_proxy":false,"pinned_api":true,"session_affinity":true,"websocket":false,"cross_protocol_translation":false,"legacy_config_import":false}),
    )
}
