import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { Copy, ExternalLink } from "lucide-react";
import { Modal } from "./Dialogs";
import type { Account, Api, LoginSession, StartedLogin } from "./types";
import { message } from "./types";

const active = (session?: LoginSession) =>
  session?.status === "pending" || session?.status === "exchanging";
const statuses: Record<LoginSession["status"], string> = {
  pending: "等待浏览器授权…",
  exchanging: "正在校验授权并保存账户…",
  succeeded: "授权成功，账户已保存。",
  failed: "授权未完成。",
  cancelled: "授权已取消。",
  expired: "授权已过期，请关闭后重新发起。",
};

export function OAuthDialog({
  api,
  account,
  close,
  saved,
}: {
  api: Api;
  account?: Account;
  close: () => void;
  saved: () => Promise<void>;
}) {
  const [name, setName] = useState(account?.name ?? "");
  const [loopback, setLoopback] = useState(
    ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname),
  );
  const [session, setSession] = useState<LoginSession>();
  const sessionRef = useRef<LoginSession | undefined>(undefined);
  const [url, setUrl] = useState("");
  const [callback, setCallback] = useState("");
  const [error, setError] = useState("");
  const [copyStatus, setCopyStatus] = useState("");
  const [starting, setStarting] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [closing, setClosing] = useState(false);
  const [retry, setRetry] = useState(false);
  const [forceClose, setForceClose] = useState(false);
  const [pollVersion, setPollVersion] = useState(0);
  const alive = useRef(true);
  const sequence = useRef(0);
  const urlInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      sequence.current++;
      const pending = sessionRef.current;
      if (pending && active(pending))
        void api(`/oauth/codex/${encodeURIComponent(pending.id)}`, {
          method: "DELETE",
          keepalive: true,
        }).catch(() => {});
    };
  }, [api]);
  async function apply(view: LoginSession) {
    if (!alive.current) return;
    sessionRef.current = view;
    setSession(view);
    setRetry(false);
    setError(view.error ?? "");
    if (!active(view)) {
      setUrl("");
      setCallback("");
      if (view.status === "succeeded") await saved();
    }
  }
  useEffect(() => {
    if (!session || !active(session) || submitting || closing) return;
    const controller = new AbortController();
    const current = ++sequence.current;
    const timer = setTimeout(() => {
      void api<LoginSession>(`/oauth/codex/${encodeURIComponent(session.id)}`, {
        signal: controller.signal,
      })
        .then(async (view) => {
          if (alive.current && sequence.current === current) await apply(view);
        })
        .catch((error: unknown) => {
          if (
            !controller.signal.aborted &&
            alive.current &&
            sequence.current === current
          ) {
            setError(`${message(error)}。可重新检查状态或取消授权。`);
            setRetry(true);
          }
        });
    }, 1500);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [api, session, submitting, closing, pollVersion]);

  async function start(event: FormEvent) {
    event.preventDefault();
    setStarting(true);
    setError("");
    try {
      const started = await api<StartedLogin>("/oauth/codex", {
        method: "POST",
        body: JSON.stringify({
          name,
          loopback,
          account_id: account?.id ?? null,
        }),
      });
      if (!alive.current) {
        void api(`/oauth/codex/${encodeURIComponent(started.id)}`, {
          method: "DELETE",
        }).catch(() => {});
        return;
      }
      sessionRef.current = started;
      setSession(started);
      const link = new URL(started.authorization_url);
      if (
        link.origin !== "https://auth.openai.com" ||
        link.pathname !== "/oauth/authorize"
      )
        throw new Error("授权链接来源不正确，请取消并检查服务。");
      setUrl(link.href);
    } catch (error) {
      if (alive.current) {
        setError(message(error));
        setStarting(false);
      }
    }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session || session.status !== "pending") return;
    sequence.current++;
    setSubmitting(true);
    setError("");
    try {
      const view = await api<LoginSession>(
        `/oauth/codex/${encodeURIComponent(session.id)}/callback`,
        { method: "POST", body: JSON.stringify({ callback_url: callback }) },
      );
      if (alive.current) {
        setCallback("");
        await apply(view);
      }
    } catch (error) {
      if (alive.current) setError(message(error));
    } finally {
      if (alive.current) setSubmitting(false);
    }
  }
  async function cancel() {
    if (closing) return;
    sequence.current++;
    setClosing(true);
    try {
      const current = sessionRef.current;
      if (current && active(current)) {
        const view = await api<LoginSession>(
          `/oauth/codex/${encodeURIComponent(current.id)}`,
          { method: "DELETE" },
        );
        await apply(view);
      }
      if (alive.current) close();
    } catch (error) {
      if (alive.current) {
        setError(
          `取消尚未确认：${message(error)}。请重试，或仅关闭窗口；会话到期后停止。`,
        );
        setForceClose(true);
      }
    } finally {
      if (alive.current) setClosing(false);
    }
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setCopyStatus("已复制授权链接。");
    } catch {
      urlInput.current?.focus();
      urlInput.current?.select();
      setCopyStatus("自动复制不可用，链接已选中，请手动复制。");
    }
  }
  return (
    <Modal
      id="oauth-dialog"
      titleId="oauth-title"
      title={account ? "重新授权 Codex 账户" : "登录 Codex"}
      close={() => void cancel()}
      canClose={!closing}
    >
      <p className="muted dialog-description">
        在浏览器完成官方授权。本机服务可自动接收回调；远程服务请粘贴完整回调地址。登录只保存账户，不发送推理请求。
      </p>
      <form
        id="oauth-start-form"
        method="post"
        action="/api/v1/oauth/codex"
        onSubmit={(event) => void start(event)}
      >
        <fieldset id="oauth-settings" disabled={starting || Boolean(session)}>
          <legend>登录设置</legend>
          <label htmlFor="oauth-name">账户名称（必填）</label>
          <input
            id="oauth-name"
            name="name"
            required
            maxLength={200}
            autoFocus
            readOnly={Boolean(account)}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          <div className="check-row">
            <input
              id="oauth-loopback"
              name="loopback"
              type="checkbox"
              checked={loopback}
              onChange={(event) => setLoopback(event.target.checked)}
              aria-describedby="oauth-loopback-help"
            />
            <label htmlFor="oauth-loopback">本机自动回调</label>
          </div>
          <p id="oauth-loopback-help" className="hint">
            使用
            localhost:1455。端口占用或服务不在本机时，请取消勾选并使用手动回调。
          </p>
          <button id="oauth-start" type="submit">
            {starting && !session ? "正在生成…" : "生成授权链接"}
          </button>
        </fieldset>
      </form>
      {url && (
        <section id="oauth-link-panel" className="oauth-link-panel">
          <h3>在浏览器中授权</h3>
          <a
            id="oauth-link"
            href={url}
            target="_blank"
            rel="noopener noreferrer"
          >
            打开官方授权页面
            <ExternalLink size={15} />
          </a>
          <p className="hint">桌面端也可复制链接到系统浏览器打开。</p>
          <label htmlFor="oauth-url">授权链接</label>
          <div className="copy-field">
            <input
              id="oauth-url"
              ref={urlInput}
              type="url"
              readOnly
              value={url}
              autoComplete="off"
              spellCheck={false}
            />
            <button
              id="oauth-copy"
              className="secondary"
              type="button"
              onClick={() => void copy()}
            >
              <Copy size={16} />
              复制
            </button>
          </div>
          <p id="oauth-copy-status" role="status" className="hint">
            {copyStatus}
          </p>
          {session?.status === "pending" && (
            <form
              id="oauth-callback-form"
              method="post"
              action="/api/v1/oauth/codex"
              onSubmit={(event) => void submit(event)}
            >
              <h3>手动提交回调</h3>
              <p id="callback-help" className="hint">
                若 localhost
                页面无法打开，复制浏览器地址栏中的完整回调地址并粘贴到这里。
              </p>
              <label htmlFor="oauth-callback-url">完整回调地址</label>
              <input
                id="oauth-callback-url"
                name="callback_url"
                type="url"
                required
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                aria-describedby="callback-help"
                value={callback}
                onChange={(event) => setCallback(event.target.value)}
              />
              <button
                id="oauth-submit"
                className="secondary"
                type="submit"
                disabled={submitting}
              >
                {submitting ? "正在校验…" : "提交回调"}
              </button>
            </form>
          )}
        </section>
      )}
      <p id="oauth-status" role="status" className="oauth-status">
        {session ? statuses[session.status] : ""}
      </p>
      <p id="oauth-error" role="alert" className="error">
        {error}
      </p>
      <div className="actions dialog-actions">
        {forceClose && (
          <button
            id="oauth-force-close"
            className="secondary"
            type="button"
            onClick={close}
          >
            仅关闭窗口
          </button>
        )}
        {retry && (
          <button
            id="oauth-poll-retry"
            className="secondary"
            type="button"
            onClick={() => setPollVersion((value) => value + 1)}
          >
            重新检查状态
          </button>
        )}
        <button
          id="oauth-close"
          className="secondary"
          type="button"
          disabled={closing}
          onClick={() => void cancel()}
        >
          {session && !active(session) ? "关闭" : "取消"}
        </button>
      </div>
    </Modal>
  );
}
