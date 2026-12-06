# CLIProxyAPI Router Workbench

A local control plane for this fork: Rust/Axum, React 19 with TypeScript 7.0.2, and a
Windows Tauri 2 shell. Both clients load the same built web app. The Go server and
the existing management center are unchanged. Existing API clients, streaming,
OAuth workflows, routing configuration, and new-api integration continue to use
the existing server.

## What this version handles

- Add or list named HTTPS OpenAI-compatible upstreams, one model/alias per new
  upstream. The workbench does not send a live request to test a new upstream.
- View the current account pool and individually enable or pause a credential.
  Runtime-only credentials are read-only here. This does not pin a client or
  force exclusive routing; provider eligibility, priority and session affinity
  still apply.
- Select round robin, weighted round robin, or fill-first. Config writes use
  V8 revision checks, so a concurrent edit fails instead of being overwritten.
- Use the original management center or CLI for provider login, credential
  import, account quotas, request logs, and advanced routing or upstream edits.

## Run the Web app

1. Start this fork's existing Go server with a management key and its V8
   management API. Set `management.allow-remote: false` in its config.
2. In this folder, run `npm ci` and `npm run build`.
3. Set `CLIPROXY_MANAGEMENT_KEY` in the workbench process environment to the
   Go server's actual management key (not its stored bcrypt hash). If the
   Go server does not use port 8317, set `CLIPROXY_CORE_PORT` too.
4. Run `cargo run --locked -p router-workbench` and open
   `http://127.0.0.1:8320/`. Set `CLIPROXY_WORKBENCH_PORT` to change that
   port, and `CLIPROXY_WORKBENCH_ASSETS` for a different asset directory.

## Build and run on Windows

Use Windows with the MSVC Rust toolchain, Visual Studio C++ Build Tools, WebView2,
and Node.js 24. From this folder, run:

```powershell
npm ci
npm run tauri -- build --bundles nsis
```

Launch the installed application from a process that has the same
`CLIPROXY_MANAGEMENT_KEY` and optional `CLIPROXY_CORE_PORT` settings as above.
The Windows app opens the same local control plane on a dynamically assigned port.
This version connects to an **already running** CLIProxyAPI server; it does not
bundle or start a second Go server.

## Security and verification

Do not expose this workbench through a public reverse proxy. It binds to
127.0.0.1, validates Host and browser Origin, and requires a random per-process
browser session marker on API requests. This protects against cross-origin web
requests, not untrusted processes running on the same machine. The original
server remains responsible for storing credentials. Management secrets are
not returned to the UI or stored in browser storage; an upstream key is held by
the form only while entering it and passed to the existing server over loopback.
There are no privileged desktop commands exposed to the webview.

```sh
npm ci
npm run build
cargo test --locked -p router-workbench
```
