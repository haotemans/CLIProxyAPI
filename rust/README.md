# Rust Account Center migration

The target is a fully Rust backend, a browser UI, and a Tauri desktop application,
with no Go runtime or sidecar dependency. The Rust service now includes API-key
management and Codex subscription-account import/refresh/quota. **It is not yet a replacement for all legacy
CLIProxyAPI features.** Legacy Go files remain available as a behavioral reference.

Read [agent.md](../agent.md) before implementation. Compile and test using
[Rust Web and Desktop](../.github/workflows/rust-ci.yml) in GitHub Actions.
No local Rust compiler installation is required for this workflow.

## Current compatibility

| Feature | Status |
| --- | --- |
| Standalone Axum backend without Go | Implemented; CI verification required |
| Shared browser/desktop management UI | Implemented; native runtime verification required |
| Tauri desktop host with in-process Rust service | Implemented; native CI build required |
| API-key accounts, enable/disable, deletion, search | Implemented |
| Encrypted credentials; secret-free account responses | Implemented (AES-256-GCM with account-bound associated data) |
| SQLite usage events, account/model/provider/day summaries and series | Implemented |
| OpenAI chat/completions and Responses native API-key forwarding | Implemented |
| Anthropic messages/count_tokens native API-key forwarding | Implemented |
| Gemini generateContent/streamGenerateContent/countTokens native forwarding | Implemented |
| Transparent response streaming and bounded usage observation | Implemented |
| Round-robin selection among matching accounts | Implemented; weighted scheduling/cooldowns pending |
| Final payload set/remove rules | Implemented; legacy rule syntax import pending |
| Codex official auth.json / legacy Codex credential import | Implemented; encrypted, explicit, deduplicated by account ID |
| Codex token refresh and subscription quota | Implemented; rotation-safe, per-process single flight and cross-process SQLite lease |
| Codex browser OAuth login and reauthorization | Implemented; S256 PKCE, pinned redirect, loopback/manual callback, cancellation |
| SIWC, other providers' OAuth, native OAuth proxy executors | Pending; Codex OAuth accounts are management-only |
| Cross-protocol translation and canonical thinking conversion | Pending |
| Responses WebSocket, realtime, images/audio/video routes | Pending |
| Pricing/cost calculation and LiteLLM catalog sync | Pending; UI reports unavailable |
| Legacy YAML and historical database import | Pending; no automatic writes to legacy data |
| Local CLI account switching, tray, instance management | Pending |
| Home control plane, optional stores, plugins, hot reload, SDK parity | Pending |
| Installers, signing, updater, release publication | Pending; CI currently uploads executable artifacts |

`GET /api/v1/capabilities` exposes the implemented subset. OAuth credentials cannot
be imported as API keys. Unsupported legacy routes return 404; no success-shaped
placeholders are provided.

## Channel account inventory

The account page groups entries by display channel, then separates OAuth
accounts, API keys, and unclassified legacy entries. In the API Key dialog,
choose a display channel independently of the wire protocol, or choose Automatic
to keep grouping by protocol. A managed API key can be moved between display
channels without touching its key, upstream URL, protocol, or routing rules. To include existing
Antigravity, Claude, or Gemini credentials from a CLIProxyAPI Go installation,
set `legacy_auth_dir` to its existing local `auth-dir` in RouteDeck's TOML and
restart RouteDeck. If they run on different machines, use a trusted read-only
mount on the RouteDeck host. This is a metadata-only view of top-level JSON
credential files: it does not import tokens, change those files, enable a
provider's OAuth support, or add them to the Rust routing pool. Counts include
enabled and disabled rows. Codex legacy files are excluded from this view;
use the existing Codex import to manage those accounts in RouteDeck.

For priority setup, use the **Codex** channel's direct sign-in and import actions.
They support account and quota management, not subscription traffic forwarding
or writing the Codex CLI's local credentials. The **Antigravity** channel labels
legacy entries read-only, links to Google's official login documentation, and
offers a separate **Gemini API** setup prefilled with the Gemini protocol,
channel and endpoint. A Gemini API key does not use Antigravity subscription
quota. RouteDeck does not sign in to Antigravity, read its official client's
credential store, or refresh or proxy its OAuth tokens.

The **Grok Build** channel links to the [official client](https://x.ai/build)
and provides separate xAI API-key setup using the documented OpenAI-compatible
base URL `https://api.x.ai/v1`. Choose model IDs available to the API key's
team. RouteDeck can group multiple API keys, enable or disable them, and track
locally observed token use; it does not sign in to the Grok Build subscription,
switch the CLI session, or infer an xAI quota from local usage.

## Windows client launchers

The Codex channel offers a PowerShell launcher with separate **ChatGPT
account** and **OpenAI API key** modes. Set a short profile name to launch
another independent Codex CLI configuration. Its `CODEX_HOME` is under
`%LOCALAPPDATA%/RouteDeck/Codex/<mode>/<profile>`; the launcher forces the
official file credential backend for that process and does not read or write
the normal Codex profile. Sign in through the official CLI. The launcher's
API key prompt is hidden, and the key is sent directly to the official
`codex login --with-api-key` stdin. The CLI itself stores authentication in
that profile's local `auth.json`; treat it like a password.

The Antigravity channel offers an official CLI launcher for **Google account**
and **Gemini API key** modes. Google account mode uses the official client's
shared sign-in, not an isolated or per-account session. API key mode checks
that the official CLI has `modelProvider` set to `gemini`, then prompts for
the key and passes it to the child process for that run only. The launcher
does not alter Antigravity settings, read OAuth tokens, or reuse its
subscription credentials for API routing.

A browser or desktop click downloads a script; it does not execute programs
on the machine. In PowerShell, run the displayed command from the trusted
download folder with the official `codex` or `agy` installed on PATH. Respect
local script execution policy; do not disable it for RouteDeck.

## Pool and single-account API outputs

The pool endpoints select an enabled, opted-in API-key account by protocol and
model. The pool model catalog includes only enabled members. New API-key
accounts start outside the pool. Existing saved accounts without a membership
setting retain their previous behavior. Set membership with **加入中转合集** in
account management or PATCH `/api/v1/accounts/{id}/pool` with
`{"in_pool":true}` and the management token. Removing an account from the pool
does not disable its dedicated API address.
The **API 中转** page can copy this pool address or a single account's address.
Examples on the same listener:

- OpenAI-compatible pool: `/v1/chat/completions`; single account:
  `/by-account/<id>/v1/chat/completions`.
- Anthropic single account: `/by-account/<id>/v1/messages`.
- Gemini single account: `/by-account/<id>/v1beta/models/<model>:generateContent`.
- Single-account model catalog: `/by-account/<id>/v1/models`.

Both outputs use the existing proxy Bearer token, not the management key or an
upstream key. The single-account path selects a credential; it is not a distinct
authorization scope or separate process. It never goes to another account if
the account is disabled, deleted, or does not offer the requested model and
protocol. All supported endpoint pairs reuse the existing forwarding and usage
accounting. Subscription OAuth and read-only accounts have no single-account API
output. No requests are sent by changing the selector or copying an address.

### Client workflow and session routing

RouteDeck distinguishes independent launch, client configuration switching, and
API routing. An independent Codex CLI launch uses its own configuration; it
does not replace the default account. Native, reversible switching of an
existing client's configuration is not implemented. The personal API router
does not read or write client configuration files.

In pooled routing, clients can send `x-session-affinity` (one nonempty visible
ASCII value, up to 128 bytes), as supported by
[MiniMax Code](https://github.com/MiniMax-AI/minimax-code/blob/main/docs/examples.md)
when configured to send an affinity header. With the same eligible set and
server process, a session uses the same account. Without a valid header it
round-robins as before. The header is not persisted, logged, or sent upstream.
Eligibility changes or a server restart may select another account. Dedicated
URLs always use their selected account, and upstream failures are not retried
on other accounts. This routing choice does not add cross-protocol translation,
subscription OAuth proxying, or automatic provider failover.

## Build in GitHub Actions

The shared frontend uses React 19, TypeScript, and Vite with Lucide icons. React
owns the account cards, API-key/import forms, native OAuth dialogs, usage tables,
and API proxy connection page. No legacy DOM script is loaded. The proxy page
reports actual backend capabilities; it never executes sample requests.

CI first runs `npm ci` and `npm run build` in `rust/ui`, including strict
TypeScript checking. Browser regression tests serve the production `dist/`
bundle. The `account-center-web` artifact is then downloaded by every backend
and desktop build: Axum embeds `dist/index.html`, `app.js`, and `app.css`, while
Tauri uses the same in-process server. These binaries need no Node.js at runtime.
Generated files and `node_modules` are ignored. Download the build artifact for
a standalone Web preview; do not compile Rust against the unbuilt source tree.

For optional frontend development, `npm run dev` in `rust/ui` starts Vite on
loopback and forwards management and proxy routes to the Rust service at
`127.0.0.1:8318`. Compilation and regression verification remain in GitHub Actions.

Push a Rust change or manually run `Rust Web and Desktop`. It resolves a single
dependency lockfile and shares it across Linux, Windows, and macOS build jobs.
Formatting, Clippy, backend tests, release backend builds, Tauri builds, and shared
UI syntax checks are separate jobs. An initial missing Cargo.lock is generated
by the resolve job; download `rust-dependency-lock` and commit it before release.
Subsequent commands use `--locked`.

If formatting fails, download `rust-format-patch`, apply the patch, and rerun CI.
Artifacts are build outputs, not signed installers. Do not treat a workflow file
as evidence that a build has actually passed.

## Usage heatmap

The contribution-calendar-style heatmap covers 365 or 90 UTC days and colors cells using the existing daily summary's
`total_tokens` field, never the request count. It uses fixed Token intervals.
Days with no requests show zero; days with no recorded Token counts are
unknown. On partially metered days it shows the known subtotal and marks it
as incomplete. No billing estimate or provider quota is inferred.

## Local two-step verification vault

Open **两步验证** in the RouteDeck desktop app or in a browser pointing to the
local RouteDeck instance. The vault is disabled on non-loopback hosts and
in frames. It is independent of API routing and uses a separate passphrase.
Only enter your own verification material in a trusted local RouteDeck build.

The account list groups entries by service. Select a specific account before
adding or showing a verification method, or choose **添加账号** to add another
account and its first method. A labeled authenticator link must match the
selected account; this prevents attaching another account's code by mistake.
Existing vault files open without conversion.

In **账户管理**, choose a channel in the horizontal strip. Accounts appear
as square tiles with channel-colored surfaces, separate quota rings and
metered token totals.
The board also shows a compact global Token calendar and today’s UTC totals.
Choose **大卡** to show email (if available), request counts and quota windows
on the board, or **小卡** for the compact grid. Neither mode reveals secrets
or codes automatically. Open a tile for its detail dialog:
a masked local secret, an on-demand authenticator code, remaining quota
windows, and today's metered tokens (UTC). Open or unlock the local vault
there to attach an existing vault account or add a new secret or factor.
Existing encrypted bindings are preserved. The standalone **两步验证** page
is for organizing vault records, not for routing metrics.

A manually entered **本机密钥 / 密码** is saved only to the encrypted vault;
the proxy API key is never fetched or displayed. Closing the account dialog or switching accounts
locks the view, and a revealed local password is masked after 20 seconds.
The quota and usage belong to the expanded routing account, not to its
linked vault identity. Inventory-only rows from the old CLIProxyAPI folder
can retain a local vault association, but do not report quota or proxy usage.

- Add an authenticator setup key (Base32) or a standard `otpauth://totp` URI.
  Google Authenticator-style time-based codes are generated locally; HOTP,
  QR image scanning, and Authenticator migration bundles are not supported.
- Store previously issued backup codes and mark them as used after using them
  on the service. This flag only updates the local vault.
- Record passkeys, hardware security keys, Google prompts, and SMS/phone
  methods as notes. RouteDeck does not enroll, copy, approve, or receive
  these methods. Manage Google enrollment at
  [Google Account Security](https://myaccount.google.com/security).
- After changes, choose **保存加密文件** and verify the download. Reopen that
  `.rdvault` file and unlock it next time. RouteDeck Desktop uses a new
  loopback port on each run, so neither browser storage nor server storage
  is used for this vault. Keep an independent recovery method and a safe
  backup of the file. RouteDeck cannot reset a forgotten vault passphrase.

The vault file uses AES-256-GCM with a fresh nonce for each save. PBKDF2-SHA-256
derives the key from the passphrase and a random salt. Unlocked data is kept in
the view's memory and is cleared from the UI when locked, when leaving the
view, when the page is hidden, or after five minutes of inactivity. This does
not protect an unlocked vault on a compromised computer; manually copying a
code puts it on your system clipboard.

## Configuration and startup

1. Download the executable matching your OS from a successful workflow run.
2. Copy `rust/config.example.toml` to `rust/config.toml`, preserving that relative
   path below the working directory, or pass an absolute path to the server.
3. Set `CPA_MANAGEMENT_KEY` and `CPA_PROXY_KEY` to different secrets of at least
   16 bytes, and `CPA_VAULT_KEY` to 32 cryptographically random bytes in base64.
   Keep this vault key stable and back it up separately: replacing it makes saved
   credentials unreadable. CI builds need no runtime secrets.
4. Run `cpa-server --config /path/to/config.toml`, then visit
   `http://127.0.0.1:8318/`. The desktop executable uses `CPA_CONFIG` for the config
   path (default `rust/config.toml`), embeds the same Rust service, and chooses an
   available loopback port. Both applications currently require environment setup.
5. Sign in with the management key and add native API-key accounts. Use the proxy
   key, not the management key, in client requests.

On PowerShell, a random vault key can be generated without a Rust toolchain:

```powershell
$vaultBytes = New-Object byte[] 32
$generator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$generator.GetBytes($vaultBytes)
$generator.Dispose()
$env:CPA_VAULT_KEY = [Convert]::ToBase64String($vaultBytes)
```

Persist the generated key in your secret manager before restarting. Do not print
or commit it. The server binds to loopback by default and uses a separate port and
database from the legacy Go server. Remote deployments need an HTTPS reverse
proxy and an explicit listen address; no wildcard CORS is enabled.

The account base URL must include the upstream API version prefix, for example
`https://api.openai.com/v1`, `https://api.anthropic.com/v1`, or
`https://generativelanguage.googleapis.com/v1beta`. HTTP upstreams are limited to
loopback addresses for local gateways and mock tests. Redirects are disabled to
avoid forwarding credentials to another origin. The service forwards only native
protocols; choosing an OpenAI model does not automatically translate to Claude.

## API contract

Management routes require `Authorization: Bearer <management-key>`:

- `GET/POST /api/v1/accounts`
- `POST /api/v1/accounts/import/codex` with `{ "name": "Subscription", "credentials": { ... } }`
- `POST /api/v1/accounts/{id}/refresh` (Codex OAuth accounts only)
- `POST /api/v1/accounts/{id}/quota` (explicit Codex upstream quota query)
- `POST /api/v1/oauth/codex` (start Codex browser login)
- `GET/DELETE /api/v1/oauth/codex/{session_id}` (inspect/cancel login)
- `POST /api/v1/oauth/codex/{session_id}/callback` (submit a complete callback URL)
- `PATCH /api/v1/accounts/{id}` with `{ "enabled": false }`
- `DELETE /api/v1/accounts/{id}` (keeps historical request statistics)
- `GET /api/v1/usage/summary?group_by=auth_file`
- `GET /api/v1/usage/series?group_by=model&interval=day`
- `GET /api/v1/usage/events?page=1&page_size=50`
- `GET /api/v1/capabilities`

Account creation accepts `name`, `protocol` (`openai`, `anthropic`, `gemini`),
`base_url`, `models` (explicit model ID array), `api_key`, optional `note`, and
optional `payload` (`set` maps JSON pointers to values, `remove` lists pointers).
The account ID is stable and the API key is never returned. Payload pointers can
modify an existing value or add an object property under an existing parent.

Usage timestamps are Unix milliseconds. A missing window defaults to the last
24 hours; bounded windows may span at most 366 days. Series buckets use UTC.
Event pagination is stable by timestamp and row ID, with at most 200 rows per page.
Missing usage remains null and `unmetered_requests` counts requests with unknown
total tokens. Cost calculation is unavailable, not zero. Subscription quotas are
queried separately on supported OAuth accounts and never inferred from these totals.
This service records only requests passing through itself, not direct CLI traffic.
The current synchronous persistence at stream completion may add SQLite commit
latency; cancellation accounting is best effort during process shutdown.

Proxy routes require `Authorization: Bearer <proxy-key>`:

- `GET /v1/models`
- `POST /v1/chat/completions`
- `POST /v1/responses`
- `POST /v1/messages`
- `POST /v1/messages/count_tokens`
- `POST /v1beta/models/{model}:generateContent`
- `POST /v1beta/models/{model}:streamGenerateContent`
- `POST /v1beta/models/{model}:countTokens`

The final business payload is constructed before the payload rules run exactly
once. No payload mutation follows. Streaming bytes are forwarded unchanged;
usage observation is bounded to 1 MiB per event/document and becomes unknown for
oversized usage documents. Requests are never automatically replayed. Client
disconnects cancel the upstream stream and produce best-effort cancellation
accounting. `/healthz` is public and does not reveal account data.

## Codex subscription accounts

Use **Import Codex account** in the shared UI to select either an official Codex
`auth.json` (`auth_mode: chatgpt`, nested `tokens`) or a legacy CLIProxyAPI
credential (`type: codex`, top-level tokens). The management endpoint also accepts
the parsed JSON inside `credentials`, with required `name` and optional `note`.
An account ID and access token are required. A missing refresh token is allowed
for quota-only access until the access token expires. API-key mode, other provider
types, and active SIWC credentials are rejected. Duplicate Codex account IDs
return 409; import never overwrites existing credentials.

Tokens are encrypted together and cannot be read through the API-key accessor.
Import strips unknown fields and never returns raw tokens. JWT claims are decoded
only as unverified profile hints and are never used for management authorization;
account IDs must agree when present in both explicit metadata and token claims.
Unknown plans remain unknown instead of defaulting to Free. An upstream quota
response updates the displayed plan when available.

Opening the page, importing, and refreshing the local account list perform no
provider requests. **Query quota** explicitly sends a read-only authenticated GET
to `https://chatgpt.com/backend-api/wham/usage`; it does not submit inference or
wake-up calls. Expired/nearly expired credentials are refreshed before this query.
A quota GET rejected with 401 may refresh and retry once; there is no automatic
inference replay. **Refresh credentials** explicitly acquires tokens from the
pinned OpenAI OAuth endpoint. Only credential acquisition has a 30-second timeout.
Provider response bodies are bounded and error text is never reflected to clients.

Successful quota snapshots are persisted with their observation time. Unknown
percentage/reset fields stay null; primary and secondary windows keep upstream
durations instead of being hardcoded to 5 hours and 1 week. Values from malformed
percentage fields are discarded. Reset timestamps and observation times in the
Rust API are Unix milliseconds. Failed queries preserve the last snapshot, whose
timestamp remains visible so it is not mistaken for a fresh result.

Refresh requests share a per-account lock within a process. A 60-second SQLite
lease also prevents concurrent Web and desktop processes from spending the same
refresh token; another process receives 409 while the lease is active. Leases can
be reclaimed after expiry without wall-clock sleeps in tests. Lease ownership and
the credential revision are checked when committing rotated tokens. Public
metadata changes survive refresh, and deleting an account prevents its refresh
worker from recreating it. A refresh worker continues if its HTTP caller disconnects
so a successfully rotated token can still be saved. Process crashes during the
upstream rotation/persistence boundary cannot be made atomic with the provider;
re-import may be necessary in that case.

Codex OAuth accounts are excluded from `/v1/models` and proxy selection until the
native OAuth executor is migrated. API-key accounts keep their existing behavior.
Local CLI switching, other providers' browser login/quota, and pricing remain
pending; `/api/v1/capabilities` reports these limits explicitly.

## Browser login and reauthorization

Choose **Log in to Codex** in the shared UI, enter an account label, and generate
an authorization link. Open it in your browser, or copy it to the system browser
from the desktop application. The authorization endpoint, client ID, and redirect
URI are pinned to the existing Codex OAuth contract. The redirect remains
`http://localhost:1455/auth/callback` regardless of the management service port.
Generating a link does not send a provider request or inference probe.

- With **local automatic callback**, a session-specific listener binds only to
  `127.0.0.1:1455`. Use this when the service and browser are on the same computer.
  An occupied port returns an explicit error; it never replaces an existing
  listener or changes the registered redirect URI.
- For a remote Web service, leave automatic callback unchecked. After completing
  authorization, the browser may report localhost is unavailable. Copy the full
  URL from its address bar into **Submit callback** in the management dialog.
- A desktop webview may not open external windows. The copy-link path supports
  that case without granting native IPC privileges to the management page.
- Choose **Reauthorize** on an existing Codex account to replace its credentials
  while preserving its stable ID, name, note, enabled state, and historical usage.
  The authorized upstream account identity must match. Changes to credentials
  during login cause a conflict instead of overwriting newer tokens.

`POST /api/v1/oauth/codex` accepts required `name`, optional `note`, boolean
`loopback` (default false), and optional `account_id` targeting reauthorization.
It returns a random session ID, `authorization_url`, `redirect_uri`, and a Unix
millisecond `expires_at`. All management OAuth routes require the management
Bearer key. POST callback accepts `{ "callback_url": "http://localhost:1455/auth/callback?..." }`.
Session status is `pending`, `exchanging`, `succeeded`, `failed`, `cancelled`, or
`expired`; a successful result includes the local account ID, never tokens or the
PKCE verifier. `oauth_browser_login` in capabilities now reports true for Codex;
`oauth_proxy` stays false.

Sessions live only in process memory, expire after ten minutes, and are capped at
64 retained sessions per service. Terminal status is retained for five minutes
after the authorization deadline. Restarting the service discards pending login
sessions. State and PKCE verifiers are independent cryptographic random values;
only the S256 challenge appears in the authorization URL. Redirect identity,
duplicate parameters, state, expiration, and one-time consumption are checked
before token exchange. Callback pages contain no authorization code or token and
use no-store/referrer restrictions.

Cancel and expiry stop the callback listener and prevent later account creation.
An exchange already in progress is bounded by the credential acquisition timeout;
its result is discarded if the user cancelled before persistence. A disconnected
callback HTTP client does not by itself cancel the save. There are no automatic
retries of an authorization-code exchange. Provider error bodies are never shown
in session responses. UI polling failures are visible and can be retried; closing
after an unconfirmed cancellation does not falsely claim the session was cancelled.

The shared UI has a headless Chromium flow check in GitHub Actions, in addition to
Rust mock-provider tests. These tests never sign in to a real provider or submit
paid inference requests. Live provider acceptance still requires user authorization
and is not implied by passing mock tests.
