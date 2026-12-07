import { useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { X } from "lucide-react";
import type { Account, Api } from "./types";
import { message } from "./types";

export function Modal({
  id,
  titleId,
  title,
  close,
  children,
  canClose = true,
}: {
  id: string;
  titleId: string;
  title: string;
  close: () => void;
  children: ReactNode;
  canClose?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => {
      dialog.close();
    };
  }, []);
  return (
    <dialog
      id={id}
      ref={ref}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        if (canClose) close();
      }}
    >
      <div className="dialog-heading">
        <h2 id={titleId}>{title}</h2>
        <button
          type="button"
          className="icon-button"
          disabled={!canClose}
          aria-label="关闭窗口"
          onClick={close}
        >
          <X size={20} />
        </button>
      </div>
      {children}
    </dialog>
  );
}
interface Props {
  api: Api;
  close: () => void;
  saved: () => Promise<void>;
}

export function AccountDialog({ api, close, saved }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = Object.fromEntries(new FormData(form));
    setBusy(true);
    setError("");
    try {
      await api("/accounts", {
        method: "POST",
        body: JSON.stringify({
          ...values,
          models: [
            ...new Set(
              String(values.models)
                .split(",")
                .map((value) => value.trim())
                .filter(Boolean),
            ),
          ],
        }),
      });
      form.reset();
      close();
      await saved();
    } catch (error) {
      setError(message(error));
    } finally {
      values.api_key = "";
      setBusy(false);
    }
  }
  return (
    <Modal
      id="account-dialog"
      titleId="dialog-title"
      title="添加 API Key 账户"
      close={close}
      canClose={!busy}
    >
      <p className="muted dialog-description">
        连接原生 API，供中转服务轮询使用。
      </p>
      <form
        id="account-form"
        method="post"
        action="/api/v1/accounts"
        onSubmit={(event) => void submit(event)}
      >
        <label htmlFor="account-name">账户名称（必填）</label>
        <input
          id="account-name"
          name="name"
          maxLength={200}
          required
          autoFocus
        />
        <label htmlFor="account-protocol">协议</label>
        <select id="account-protocol" name="protocol">
          <option value="openai">OpenAI</option>
          <option value="anthropic">Anthropic</option>
          <option value="gemini">Gemini</option>
        </select>
        <label htmlFor="account-base">上游基础地址（包含版本路径）</label>
        <input
          id="account-base"
          name="base_url"
          type="url"
          placeholder="https://api.openai.com/v1"
          required
          spellCheck={false}
        />
        <label htmlFor="account-key">API Key（必填）</label>
        <input
          id="account-key"
          name="api_key"
          type="password"
          autoComplete="new-password"
          required
        />
        <label htmlFor="account-models">模型 ID（必填，逗号分隔）</label>
        <input
          id="account-models"
          name="models"
          required
          placeholder="model-a, model-b"
          spellCheck={false}
        />
        <label htmlFor="account-note">备注</label>
        <input id="account-note" name="note" maxLength={1000} />
        <p id="form-error" role="alert" className="error">
          {error}
        </p>
        <div className="actions dialog-actions">
          <button
            id="cancel-account"
            type="button"
            className="secondary"
            disabled={busy}
            onClick={close}
          >
            取消
          </button>
          <button type="submit" disabled={busy}>
            {busy ? "正在保存…" : "保存账户"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function ImportDialog({ api, close, saved }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const file = data.get("credentials");
    if (!(file instanceof File)) return;
    if (file.size > 128 * 1024) {
      setError("凭据文件不能超过 128 KiB。");
      form.querySelector<HTMLInputElement>("input[type=file]")?.focus();
      return;
    }
    setBusy(true);
    setError("");
    try {
      let credentials: unknown;
      try {
        credentials = JSON.parse(await file.text());
      } catch {
        throw new Error("无法读取凭据 JSON，请检查文件格式。");
      }
      if (!alive.current) return;
      await api("/accounts/import/codex", {
        method: "POST",
        body: JSON.stringify({
          name: data.get("name"),
          note: data.get("note"),
          credentials,
        }),
      });
      if (!alive.current) return;
      form.reset();
      close();
      await saved();
    } catch (error) {
      if (alive.current) setError(message(error));
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  return (
    <Modal
      id="import-dialog"
      titleId="import-title"
      title="导入 Codex 订阅账户"
      close={close}
      canClose={!busy}
    >
      <p id="import-hint" className="muted dialog-description">
        选择官方 auth.json 或旧版 type=codex JSON，最大 128
        KiB。导入会加密保存，不会发送推理请求；暂不支持 SIWC 和 OAuth 代理。
      </p>
      <form
        id="import-form"
        method="post"
        action="/api/v1/accounts/import/codex"
        onSubmit={(event) => void submit(event)}
      >
        <label htmlFor="import-name">账户名称（必填）</label>
        <input
          id="import-name"
          name="name"
          maxLength={200}
          required
          autoFocus
        />
        <label htmlFor="import-file">凭据 JSON 文件（必填）</label>
        <input
          id="import-file"
          name="credentials"
          type="file"
          accept=".json,application/json"
          required
          aria-describedby="import-hint import-error"
          onChange={() => setError("")}
        />
        <label htmlFor="import-note">备注</label>
        <input id="import-note" name="note" maxLength={1000} />
        <p id="import-error" role="alert" className="error">
          {error}
        </p>
        <div className="actions dialog-actions">
          <button
            id="cancel-import"
            type="button"
            className="secondary"
            disabled={busy}
            onClick={close}
          >
            取消
          </button>
          <button type="submit" disabled={busy}>
            {busy ? "正在导入…" : "加密导入账户"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function DeleteDialog({
  api,
  account,
  close,
  saved,
}: Props & { account: Account }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function remove() {
    setBusy(true);
    try {
      await api(`/accounts/${encodeURIComponent(account.id)}`, {
        method: "DELETE",
      });
      close();
      await saved();
    } catch (error) {
      setError(message(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      id="delete-dialog"
      titleId="delete-title"
      title="删除账户？"
      close={close}
      canClose={!busy}
    >
      <p className="dialog-description">
        即将删除「{account.name}」。凭据将被移除，历史调用记录保留。
      </p>
      <p role="alert" className="error">
        {error}
      </p>
      <div className="actions dialog-actions">
        <button
          id="cancel-delete"
          type="button"
          className="secondary"
          disabled={busy}
          onClick={close}
          autoFocus
        >
          取消
        </button>
        <button
          id="confirm-delete"
          type="button"
          className="danger"
          disabled={busy}
          onClick={() => void remove()}
        >
          确认删除
        </button>
      </div>
    </Modal>
  );
}
