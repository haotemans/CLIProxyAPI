use std::{
    fs::{self, File},
    io::{self, Read},
    path::Path,
};

use serde::{de::IgnoredAny, Deserialize, Serialize};

const MAX_FILE_BYTES: u64 = 256 * 1024;

#[derive(Deserialize)]
struct CredentialMetadata {
    #[serde(rename = "type")]
    provider: String,
    email: Option<String>,
    #[serde(default)]
    disabled: bool,
    #[serde(default, alias = "api-key")]
    api_key: Option<IgnoredAny>,
    #[serde(default)]
    access_token: Option<IgnoredAny>,
    #[serde(default)]
    refresh_token: Option<IgnoredAny>,
}

#[derive(Debug, Serialize)]
pub(crate) struct LegacyAccount {
    provider: &'static str,
    name: String,
    email: Option<String>,
    enabled: bool,
    kind: &'static str,
}

fn provider(value: &str) -> Option<&'static str> {
    match value.trim().to_ascii_lowercase().as_str() {
        "antigravity" => Some("antigravity"),
        "claude" | "anthropic" => Some("anthropic"),
        "gemini" | "gemini-cli" => Some("gemini"),
        _ => None,
    }
}

// These rows are inventory only; they never enter the routing account store.
pub(crate) fn scan(dir: &Path) -> io::Result<(Vec<LegacyAccount>, usize)> {
    let mut accounts = Vec::new();
    let mut skipped = 0;
    for entry in fs::read_dir(dir)? {
        let Ok(entry) = entry else {
            skipped += 1;
            continue;
        };
        let path = entry.path();
        if !path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
        {
            continue;
        }
        // A trusted, operator-configured folder; do not traverse nested folders or links.
        if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
            continue;
        }
        let mut bytes = zeroize::Zeroizing::new(Vec::new());
        if File::open(&path)
            .and_then(|file| file.take(MAX_FILE_BYTES + 1).read_to_end(&mut bytes))
            .is_err()
            || bytes.len() as u64 > MAX_FILE_BYTES
        {
            skipped += 1;
            continue;
        }
        let Ok(metadata) = serde_json::from_slice::<CredentialMetadata>(&bytes) else {
            skipped += 1;
            continue;
        };
        let Some(provider) = provider(&metadata.provider) else {
            continue;
        };
        let email = metadata
            .email
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_owned);
        let name = path
            .file_stem()
            .and_then(|stem| stem.to_str())
            .unwrap_or(provider)
            .to_owned();
        let oauth_marker = metadata.access_token.is_some() || metadata.refresh_token.is_some();
        let kind = match (oauth_marker, metadata.api_key.is_some()) {
            (true, false) => "oauth",
            (false, true) => "api_key",
            _ => "unknown",
        };
        accounts.push(LegacyAccount {
            provider,
            name,
            email,
            enabled: !metadata.disabled,
            kind,
        });
    }
    accounts.sort_by(|a, b| (a.provider, &a.email, &a.name).cmp(&(b.provider, &b.email, &b.name)));
    Ok((accounts, skipped))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scans_only_supported_metadata_and_never_returns_credentials() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(
            directory.path().join("ag-1.json"),
            r#"{"type":"antigravity","email":"one@example.test","access_token":"not-public"}"#,
        )
        .unwrap();
        fs::write(
            directory.path().join("ag-2.json"),
            r#"{"type":"antigravity","disabled":true,"refresh_token":"also-private"}"#,
        )
        .unwrap();
        fs::write(
            directory.path().join("oauth.json"),
            r#"{"type":"codex","email":"not-duplicated@example.test"}"#,
        )
        .unwrap();
        fs::write(directory.path().join("broken.json"), "{").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(
            directory.path().join("ag-1.json"),
            directory.path().join("link.json"),
        )
        .unwrap();

        fs::write(
            directory.path().join("ag-api.json"),
            r#"{"type":"antigravity","api_key":"example-api-test"}"#,
        )
        .unwrap();
        fs::write(
            directory.path().join("ag-unknown.json"),
            r#"{"type":"antigravity"}"#,
        )
        .unwrap();
        let (rows, skipped) = scan(directory.path()).unwrap();
        assert_eq!(rows.len(), 4);
        assert_eq!(skipped, 1);
        assert_eq!(rows.iter().filter(|row| row.enabled).count(), 3);
        assert_eq!(rows.iter().filter(|row| row.kind == "oauth").count(), 2);
        assert_eq!(rows.iter().filter(|row| row.kind == "api_key").count(), 1);
        assert_eq!(rows.iter().filter(|row| row.kind == "unknown").count(), 1);
        let payload = serde_json::to_string(&rows).unwrap();
        for secret in [
            "not-public",
            "also-private",
            "example-api-test",
            "access_token",
            "refresh_token",
        ] {
            assert!(!payload.contains(secret));
        }
    }
}
