use anyhow::{ensure, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use zeroize::{Zeroize, ZeroizeOnDrop};

#[derive(Default, Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CredentialKind {
    #[default]
    ApiKey,
    CodexOauth,
}

#[derive(Deserialize, Serialize, Zeroize, ZeroizeOnDrop)]
pub struct CodexTokens {
    pub access_token: String,
    pub refresh_token: String,
    pub id_token: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CodexProfile {
    pub account_id: String,
    pub email: Option<String>,
    pub plan_type: Option<String>,
    pub expires_at: Option<i64>,
    pub last_refresh: Option<i64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct QuotaWindow {
    pub used_percent: Option<f64>,
    pub limit_window_seconds: Option<i64>,
    pub reset_at: Option<i64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct RateLimit {
    pub allowed: Option<bool>,
    pub limit_reached: Option<bool>,
    pub primary_window: Option<QuotaWindow>,
    pub secondary_window: Option<QuotaWindow>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct AdditionalLimit {
    pub name: Option<String>,
    pub rate_limit: RateLimit,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CodexQuota {
    pub observed_at: i64,
    pub plan_type: Option<String>,
    pub rate_limit: Option<RateLimit>,
    pub code_review_rate_limit: Option<RateLimit>,
    pub additional_rate_limits: Vec<AdditionalLimit>,
}

fn text(value: &Value, field: &str) -> Option<String> {
    value
        .get(field)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

// JWT claims are unverified display hints, never authorization decisions.
fn claims(token: &str) -> Value {
    token
        .split('.')
        .nth(1)
        .filter(|s| s.len() <= 65536)
        .and_then(|s| URL_SAFE_NO_PAD.decode(s.trim_end_matches('=')).ok())
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or(Value::Null)
}

fn timestamp(value: &Value) -> Option<i64> {
    if let Some(n) = value.as_i64().filter(|n| *n >= 0) {
        return if n > 100_000_000_000 {
            Some(n)
        } else {
            n.checked_mul(1000)
        };
    }
    value
        .as_str()
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|d| d.timestamp_millis())
}

fn clean_hint(value: Option<String>, limit: usize) -> Option<String> {
    value.filter(|s| s.len() <= limit && !s.chars().any(char::is_control))
}

// Two independently generated UUIDv4 values provide 244 random bits and a
// 64-character RFC 7636 verifier without adding another RNG dependency.
pub fn oauth_secret() -> zeroize::Zeroizing<String> {
    zeroize::Zeroizing::new(format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    ))
}

pub fn import(value: &Value) -> Result<(CodexTokens, CodexProfile)> {
    ensure!(value.is_object(), "expected a Codex credential object");
    ensure!(
        text(value, "type").is_none_or(|s| s == "codex"),
        "not a Codex credential"
    );
    ensure!(
        text(value, "auth_mode").is_none_or(|s| s == "chatgpt"),
        "not a ChatGPT credential"
    );
    ensure!(
        value.get("use_siwc").and_then(Value::as_bool) != Some(true),
        "SIWC credentials are not supported yet"
    );
    let source = value.get("tokens").unwrap_or(value);
    let tokens = CodexTokens {
        access_token: text(source, "access_token").unwrap_or_default(),
        refresh_token: text(source, "refresh_token").unwrap_or_default(),
        id_token: text(source, "id_token").unwrap_or_default(),
    };
    validate_tokens(&tokens)?;
    let access = claims(&tokens.access_token);
    let identity = claims(&tokens.id_token);
    let auth = identity
        .get("https://api.openai.com/auth")
        .or_else(|| access.get("https://api.openai.com/auth"))
        .unwrap_or(&Value::Null);
    let declared = text(source, "account_id").or_else(|| text(value, "account_id"));
    let claimed = text(auth, "chatgpt_account_id");
    if let (Some(a), Some(b)) = (&declared, &claimed) {
        ensure!(a == b, "account identity mismatch");
    }
    let account_id = declared.or(claimed).unwrap_or_default();
    ensure!(
        !account_id.is_empty()
            && account_id.len() <= 256
            && !account_id.chars().any(char::is_control),
        "account ID is required"
    );
    for claim_set in [&access, &identity] {
        if let Some(claimed) = claim_set
            .get("https://api.openai.com/auth")
            .and_then(|a| text(a, "chatgpt_account_id"))
        {
            ensure!(claimed == account_id, "account identity mismatch");
        }
    }
    let explicit_expiry = source
        .get("expired")
        .or_else(|| value.get("expired"))
        .or_else(|| source.get("expires_at"))
        .filter(|v| !v.is_null() && v.as_str() != Some(""));
    let expires_at = explicit_expiry
        .and_then(timestamp)
        .or_else(|| access.get("exp").and_then(timestamp));
    ensure!(
        explicit_expiry.is_none() || explicit_expiry.and_then(timestamp).is_some(),
        "invalid expiry"
    );
    let profile = CodexProfile {
        account_id,
        email: clean_hint(
            text(value, "email").or_else(|| text(&identity, "email")),
            320,
        ),
        plan_type: clean_hint(
            text(value, "plan_type").or_else(|| text(auth, "chatgpt_plan_type")),
            80,
        ),
        expires_at,
        last_refresh: value.get("last_refresh").and_then(timestamp),
    };
    Ok((tokens, profile))
}

pub fn validate_tokens(tokens: &CodexTokens) -> Result<()> {
    ensure!(!tokens.access_token.is_empty(), "access token is required");
    ensure!(
        [
            &tokens.access_token,
            &tokens.refresh_token,
            &tokens.id_token
        ]
        .into_iter()
        .all(|s| s.len() <= 65536 && !s.chars().any(char::is_control)),
        "invalid credential material"
    );
    Ok(())
}

pub fn refreshed(
    value: &Value,
    previous: &CodexTokens,
    profile: &CodexProfile,
    now: i64,
) -> Result<(CodexTokens, CodexProfile)> {
    ensure!(
        text(value, "token_type").is_none_or(|s| s.eq_ignore_ascii_case("bearer")),
        "unsupported token type"
    );
    let tokens = CodexTokens {
        access_token: text(value, "access_token").unwrap_or_default(),
        refresh_token: text(value, "refresh_token")
            .unwrap_or_else(|| previous.refresh_token.clone()),
        id_token: text(value, "id_token").unwrap_or_else(|| previous.id_token.clone()),
    };
    validate_tokens(&tokens)?;
    let (_, mut updated) = import(&serde_json::json!({
        "type":"codex", "account_id":profile.account_id,
        "access_token":tokens.access_token, "id_token":tokens.id_token,
    }))?;
    updated.email = updated.email.or_else(|| profile.email.clone());
    updated.plan_type = updated.plan_type.or_else(|| profile.plan_type.clone());
    if let Some(seconds) = value.get("expires_in") {
        let seconds = seconds.as_i64().filter(|s| *s > 0 && *s <= 366 * 86400);
        ensure!(seconds.is_some(), "invalid token lifetime");
        updated.expires_at = seconds
            .and_then(|s| s.checked_mul(1000))
            .and_then(|ms| now.checked_add(ms));
    }
    updated.last_refresh = Some(now);
    Ok((tokens, updated))
}

impl CodexQuota {
    pub fn parse(value: &Value, now: i64) -> Result<Self> {
        fn window(value: &Value, now: i64) -> Option<QuotaWindow> {
            if !value.is_object() {
                return None;
            }
            let used = value
                .get("used_percent")
                .and_then(|v| v.as_f64().or_else(|| v.as_str()?.parse().ok()))
                .filter(|n| n.is_finite() && (0.0..=100.0).contains(n));
            let duration = value
                .get("limit_window_seconds")
                .and_then(Value::as_i64)
                .filter(|n| *n > 0);
            let reset = value.get("reset_at").and_then(timestamp).or_else(|| {
                value
                    .get("reset_after_seconds")
                    .and_then(Value::as_i64)
                    .filter(|n| *n >= 0)
                    .and_then(|s| s.checked_mul(1000))
                    .and_then(|ms| now.checked_add(ms))
            });
            Some(QuotaWindow {
                used_percent: used,
                limit_window_seconds: duration,
                reset_at: reset,
            })
        }
        fn rate(value: &Value, now: i64) -> Option<RateLimit> {
            value.as_object()?;
            Some(RateLimit {
                allowed: value.get("allowed").and_then(Value::as_bool),
                limit_reached: value.get("limit_reached").and_then(Value::as_bool),
                primary_window: value.get("primary_window").and_then(|v| window(v, now)),
                secondary_window: value.get("secondary_window").and_then(|v| window(v, now)),
            })
        }
        let quota = Self {
            observed_at: now,
            plan_type: clean_hint(text(value, "plan_type"), 80),
            rate_limit: value.get("rate_limit").and_then(|v| rate(v, now)),
            code_review_rate_limit: value
                .get("code_review_rate_limit")
                .and_then(|v| rate(v, now)),
            additional_rate_limits: value
                .get("additional_rate_limits")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .take(100)
                .filter_map(|v| {
                    Some(AdditionalLimit {
                        name: clean_hint(text(v, "limit_name"), 120),
                        rate_limit: rate(v.get("rate_limit")?, now)?,
                    })
                })
                .collect(),
        };
        ensure!(
            quota.plan_type.is_some()
                || quota.rate_limit.is_some()
                || quota.code_review_rate_limit.is_some()
                || !quota.additional_rate_limits.is_empty(),
            "unrecognized quota response"
        );
        Ok(quota)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn imports_both_file_formats_and_preserves_unknown_subscription() {
        for value in [
            json!({"type":"codex","access_token":"a","refresh_token":"r","account_id":"account"}),
            json!({"auth_mode":"chatgpt","tokens":{"access_token":"a","refresh_token":"r","account_id":"account"}}),
        ] {
            let (tokens, profile) = import(&value).unwrap();
            assert_eq!(tokens.refresh_token, "r");
            assert_eq!(profile.account_id, "account");
            assert!(profile.plan_type.is_none());
        }
        assert!(import(&json!({"type":"claude","access_token":"a","account_id":"x"})).is_err());
        assert!(import(
            &json!({"type":"codex","access_token":"a","account_id":"x","use_siwc":true})
        )
        .is_err());
    }

    #[test]
    fn refresh_preserves_optional_tokens_and_rejects_identity_changes() {
        let (old, profile) =
            import(&json!({"access_token":"old","refresh_token":"keep","account_id":"account"}))
                .unwrap();
        let (updated, profile) = refreshed(
            &json!({"access_token":"new","expires_in":3600}),
            &old,
            &profile,
            1000,
        )
        .unwrap();
        assert_eq!(updated.refresh_token, "keep");
        assert_eq!(profile.expires_at, Some(3601000));
        let encoded = URL_SAFE_NO_PAD
            .encode(br#"{"https://api.openai.com/auth":{"chatgpt_account_id":"different"}}"#);
        assert!(refreshed(
            &json!({"access_token":format!("header.{encoded}.signature")}),
            &old,
            &profile,
            1000
        )
        .is_err());
    }

    #[test]
    fn quota_keeps_zero_distinct_from_unknown_and_preserves_window_durations() {
        let quota = CodexQuota::parse(&json!({"plan_type":"team","rate_limit":{"allowed":true,"primary_window":{"used_percent":0,"limit_window_seconds":18000,"reset_after_seconds":20},"secondary_window":{"used_percent":-1,"limit_window_seconds":2592000}}}), 1000).unwrap();
        let rate = quota.rate_limit.unwrap();
        assert_eq!(rate.primary_window.unwrap().used_percent, Some(0.0));
        let secondary = rate.secondary_window.unwrap();
        assert!(secondary.used_percent.is_none());
        assert_eq!(secondary.limit_window_seconds, Some(2592000));
        assert!(CodexQuota::parse(&json!({"access_token":"never-return"}), 0).is_err());
    }
}
