use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    routing::post,
    Json, Router,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use cpa_core::{accounts::NewAccount, database::Database, vault::Vault};
use cpa_server::{router, AppState};
use serde_json::{json, Value};
use tower::ServiceExt;

const MANAGEMENT: &str = "management-test-secret";
const PROXY: &str = "proxy-test-secret";

#[tokio::test]
async fn built_frontend_is_embedded_without_exposing_sources_or_api_fallbacks() {
    let app = router(state().await);
    for (path, content_type) in [
        ("/", "text/html"),
        ("/app.js", "text/javascript"),
        ("/app.css", "text/css"),
    ] {
        let response = app
            .clone()
            .oneshot(request("GET", path, None, Value::Null))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert!(response.headers()["content-type"]
            .to_str()
            .unwrap()
            .starts_with(content_type));
        assert_eq!(response.headers()["cache-control"], "no-cache");
        assert!(response.headers()["content-security-policy"]
            .to_str()
            .unwrap()
            .contains("script-src 'self'"));
        let bytes = to_bytes(response.into_body(), 4 * 1024 * 1024)
            .await
            .unwrap();
        assert!(!bytes.is_empty());
        if path == "/" {
            let html = std::str::from_utf8(&bytes).unwrap();
            assert!(html.contains("/app.js"));
            assert!(html.contains("/app.css"));
            assert!(html.contains("id=\"root\""));
        }
    }
    for path in [
        "/src/main.tsx",
        "/app.js.map",
        "/api/v1/missing",
        "/v1/missing",
    ] {
        let response = app
            .clone()
            .oneshot(request("GET", path, Some(MANAGEMENT), Value::Null))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
    }
}

async fn state() -> AppState {
    AppState::new(
        Database::open(":memory:").await.unwrap(),
        Vault::from_base64(&STANDARD.encode([7; 32])).unwrap(),
        MANAGEMENT,
        PROXY,
    )
    .unwrap()
}

fn request(method: &str, path: &str, key: Option<&str>, payload: Value) -> Request<Body> {
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json");
    if let Some(key) = key {
        builder = builder.header("authorization", format!("Bearer {key}"));
    }
    builder.body(Body::from(payload.to_string())).unwrap()
}

async fn decode(response: axum::response::Response) -> Value {
    serde_json::from_slice(&to_bytes(response.into_body(), 1024 * 1024).await.unwrap()).unwrap()
}

#[tokio::test]
async fn unconfigured_inventory_is_not_an_account_and_requires_management_key() {
    let app = router(state().await);
    let path = "/api/v1/accounts/legacy-inventory";
    let unauthorized = app
        .clone()
        .oneshot(request("GET", path, Some(PROXY), Value::Null))
        .await
        .unwrap();
    assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);
    let response = app
        .clone()
        .oneshot(request("GET", path, Some(MANAGEMENT), Value::Null))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        decode(response).await,
        json!({"configured":false,"accounts":[],"skipped":0})
    );
    let mutation = app
        .oneshot(request("PATCH", path, Some(MANAGEMENT), Value::Null))
        .await
        .unwrap();
    assert_eq!(mutation.status(), StatusCode::METHOD_NOT_ALLOWED);
}

#[tokio::test]
async fn api_key_channel_changes_metadata_without_altering_routing_fields() {
    let state = state().await;
    let app = router(state.clone());
    let response = app
        .clone()
        .oneshot(request(
            "POST",
            "/api/v1/accounts",
            Some(MANAGEMENT),
            json!({"name":"A","protocol":"openai","base_url":"https://example.com/v1",
                "models":["model-a"],"api_key":"example-api-test","display_channel":"antigravity"}),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    let account = decode(response).await;
    assert_eq!(account["display_channel"], "antigravity");
    assert_eq!(account["credential_kind"], "api_key");
    assert!(account.get("api_key").is_none());
    let id = account["id"].as_str().unwrap();
    let path = format!("/api/v1/accounts/{id}/display-channel");
    let regrouped = app
        .clone()
        .oneshot(request(
            "POST",
            &path,
            Some(MANAGEMENT),
            json!({"display_channel":"xai"}),
        ))
        .await
        .unwrap();
    assert_eq!(regrouped.status(), StatusCode::OK);
    let xai = decode(regrouped).await;
    assert_eq!(xai["display_channel"], "xai");
    assert_eq!(xai["protocol"], "openai");
    assert_eq!(xai["base_url"], "https://example.com/v1");
    let changed = app
        .oneshot(request(
            "POST",
            &path,
            Some(MANAGEMENT),
            json!({"display_channel":null}),
        ))
        .await
        .unwrap();
    assert_eq!(changed.status(), StatusCode::OK);
    let cleared = decode(changed).await;
    assert!(cleared.get("display_channel").is_none());
    for field in [
        "protocol",
        "base_url",
        "models",
        "enabled",
        "credential_kind",
    ] {
        assert_eq!(cleared[field], account[field]);
    }
    let key = state.accounts.secret(id.to_owned()).await.unwrap();
    assert_eq!(&**key, "example-api-test");
}

#[tokio::test]
async fn management_and_proxy_credentials_cannot_cross_boundaries() {
    let app = router(state().await);
    for (path, key, expected) in [
        ("/api/v1/accounts", None, StatusCode::UNAUTHORIZED),
        ("/api/v1/accounts", Some(PROXY), StatusCode::UNAUTHORIZED),
        ("/api/v1/accounts", Some(MANAGEMENT), StatusCode::OK),
        ("/v1/models", Some(MANAGEMENT), StatusCode::UNAUTHORIZED),
        ("/v1/models", Some(PROXY), StatusCode::OK),
    ] {
        let response = app
            .clone()
            .oneshot(request("GET", path, key, Value::Null))
            .await
            .unwrap();
        assert_eq!(response.status(), expected, "{path}");
        assert!(response
            .headers()
            .get("access-control-allow-origin")
            .is_none());
    }
    let response = app
        .oneshot(request("GET", "/healthz", None, Value::Null))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(decode(response).await["backend"], "rust");
}

#[tokio::test]
async fn account_responses_redact_secrets_and_deletion_preserves_history() {
    let state = state().await;
    let app = router(state.clone());
    let payload = json!({"name":"Local gateway","protocol":"openai","base_url":"http://127.0.0.1:1/v1","models":["test"],"api_key":"private-upstream-token"});
    let response = app
        .clone()
        .oneshot(request(
            "POST",
            "/api/v1/accounts",
            Some(MANAGEMENT),
            payload,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    let account = decode(response).await;
    assert!(!account.to_string().contains("private-upstream-token"));
    let id = account["id"].as_str().unwrap();
    state
        .usage
        .record(cpa_core::usage::Event {
            ts: 1000,
            account: id.into(),
            provider: "openai".into(),
            status: "ok".into(),
            ..Default::default()
        })
        .await
        .unwrap();
    let response = app
        .clone()
        .oneshot(request(
            "PATCH",
            &format!("/api/v1/accounts/{id}"),
            Some(MANAGEMENT),
            json!({"enabled":false}),
        ))
        .await
        .unwrap();
    assert_eq!(decode(response).await["enabled"], false);
    let response = app
        .clone()
        .oneshot(request(
            "DELETE",
            &format!("/api/v1/accounts/{id}"),
            Some(MANAGEMENT),
            Value::Null,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert!(state.accounts.list().await.unwrap().is_empty());
    let response = app
        .oneshot(request(
            "GET",
            "/api/v1/usage/events?from=0&to=2000",
            Some(MANAGEMENT),
            Value::Null,
        ))
        .await
        .unwrap();
    assert_eq!(decode(response).await["total"], 1);
}

#[tokio::test]
async fn native_streams_preserve_bytes_apply_payload_rules_last_and_record_usage_once() {
    const SSE: &str = "data: {\"choices\":[{\"delta\":{\"content\":\"hello\"}}]}\n\ndata: {\"usage\":{\"prompt_tokens\":7,\"completion_tokens\":3,\"total_tokens\":10}}\n\ndata: [DONE]\n\n";
    let (sender, mut received) = tokio::sync::mpsc::channel::<Value>(1);
    let upstream = Router::new().route(
        "/v1/chat/completions",
        post(
            move |headers: axum::http::HeaderMap, Json(payload): Json<Value>| {
                let sender = sender.clone();
                async move {
                    assert_eq!(headers["authorization"], "Bearer private-upstream-token");
                    sender.send(payload).await.unwrap();
                    ([("content-type", "text/event-stream")], SSE)
                }
            },
        ),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream_task = tokio::spawn(async move {
        axum::serve(listener, upstream).await.unwrap();
    });
    let state = state().await;
    let input: NewAccount = serde_json::from_value(json!({"name":"Mock","protocol":"openai","display_channel":"xai","base_url":format!("http://{address}/v1"),"models":["test"],"api_key":"private-upstream-token","payload":{"remove":["/stream_options"],"set":{"/temperature":0}}})).unwrap();
    let account = state.accounts.create(input).await.unwrap();
    state
        .accounts
        .set_pool_membership(account.id.clone(), true)
        .await
        .unwrap();
    let app = router(state.clone());
    let response = app
        .clone()
        .oneshot(request(
            "POST",
            "/v1/chat/completions",
            Some(PROXY),
            json!({"model":"test","stream":true,"temperature":1,"messages":[]}),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    assert_eq!(&bytes[..], SSE.as_bytes());
    let payload = received.recv().await.unwrap();
    assert_eq!(payload["temperature"], 0);
    assert!(payload.get("stream_options").is_none());
    let response = app
        .clone()
        .oneshot(request(
            "GET",
            "/api/v1/usage/events",
            Some(MANAGEMENT),
            Value::Null,
        ))
        .await
        .unwrap();
    let events = decode(response).await;
    assert_eq!(events["total"], 1);
    assert_eq!(events["rows"][0]["total_tokens"], 10);
    assert_eq!(events["rows"][0]["status"], "ok");
    state.accounts.set_enabled(account.id, false).await.unwrap();
    let response = app
        .oneshot(request(
            "POST",
            "/v1/chat/completions",
            Some(PROXY),
            json!({"model":"test"}),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    upstream_task.abort();
}

#[tokio::test]
async fn unsupported_credentials_and_invalid_statistics_queries_fail_explicitly() {
    let app = router(state().await);
    let response = app
        .clone()
        .oneshot(request(
            "POST",
            "/api/v1/accounts",
            Some(MANAGEMENT),
            json!({"name":"OAuth","access_token":"never-treat-as-api-key","type":"codex"}),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
    for path in [
        "/api/v1/usage/summary?group_by=arbitrary",
        "/api/v1/usage/summary?from=20&to=10",
        "/api/v1/usage/series?interval=minute",
    ] {
        let response = app
            .clone()
            .oneshot(request("GET", path, Some(MANAGEMENT), Value::Null))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }
}

#[tokio::test]
async fn oauth_start_status_callback_and_cancel_share_management_authorization() {
    let app = router(state().await);
    let payload = json!({"name":"Browser account","loopback":false});
    let rejected = app
        .clone()
        .oneshot(request(
            "POST",
            "/api/v1/oauth/codex",
            Some(PROXY),
            payload.clone(),
        ))
        .await
        .unwrap();
    assert_eq!(rejected.status(), StatusCode::UNAUTHORIZED);
    let started = app
        .clone()
        .oneshot(request(
            "POST",
            "/api/v1/oauth/codex",
            Some(MANAGEMENT),
            payload,
        ))
        .await
        .unwrap();
    assert_eq!(started.status(), StatusCode::CREATED);
    assert_eq!(started.headers()["cache-control"], "no-store");
    let session = decode(started).await;
    assert!(session["authorization_url"]
        .as_str()
        .unwrap()
        .starts_with("https://auth.openai.com/oauth/authorize?"));
    assert!(session.get("code_verifier").is_none());
    let path = format!("/api/v1/oauth/codex/{}", session["id"].as_str().unwrap());
    let status = app
        .clone()
        .oneshot(request("GET", &path, None, Value::Null))
        .await
        .unwrap();
    assert_eq!(status.status(), StatusCode::UNAUTHORIZED);
    let callback = app
        .clone()
        .oneshot(request(
            "POST",
            &format!("{path}/callback"),
            Some(MANAGEMENT),
            json!({"callback_url":"http://localhost:1455/auth/callback?state=invalid&code=test"}),
        ))
        .await
        .unwrap();
    assert_eq!(callback.status(), StatusCode::BAD_REQUEST);
    let cancelled = app
        .clone()
        .oneshot(request("DELETE", &path, Some(MANAGEMENT), Value::Null))
        .await
        .unwrap();
    assert_eq!(decode(cancelled).await["status"], "cancelled");
    let status = app
        .oneshot(request("GET", &path, Some(MANAGEMENT), Value::Null))
        .await
        .unwrap();
    assert_eq!(decode(status).await["status"], "cancelled");
}

#[tokio::test]
async fn single_account_outputs_are_authenticated_and_never_fall_back() {
    let upstream = Router::new()
        .route(
            "/v1/chat/completions",
            post(|headers: axum::http::HeaderMap| async move {
                assert!(!headers.contains_key("x-session-affinity"));
                let upstream_id = match headers["authorization"].to_str().unwrap() {
                    "Bearer fixture-key-a" => "a",
                    "Bearer fixture-key-b" => "b",
                    _ => panic!("unexpected fixture credential"),
                };
                Json(json!({"served_by":upstream_id}))
            }),
        )
        .route(
            "/v1beta/models/test-gemini:generateContent",
            post(|headers: axum::http::HeaderMap| async move {
                assert_eq!(headers["x-goog-api-key"], "fixture-key-gemini");
                Json(json!({"served_by":"gemini"}))
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream_task = tokio::spawn(async move {
        axum::serve(listener, upstream).await.unwrap();
    });
    let db = Database::open(":memory:").await.unwrap();
    let state = AppState::new(
        db.clone(),
        Vault::from_base64(&STANDARD.encode([7; 32])).unwrap(),
        MANAGEMENT,
        PROXY,
    )
    .unwrap();
    let a = state
        .accounts
        .create(
            serde_json::from_value(json!({
                "name":"A","protocol":"openai","base_url":format!("http://{address}/v1"),
                "models":["shared","only-a"],"api_key":"fixture-key-a"
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let b = state
        .accounts
        .create(
            serde_json::from_value(json!({
                "name":"B","protocol":"openai","base_url":format!("http://{address}/v1"),
                "models":["shared","only-b"],"api_key":"fixture-key-b"
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let gemini = state
        .accounts
        .create(
            serde_json::from_value(json!({
                "name":"G","protocol":"gemini","base_url":format!("http://{address}/v1beta"),
                "models":["test-gemini"],"api_key":"fixture-key-gemini"
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    assert!(!a.in_pool && !b.in_pool && !gemini.in_pool);
    let legacy_id = b.id.clone();
    db.run(move |conn| {
        conn.execute(
            "UPDATE accounts SET metadata=json_remove(metadata,'$.in_pool') WHERE id=?1",
            [legacy_id],
        )?;
        Ok(())
    })
    .await
    .unwrap();
    assert!(
        state
            .accounts
            .get(b.id.clone())
            .await
            .unwrap()
            .unwrap()
            .in_pool
    );
    let app = router(state.clone());
    let pinned = format!("/by-account/{}/v1/chat/completions", a.id);
    for key in [None, Some(MANAGEMENT)] {
        let response = app
            .clone()
            .oneshot(request(
                "POST",
                &pinned,
                key,
                json!({"model":"shared","messages":[]}),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }
    for (path, model, expected) in [
        (pinned.as_str(), "shared", Some("a")),
        (pinned.as_str(), "only-b", None),
        ("/by-account/unknown/v1/chat/completions", "shared", None),
        ("/v1/chat/completions", "only-b", Some("b")),
        ("/v1/chat/completions", "only-a", None),
    ] {
        let response = app
            .clone()
            .oneshot(request(
                "POST",
                path,
                Some(PROXY),
                json!({"model":model,"messages":[]}),
            ))
            .await
            .unwrap();
        match expected {
            Some(value) => {
                assert_eq!(response.status(), StatusCode::OK);
                assert_eq!(decode(response).await["served_by"], value);
            }
            None => assert_eq!(response.status(), StatusCode::NOT_FOUND),
        }
    }
    let pool_path = format!("/api/v1/accounts/{}/pool", a.id);
    let unauthorized = app
        .clone()
        .oneshot(request(
            "PATCH",
            &pool_path,
            Some(PROXY),
            json!({"in_pool":true}),
        ))
        .await
        .unwrap();
    assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);
    for opted_in in [true, false] {
        let updated = app
            .clone()
            .oneshot(request(
                "PATCH",
                &pool_path,
                Some(MANAGEMENT),
                json!({"in_pool":opted_in}),
            ))
            .await
            .unwrap();
        assert_eq!(updated.status(), StatusCode::OK);
        let updated = decode(updated).await;
        assert_eq!(updated["in_pool"], opted_in);
        assert_eq!(updated["enabled"], true);
        assert!(updated.get("api_key").is_none());
        let mut served = Vec::new();
        for _ in 0..4 {
            let mut incoming = request(
                "POST",
                "/v1/chat/completions",
                Some(PROXY),
                json!({"model":"shared"}),
            );
            incoming.headers_mut().insert(
                "x-session-affinity",
                axum::http::HeaderValue::from_static("test-session"),
            );
            let response = app.clone().oneshot(incoming).await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            served.push(decode(response).await["served_by"].clone());
        }
        assert!(served.iter().all(|value| value == &served[0]));
        if opted_in {
            let mut rotating = Vec::new();
            for _ in 0..2 {
                let mut incoming = request(
                    "POST",
                    "/v1/chat/completions",
                    Some(PROXY),
                    json!({"model":"shared"}),
                );
                for value in ["session-one", "session-two"] {
                    incoming.headers_mut().append(
                        "x-session-affinity",
                        axum::http::HeaderValue::from_static(value),
                    );
                }
                let response = app.clone().oneshot(incoming).await.unwrap();
                assert_eq!(response.status(), StatusCode::OK);
                rotating.push(decode(response).await["served_by"].clone());
            }
            assert_ne!(rotating[0], rotating[1]);
        } else {
            assert_eq!(served[0], "b");
        }
        let catalog = app
            .clone()
            .oneshot(request("GET", "/v1/models", Some(PROXY), Value::Null))
            .await
            .unwrap();
        let catalog = decode(catalog).await;
        let ids: Vec<&str> = catalog["data"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["id"].as_str().unwrap())
            .collect();
        let expected = if opted_in {
            vec!["only-a", "only-b", "shared"]
        } else {
            vec!["only-b", "shared"]
        };
        assert_eq!(ids, expected);
        let routed = app
            .clone()
            .oneshot(request(
                "POST",
                "/v1/chat/completions",
                Some(PROXY),
                json!({"model":"only-a"}),
            ))
            .await
            .unwrap();
        if opted_in {
            assert_eq!(routed.status(), StatusCode::OK);
            assert_eq!(decode(routed).await["served_by"], "a");
        } else {
            assert_eq!(routed.status(), StatusCode::NOT_FOUND);
        }
    }
    let models = app
        .clone()
        .oneshot(request(
            "GET",
            &format!("/by-account/{}/v1/models", a.id),
            Some(PROXY),
            Value::Null,
        ))
        .await
        .unwrap();
    assert_eq!(models.status(), StatusCode::OK);
    let models = decode(models).await;
    assert_eq!(models["data"][0]["id"], "only-a");
    assert_eq!(models["data"].as_array().unwrap().len(), 2);
    let gemini_response = app
        .clone()
        .oneshot(request(
            "POST",
            &format!(
                "/by-account/{}/v1beta/models/test-gemini:generateContent",
                gemini.id
            ),
            Some(PROXY),
            json!({"contents":[]}),
        ))
        .await
        .unwrap();
    assert_eq!(gemini_response.status(), StatusCode::OK);
    assert_eq!(decode(gemini_response).await["served_by"], "gemini");

    state
        .accounts
        .set_enabled(a.id.clone(), false)
        .await
        .unwrap();
    for path in [&pinned, &format!("/by-account/{}/v1/models", a.id)] {
        let response = app
            .clone()
            .oneshot(request(
                if path.ends_with("models") {
                    "GET"
                } else {
                    "POST"
                },
                path,
                Some(PROXY),
                json!({"model":"shared","messages":[]}),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }
    let pooled = app
        .oneshot(request(
            "POST",
            "/v1/chat/completions",
            Some(PROXY),
            json!({"model":"shared","messages":[]}),
        ))
        .await
        .unwrap();
    assert_eq!(pooled.status(), StatusCode::OK);
    assert_eq!(decode(pooled).await["served_by"], "b");
    assert!(state.accounts.get(b.id).await.unwrap().unwrap().enabled);
    upstream_task.abort();
}
