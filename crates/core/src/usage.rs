use anyhow::{ensure, Result};
use rusqlite::{params, params_from_iter, types::Value as SqlValue};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::database::Database;

#[derive(Clone, Debug, Default, Serialize)]
pub struct Tokens {
    pub input: Option<i64>,
    pub output: Option<i64>,
    pub cached: Option<i64>,
    pub total: Option<i64>,
}

impl Tokens {
    pub fn observe(&mut self, value: &Value) {
        let usage = value
            .get("usage")
            .or_else(|| value.pointer("/response/usage"))
            .or_else(|| value.pointer("/message/usage"))
            .or_else(|| value.get("usageMetadata"));
        let Some(usage) = usage else { return };
        fn read(value: &Value, names: &[&str]) -> Option<i64> {
            names
                .iter()
                .find_map(|name| value.get(name).and_then(Value::as_i64).filter(|n| *n >= 0))
        }
        self.input = read(
            usage,
            &["input_tokens", "prompt_tokens", "promptTokenCount"],
        )
        .or(self.input);
        self.output = read(
            usage,
            &["output_tokens", "completion_tokens", "candidatesTokenCount"],
        )
        .or(self.output);
        self.cached = usage
            .pointer("/prompt_tokens_details/cached_tokens")
            .and_then(Value::as_i64)
            .or_else(|| {
                usage
                    .pointer("/input_tokens_details/cached_tokens")
                    .and_then(Value::as_i64)
            })
            .or_else(|| {
                read(
                    usage,
                    &["cache_read_input_tokens", "cachedContentTokenCount"],
                )
            })
            .or(self.cached);
        self.total = read(usage, &["total_tokens", "totalTokenCount"]).or_else(|| {
            self.input
                .zip(self.output)
                .map(|(a, b)| a.saturating_add(b))
        });
    }
}

#[derive(Clone, Debug, Default)]
pub struct Event {
    pub ts: i64,
    pub provider: String,
    pub account: String,
    pub api_key_hash: String,
    pub endpoint: String,
    pub model: String,
    pub tokens: Tokens,
    pub status: String,
    pub latency_ms: i64,
    pub error_kind: String,
}

#[derive(Clone, Debug, Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
pub struct UsageQuery {
    pub from: Option<i64>,
    pub to: Option<i64>,
    pub group_by: Option<String>,
    pub interval: Option<String>,
    pub provider: Option<String>,
    pub auth_file: Option<String>,
    pub model: Option<String>,
    pub status: Option<String>,
    pub page: Option<u32>,
    pub page_size: Option<u32>,
}

impl UsageQuery {
    pub fn normalize(mut self, now: i64) -> Result<Self> {
        if self.from.is_none() && self.to.is_none() {
            self.from = Some(now - 86_400_000);
            self.to = Some(now);
        }
        ensure!(
            self.from.is_none_or(|n| n >= 0) && self.to.is_none_or(|n| n >= 0),
            "timestamps must be Unix milliseconds"
        );
        if let (Some(from), Some(to)) = (self.from, self.to) {
            ensure!(from <= to, "from must not be after to");
            ensure!(
                to - from <= 366 * 86_400_000,
                "time window exceeds 366 days"
            );
        }
        self.page = Some(self.page.unwrap_or(1).max(1));
        self.page_size = Some(self.page_size.unwrap_or(50).clamp(1, 200));
        Ok(self)
    }

    fn filters(&self) -> (String, Vec<SqlValue>) {
        let mut terms = vec!["1=1".to_owned()];
        let mut args = vec![];
        if let Some(from) = self.from {
            terms.push("ts_ms >= ?".into());
            args.push(from.into());
        }
        if let Some(to) = self.to {
            terms.push("ts_ms <= ?".into());
            args.push(to.into());
        }
        for (column, value) in [
            ("provider", &self.provider),
            ("auth_file", &self.auth_file),
            ("model", &self.model),
            ("status", &self.status),
        ] {
            if let Some(value) = value.as_ref().filter(|v| !v.is_empty()) {
                terms.push(format!("{column} = ?"));
                args.push(value.clone().into());
            }
        }
        (terms.join(" AND "), args)
    }
}

#[derive(Clone)]
pub struct Usage(pub Database);

const SUMS: &str = "COUNT(*) AS requests, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens, SUM(cached_tokens) AS cached_tokens, SUM(total_tokens) AS total_tokens, SUM(CASE WHEN total_tokens IS NULL THEN 1 ELSE 0 END) AS unmetered_requests, SUM(CASE WHEN status='ok' THEN 1 ELSE 0 END) AS successes";

impl Usage {
    pub async fn record(&self, event: Event) -> Result<()> {
        self.0.run(move |db| {
            db.execute("INSERT INTO usage_events (ts_ms,provider,auth_file,api_key,endpoint,model,upstream_model,input_tokens,output_tokens,cached_tokens,total_tokens,status,latency_ms,error_kind) VALUES (?1,?2,?3,?4,?5,?6,?6,?7,?8,?9,?10,?11,?12,?13)",
                params![event.ts,event.provider,event.account,event.api_key_hash,event.endpoint,event.model,event.tokens.input,event.tokens.output,event.tokens.cached,event.tokens.total,event.status,event.latency_ms,event.error_kind])?;
            Ok(())
        }).await
    }

    pub async fn summary(&self, query: UsageQuery) -> Result<Value> {
        let key = match query.group_by.as_deref().unwrap_or("provider") {
            "provider" => "provider",
            "model" => "model",
            "auth_file" => "auth_file",
            "api_key" => "api_key",
            "day" => "strftime('%Y-%m-%d', ts_ms / 1000, 'unixepoch')",
            _ => anyhow::bail!("invalid group_by"),
        };
        self.0.run(move |db| {
            let (filter, args) = query.filters();
            let sql = format!("SELECT {key} AS key, {SUMS} FROM usage_events WHERE {filter} GROUP BY key ORDER BY requests DESC, key");
            let rows = json_rows(db, &sql, &args)?;
            let totals = json_rows(db, &format!("SELECT {SUMS} FROM usage_events WHERE {filter}"), &args)?;
            Ok(serde_json::json!({"enabled":true,"rows":rows,"totals":totals.first(),"from":query.from,"to":query.to,"group_by":query.group_by.as_deref().unwrap_or("provider"),"cost_available":false}))
        }).await
    }

    pub async fn series(&self, query: UsageQuery) -> Result<Value> {
        let key = match query.group_by.as_deref().unwrap_or("provider") {
            "provider" => "provider",
            "model" => "model",
            "auth_file" => "auth_file",
            _ => anyhow::bail!("invalid series group_by"),
        };
        let pattern = match query.interval.as_deref().unwrap_or("day") {
            "day" => "%Y-%m-%d",
            "hour" => "%Y-%m-%dT%H:00",
            _ => anyhow::bail!("invalid interval"),
        };
        self.0.run(move |db| {
            let (filter, args) = query.filters();
            let sql = format!("SELECT strftime('{pattern}', ts_ms / 1000, 'unixepoch') AS bucket, {key} AS key, {SUMS} FROM usage_events WHERE {filter} GROUP BY bucket, key ORDER BY bucket, key");
            Ok(serde_json::json!({"enabled":true,"rows":json_rows(db, &sql, &args)?,"from":query.from,"to":query.to,"interval":query.interval.as_deref().unwrap_or("day"),"cost_available":false}))
        }).await
    }

    pub async fn events(&self, query: UsageQuery) -> Result<Value> {
        self.0.run(move |db| {
            let (filter, mut args) = query.filters();
            let total: i64 = db.query_row(&format!("SELECT COUNT(*) FROM usage_events WHERE {filter}"), params_from_iter(&args), |row| row.get(0))?;
            let page = query.page.unwrap_or(1);
            let page_size = query.page_size.unwrap_or(50);
            args.push(i64::from(page_size).into());
            args.push((i64::from(page - 1) * i64::from(page_size)).into());
            let sql = format!("SELECT id,ts_ms AS ts,provider,auth_file,api_key,endpoint,model,input_tokens,output_tokens,cached_tokens,total_tokens,status,latency_ms,error_kind AS error FROM usage_events WHERE {filter} ORDER BY ts_ms DESC,id DESC LIMIT ? OFFSET ?");
            Ok(serde_json::json!({"enabled":true,"rows":json_rows(db, &sql, &args)?,"total":total,"page":page,"page_size":page_size,"cost_available":false}))
        }).await
    }
}

fn json_rows(db: &rusqlite::Connection, sql: &str, args: &[SqlValue]) -> Result<Vec<Value>> {
    let mut statement = db.prepare(sql)?;
    let columns: Vec<String> = statement
        .column_names()
        .into_iter()
        .map(str::to_owned)
        .collect();
    let mut rows = statement.query(params_from_iter(args))?;
    let mut result = vec![];
    while let Some(row) = rows.next()? {
        let mut object = serde_json::Map::new();
        for (index, name) in columns.iter().enumerate() {
            let value: SqlValue = row.get(index)?;
            let json = match value {
                SqlValue::Null => Value::Null,
                SqlValue::Integer(n) => Value::from(n),
                SqlValue::Real(n) => Value::from(n),
                SqlValue::Text(s) => Value::from(s),
                SqlValue::Blob(_) => anyhow::bail!("unexpected binary column in usage query"),
            };
            object.insert(name.clone(), json);
        }
        result.push(Value::Object(object));
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn stats_preserve_unknown_usage_and_parameterize_filters() {
        let db = Database::open(":memory:").await.unwrap();
        let usage = Usage(db);
        usage
            .record(Event {
                ts: 1000,
                provider: "openai".into(),
                account: "account-a".into(),
                status: "ok".into(),
                tokens: Tokens {
                    input: Some(10),
                    output: Some(5),
                    total: Some(15),
                    ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();
        usage
            .record(Event {
                ts: 2000,
                provider: "openai".into(),
                account: "account-a".into(),
                status: "error".into(),
                ..Default::default()
            })
            .await
            .unwrap();
        let query = UsageQuery {
            from: Some(0),
            to: Some(3000),
            group_by: Some("auth_file".into()),
            ..Default::default()
        }
        .normalize(3000)
        .unwrap();
        let summary = usage.summary(query.clone()).await.unwrap();
        assert_eq!(summary["totals"]["requests"], 2);
        assert_eq!(summary["totals"]["total_tokens"], 15);
        assert_eq!(summary["totals"]["unmetered_requests"], 1);
        let injected = UsageQuery {
            provider: Some("' OR 1=1 --".into()),
            ..query
        };
        assert_eq!(usage.events(injected).await.unwrap()["total"], 0);
    }

    #[tokio::test]
    async fn daily_summary_keeps_utc_midnight_and_unknown_tokens_distinct() {
        let db = Database::open(":memory:").await.unwrap();
        let usage = Usage(db);
        let midnight = 86_400_000;
        for (ts, total) in [
            (midnight - 1, Some(17)),
            (midnight, Some(0)),
            (midnight + 1, None),
            (midnight * 2, None),
        ] {
            usage
                .record(Event {
                    ts,
                    provider: "openai".into(),
                    account: "account-a".into(),
                    status: "ok".into(),
                    tokens: Tokens {
                        total,
                        ..Default::default()
                    },
                    ..Default::default()
                })
                .await
                .unwrap();
        }
        let query = UsageQuery {
            from: Some(0),
            to: Some(midnight * 2),
            group_by: Some("day".into()),
            ..Default::default()
        };
        let summary = usage.summary(query).await.unwrap();
        let rows = summary["rows"].as_array().unwrap();
        let day = |key: &str| rows.iter().find(|row| row["key"] == key).unwrap();
        assert_eq!(day("1970-01-01")["total_tokens"], 17);
        assert_eq!(day("1970-01-02")["total_tokens"], 0);
        assert_eq!(day("1970-01-02")["unmetered_requests"], 1);
        assert!(day("1970-01-03")["total_tokens"].is_null());
    }

    #[test]
    fn anthropic_partial_usage_is_merged_without_summing_snapshots() {
        let mut tokens = Tokens::default();
        tokens.observe(&json!({"message":{"usage":{"input_tokens":8,"output_tokens":1}}}));
        tokens.observe(&json!({"usage":{"output_tokens":4}}));
        tokens.observe(&json!({"usage":{"output_tokens":4}}));
        assert_eq!(tokens.total, Some(12));
        assert_eq!(tokens.output, Some(4));
    }

    #[test]
    fn invalid_windows_and_pagination_are_deterministic() {
        assert!(UsageQuery {
            from: Some(2),
            to: Some(1),
            ..Default::default()
        }
        .normalize(10)
        .is_err());
        let query = UsageQuery {
            page: Some(0),
            page_size: Some(u32::MAX),
            ..Default::default()
        }
        .normalize(100_000_000)
        .unwrap();
        assert_eq!(query.page, Some(1));
        assert_eq!(query.page_size, Some(200));
    }
}
