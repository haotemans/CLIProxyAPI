use std::{collections::HashMap, sync::Arc, time::Duration};

use axum::{
    extract::{Path, RawQuery, State},
    http::{header, StatusCode},
    response::{Html, IntoResponse, Response},
    routing::get,
    Json, Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use cpa_core::{
    accounts::{Accounts, DuplicateCodexAccount},
    codex,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::sync::{watch, Mutex};
use url::Url;
use zeroize::Zeroizing;

use crate::{
    codex::{read_json, CLIENT_ID, TOKEN_URL},
    ApiError, AppState,
};

const AUTHORIZE_URL: &str = "https://auth.openai.com/oauth/authorize";
const REDIRECT_URI: &str = "http://localhost:1455/auth/callback";
const SESSION_TTL_MS: i64 = 10 * 60 * 1000;
const TERMINAL_RETENTION_MS: i64 = 5 * 60 * 1000;
const MAX_SESSIONS: usize = 64;

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum LoginStatus {
    Pending,
    Exchanging,
    Succeeded,
    Failed,
    Cancelled,
    Expired,
}

impl LoginStatus {
    fn active(self) -> bool {
        matches!(self, Self::Pending | Self::Exchanging)
    }
}

#[derive(Clone, Serialize)]
pub struct LoginView {
    pub id: String,
    pub status: LoginStatus,
    pub expires_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<&'static str>,
}

struct Pending {
    state: Zeroizing<String>,
    verifier: Zeroizing<String>,
}

struct Session {
    view: LoginView,
    name: String,
    note: String,
    pending: Option<Pending>,
    stop: Option<watch::Sender<bool>>,
    target: Option<(String, u64, String)>,
    changed: watch::Sender<LoginStatus>,
    worker: Option<tokio::task::JoinHandle<()>>,
}

impl Session {
    fn stop_listener(&mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(true);
        }
    }

    fn finish(&mut self, status: LoginStatus, error: Option<&'static str>) {
        self.view.status = status;
        self.view.error = error;
        self.changed.send_replace(status);
        self.pending = None;
        self.stop_listener();
    }
}

#[derive(Clone)]
pub struct OAuthService {
    accounts: Accounts,
    client: reqwest::Client,
    sessions: Arc<Mutex<HashMap<String, Session>>>,
    authorize_url: String,
    token_url: String,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    listener_port: u16,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StartRequest {
    pub name: String,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub loopback: bool,
    #[serde(default)]
    pub account_id: Option<String>,
}

#[derive(Clone)]
struct LoopbackState {
    service: OAuthService,
    id: String,
}

#[derive(Serialize)]
pub struct StartedLogin {
    #[serde(flatten)]
    pub session: LoginView,
    pub authorization_url: String,
    pub redirect_uri: &'static str,
    pub loopback: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub listener_address: Option<std::net::SocketAddr>,
}

struct Callback {
    state: String,
    code: Zeroizing<String>,
    denied: bool,
}

impl Callback {
    fn parse(input: &str) -> Result<Self, ApiError> {
        if input.len() > 16384 {
            return Err(ApiError(StatusCode::BAD_REQUEST, "callback URL too long"));
        }
        let url = Url::parse(input)
            .map_err(|_| ApiError(StatusCode::BAD_REQUEST, "invalid callback URL"))?;
        if url.scheme() != "http"
            || url.host_str() != Some("localhost")
            || url.port() != Some(1455)
            || url.path() != "/auth/callback"
            || !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some()
        {
            return Err(ApiError(
                StatusCode::BAD_REQUEST,
                "callback must use the pinned localhost redirect URI",
            ));
        }
        let mut state = None;
        let mut code = None;
        let mut denied = None;
        for (key, value) in url.query_pairs() {
            let slot = match key.as_ref() {
                "state" => &mut state,
                "code" => &mut code,
                "error" => &mut denied,
                _ => continue,
            };
            if slot.is_some() {
                return Err(ApiError(
                    StatusCode::BAD_REQUEST,
                    "duplicate callback parameters",
                ));
            }
            if value.len() > 8192 || value.chars().any(char::is_control) {
                return Err(ApiError(
                    StatusCode::BAD_REQUEST,
                    "invalid callback parameter",
                ));
            }
            *slot = Some(value.into_owned());
        }
        let state = state.filter(|s| !s.is_empty()).ok_or(ApiError(
            StatusCode::BAD_REQUEST,
            "callback state is required",
        ))?;
        let code = code.unwrap_or_default();
        if (code.is_empty() && denied.is_none()) || (!code.is_empty() && denied.is_some()) {
            return Err(ApiError(
                StatusCode::BAD_REQUEST,
                "callback requires exactly one code or error",
            ));
        }
        Ok(Self {
            state,
            code: Zeroizing::new(code),
            denied: denied.is_some(),
        })
    }
}

impl OAuthService {
    pub fn new(accounts: Accounts, client: reqwest::Client) -> Self {
        Self {
            accounts,
            client,
            sessions: Arc::new(Mutex::new(HashMap::new())),
            authorize_url: AUTHORIZE_URL.into(),
            token_url: TOKEN_URL.into(),
            now: Arc::new(|| chrono::Utc::now().timestamp_millis()),
            listener_port: 1455,
        }
    }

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
            "mock provider must use a loopback IP"
        );
        let mut service = Self::new(accounts, client);
        service.authorize_url = format!("{}/oauth/authorize", base.trim_end_matches('/'));
        service.token_url = format!("{}/oauth/token", base.trim_end_matches('/'));
        service.now = now;
        service.listener_port = 0;
        Ok(service)
    }

    fn prune(sessions: &mut HashMap<String, Session>, now: i64) {
        for session in sessions.values_mut() {
            if session.view.status.active() && session.view.expires_at <= now {
                session.finish(LoginStatus::Expired, Some("authorization session expired"));
            }
        }
        sessions.retain(|_, s| s.view.expires_at.saturating_add(TERMINAL_RETENTION_MS) > now);
    }

    pub async fn start(&self, input: StartRequest) -> Result<StartedLogin, ApiError> {
        if input.name.trim().is_empty() || input.name.len() > 200 || input.note.len() > 1000 {
            return Err(ApiError(
                StatusCode::BAD_REQUEST,
                "invalid account name or note",
            ));
        }
        let target = if let Some(id) = input.account_id {
            let account = self
                .accounts
                .get(id.clone())
                .await
                .map_err(ApiError::internal)?
                .ok_or(ApiError(StatusCode::NOT_FOUND, "account not found"))?;
            if account.credential_kind != codex::CredentialKind::CodexOauth {
                return Err(ApiError(
                    StatusCode::CONFLICT,
                    "reauthorization requires a Codex OAuth account",
                ));
            }
            let identity = account
                .codex
                .as_ref()
                .ok_or(ApiError(
                    StatusCode::CONFLICT,
                    "Codex account identity missing",
                ))?
                .account_id
                .clone();
            Some((id, account.credential_revision, identity))
        } else {
            None
        };
        let listener = if input.loopback {
            Some(
                tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, self.listener_port))
                    .await
                    .map_err(|_| {
                        ApiError(
                            StatusCode::CONFLICT,
                            "localhost port 1455 unavailable; choose manual callback",
                        )
                    })?,
            )
        } else {
            None
        };
        let listener_address = listener
            .as_ref()
            .map(|l| l.local_addr())
            .transpose()
            .map_err(ApiError::internal)?;
        let id = codex::oauth_secret().to_string();
        let pending = Pending {
            state: codex::oauth_secret(),
            verifier: codex::oauth_secret(),
        };
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(pending.verifier.as_bytes()));
        let mut authorization = Url::parse(&self.authorize_url).map_err(ApiError::internal)?;
        authorization.query_pairs_mut().extend_pairs([
            ("client_id", CLIENT_ID),
            ("response_type", "code"),
            ("redirect_uri", REDIRECT_URI),
            ("scope", "openid email profile offline_access"),
            ("state", pending.state.as_str()),
            ("code_challenge", challenge.as_str()),
            ("code_challenge_method", "S256"),
            ("prompt", "login"),
            ("id_token_add_organizations", "true"),
            ("codex_cli_simplified_flow", "true"),
        ]);
        let now = (self.now)();
        let view = LoginView {
            id: id.clone(),
            status: LoginStatus::Pending,
            expires_at: now.saturating_add(SESSION_TTL_MS),
            account_id: None,
            error: None,
        };
        let (stop, mut stopped) = watch::channel(false);
        let (changed, _) = watch::channel(LoginStatus::Pending);
        let mut listener_stopped = stopped.clone();
        {
            let mut sessions = self.sessions.lock().await;
            Self::prune(&mut sessions, now);
            if sessions.len() >= MAX_SESSIONS {
                return Err(ApiError(
                    StatusCode::TOO_MANY_REQUESTS,
                    "too many authorization sessions; wait for expired sessions to clear",
                ));
            }
            sessions.insert(
                id.clone(),
                Session {
                    view: view.clone(),
                    name: input.name.trim().into(),
                    note: input.note,
                    pending: Some(pending),
                    stop: Some(stop),
                    target,
                    changed,
                    worker: None,
                },
            );
        }
        // The credential acquisition lifecycle is bounded even when nobody polls.
        // Tests advance the injected clock and invoke status; they never sleep.
        let service = self.clone();
        let timer_id = id.clone();
        tokio::spawn(async move {
            tokio::select! {
                _=tokio::time::sleep(Duration::from_millis(SESSION_TTL_MS as u64))=>{
                    let mut sessions=service.sessions.lock().await;
                    if let Some(session)=sessions.get_mut(&timer_id) {
                        if session.view.status.active() {session.finish(LoginStatus::Expired,Some("authorization session expired"));}
                    }
                }
                _=stopped.changed()=>{}
            }
        });
        if let Some(listener) = listener {
            let service = self.clone();
            let callback_state = LoopbackState {
                service: self.clone(),
                id: id.clone(),
            };
            let app = Router::new()
                .route("/auth/callback", get(loopback_callback))
                .with_state(callback_state);
            tokio::spawn(async move {
                if let Err(error) = axum::serve(listener, app)
                    .with_graceful_shutdown(async move {
                        let _ = listener_stopped.changed().await;
                    })
                    .await
                {
                    tracing::error!(%error,"OAuth loopback listener failed");
                    let _ = service.cancel(&id).await;
                }
            });
        }
        Ok(StartedLogin {
            session: view,
            authorization_url: authorization.into(),
            redirect_uri: REDIRECT_URI,
            loopback: input.loopback,
            listener_address,
        })
    }

    pub async fn status(&self, id: &str) -> Result<LoginView, ApiError> {
        let mut sessions = self.sessions.lock().await;
        Self::prune(&mut sessions, (self.now)());
        sessions.get(id).map(|s| s.view.clone()).ok_or(ApiError(
            StatusCode::NOT_FOUND,
            "authorization session not found",
        ))
    }

    pub async fn cancel(&self, id: &str) -> Result<LoginView, ApiError> {
        let mut sessions = self.sessions.lock().await;
        Self::prune(&mut sessions, (self.now)());
        let session = sessions.get_mut(id).ok_or(ApiError(
            StatusCode::NOT_FOUND,
            "authorization session not found",
        ))?;
        if session.view.status.active() {
            session.finish(LoginStatus::Cancelled, None);
        }
        Ok(session.view.clone())
    }

    pub async fn complete(
        &self,
        id: Option<&str>,
        callback_url: &str,
    ) -> Result<LoginView, ApiError> {
        let callback = Callback::parse(callback_url)?;
        let mut sessions = self.sessions.lock().await;
        Self::prune(&mut sessions, (self.now)());
        let session = if let Some(id) = id {
            sessions.get_mut(id)
        } else {
            sessions.values_mut().find(|s| {
                s.pending.as_ref().is_some_and(|p| {
                    bool::from(p.state.as_bytes().ct_eq(callback.state.as_bytes()))
                })
            })
        }
        .ok_or(ApiError(
            StatusCode::BAD_REQUEST,
            "unknown or consumed authorization state",
        ))?;
        if session.view.status != LoginStatus::Pending {
            return Err(ApiError(
                StatusCode::CONFLICT,
                "authorization session is no longer pending",
            ));
        }
        let matches = session
            .pending
            .as_ref()
            .is_some_and(|p| bool::from(p.state.as_bytes().ct_eq(callback.state.as_bytes())));
        if !matches {
            return Err(ApiError(
                StatusCode::BAD_REQUEST,
                "authorization state mismatch",
            ));
        }
        if callback.denied {
            session.finish(LoginStatus::Failed, Some("provider authorization denied"));
            return Ok(session.view.clone());
        }
        let pending = session.pending.take().ok_or(ApiError(
            StatusCode::CONFLICT,
            "authorization already consumed",
        ))?;
        session.view.status = LoginStatus::Exchanging;
        session.changed.send_replace(LoginStatus::Exchanging);
        session.stop_listener();
        let view = session.view.clone();
        let worker_id = view.id.clone();
        let service = self.clone();
        // Persist a successful exchange even if the callback HTTP client closes.
        // Explicit cancellation is checked again under the persistence lock.
        session.worker = Some(tokio::spawn(async move {
            service
                .exchange(worker_id, callback.code, pending.verifier)
                .await;
        }));
        Ok(view)
    }

    async fn exchange(&self, id: String, code: Zeroizing<String>, verifier: Zeroizing<String>) {
        let result = self.acquire(&code, &verifier).await;
        let mut sessions = self.sessions.lock().await;
        Self::prune(&mut sessions, (self.now)());
        let Some(session) = sessions.get_mut(&id) else {
            return;
        };
        if session.view.status != LoginStatus::Exchanging {
            return;
        }
        let (tokens, profile) = match result {
            Ok(result) => result,
            Err(error) => {
                session.finish(LoginStatus::Failed, Some(error.1));
                return;
            }
        };
        let saved = if let Some((account_id, revision, identity)) = &session.target {
            if profile.account_id != *identity {
                session.finish(
                    LoginStatus::Failed,
                    Some("authorized identity does not match the existing account"),
                );
                return;
            }
            let lease = match self
                .accounts
                .acquire_refresh_lease(account_id.clone(), (self.now)())
                .await
            {
                Ok(Some(owner)) => owner,
                _ => {
                    session.finish(
                        LoginStatus::Failed,
                        Some(
                            "account is currently refreshing or unavailable; restart authorization",
                        ),
                    );
                    return;
                }
            };
            let result = self
                .accounts
                .replace_codex(
                    account_id.clone(),
                    *revision,
                    tokens,
                    profile,
                    lease.clone(),
                )
                .await;
            if let Err(error) = self
                .accounts
                .release_refresh_lease(account_id.clone(), lease)
                .await
            {
                tracing::error!(%error,"release reauthorization lease failed");
            }
            match result {
                Ok(Some(account)) => Ok(account),
                _ => {
                    session.finish(
                        LoginStatus::Failed,
                        Some("account changed during authorization; restart authorization"),
                    );
                    return;
                }
            }
        } else {
            self.accounts
                .create_codex(session.name.clone(), session.note.clone(), tokens, profile)
                .await
        };
        match saved {
            Ok(account) => {
                session.view.account_id = Some(account.id);
                session.finish(LoginStatus::Succeeded, None);
            }
            Err(error) => {
                let message = if error.is::<DuplicateCodexAccount>() {
                    "Codex account already exists; existing credentials were preserved"
                } else {
                    "could not save authorized account"
                };
                session.finish(LoginStatus::Failed, Some(message));
            }
        }
    }

    async fn acquire(
        &self,
        code: &str,
        verifier: &str,
    ) -> Result<(codex::CodexTokens, codex::CodexProfile), ApiError> {
        let response = self
            .client
            .post(&self.token_url)
            .form(&[
                ("grant_type", "authorization_code"),
                ("client_id", CLIENT_ID),
                ("code", code),
                ("redirect_uri", REDIRECT_URI),
                ("code_verifier", verifier),
            ])
            .header("accept", "application/json")
            .timeout(Duration::from_secs(30))
            .send()
            .await
            .map_err(|_| {
                ApiError(
                    StatusCode::BAD_GATEWAY,
                    "authorization token service unavailable",
                )
            })?;
        if !response.status().is_success() {
            return Err(ApiError(
                StatusCode::BAD_GATEWAY,
                "provider rejected authorization exchange",
            ));
        }
        let value = read_json(response).await?;
        let (tokens, profile) = codex::import(&value)
            .map_err(|_| ApiError(StatusCode::BAD_GATEWAY, "invalid authorized token identity"))?;
        if tokens.refresh_token.is_empty() {
            return Err(ApiError(
                StatusCode::BAD_GATEWAY,
                "provider did not return an offline refresh token",
            ));
        }
        codex::refreshed(&value, &tokens, &profile, (self.now)())
            .map_err(|_| ApiError(StatusCode::BAD_GATEWAY, "invalid authorized token response"))
    }
}

async fn loopback_callback(
    State(state): State<LoopbackState>,
    RawQuery(query): RawQuery,
) -> Response {
    let url = format!("{REDIRECT_URI}?{}", query.unwrap_or_default());
    let accepted = state.service.complete(Some(&state.id), &url).await.is_ok();
    let (status, html) = if accepted {
        (StatusCode::OK,"<!doctype html><html lang=\"zh-CN\"><meta charset=\"utf-8\"><title>Codex 授权回调</title><h1>授权回调已收到</h1><p>请返回账户中心查看结果，此窗口可以关闭。</p></html>")
    } else {
        (StatusCode::BAD_REQUEST,"<!doctype html><html lang=\"zh-CN\"><meta charset=\"utf-8\"><title>Codex 授权回调</title><h1>回调无效或已失效</h1><p>请返回账户中心重新发起授权。</p></html>")
    };
    (
        status,
        [
            (header::CACHE_CONTROL, "no-store"),
            (header::REFERRER_POLICY, "no-referrer"),
            (
                header::CONTENT_SECURITY_POLICY,
                "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
            ),
        ],
        Html(html),
    )
        .into_response()
}

pub async fn start_login(
    State(state): State<AppState>,
    Json(input): Json<StartRequest>,
) -> Result<(StatusCode, Json<StartedLogin>), ApiError> {
    Ok((StatusCode::CREATED, Json(state.oauth.start(input).await?)))
}

pub async fn login_status(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<LoginView>, ApiError> {
    Ok(Json(state.oauth.status(&id).await?))
}

pub async fn cancel_login(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<LoginView>, ApiError> {
    Ok(Json(state.oauth.cancel(&id).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ManualCallback {
    pub callback_url: String,
}

pub async fn submit_callback(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(input): Json<ManualCallback>,
) -> Result<Json<LoginView>, ApiError> {
    Ok(Json(
        state.oauth.complete(Some(&id), &input.callback_url).await?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::engine::general_purpose::STANDARD;
    use cpa_core::{database::Database, vault::Vault};
    use serde_json::{json, Value};
    use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};

    struct Provider {
        base: String,
        calls: Arc<AtomicUsize>,
        requests: tokio::sync::mpsc::UnboundedReceiver<HashMap<String, String>>,
        task: tokio::task::JoinHandle<()>,
    }
    impl Drop for Provider {
        fn drop(&mut self) {
            self.task.abort();
        }
    }

    fn token_response(identity: &str) -> Value {
        let claims=URL_SAFE_NO_PAD.encode(serde_json::to_vec(&json!({"email":"person@example.com","https://api.openai.com/auth":{"chatgpt_account_id":identity,"chatgpt_plan_type":"plus"}})).unwrap());
        json!({"access_token":format!("header.{claims}.signature"),"refresh_token":"private-refresh-token","id_token":format!("header.{claims}.signature"),"expires_in":3600,"token_type":"Bearer"})
    }

    async fn provider(
        response: Value,
        status: StatusCode,
        gate: Option<Arc<tokio::sync::Semaphore>>,
    ) -> Provider {
        let calls = Arc::new(AtomicUsize::new(0));
        let count = calls.clone();
        let (sender, requests) = tokio::sync::mpsc::unbounded_channel();
        let app = Router::new().route(
            "/oauth/token",
            axum::routing::post(move |body: String| {
                let (response, count, sender, gate) = (
                    response.clone(),
                    count.clone(),
                    sender.clone(),
                    gate.clone(),
                );
                async move {
                    count.fetch_add(1, Ordering::SeqCst);
                    let form = url::form_urlencoded::parse(body.as_bytes())
                        .into_owned()
                        .collect::<HashMap<_, _>>();
                    sender.send(form).unwrap();
                    if let Some(gate) = gate {
                        gate.acquire().await.unwrap().forget();
                    }
                    (status, Json(response))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        Provider {
            base,
            calls,
            requests,
            task,
        }
    }

    async fn service(base: &str, clock: Arc<AtomicI64>) -> OAuthService {
        let accounts = Accounts::new(
            Database::open(":memory:").await.unwrap(),
            Vault::from_base64(&STANDARD.encode([2; 32])).unwrap(),
        );
        OAuthService::for_loopback(
            accounts,
            reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .unwrap(),
            base,
            Arc::new(move || clock.load(Ordering::SeqCst)),
        )
        .unwrap()
    }

    fn request(loopback: bool) -> StartRequest {
        StartRequest {
            name: "Browser login".into(),
            note: "".into(),
            loopback,
            account_id: None,
        }
    }

    fn callback(started: &StartedLogin) -> String {
        let url = Url::parse(&started.authorization_url).unwrap();
        let state = url
            .query_pairs()
            .find(|(key, _)| key == "state")
            .unwrap()
            .1
            .into_owned();
        let mut callback = Url::parse(REDIRECT_URI).unwrap();
        callback
            .query_pairs_mut()
            .extend_pairs([("state", state.as_str()), ("code", "private-auth-code")]);
        callback.into()
    }

    async fn terminal(service: &OAuthService, id: &str) -> LoginView {
        let mut changed = service
            .sessions
            .lock()
            .await
            .get(id)
            .unwrap()
            .changed
            .subscribe();
        changed.wait_for(|status| !status.active()).await.unwrap();
        service.status(id).await.unwrap()
    }

    #[tokio::test]
    async fn authorization_code_flow_uses_pkce_is_single_use_and_redacts_session_responses() {
        let mut provider = provider(token_response("account-1"), StatusCode::OK, None).await;
        let service = service(&provider.base, Arc::new(AtomicI64::new(1000))).await;
        let started = service.start(request(false)).await.unwrap();
        let authorization = Url::parse(&started.authorization_url).unwrap();
        let params = authorization
            .query_pairs()
            .into_owned()
            .collect::<HashMap<_, _>>();
        assert_eq!(params["code_challenge_method"], "S256");
        assert_eq!(params["redirect_uri"], REDIRECT_URI);
        assert!(params["scope"].contains("offline_access"));
        assert!(!params.contains_key("code_verifier"));
        assert_eq!(provider.calls.load(Ordering::SeqCst), 0);
        let callback = callback(&started);
        let (first, second) = tokio::join!(
            service.complete(Some(&started.session.id), &callback),
            service.complete(Some(&started.session.id), &callback)
        );
        assert_ne!(first.is_ok(), second.is_ok());
        let result = terminal(&service, &started.session.id).await;
        assert_eq!(result.status, LoginStatus::Succeeded);
        let form = provider.requests.recv().await.unwrap();
        assert_eq!(form["grant_type"], "authorization_code");
        assert_eq!(form["redirect_uri"], REDIRECT_URI);
        assert_eq!(form["code"], "private-auth-code");
        assert!((43..=128).contains(&form["code_verifier"].len()));
        assert_eq!(
            URL_SAFE_NO_PAD.encode(Sha256::digest(form["code_verifier"].as_bytes())),
            params["code_challenge"]
        );
        assert_eq!(provider.calls.load(Ordering::SeqCst), 1);
        let serialized = serde_json::to_string(&result).unwrap();
        assert!(!serialized.contains("private-auth-code"));
        assert!(!serialized.contains("private-refresh-token"));
        assert!(!serialized.contains("code_verifier"));
        let account = service
            .accounts
            .get(result.account_id.unwrap())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(account.codex.unwrap().expires_at, Some(3601000));
    }

    #[tokio::test]
    async fn mismatched_state_redirect_duplicates_and_expired_sessions_never_exchange_tokens() {
        let provider = provider(token_response("account-1"), StatusCode::OK, None).await;
        let clock = Arc::new(AtomicI64::new(1000));
        let service = service(&provider.base, clock.clone()).await;
        let started = service.start(request(false)).await.unwrap();
        let callback = callback(&started);
        for invalid in [
            callback.replace("localhost", "attacker.example"),
            format!("{callback}&code=duplicate"),
            format!("{callback}&state=duplicate"),
            "http://localhost:1455/auth/callback?state=wrong&code=bad".into(),
            callback.replace("/auth/callback", "/other"),
        ] {
            assert!(service
                .complete(Some(&started.session.id), &invalid)
                .await
                .is_err());
        }
        assert_eq!(
            service.status(&started.session.id).await.unwrap().status,
            LoginStatus::Pending
        );
        clock.store(1000 + SESSION_TTL_MS + 1, Ordering::SeqCst);
        assert_eq!(
            service.status(&started.session.id).await.unwrap().status,
            LoginStatus::Expired
        );
        assert!(service
            .complete(Some(&started.session.id), &callback)
            .await
            .is_err());
        assert_eq!(provider.calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn cancellation_during_exchange_prevents_account_creation() {
        let gate = Arc::new(tokio::sync::Semaphore::new(0));
        let mut provider = provider(
            token_response("account-1"),
            StatusCode::OK,
            Some(gate.clone()),
        )
        .await;
        let service = service(&provider.base, Arc::new(AtomicI64::new(1000))).await;
        let started = service.start(request(false)).await.unwrap();
        service
            .complete(Some(&started.session.id), &callback(&started))
            .await
            .unwrap();
        provider.requests.recv().await.unwrap();
        assert_eq!(
            service.cancel(&started.session.id).await.unwrap().status,
            LoginStatus::Cancelled
        );
        let worker = service
            .sessions
            .lock()
            .await
            .get_mut(&started.session.id)
            .unwrap()
            .worker
            .take()
            .unwrap();
        gate.add_permits(1);
        worker.await.unwrap();
        assert!(service.accounts.list().await.unwrap().is_empty());
        assert_eq!(
            service.status(&started.session.id).await.unwrap().status,
            LoginStatus::Cancelled
        );
    }

    #[tokio::test]
    async fn reauthorization_preserves_account_identity_metadata_and_history() {
        let provider = provider(token_response("account-1"), StatusCode::OK, None).await;
        let service = service(&provider.base, Arc::new(AtomicI64::new(1000))).await;
        let (tokens, profile) = codex::import(&token_response("account-1")).unwrap();
        let account = service
            .accounts
            .create_codex("Existing".into(), "Keep note".into(), tokens, profile)
            .await
            .unwrap();
        service
            .accounts
            .set_enabled(account.id.clone(), false)
            .await
            .unwrap();
        let mut input = request(false);
        input.account_id = Some(account.id.clone());
        let started = service.start(input).await.unwrap();
        service
            .complete(Some(&started.session.id), &callback(&started))
            .await
            .unwrap();
        let result = terminal(&service, &started.session.id).await;
        assert_eq!(result.status, LoginStatus::Succeeded);
        assert_eq!(result.account_id.as_deref(), Some(account.id.as_str()));
        let account = service.accounts.get(account.id).await.unwrap().unwrap();
        assert_eq!(account.credential_revision, 2);
        assert_eq!(account.name, "Existing");
        assert_eq!(account.note, "Keep note");
        assert!(!account.enabled);
    }

    #[tokio::test]
    async fn loopback_listener_is_bound_to_its_session_and_callback_page_never_echoes_codes() {
        let provider = provider(token_response("account-1"), StatusCode::OK, None).await;
        let service = service(&provider.base, Arc::new(AtomicI64::new(1000))).await;
        let started = service.start(request(true)).await.unwrap();
        let other = service.start(request(false)).await.unwrap();
        let client = reqwest::Client::new();
        let wrong = callback(&other).replace(
            "http://localhost:1455",
            &format!("http://{}", started.listener_address.unwrap()),
        );
        assert_eq!(
            client.get(wrong).send().await.unwrap().status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            service.status(&other.session.id).await.unwrap().status,
            LoginStatus::Pending
        );
        let valid = callback(&started).replace(
            "http://localhost:1455",
            &format!("http://{}", started.listener_address.unwrap()),
        );
        let response = client.get(valid).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert!(!response.text().await.unwrap().contains("private-auth-code"));
        assert_eq!(
            terminal(&service, &started.session.id).await.status,
            LoginStatus::Succeeded
        );
        service.cancel(&other.session.id).await.unwrap();
    }

    #[tokio::test]
    async fn provider_errors_are_sanitized_and_wrong_identity_cannot_replace_existing_account() {
        let provider = provider(
            json!({"error":"private-provider-secret"}),
            StatusCode::BAD_REQUEST,
            None,
        )
        .await;
        let service = service(&provider.base, Arc::new(AtomicI64::new(1000))).await;
        let started = service.start(request(false)).await.unwrap();
        service
            .complete(Some(&started.session.id), &callback(&started))
            .await
            .unwrap();
        let result = terminal(&service, &started.session.id).await;
        assert_eq!(result.status, LoginStatus::Failed);
        assert!(!serde_json::to_string(&result)
            .unwrap()
            .contains("private-provider-secret"));
        let provider =
            super::tests::provider(token_response("different-account"), StatusCode::OK, None).await;
        let other = super::tests::service(&provider.base, Arc::new(AtomicI64::new(1000))).await;
        let (tokens, profile) = codex::import(&token_response("original-account")).unwrap();
        let account = other
            .accounts
            .create_codex("Original".into(), "".into(), tokens, profile)
            .await
            .unwrap();
        let mut input = request(false);
        input.account_id = Some(account.id.clone());
        let started = other.start(input).await.unwrap();
        other
            .complete(Some(&started.session.id), &callback(&started))
            .await
            .unwrap();
        assert_eq!(
            terminal(&other, &started.session.id).await.status,
            LoginStatus::Failed
        );
        assert_eq!(
            other
                .accounts
                .get(account.id)
                .await
                .unwrap()
                .unwrap()
                .credential_revision,
            1
        );
    }
}
