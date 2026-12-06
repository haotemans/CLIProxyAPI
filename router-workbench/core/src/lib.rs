use std::{error::Error, fmt::Write, net::SocketAddr, path::PathBuf, time::Duration};

use axum::{
    extract::{DefaultBodyLimit, Request, State},
    http::{header, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, patch},
    Json, Router,
};
use reqwest::{Client, Method};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tower_http::{services::ServeDir, set_header::SetResponseHeaderLayer};
use url::Url;

const ACCOUNTS: &str = "/v8/management/credentials";
const UPSTREAMS: &str = "/v8/management/config/api-keys/openai-compatibility";
const STRATEGY: &str = "/v8/management/config/routing/strategy";

#[derive(Clone)]
struct App {
    client: Client,
    core_port: u16,
    key: String,
    host: String,
    origin: String,
    session: String,
}

#[derive(Debug)]
struct ApiError(StatusCode, &'static str);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"error": self.1}))).into_response()
    }
}

type Api<T> = Result<T, ApiError>;

impl App {
    fn require_session(&self, headers: &axum::http::HeaderMap) -> Api<()> {
        if headers
            .get("x-router-session")
            .and_then(|h| h.to_str().ok())
            != Some(&self.session)
        {
            return Err(ApiError(StatusCode::FORBIDDEN, "invalid_session"));
        }
        Ok(())
    }

    async fn upstream(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        etag: Option<&str>,
    ) -> Api<reqwest::Response> {
        if self.key.is_empty() {
            return Err(ApiError(
                StatusCode::SERVICE_UNAVAILABLE,
                "core_key_not_configured",
            ));
        }
        let mut req = self
            .client
            .request(method, format!("http://127.0.0.1:{}{path}", self.core_port))
            .bearer_auth(&self.key);
        if let Some(body) = body {
            req = req.json(body);
        }
        if let Some(etag) = etag {
            req = req.header(header::IF_MATCH, etag);
        }
        req.send()
            .await
            .map_err(|_| ApiError(StatusCode::BAD_GATEWAY, "core_unreachable"))
    }
}

fn ok(res: &reqwest::Response) -> Api<()> {
    match res.status() {
        status if status.is_success() => Ok(()),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            Err(ApiError(StatusCode::BAD_GATEWAY, "core_auth_failed"))
        }
        StatusCode::PRECONDITION_FAILED | StatusCode::CONFLICT => {
            Err(ApiError(StatusCode::CONFLICT, "state_changed_refresh"))
        }
        _ => Err(ApiError(StatusCode::BAD_GATEWAY, "core_rejected_request")),
    }
}

async fn body<T: serde::de::DeserializeOwned>(res: reqwest::Response) -> Api<T> {
    ok(&res)?;
    res.json()
        .await
        .map_err(|_| ApiError(StatusCode::BAD_GATEWAY, "unknown_core_response"))
}

async fn boundary(State(app): State<App>, request: Request, next: Next) -> Response {
    let h = request.headers();
    let origin = h.get(header::ORIGIN);
    let site = h.get("sec-fetch-site").and_then(|v| v.to_str().ok());
    if h.get(header::HOST).and_then(|v| v.to_str().ok()) != Some(&app.host)
        || origin.is_some_and(|value| value.as_bytes() != app.origin.as_bytes())
        || site.is_some_and(|value| !matches!(value, "same-origin" | "none"))
    {
        return ApiError(StatusCode::FORBIDDEN, "local_origin_required").into_response();
    }
    if request.uri().path().starts_with("/api/") && request.uri().path() != "/api/session" {
        if let Err(err) = app.require_session(request.headers()) {
            return err.into_response();
        }
    }
    next.run(request).await
}

async fn session(State(app): State<App>) -> Json<Value> {
    Json(json!({"session": app.session}))
}

#[derive(Deserialize, Serialize)]
struct Account {
    name: String,
    auth_index: Option<String>,
    provider: Option<String>,
    status: Option<String>,
    disabled: Option<bool>,
    #[serde(default)]
    runtime_only: bool,
}

#[derive(Deserialize, Serialize)]
struct AccountList {
    files: Vec<Account>,
}

async fn accounts(State(app): State<App>) -> Api<Json<AccountList>> {
    Ok(Json(
        body(app.upstream(Method::GET, ACCOUNTS, None, None).await?).await?,
    ))
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct AccountStatus {
    name: String,
    auth_index: String,
    disabled: bool,
}

async fn account_status(
    State(app): State<App>,
    Json(update): Json<AccountStatus>,
) -> Api<StatusCode> {
    if update.name.is_empty()
        || update.name.len() > 512
        || update.name.chars().any(char::is_control)
        || update.auth_index.is_empty()
        || update.auth_index.len() > 160
        || update.auth_index.chars().any(char::is_control)
    {
        return Err(ApiError(StatusCode::BAD_REQUEST, "invalid_account"));
    }
    let list: AccountList = body(app.upstream(Method::GET, ACCOUNTS, None, None).await?).await?;
    if !list.files.iter().any(|a| {
        a.name == update.name
            && a.auth_index.as_ref() == Some(&update.auth_index)
            && !a.runtime_only
    }) {
        return Err(ApiError(StatusCode::CONFLICT, "state_changed_refresh"));
    }
    let res = app
        .upstream(
            Method::PATCH,
            "/v8/management/credentials/status",
            Some(&json!(update)),
            None,
        )
        .await?;
    ok(&res)?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Serialize)]
struct StrategySnapshot {
    value: String,
    etag: Option<String>,
}

async fn strategy(State(app): State<App>) -> Api<Json<StrategySnapshot>> {
    let res = app.upstream(Method::GET, STRATEGY, None, None).await?;
    if res.status() == StatusCode::NOT_FOUND {
        let config = app
            .upstream(Method::GET, "/v8/management/config", None, None)
            .await?;
        let etag = revision(&config);
        let doc: Value = body(config).await?;
        let value = doc
            .pointer("/routing/strategy")
            .and_then(Value::as_str)
            .unwrap_or("round-robin");
        return Ok(Json(StrategySnapshot {
            value: value.to_owned(),
            etag,
        }));
    }
    let etag = revision(&res);
    Ok(Json(StrategySnapshot {
        value: body(res).await?,
        etag,
    }))
}

fn revision(res: &reqwest::Response) -> Option<String> {
    res.headers()
        .get(header::ETAG)
        .and_then(|h| h.to_str().ok())
        .map(str::to_owned)
}

fn valid_etag(value: &str) -> bool {
    value.len() == 66
        && value.starts_with('"')
        && value.ends_with('"')
        && value[1..65].bytes().all(|b| b.is_ascii_hexdigit())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StrategyUpdate {
    value: String,
    etag: String,
}

async fn change_strategy(
    State(app): State<App>,
    Json(update): Json<StrategyUpdate>,
) -> Api<StatusCode> {
    if !matches!(
        update.value.as_str(),
        "round-robin" | "weighted-round-robin" | "fill-first"
    ) || !valid_etag(&update.etag)
    {
        return Err(ApiError(StatusCode::BAD_REQUEST, "invalid_strategy"));
    }
    let res = app
        .upstream(
            Method::PUT,
            STRATEGY,
            Some(&json!(update.value)),
            Some(&update.etag),
        )
        .await?;
    ok(&res)?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize, Serialize)]
struct ListedUpstream {
    name: String,
    #[serde(default)]
    disabled: bool,
}

async fn upstreams(State(app): State<App>) -> Api<Json<Vec<ListedUpstream>>> {
    let res = app.upstream(Method::GET, UPSTREAMS, None, None).await?;
    if res.status() == StatusCode::NOT_FOUND {
        return Ok(Json(Vec::new()));
    }
    Ok(Json(body(res).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewUpstream {
    name: String,
    base_url: String,
    model: String,
    alias: String,
    key: String,
}

fn identifier(s: &str, model: bool) -> bool {
    !s.is_empty()
        && s.len() <= 100
        && s.bytes().all(|b| {
            b.is_ascii_alphanumeric() || b"-_.".contains(&b) || model && b"/:".contains(&b)
        })
}

fn validated_url(text: &str) -> Option<Url> {
    let url = Url::parse(text).ok()?;
    (url.scheme() == "https"
        && url.has_host()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none())
    .then_some(url)
}

async fn add_upstream(State(app): State<App>, Json(new): Json<NewUpstream>) -> Api<StatusCode> {
    let Some(base) = validated_url(&new.base_url) else {
        return Err(ApiError(StatusCode::BAD_REQUEST, "invalid_upstream_url"));
    };
    if !identifier(&new.name, false)
        || !identifier(&new.model, true)
        || !identifier(&new.alias, true)
        || new.key.is_empty()
        || new.key.len() > 2048
        || new.key.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(ApiError(StatusCode::BAD_REQUEST, "invalid_upstream_fields"));
    }
    let res = app.upstream(Method::GET, UPSTREAMS, None, None).await?;
    let (mut rows, etag): (Vec<Value>, _) = if res.status() == StatusCode::NOT_FOUND {
        let v = app
            .upstream(Method::GET, "/v8/management/config", None, None)
            .await?;
        let etag = revision(&v);
        let doc: Value = body(v).await?;
        let rows = match doc.pointer("/api-keys/openai-compatibility") {
            Some(value) if !value.is_null() => value
                .as_array()
                .cloned()
                .ok_or(ApiError(StatusCode::CONFLICT, "unknown_core_response"))?,
            _ => Vec::new(),
        };
        (rows, etag)
    } else {
        let etag = revision(&res);
        (body(res).await?, etag)
    };
    let etag = etag
        .filter(|v| valid_etag(v))
        .ok_or(ApiError(StatusCode::CONFLICT, "missing_config_revision"))?;
    // V8 list writes replace the entire list. Never persist a redacted list.
    if rows.iter().any(|r| {
        !r.is_object()
            || r.get("api-key-entries").is_some()
            || r.get("keys").is_some_and(|keys| {
                keys.as_array().is_none_or(|a| {
                    a.iter().any(|k| {
                        k.get("api-key")
                            .and_then(Value::as_str)
                            .is_none_or(|s| s.is_empty() || s.contains("***"))
                    })
                })
            })
    }) {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "existing_upstream_keys_not_verified",
        ));
    }
    if rows.iter().any(|r| {
        r.get("name")
            .and_then(Value::as_str)
            .is_some_and(|n| n.eq_ignore_ascii_case(&new.name))
    }) {
        return Err(ApiError(StatusCode::CONFLICT, "upstream_name_exists"));
    }
    rows.push(
        json!({"name":new.name,"base-url":base.as_str().trim_end_matches('/'),
        "keys":[{"api-key":new.key}], "models":[{"name":new.model,"alias":new.alias}]}),
    );
    let res = app
        .upstream(Method::PUT, UPSTREAMS, Some(&json!(rows)), Some(&etag))
        .await?;
    ok(&res)?;
    Ok(StatusCode::NO_CONTENT)
}

pub fn app_for(
    addr: SocketAddr,
    static_dir: PathBuf,
) -> Result<Router, Box<dyn Error + Send + Sync>> {
    if addr.ip() != std::net::Ipv4Addr::LOCALHOST {
        return Err("The workbench must listen on 127.0.0.1".into());
    }
    let mut random = [0_u8; 32];
    getrandom::fill(&mut random).map_err(|_| "could not initialize local session")?;
    let mut session_key = String::with_capacity(64);
    for byte in random {
        write!(&mut session_key, "{byte:02x}")?;
    }
    let state = App {
        client: Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(10))
            .build()?,
        core_port: std::env::var("CLIPROXY_CORE_PORT")
            .unwrap_or_else(|_| "8317".into())
            .parse()?,
        key: std::env::var("CLIPROXY_MANAGEMENT_KEY").unwrap_or_default(),
        host: addr.to_string(),
        origin: format!("http://{addr}"),
        session: session_key,
    };
    Ok(Router::new()
        .route("/api/session", get(session))
        .route("/api/accounts", get(accounts))
        .route("/api/accounts/status", patch(account_status))
        .route("/api/strategy", get(strategy).put(change_strategy))
        .route("/api/upstreams", get(upstreams).put(add_upstream))
        .fallback_service(ServeDir::new(static_dir))
        .layer(DefaultBodyLimit::max(8192))
        .layer(SetResponseHeaderLayer::overriding(header::CACHE_CONTROL, HeaderValue::from_static("no-store")))
        .layer(SetResponseHeaderLayer::overriding(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(
            "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'"
        )))
        .layer(SetResponseHeaderLayer::overriding(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff")))
        .layer(middleware::from_fn_with_state(state.clone(), boundary))
        .with_state(state))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::{to_bytes, Body};
    use tower::ServiceExt;

    async fn request(app: Router, req: axum::http::Request<Body>) -> Response {
        app.oneshot(req).await.unwrap()
    }

    #[tokio::test]
    async fn local_requests_require_valid_host_origin_and_session() {
        let addr = "127.0.0.1:8320".parse().unwrap();
        let app = app_for(addr, PathBuf::from("unused")).unwrap();
        for (host, origin, route) in [
            ("untrusted.example", None, "/api/session"),
            (
                "127.0.0.1:8320",
                Some("https://untrusted.example"),
                "/api/session",
            ),
            ("127.0.0.1:8320", None, "/api/accounts"),
        ] {
            let mut req = Request::builder().uri(route).header("host", host);
            if let Some(origin) = origin {
                req = req.header("origin", origin);
            }
            assert_eq!(
                request(app.clone(), req.body(Body::empty()).unwrap())
                    .await
                    .status(),
                StatusCode::FORBIDDEN
            );
        }
        let res = request(
            app,
            Request::builder()
                .uri("/api/session")
                .header("host", addr.to_string())
                .header("sec-fetch-site", "same-origin")
                .body(Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers()[header::CACHE_CONTROL], "no-store");
        let json: Value =
            serde_json::from_slice(&to_bytes(res.into_body(), 1024).await.unwrap()).unwrap();
        assert_eq!(json["session"].as_str().unwrap().len(), 64);
        assert!(app_for("0.0.0.0:8320".parse().unwrap(), PathBuf::from("unused")).is_err());
    }

    #[test]
    fn secrets_dont_cross_output_types() {
        let data: AccountList = serde_json::from_value(json!({"files":[{
            "name":"account.json","auth_index":"stable","provider":"codex","disabled":false,
            "access_token":"private","path":"/private/file", "status_message":"private"
        }]}))
        .unwrap();
        let value = serde_json::to_string(&data).unwrap();
        assert!(!value.contains("private"));
        let provider: ListedUpstream = serde_json::from_value(json!({
            "name":"example","keys":[{"api-key":"private"}]
        }))
        .unwrap();
        assert!(!serde_json::to_string(&provider)
            .unwrap()
            .contains("private"));
    }

    #[test]
    fn validates_route_and_revision() {
        assert!(validated_url("https://example.org/v1").is_some());
        for url in [
            "http://example.org",
            "https://user:pass@example.org",
            "https://example.org?key=secret",
            "https://example.org/#fragment",
            "file:///tmp/test",
        ] {
            assert!(validated_url(url).is_none());
        }
        assert!(valid_etag(&format!("\"{}\"", "a".repeat(64))));
        assert!(!valid_etag("*"));
        assert!(!valid_etag(&format!("W/\"{}\"", "a".repeat(64))));
    }
}
