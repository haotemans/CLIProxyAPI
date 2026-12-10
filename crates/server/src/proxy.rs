use std::{hash::BuildHasher, sync::atomic::Ordering, time::Instant};

use anyhow::{ensure, Result};
use axum::{
    body::Body,
    extract::{Path, Request, State},
    http::{header, HeaderMap, StatusCode},
    middleware::Next,
    response::Response,
    Extension, Json,
};
use cpa_core::{
    accounts::{Account, Protocol},
    codex::CredentialKind,
    usage::{Event, Usage},
};
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{json, Value};
use url::Url;

use crate::{error::ApiError, stream::Observer, AppState};

pub fn validate_base_url(base: &str) -> Result<Url> {
    let url = Url::parse(base)?;
    let loopback = url.host_str().is_some_and(|host| {
        host == "localhost"
            || host == "[::1]"
            || host
                .parse::<std::net::IpAddr>()
                .is_ok_and(|ip| ip.is_loopback())
    });
    ensure!(
        url.scheme() == "https" || (url.scheme() == "http" && loopback),
        "HTTPS required outside loopback"
    );
    ensure!(
        url.host().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "invalid base URL"
    );
    Ok(url)
}

#[derive(Clone, Deserialize)]
pub(crate) struct PinnedAccount {
    account_id: String,
}

#[derive(Deserialize)]
pub(crate) struct GeminiAction {
    action: String,
}

pub(crate) async fn pin_account(
    Path(pin): Path<PinnedAccount>,
    mut request: Request,
    next: Next,
) -> Response {
    request.extensions_mut().insert(pin);
    next.run(request).await
}

fn enabled_api_key(account: &Account) -> bool {
    account.enabled && account.credential_kind == CredentialKind::ApiKey
}

fn pooled_api_key(account: &Account) -> bool {
    enabled_api_key(account) && account.in_pool
}

fn affinity_header(headers: &HeaderMap) -> Option<&[u8]> {
    let mut values = headers.get_all("x-session-affinity").iter();
    let value = values.next()?.as_bytes();
    if values.next().is_some()
        || value.is_empty()
        || value.len() > 128
        || !value.iter().all(u8::is_ascii_graphic)
    {
        return None;
    }
    Some(value)
}

async fn pinned_account(state: &AppState, pin: PinnedAccount) -> Result<Account, ApiError> {
    state
        .accounts
        .get(pin.account_id)
        .await
        .map_err(ApiError::internal)?
        .filter(enabled_api_key)
        .ok_or(ApiError(
            StatusCode::NOT_FOUND,
            "account does not offer an enabled API-key endpoint",
        ))
}

pub(crate) async fn models(
    State(state): State<AppState>,
    pin: Option<Extension<PinnedAccount>>,
) -> Result<Json<Value>, ApiError> {
    let mut models: Vec<_> = if let Some(Extension(pin)) = pin {
        pinned_account(&state, pin).await?.models
    } else {
        state
            .accounts
            .list()
            .await
            .map_err(ApiError::internal)?
            .into_iter()
            .filter(pooled_api_key)
            .flat_map(|account| account.models)
            .collect()
    };
    models.sort();
    models.dedup();
    Ok(Json(
        json!({"object":"list","data":models.into_iter().map(|model| json!({"id":model,"object":"model","owned_by":"configured"})).collect::<Vec<_>>()}),
    ))
}

pub(crate) async fn openai_chat(
    State(state): State<AppState>,
    pin: Option<Extension<PinnedAccount>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    forward(
        state,
        pin.map(|Extension(pin)| pin),
        headers,
        payload,
        Protocol::Openai,
        "chat/completions",
        None,
    )
    .await
}

pub(crate) async fn openai_responses(
    State(state): State<AppState>,
    pin: Option<Extension<PinnedAccount>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    forward(
        state,
        pin.map(|Extension(pin)| pin),
        headers,
        payload,
        Protocol::Openai,
        "responses",
        None,
    )
    .await
}

pub(crate) async fn anthropic_messages(
    State(state): State<AppState>,
    pin: Option<Extension<PinnedAccount>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    forward(
        state,
        pin.map(|Extension(pin)| pin),
        headers,
        payload,
        Protocol::Anthropic,
        "messages",
        None,
    )
    .await
}

pub(crate) async fn anthropic_count(
    State(state): State<AppState>,
    pin: Option<Extension<PinnedAccount>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    forward(
        state,
        pin.map(|Extension(pin)| pin),
        headers,
        payload,
        Protocol::Anthropic,
        "messages/count_tokens",
        None,
    )
    .await
}

pub(crate) async fn gemini(
    State(state): State<AppState>,
    Path(GeminiAction { action }): Path<GeminiAction>,
    pin: Option<Extension<PinnedAccount>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    let (model, operation) = action
        .split_once(':')
        .ok_or(ApiError(StatusCode::BAD_REQUEST, "expected model:action"))?;
    if model.is_empty()
        || !model
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
        || !matches!(
            operation,
            "generateContent" | "streamGenerateContent" | "countTokens"
        )
    {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "unsupported Gemini action",
        ));
    }
    let path = format!(
        "models/{action}{}",
        if operation == "streamGenerateContent" {
            "?alt=sse"
        } else {
            ""
        }
    );
    forward(
        state,
        pin.map(|Extension(pin)| pin),
        headers,
        payload,
        Protocol::Gemini,
        &path,
        Some(model.to_owned()),
    )
    .await
}

fn build_payload(
    mut payload: Value,
    protocol: Protocol,
    path: &str,
    rules: &cpa_core::payload::PayloadRules,
) -> Result<Value> {
    ensure!(payload.is_object(), "request must be a JSON object");
    if protocol == Protocol::Openai
        && path == "chat/completions"
        && payload.get("stream").and_then(Value::as_bool) == Some(true)
    {
        let object = payload.as_object_mut().expect("validated object");
        if !object.contains_key("stream_options") {
            object.insert("stream_options".into(), json!({"include_usage":true}));
        }
    }
    rules.apply(&mut payload)?;
    Ok(payload)
}

async fn forward(
    state: AppState,
    pin: Option<PinnedAccount>,
    headers: HeaderMap,
    payload: Value,
    protocol: Protocol,
    path: &str,
    path_model: Option<String>,
) -> Result<Response, ApiError> {
    let model = path_model
        .or_else(|| {
            payload
                .get("model")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .ok_or(ApiError(StatusCode::BAD_REQUEST, "model is required"))?;
    let supports =
        |account: &Account| account.protocol == protocol && account.models.contains(&model);
    let account = if let Some(pin) = pin {
        let account = pinned_account(&state, pin).await?;
        if !supports(&account) {
            return Err(ApiError(
                StatusCode::NOT_FOUND,
                "selected account does not offer this model and protocol",
            ));
        }
        account
    } else {
        let mut candidates: Vec<_> = state
            .accounts
            .list()
            .await
            .map_err(ApiError::internal)?
            .into_iter()
            .filter(|account| pooled_api_key(account) && supports(account))
            .collect();
        if candidates.is_empty() {
            return Err(ApiError(
                StatusCode::NOT_FOUND,
                "no enabled pool member for this model and protocol",
            ));
        }
        // Rendezvous hashing avoids storing session IDs or depending on candidate order.
        // A restart or eligibility change may move a session; never retry a sent request.
        let index = if let Some(session) = affinity_header(&headers) {
            candidates
                .iter()
                .enumerate()
                .max_by(|(_, left), (_, right)| {
                    state
                        .affinity
                        .hash_one((session, &left.id))
                        .cmp(&state.affinity.hash_one((session, &right.id)))
                        .then_with(|| left.id.cmp(&right.id))
                })
                .map(|(index, _)| index)
                .expect("nonempty eligible pool")
        } else {
            state.sequence.fetch_add(1, Ordering::Relaxed) % candidates.len()
        };
        candidates.swap_remove(index)
    };
    let payload = build_payload(payload, protocol, path, &account.payload).map_err(|_| {
        ApiError(
            StatusCode::BAD_REQUEST,
            "invalid request or configured payload rule",
        )
    })?;
    // No business-payload changes are permitted below this point.
    let secret = state
        .accounts
        .secret(account.id.clone())
        .await
        .map_err(ApiError::internal)?;
    let url = format!("{}/{}", account.base_url.trim_end_matches('/'), path);
    let mut request = state
        .client
        .post(url)
        .json(&payload)
        .header(header::ACCEPT_ENCODING, "identity");
    match protocol {
        Protocol::Openai => {
            request = request.bearer_auth(&*secret);
        }
        Protocol::Anthropic => {
            request = request
                .header("x-api-key", &*secret)
                .header("anthropic-version", "2023-06-01");
            if let Some(beta) = headers.get("anthropic-beta") {
                request = request.header("anthropic-beta", beta);
            }
        }
        Protocol::Gemini => {
            request = request.header("x-goog-api-key", &*secret);
        }
    }
    let started = Instant::now();
    let mut event = Event {
        ts: chrono::Utc::now().timestamp_millis(),
        provider: format!("{protocol:?}").to_lowercase(),
        account: account.id.clone(),
        endpoint: path.into(),
        model: payload
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or(&model)
            .into(),
        status: "cancelled".into(),
        ..Default::default()
    };
    let upstream = match request.send().await {
        Ok(response) => response,
        Err(_) => {
            event.status = "error".into();
            event.error_kind = "upstream_transport".into();
            event.latency_ms = started.elapsed().as_millis().min(i64::MAX as u128) as i64;
            if let Err(error) = state.usage.record(event).await {
                tracing::error!(%error, "usage recording failed");
            }
            return Err(ApiError(
                StatusCode::BAD_GATEWAY,
                "upstream connection failed",
            ));
        }
    };
    let status = upstream.status();
    let mut response_headers = HeaderMap::new();
    // Forward only representation metadata, never cookies or hop-by-hop headers.
    for name in [
        header::CONTENT_TYPE,
        header::CONTENT_ENCODING,
        header::CACHE_CONTROL,
    ] {
        if let Some(value) = upstream.headers().get(&name) {
            response_headers.insert(name, value.clone());
        }
    }
    let sse = upstream
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|s| s.starts_with("text/event-stream"));
    let mut observer = Observer::new(sse);
    let mut guard = AccountingGuard {
        event: Some(event),
        usage: state.usage,
        started,
    };
    let mut upstream_bytes = upstream.bytes_stream();
    let body = async_stream::stream! {
        while let Some(chunk) = upstream_bytes.next().await {
            match chunk {
                Ok(bytes) => { observer.feed(&bytes); yield Ok::<_, std::io::Error>(bytes); }
                Err(_) => {
                    observer.finish();
                    guard.finish(observer.tokens, "error", "upstream_stream").await;
                    yield Err(std::io::Error::other("upstream stream interrupted"));
                    return;
                }
            }
        }
        observer.finish();
        guard.finish(observer.tokens, if status.is_success() { "ok" } else { "error" }, if status.is_success() { "" } else { "upstream_http" }).await;
    };
    let mut response = Response::new(Body::from_stream(body));
    *response.status_mut() = status;
    *response.headers_mut() = response_headers;
    Ok(response)
}

struct AccountingGuard {
    event: Option<Event>,
    usage: Usage,
    started: Instant,
}

impl AccountingGuard {
    async fn finish(&mut self, tokens: cpa_core::usage::Tokens, status: &str, error: &str) {
        if let Some(mut event) = self.event.take() {
            event.tokens = tokens;
            event.status = status.into();
            event.error_kind = error.into();
            event.latency_ms = self.started.elapsed().as_millis().min(i64::MAX as u128) as i64;
            if let Err(error) = self.usage.record(event).await {
                tracing::error!(%error, "usage recording failed");
            }
        }
    }
}

impl Drop for AccountingGuard {
    fn drop(&mut self) {
        if let Some(mut event) = self.event.take() {
            event.latency_ms = self.started.elapsed().as_millis().min(i64::MAX as u128) as i64;
            let usage = self.usage.clone();
            tokio::spawn(async move {
                if let Err(error) = usage.record(event).await {
                    tracing::error!(%error, "cancelled request accounting failed");
                }
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn streaming_payload_rules_are_the_final_semantic_barrier() {
        let rules =
            serde_json::from_value(json!({"remove":["/stream_options"],"set":{"/temperature":0}}))
                .unwrap();
        let payload = build_payload(
            json!({"model":"test","stream":true,"temperature":1}),
            Protocol::Openai,
            "chat/completions",
            &rules,
        )
        .unwrap();
        assert!(payload.get("stream_options").is_none());
        assert_eq!(payload["temperature"], 0);
    }

    #[test]
    fn upstream_url_rejects_credentials_and_cleartext_remote_hosts() {
        for url in [
            "http://example.com/v1",
            "https://token@example.com/v1",
            "https://example.com/v1?key=secret",
            "file:///tmp/test",
        ] {
            assert!(validate_base_url(url).is_err());
        }
        assert!(validate_base_url("http://127.0.0.1:1234/v1").is_ok());
        assert!(validate_base_url("https://api.example.com/v1").is_ok());
    }
}
