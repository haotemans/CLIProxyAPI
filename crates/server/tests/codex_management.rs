use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};

use axum::{
    body::{to_bytes, Body},
    http::{HeaderMap, Request, StatusCode},
    routing::{get, post},
    Json, Router,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use cpa_core::{database::Database, vault::Vault};
use cpa_server::{codex::CodexService, router, AppState};
use serde_json::{json, Value};
use tower::ServiceExt;

struct Mock {
    base: String,
    task: tokio::task::JoinHandle<()>,
}
impl Drop for Mock {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn mock(app: Router) -> Mock {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    Mock { base, task }
}

async fn fixture(base: &str) -> AppState {
    let database = Database::open(":memory:").await.unwrap();
    let mut state = AppState::new(
        database,
        Vault::from_base64(&STANDARD.encode([9; 32])).unwrap(),
        "management-test-key",
        "proxy-test-key",
    )
    .unwrap();
    state.codex = CodexService::for_loopback(
        state.accounts.clone(),
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap(),
        base,
        Arc::new(|| 1_000_000),
    )
    .unwrap();
    state
}

fn request(method: &str, path: &str, value: Value) -> Request<Body> {
    Request::builder()
        .method(method)
        .uri(path)
        .header("authorization", "Bearer management-test-key")
        .header("content-type", "application/json")
        .body(Body::from(value.to_string()))
        .unwrap()
}

async fn decode(response: axum::response::Response) -> Value {
    serde_json::from_slice(&to_bytes(response.into_body(), 1_000_000).await.unwrap()).unwrap()
}

fn import_request(expired: bool) -> Value {
    json!({"name":"Codex subscription","credentials":{"type":"codex","account_id":"account-1","access_token":"old-access-secret","refresh_token":"old-refresh-secret","expired":if expired {"1970-01-01T00:00:01Z"} else {"2030-01-01T00:00:00Z"}}})
}

#[tokio::test]
async fn quota_refreshes_expired_credentials_rotates_and_persists_without_exposing_secrets() {
    let refreshes = Arc::new(AtomicUsize::new(0));
    let queries = Arc::new(AtomicUsize::new(0));
    let refresh_count = refreshes.clone();
    let query_count = queries.clone();
    let upstream = mock(Router::new()
        .route("/oauth/token",post(move |body:String| {let count=refresh_count.clone();async move {
            count.fetch_add(1,Ordering::SeqCst);
            assert!(body.contains("grant_type=refresh_token"));
            assert!(body.contains("refresh_token=old-refresh-secret"));
            Json(json!({"access_token":"new-access-secret","refresh_token":"new-refresh-secret","expires_in":3600,"token_type":"Bearer"}))
        }}))
        .route("/wham/usage",get(move |headers:HeaderMap| {let count=query_count.clone();async move {
            count.fetch_add(1,Ordering::SeqCst);
            assert_eq!(headers["authorization"],"Bearer new-access-secret");
            assert_eq!(headers["chatgpt-account-id"],"account-1");
            Json(json!({"plan_type":"plus","rate_limit":{"allowed":true,"primary_window":{"used_percent":0,"limit_window_seconds":18000,"reset_after_seconds":30},"secondary_window":{"used_percent":35,"limit_window_seconds":604800}},"access_token":"must-not-reflect"}))
        }}))).await;
    let state = fixture(&upstream.base).await;
    let app = router(state.clone());
    let response = app
        .clone()
        .oneshot(request(
            "POST",
            "/api/v1/accounts/import/codex",
            import_request(true),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    let account = decode(response).await;
    assert!(!account.to_string().contains("secret"));
    assert_eq!(refreshes.load(Ordering::SeqCst), 0);
    assert_eq!(queries.load(Ordering::SeqCst), 0);
    let id = account["id"].as_str().unwrap();
    for _ in 0..2 {
        let response = app
            .clone()
            .oneshot(request(
                "POST",
                &format!("/api/v1/accounts/{id}/quota"),
                json!({}),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let quota = decode(response).await;
        assert_eq!(quota["rate_limit"]["primary_window"]["used_percent"], 0.0);
        assert_eq!(quota["rate_limit"]["primary_window"]["reset_at"], 1_030_000);
        assert!(!quota.to_string().contains("must-not-reflect"));
    }
    assert_eq!(refreshes.load(Ordering::SeqCst), 1);
    assert_eq!(queries.load(Ordering::SeqCst), 2);
    let (stored, tokens) = state
        .accounts
        .codex_snapshot(id.into())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(tokens.refresh_token, "new-refresh-secret");
    assert_eq!(stored.credential_revision, 2);
    assert_eq!(stored.quota.unwrap().plan_type.as_deref(), Some("plus"));
    let duplicate = app
        .clone()
        .oneshot(request(
            "POST",
            "/api/v1/accounts/import/codex",
            import_request(false),
        ))
        .await
        .unwrap();
    assert_eq!(duplicate.status(), StatusCode::CONFLICT);
    let models = app
        .oneshot(
            Request::builder()
                .uri("/v1/models")
                .header("authorization", "Bearer proxy-test-key")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(decode(models).await["data"], json!([]));
}

#[tokio::test]
async fn rejected_refresh_never_changes_credentials_or_reflects_upstream_errors() {
    let upstream = mock(Router::new().route(
        "/oauth/token",
        post(|| async {
            (
                StatusCode::UNAUTHORIZED,
                "sensitive-upstream-error old-refresh-secret",
            )
        }),
    ))
    .await;
    let state = fixture(&upstream.base).await;
    let app = router(state.clone());
    let account = decode(
        app.clone()
            .oneshot(request(
                "POST",
                "/api/v1/accounts/import/codex",
                import_request(false),
            ))
            .await
            .unwrap(),
    )
    .await;
    let id = account["id"].as_str().unwrap();
    let response = app
        .oneshot(request(
            "POST",
            &format!("/api/v1/accounts/{id}/refresh"),
            json!({}),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CONFLICT);
    assert!(!decode(response)
        .await
        .to_string()
        .contains("old-refresh-secret"));
    let (account, tokens) = state
        .accounts
        .codex_snapshot(id.into())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(account.credential_revision, 1);
    assert_eq!(tokens.access_token, "old-access-secret");
    assert!(state
        .accounts
        .acquire_refresh_lease(id.into(), 1_000_000)
        .await
        .unwrap()
        .is_some());
}

#[tokio::test]
async fn quota_authentication_rejection_retries_only_the_read_only_query_once() {
    let calls = Arc::new(AtomicUsize::new(0));
    let count = calls.clone();
    let upstream = mock(
        Router::new()
            .route(
                "/oauth/token",
                post(|| async {
                    Json(json!({"access_token":"new-access-secret","expires_in":3600}))
                }),
            )
            .route(
                "/wham/usage",
                get(move || {
                    let count = count.clone();
                    async move {
                        count.fetch_add(1, Ordering::SeqCst);
                        (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({"error":"do-not-return"})),
                        )
                    }
                }),
            ),
    )
    .await;
    let state = fixture(&upstream.base).await;
    let app = router(state.clone());
    let account = decode(
        app.clone()
            .oneshot(request(
                "POST",
                "/api/v1/accounts/import/codex",
                import_request(false),
            ))
            .await
            .unwrap(),
    )
    .await;
    let response = app
        .oneshot(request(
            "POST",
            &format!("/api/v1/accounts/{}/quota", account["id"].as_str().unwrap()),
            json!({}),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CONFLICT);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}
