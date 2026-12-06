"""Run against real local binaries on temporary config, with no model requests."""
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, build_opener, ProxyHandler

GO, RUST = (Path(arg).resolve() for arg in sys.argv[1:])
ASSETS = Path(__file__).resolve().parents[1] / "dist"
MANAGEMENT = "fixture-management-do-not-use"
EXISTING = "fixture-existing-do-not-use"
NEW = "fixture-new-do-not-use"
OPENER = build_opener(ProxyHandler({}))


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def call(port, path, method="GET", data=None, **headers):
    if data is not None:
        headers["Content-Type"] = "application/json"
    request = Request(
        f"http://127.0.0.1:{port}{path}", method=method,
        headers=headers, data=None if data is None else json.dumps(data).encode(),
    )
    try:
        with OPENER.open(request, timeout=5) as res:
            raw, code = res.read(), res.status
    except HTTPError as err:
        raw, code = err.read(), err.status
    try:
        value = json.loads(raw)
    except ValueError:
        value = raw.decode()
    return code, value


def wait(port, path, **headers):
    for _ in range(100):
        try:
            code, value = call(port, path, **headers)
            if code == 200:
                return value
        except URLError:
            pass
        time.sleep(0.1)
    raise RuntimeError(f"Local fixture at port {port} never became ready")


with tempfile.TemporaryDirectory() as work:
    root = Path(work)
    (root / "auths").mkdir()
    (root / "auths" / "fixture.json").write_text(json.dumps({
        "type": "workbench-test", "access_token": "fixture-secret-do-not-use",
        "disabled": False,
    }), encoding="utf-8")
    core_port, web_port = free_port(), free_port()
    (root / "config.yaml").write_text(f"""config-version: 8
server:
  host: 127.0.0.1
  port: {core_port}
management:
  allow-remote: false
  secret-key: {MANAGEMENT}
  disable-control-panel: true
access:
  api-keys: [fixture-client-key]
oauth:
  auth-dir: {json.dumps(str(root / 'auths'))}
routing:
  strategy: round-robin
usage-stats:
  enabled: false
api-keys:
  openai-compatibility:
    - name: fixture-old
      base-url: https://example.invalid/v1
      keys:
        - api-key: {EXISTING}
      models:
        - name: original-model
          alias: original-alias
""", encoding="utf-8")
    core_headers = {"Authorization": "Bearer " + MANAGEMENT}
    env = {**os.environ, "HOME": work, "CLIPROXY_MANAGEMENT_KEY": MANAGEMENT,
           "CLIPROXY_CORE_PORT": str(core_port), "CLIPROXY_WORKBENCH_PORT": str(web_port),
           "CLIPROXY_WORKBENCH_ASSETS": str(ASSETS)}
    with (root / "core.log").open("w+") as corelog, (root / "rust.log").open("w+") as rustlog:
        core = subprocess.Popen([GO, "--config", root / "config.yaml", "--local-model", "--no-browser"],
                                cwd=work, env=env, stdout=corelog, stderr=corelog)
        rust = subprocess.Popen([RUST], cwd=work, env=env, stdout=rustlog, stderr=rustlog)
        try:
            wait(core_port, "/v8/management/config", **core_headers)
            marker = wait(web_port, "/api/session")["session"]
            headers = {"X-Router-Session": marker}
            html = call(web_port, "/")
            assert html[0] == 200 and "Router Workbench" in html[1]
            assert call(web_port, "/api/upstreams")[0] == 403
            assert call(web_port, "/api/session", Origin="https://example.invalid")[0] == 403
            status, start = call(web_port, "/api/strategy", **headers)
            assert status == 200 and start["value"] == "round-robin", (status, start)
            assert call(web_port, "/api/strategy", "PUT", {"value":"fill-first","etag":start["etag"]}, **headers)[0] == 204
            assert call(web_port, "/api/strategy", **headers)[1]["value"] == "fill-first"
            assert call(web_port, "/api/strategy", "PUT", {"value":"round-robin","etag":start["etag"]}, **headers)[0] == 409

            status, accounts = call(web_port, "/api/accounts", **headers)
            assert status == 200 and isinstance(accounts["files"], list), (status, accounts)
            assert EXISTING not in json.dumps(accounts) and "fixture-secret" not in json.dumps(accounts)
            fixture = next(row for row in accounts["files"] if row["name"] == "fixture.json")
            assert fixture["disabled"] is False
            identity = {"name": fixture["name"], "auth_index": fixture["auth_index"]}
            assert call(web_port, "/api/accounts/status", "PATCH", {
                **identity, "auth_index": "stale-selection", "disabled": True}, **headers)[0] == 409
            for disabled in (True, False):
                result = call(web_port, "/api/accounts/status", "PATCH", {
                    **identity, "disabled": disabled}, **headers)
                assert result[0] == 204, result
                _, latest = call(web_port, "/api/accounts", **headers)
                assert next(row for row in latest["files"] if row["name"] == "fixture.json")["disabled"] == disabled

            route = {"name":"fixture-new", "base_url":"https://new.example.invalid/v1",
                     "model":"new-model", "alias":"new-alias", "key":NEW}
            result = call(web_port, "/api/upstreams", "PUT", route, **headers)
            assert result[0] == 204, result
            assert call(web_port, "/api/upstreams", "PUT", route, **headers)[0] == 409
            code, rows = call(web_port, "/api/upstreams", **headers)
            assert code == 200 and {r["name"] for r in rows} == {"fixture-old", "fixture-new"}
            assert EXISTING not in json.dumps(rows) and NEW not in json.dumps(rows)
            _, stored = call(core_port, "/v8/management/config/api-keys/openai-compatibility", **core_headers)
            assert {r["name"]: r["keys"][0]["api-key"] for r in stored} == {
                "fixture-old": EXISTING, "fixture-new": NEW}
            print("PASS: Web, CSRF boundary, accounts, strategy and stale revision, provider add, existing keys retained")
        except BaseException:
            for log in [corelog, rustlog]:
                log.seek(0)
                print(log.read()[-5000:], file=sys.stderr)
            raise
        finally:
            for proc in [core, rust]:
                proc.terminate()
            for proc in [core, rust]:
                proc.wait(timeout=10)
