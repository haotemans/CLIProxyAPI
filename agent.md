# Rust Migration Instructions

## Scope

- Migrate the entire backend from Go to Rust. The final application must not depend on a Go binary, sidecar, or toolchain.
- Support both Web and desktop applications with a shared Rust domain layer and NativeShell management UI.
- The product centers on account management, credential lifecycle, provider quotas, and persistent request/token/cost statistics. CC Switch and Cockpit Tools are behavioral references, not source-code dependencies.
- Preserve proxy functionality, including OAuth, provider execution, cross-protocol translation, streaming, WebSocket, routing, payload configuration, and usage accounting.
- Keep working Go code as a compatibility reference until Rust replacements have regression tests. A runnable Rust foundation is not full migration.

## Architecture

- `crates/core/`: configuration, accounts, encrypted credentials, SQLite accounting, payload rules, and shared domain logic; no UI host dependencies.
- `crates/server/`: Axum APIs, authentication, native protocol transports, and standalone server; never launches Go.
- `crates/desktop/`: NativeShell Rust module linked into the shared TSX app. On desktop it starts the same Axum service in-process and returns its loopback origin; the Web build has a harmless native-service stub.
- `rust/ui/`: shared NativeShell TSX app for Web and native desktop. Use NSH signals and native elements, not React or DOM APIs. Build its ignored `dist/` with the pinned `nsh` CLI in CI before compiling Rust binaries; Axum embeds the complete static package for browser use, while NativeShell packages the desktop UI and Rust service together.
- `rust/README.md`: honest compatibility matrix, configuration, and operational instructions.
- Provider adapters must declare supported credential kinds and protocols. Imported OAuth tokens are not generic API keys.
- Preserve the canonical reasoning representation followed by per-provider translation.
- Apply user payload rules exactly once as the final semantic barrier. Only serialization, transport framing, signing, and read-only validation may follow.

## GitHub Actions build policy

- Compilation, tests, lint checks, and packaging run through `.github/workflows/rust-ci.yml`. Do not install local compiler toolchains or run local compilation as a substitute for CI.
- Keep Rust jobs independent from the legacy Go workflows.
- Check formatting, Clippy with warnings denied, unit/integration tests, and release builds on Linux, Windows, and macOS. Install NativeShell desktop prerequisites on CI runners.
- Use a committed Cargo.lock when available; use `--locked` after dependency resolution. Upload binaries and lockfiles as workflow artifacts.
- Never claim successful compilation or tests without a successful GitHub Actions run for the corresponding revision. Clearly distinguish configured CI from executed CI.
- Do not publish releases, replace production services, or remove the Go implementation merely because a foundation build passed.

## Security and data

- Separate public account metadata from encrypted secrets. Never return or log tokens, authorization headers, vault keys, or secret-bearing upstream error text.
- Bind to loopback by default. Require separate management and proxy keys. Do not enable wildcard CORS for credential APIs.
- Preserve stable account IDs and historical statistics when credentials are disabled/deleted.
- Distinguish upstream quota from locally observed usage. Missing tokens, prices, and quotas remain unknown.
- Do not perform paid probes or wake-up requests during import or page load.
- Do not replay requests after output begins or when upstream execution is uncertain.
- Do not set network timeouts after upstream connection establishment, except the liveness exceptions documented in the legacy AGENTS.md.
- Do not commit secrets, local config, auth files, SQLite files, toolchains, or build output.

## Verification and progress

- Use deterministic mock-provider tests for authentication, credential encryption/redaction, payload ordering, usage aggregation, routing, and stream framing. Do not use live credentials, paid requests, or wall-clock sleeps.
- Unsupported operations must return explicit errors; never return placeholder success or invent provider quota/cost data.
- New comments and repository documentation are in English; preserve the language of user-visible strings in each area.
- Read root AGENTS.md for existing conventions. For Rust-only work, this migration's Rust architecture and GitHub Actions build policy supersede legacy Go build commands.
