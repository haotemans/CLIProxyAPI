import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Activity, Fingerprint, KeyRound, Link2, Gauge } from "lucide-react";
import { channelNames, formatNumber, isOAuth } from "./types";
import type { Account, Api, QuotaWindow, Summary } from "./types";

type Props = {
  api: Api;
  accounts: Account[];
  linkedId?: string;
  reserved: Set<string>;
  busy: boolean;
  link: (id: string) => void;
  otp: ReactNode;
  secret: ReactNode;
};

function sizeOfWindow(window: QuotaWindow, index: number) {
  const seconds = window.limit_window_seconds;
  if (seconds && seconds % 86400 === 0) return `${seconds / 86400} 天`;
  if (seconds && seconds % 3600 === 0) return `${seconds / 3600} 小时`;
  if (seconds && seconds % 60 === 0) return `${seconds / 60} 分钟`;
  return index === 0 ? "主窗口" : "次窗口";
}

export function AccountSnapshot({ api, accounts, linkedId, reserved, busy, link, otp, secret }: Props) {
  const linked = accounts.find(account => account.id === linkedId);
  const boundId = linked?.id;
  const [refresh, setRefresh] = useState(0);
  const [usage, setUsage] = useState<{ account: string; refresh: number; totals?: Summary["totals"]; failed?: boolean }>();
  const local = usage?.account === boundId && usage?.refresh === refresh ? usage : undefined;

  useEffect(() => {
    if (!boundId) return;
    const cancel = new AbortController();
    const now = Date.now();
    const utc = Math.floor(now / 86400000) * 86400000;
    const query = new URLSearchParams({ from: String(utc), to: String(Math.max(utc + 1, now)), group_by: "auth_file", auth_file: boundId });
    void api<Summary>(`/usage/summary?${query}`, { signal: cancel.signal }).then(
      result => { if (!cancel.signal.aborted) setUsage({ account: boundId, refresh, totals: result.rows.find(row => row.key === boundId) }); },
      () => { if (!cancel.signal.aborted) setUsage({ account: boundId, refresh, failed: true }); },
    );
    return () => cancel.abort();
  }, [api, boundId, refresh]);

  const quota = linked?.quota;
  const known = [quota?.rate_limit?.primary_window, quota?.rate_limit?.secondary_window].map((window, index) => {
    if (!window || typeof window.used_percent !== "number" || !Number.isFinite(window.used_percent)) return null;
    return { label: sizeOfWindow(window, index), left: Math.max(0, Math.min(100, 100 - window.used_percent)), index };
  }).filter(item => item !== null);
  const totals = local?.totals;
  const tokens = !boundId ? "未关联" : !local ? "读取中" : local.failed ? "读取失败"
    : totals != null && totals.total_tokens != null ? `${totals.unmetered_requests ? "≥ " : ""}${formatNumber(totals.total_tokens)}`
    : totals?.requests ? "未计量" : "暂无记录";

  return <>
    <div className="snapshot-grid" role="group" aria-label="账号概览">
      <section className="snapshot-cell">
        <h3><KeyRound size={16} aria-hidden="true" />密钥 / 密码</h3>
        {secret ?? <strong>{!linked ? "未保存" : isOAuth(linked) ? "OAuth 已接入" : "API Key 已配置"}</strong>}
      </section>
      <section className="snapshot-cell">
        <h3><Fingerprint size={16} aria-hidden="true" />2FA 动态码</h3>
        {otp ?? <strong>未配置</strong>}
      </section>
      <section className="snapshot-cell">
        <h3><Gauge size={16} aria-hidden="true" />剩余额度</h3>
        {known.length ? <div className="snapshot-quota">
          {known.map(item => <div key={item.index}><span>{item.label}</span><strong>{Number(item.left.toFixed(1))}%</strong></div>)}
          {quota?.observed_at != null && <small>记录于 {new Date(quota.observed_at).toLocaleString("zh-CN")}</small>}
        </div> : <strong>{!linked ? "未关联" : "暂无额度数据"}</strong>}
      </section>
      <section className="snapshot-cell">
        <h3><Activity size={16} aria-hidden="true" />今日 Token <small>UTC</small></h3>
        <strong id="snapshot-tokens">{tokens}</strong>
        {Boolean(totals?.unmetered_requests) && <small>{totals?.unmetered_requests} 次未计量</small>}
        {boundId && <button type="button" className="ghost snapshot-refresh" onClick={() => setRefresh(value => value + 1)}>刷新用量</button>}
      </section>
    </div>
    <div className="snapshot-link">
      <label htmlFor="snapshot-account"><Link2 size={16} aria-hidden="true" />关联路由账号</label>
      <select id="snapshot-account" value={linkedId ?? ""} disabled={busy} onChange={event => link(event.target.value)}>
        <option value="">不关联</option>
        {linkedId && !linked && <option value={linkedId} disabled>原关联账号已不可用</option>}
        {accounts.map(account => {
          const channel = isOAuth(account) ? "codex" : account.display_channel ?? account.protocol;
          return <option key={account.id} value={account.id} disabled={reserved.has(account.id) && account.id !== linkedId}>
            {channelNames[channel]} · {account.name}{account.codex?.email ? ` · ${account.codex.email}` : ""}
          </option>;
        })}
      </select>
    </div>
  </>;
}
