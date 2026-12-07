import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import {
  Activity,
  ArrowDownToLine,
  ArrowRight,
  Boxes,
  Check,
  ChevronRight,
  CircleHelp,
  Code2,
  Copy,
  KeyRound,
  LayoutGrid,
  LogOut,
  Plus,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  Sparkles,
  Trash2,
  Zap,
} from "lucide-react";
import type { Account, Api, Capabilities, Summary } from "./types";
import {
  formatNumber as num,
  isOAuth,
  makeApi,
  message,
  providerNames,
} from "./types";
import { AccountDialog, DeleteDialog, ImportDialog } from "./Dialogs";
import { OAuthDialog } from "./OAuthDialog";

type View = "accounts" | "usage" | "proxy";
const emptySummary: Summary = {
  rows: [],
  totals: { requests: 0, total_tokens: null, unmetered_requests: 0 },
};
const titles: Record<View, [string, string]> = {
  accounts: ["账户管理", "所有 AI 账户，一个清晰的工作空间。"],
  usage: ["用量统计", "了解每一次调用，让使用心中有数。"],
  proxy: ["API 中转", "一个入口，连接你的模型与应用。"],
};

export function App() {
  const [key, setKey] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const api = useMemo(() => makeApi(key), [key]);
  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setBusy(true);
    const form = event.currentTarget;
    const entered = String(new FormData(form).get("key"));
    try {
      await makeApi(entered)("/accounts");
      form.reset();
      setKey(entered);
    } catch (error) {
      setError(message(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <a className="skip-link" href="#content">
        跳至主要内容
      </a>
      {key ? (
        <Workspace
          api={api}
          logout={() => {
            setKey("");
            document.title = "登录 · CPA 账户中心";
          }}
        />
      ) : (
        <main id="content" className="login-page" tabIndex={-1}>
          <div className="login-brand">
            <Logo />
            <span>ACCOUNT CENTER</span>
          </div>
          <section className="login-intro">
            <span className="eyebrow">LESS SWITCHING. MORE CREATING.</span>
            <h1>
              你的 AI 账户，
              <br />
              从此井然有序。
            </h1>
            <p>
              连接账户、掌握额度、统一中转。
              <br />
              把时间留给真正重要的事。
            </p>
            <div className="login-providers" aria-hidden="true">
              <span className="provider-icon openai">O</span>
              <span className="provider-icon anthropic">A</span>
              <span className="provider-icon gemini">G</span>
              <span className="provider-icon codex">
                <Code2 />
              </span>
            </div>
            <div className="login-features">
              <span>
                <ShieldCheck /> 凭据加密存储
              </span>
              <span>
                <Boxes /> Web 与桌面共用
              </span>
            </div>
          </section>
          <section className="login-card">
            <div className="login-symbol">
              <KeyRound />
            </div>
            <h2>欢迎回来</h2>
            <p className="muted">连接你的账户管理服务，继续工作。</p>
            <form
              id="login-form"
              method="post"
              action="/api/v1/accounts"
              onSubmit={login}
            >
              <label htmlFor="management-key">管理密钥</label>
              <input
                id="management-key"
                name="key"
                type="password"
                autoComplete="current-password"
                required
                placeholder="输入管理密钥"
                aria-describedby="key-hint"
              />
              <button disabled={busy} type="submit">
                {busy ? "正在连接…" : "进入工作台"}
                <ArrowRight />
              </button>
            </form>
            <p id="key-hint" className="hint">
              <ShieldCheck /> 密钥仅保存在此页面内存，退出或刷新即清除。
            </p>
            <p role="alert" className="error">
              {error}
            </p>
          </section>
          <footer className="login-footer">CPA · 让每个账户各尽其用</footer>
        </main>
      )}
    </>
  );
}

function Logo() {
  return (
    <span className="logo">
      <Boxes size={21} strokeWidth={1.8} />
    </span>
  );
}

function Workspace({ api, logout }: { api: Api; logout: () => void }) {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [today, setToday] = useState<Summary>(emptySummary);
  const [capabilities, setCapabilities] = useState<Capabilities>();
  const [view, setView] = useState<View>("accounts");
  const [query, setQuery] = useState("");
  const [protocol, setProtocol] = useState("");
  const [state, setState] = useState("");
  const [busy, setBusy] = useState(true);
  const [notice, setNotice] = useState("");
  const [updated, setUpdated] = useState<Date>();
  const [dialog, setDialog] = useState<"add" | "import" | "oauth" | null>(null);
  const [target, setTarget] = useState<Account>();
  const [deleting, setDeleting] = useState<Account>();
  const [revision, setRevision] = useState(0);
  const request = useRef(0);
  const refresh = useCallback(async () => {
    const version = ++request.current;
    setBusy(true);
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const params = new URLSearchParams({
      from: String(start.getTime()),
      to: String(Date.now()),
    });
    try {
      const [list, summary, supported] = await Promise.all([
        api<{ accounts: Account[] }>("/accounts"),
        api<Summary>(`/usage/summary?${params}`),
        api<Capabilities>("/capabilities"),
      ]);
      if (request.current !== version) return;
      setAccounts(list.accounts);
      setToday(summary);
      setCapabilities(supported);
      setUpdated(new Date());
      setNotice("数据已更新");
      setRevision((value) => value + 1);
    } finally {
      if (request.current === version) setBusy(false);
    }
  }, [api]);
  useEffect(() => {
    void refresh().catch((error: unknown) => setNotice(message(error)));
    return () => {
      request.current++;
    };
  }, [refresh]);
  useEffect(() => {
    document.title = `${titles[view][0]} · CPA 账户中心`;
  }, [view]);
  const visible = accounts.filter(
    (account) =>
      (!protocol || account.protocol === protocol) &&
      (!state || account.enabled === (state === "enabled")) &&
      [
        account.name,
        account.note,
        account.codex?.email ?? "",
        ...account.models,
      ]
        .join(" ")
        .toLowerCase()
        .includes(query.toLowerCase()),
  );
  const enabled = accounts.filter((account) => account.enabled).length;
  const routable = accounts.filter(
    (account) => account.enabled && !isOAuth(account),
  ).length;
  function openOAuth(account?: Account) {
    setTarget(account);
    setDialog("oauth");
  }
  const onSaved = async () => {
    await refresh().catch((error: unknown) => setNotice(message(error)));
  };
  return (
    <div id="workspace" className="app-shell">
      <aside className="sidebar">
        <a className="brand" href="/">
          <Logo />
          <span>
            CPA<span className="brand-sub">Account Center</span>
          </span>
          <span className="version-label">BETA</span>
        </a>
        <div className="workspace-badge">
          <span className="workspace-avatar">W</span>
          <span>
            我的工作空间<small>Personal workspace</small>
          </span>
          <ShieldCheck size={16} />
        </div>
        <p className="nav-label">工作空间</p>
        <nav aria-label="工作台导航">
          {(
            [
              { id: "accounts", icon: LayoutGrid, name: "账户管理" },
              { id: "usage", icon: Activity, name: "用量统计" },
              { id: "proxy", icon: Server, name: "API 中转" },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              data-view={item.id}
              aria-pressed={view === item.id}
              onClick={() => setView(item.id)}
            >
              <item.icon size={19} />
              <span>{item.name}</span>
              {item.id === "accounts" && (
                <span className="nav-count">{accounts.length}</span>
              )}
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <div className="privacy-card">
            <ShieldCheck />
            <strong>私有部署，安心使用</strong>
            <p>
              凭据加密留在你的服务中，
              <br />
              账户信息始终由你掌握。
            </p>
          </div>
          <button id="logout" type="button" className="ghost" onClick={logout}>
            <LogOut size={17} />
            退出工作台
          </button>
          <span className="sidebar-foot">CPA ACCOUNT CENTER</span>
        </div>
      </aside>
      <main id="content" tabIndex={-1} className="main-content">
        <header className="topbar">
          <span>
            工作空间
            <ChevronRight size={14} />
            <strong>{titles[view][0]}</strong>
          </span>
          <span className="connection-state">
            <i />
            管理会话已连接
          </span>
        </header>
        <div className="page-content">
          <div className="page-heading">
            <div>
              <span className="eyebrow">WORKSPACE / {view.toUpperCase()}</span>
              <h1 id="page-title">{titles[view][0]}</h1>
              <p className="muted">{titles[view][1]}</p>
            </div>
            <div className="heading-actions">
              <span className="updated">
                {updated
                  ? `更新于 ${updated.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}`
                  : "等待数据"}
              </span>
              <button
                id="refresh"
                className="secondary"
                disabled={busy}
                onClick={() =>
                  void refresh().catch((error: unknown) =>
                    setNotice(message(error)),
                  )
                }
              >
                <RefreshCw size={16} className={busy ? "spin" : ""} />
                刷新
              </button>
            </div>
          </div>
          <section className="metrics" aria-label="今日概览">
            <Metric
              icon={<LayoutGrid />}
              label="全部账户"
              value={accounts.length}
              id="account-count"
              detail={`${enabled} 个已启用`}
            />
            <Metric
              icon={<Zap />}
              label="今日请求"
              value={today.totals.requests}
              detail="今日经此服务的调用"
            />
            <Metric
              icon={<Activity />}
              label="今日 Token"
              value={today.totals.total_tokens}
              detail={`${today.totals.unmetered_requests} 个请求用量未知`}
            />
            <Metric
              icon={<Server />}
              label="可中转账户"
              value={routable}
              detail="已启用的 API Key 账户"
            />
          </section>
          {view === "accounts" && (
            <section id="accounts-view">
              <div className="section-heading">
                <div>
                  <h2>
                    你的账户
                    <span className="count-label">{accounts.length}</span>
                  </h2>
                  <p className="muted">订阅与 API Key，统一收纳在这里。</p>
                </div>
                <div className="actions">
                  <button
                    id="import-codex"
                    className="secondary"
                    onClick={() => setDialog("import")}
                  >
                    <ArrowDownToLine size={16} />
                    导入 Codex 账户
                  </button>
                  <button
                    id="add-account"
                    className="secondary"
                    onClick={() => setDialog("add")}
                  >
                    <KeyRound size={16} />
                    添加 API Key
                  </button>
                  <button id="login-codex" onClick={() => openOAuth()}>
                    <Plus size={17} />
                    登录 Codex
                  </button>
                </div>
              </div>
              <search className="filters">
                <div className="search-field">
                  <label htmlFor="search" className="visually-hidden">
                    搜索账户
                  </label>
                  <Search size={17} />
                  <input
                    id="search"
                    type="search"
                    name="query"
                    placeholder="搜索名称、邮箱、模型或备注"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                  />
                </div>
                <div className="filter-field">
                  <label htmlFor="protocol-filter">协议</label>
                  <select
                    id="protocol-filter"
                    value={protocol}
                    onChange={(event) => setProtocol(event.target.value)}
                  >
                    <option value="">全部协议</option>
                    <option value="openai">OpenAI</option>
                    <option value="anthropic">Claude</option>
                    <option value="gemini">Gemini</option>
                  </select>
                </div>
                <div className="filter-field">
                  <label htmlFor="state-filter">状态</label>
                  <select
                    id="state-filter"
                    value={state}
                    onChange={(event) => setState(event.target.value)}
                  >
                    <option value="">全部状态</option>
                    <option value="enabled">已启用</option>
                    <option value="disabled">已停用</option>
                  </select>
                </div>
                <span className="result-count">
                  显示 {visible.length} / {accounts.length} 个
                </span>
              </search>
              <div id="accounts-body" className="account-grid">
                {visible.map((account) => (
                  <AccountCard
                    key={account.id}
                    account={account}
                    api={api}
                    refresh={refresh}
                    notify={setNotice}
                    authorize={openOAuth}
                    remove={setDeleting}
                  />
                ))}
              </div>
              {!visible.length && (
                <div id="account-empty" className="empty">
                  <LayoutGrid />
                  <h3>
                    {accounts.length ? "没有找到匹配账户" : "从第一个账户开始"}
                  </h3>
                  <p>
                    {accounts.length
                      ? "试试其他搜索词或筛选条件。"
                      : "添加 API Key 进行中转，或登录 Codex 管理订阅。"}
                  </p>
                </div>
              )}
              <p className="section-note">
                <CircleHelp size={15} />
                订阅额度仅在你主动查询时更新；登录和浏览页面不会发送推理请求。
              </p>
            </section>
          )}
          {view === "usage" && (
            <UsageView
              api={api}
              accounts={accounts}
              revision={revision}
              notify={setNotice}
            />
          )}
          {view === "proxy" && (
            <ProxyView capabilities={capabilities} accounts={routable} />
          )}
          <footer className="page-footer">
            <span>
              <ShieldCheck size={14} />
              凭据加密存储 · 历史用量独立保留
            </span>
            <span>CPA 账户中心</span>
          </footer>
          <p id="status" role="status" className="status-message">
            {notice}
          </p>
        </div>
      </main>
      {dialog === "add" && (
        <AccountDialog
          api={api}
          close={() => setDialog(null)}
          saved={onSaved}
        />
      )}
      {dialog === "import" && (
        <ImportDialog api={api} close={() => setDialog(null)} saved={onSaved} />
      )}
      {dialog === "oauth" && (
        <OAuthDialog
          api={api}
          account={target}
          close={() => setDialog(null)}
          saved={onSaved}
        />
      )}
      {deleting && (
        <DeleteDialog
          api={api}
          account={deleting}
          close={() => setDeleting(undefined)}
          saved={onSaved}
        />
      )}
    </div>
  );
}

function Metric({
  icon,
  label,
  value,
  detail,
  id,
}: {
  icon: ReactNode;
  label: string;
  value: number | null;
  detail: string;
  id?: string;
}) {
  return (
    <article className="metric">
      <span className="metric-icon">{icon}</span>
      <p>{label}</p>
      <strong id={id}>{num(value)}</strong>
      <small>{detail}</small>
    </article>
  );
}

function AccountCard({
  account,
  api,
  refresh,
  notify,
  authorize,
  remove,
}: {
  account: Account;
  api: Api;
  refresh: () => Promise<void>;
  notify: (value: string) => void;
  authorize: (account: Account) => void;
  remove: (account: Account) => void;
}) {
  const [busy, setBusy] = useState(false);
  const oauth = isOAuth(account);
  async function run(path: string, method = "POST", body = "{}") {
    setBusy(true);
    try {
      await api(path, { method, body });
      await refresh();
    } catch (error) {
      notify(message(error));
    } finally {
      setBusy(false);
    }
  }
  const path = `/accounts/${encodeURIComponent(account.id)}`;
  return (
    <article
      className={`account-card ${account.enabled ? "" : "disabled-card"}`}
      aria-labelledby={`name-${account.id}`}
    >
      <div className="card-top">
        <span className={`provider-icon ${oauth ? "codex" : account.protocol}`}>
          {oauth ? (
            <Code2 />
          ) : account.protocol === "gemini" ? (
            <Sparkles />
          ) : account.protocol === "anthropic" ? (
            "A"
          ) : (
            "O"
          )}
        </span>
        <span className={`pill ${account.enabled ? "" : "off"}`}>
          <i />
          {account.enabled ? (oauth ? "账户管理" : "已启用") : "已停用"}
        </span>
      </div>
      <h3 id={`name-${account.id}`}>{account.name}</h3>
      <p className="account-subtitle">
        {oauth
          ? (account.codex?.email ?? "邮箱未知")
          : providerNames[account.protocol]}
        <span>
          {oauth ? (account.codex?.plan_type ?? "套餐未知") : "API Key"}
        </span>
      </p>
      <p className="account-note">
        {account.note || (oauth ? "Codex 订阅账户" : "用于同协议原生 API 转发")}
      </p>
      <div className="card-body">
        {oauth ? (
          <QuotaDisplay account={account} />
        ) : (
          <>
            <span className="field-caption">接入模型</span>
            <div className="model-tags">
              {account.models.map((model) => (
                <span key={model}>{model}</span>
              ))}
            </div>
            <p className="endpoint-text">{account.base_url}</p>
          </>
        )}
      </div>
      <div className="account-meta">
        {oauth ? (
          <>
            <ShieldCheck size={14} />
            {account.codex?.expires_at == null
              ? "凭据到期时间未知"
              : `到期 ${new Date(account.codex.expires_at).toLocaleString("zh-CN")}`}
            <span className="management-only">代理待接入</span>
          </>
        ) : (
          <>
            <Server size={14} />
            {account.enabled ? "参与 API 中转" : "已从中转池停用"}
          </>
        )}
      </div>
      <div className="card-actions">
        {oauth && (
          <>
            <button
              className="secondary"
              disabled={busy}
              onClick={() => void run(`${path}/quota`)}
            >
              查询额度
            </button>
            <button
              className="ghost"
              disabled={busy}
              onClick={() => authorize(account)}
            >
              重新授权
            </button>
            <button
              className="icon-button"
              disabled={busy}
              aria-label={`刷新凭据 ${account.name}`}
              onClick={() => void run(`${path}/refresh`)}
            >
              <RefreshCw size={15} />
            </button>
          </>
        )}
        <button
          className="ghost"
          disabled={busy}
          onClick={() =>
            void run(
              path,
              "PATCH",
              JSON.stringify({ enabled: !account.enabled }),
            )
          }
        >
          {account.enabled ? "停用" : "启用"}
        </button>
        <button
          className="icon-button delete-action"
          disabled={busy}
          aria-label={`删除 ${account.name}`}
          onClick={() => remove(account)}
        >
          <Trash2 size={15} />
        </button>
      </div>
    </article>
  );
}

function QuotaDisplay({ account }: { account: Account }) {
  if (!account.quota)
    return (
      <div className="quota-unknown">
        <Activity size={20} />
        <span>
          额度尚未查询<small>主动查询后显示订阅用量</small>
        </span>
      </div>
    );
  const quota = account.quota;
  const limits = [
    { name: "调用", limit: quota.rate_limit },
    { name: "代码审查", limit: quota.code_review_rate_limit },
    ...(quota.additional_rate_limits ?? []).map((item) => ({
      name: item.name ?? "附加额度",
      limit: item.rate_limit,
    })),
  ];
  return (
    <div className="quota-windows">
      {limits.map(({ name, limit }, index) =>
        !limit ? null : (
          <div key={index}>
            {[limit.primary_window, limit.secondary_window].map(
              (window, index) =>
                !window ? null : (
                  <div className="quota-window" key={index}>
                    <div>
                      <span>
                        {name} ·{" "}
                        {window.limit_window_seconds === 18000
                          ? "5 小时"
                          : window.limit_window_seconds === 604800
                            ? "7 天"
                            : window.limit_window_seconds == null
                              ? "窗口未知"
                              : `${window.limit_window_seconds} 秒`}
                      </span>
                      <strong>
                        {window.used_percent == null
                          ? "未知"
                          : `${window.used_percent}% 已用`}
                      </strong>
                    </div>
                    {window.used_percent != null && (
                      <meter
                        min={0}
                        max={100}
                        value={window.used_percent}
                        aria-label={`${name}已用 ${window.used_percent}%`}
                      />
                    )}
                    <small>
                      {window.reset_at == null
                        ? "重置时间未知"
                        : `重置于 ${new Date(window.reset_at).toLocaleString("zh-CN")}`}
                    </small>
                  </div>
                ),
            )}
            {(limit.limit_reached || limit.allowed === false) && (
              <small className="error">{name}：当前受限</small>
            )}
          </div>
        ),
      )}
      <small>
        查询于 {new Date(quota.observed_at).toLocaleString("zh-CN")}
      </small>
    </div>
  );
}

function UsageView({
  api,
  accounts,
  revision,
  notify,
}: {
  api: Api;
  accounts: Account[];
  revision: number;
  notify: (message: string) => void;
}) {
  const [days, setDays] = useState("7");
  const [group, setGroup] = useState("auth_file");
  const [summary, setSummary] = useState<Summary>();
  useEffect(() => {
    const controller = new AbortController();
    setSummary(undefined);
    const query = new URLSearchParams({
      from: String(Date.now() - Number(days) * 86400000),
      to: String(Date.now()),
      group_by: group,
    });
    void api<Summary>(`/usage/summary?${query}`, { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) setSummary(value);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) notify(message(error));
      });
    return () => controller.abort();
  }, [api, days, group, revision, notify]);
  const names = new Map(accounts.map((account) => [account.id, account.name]));
  const label = (key: string) =>
    group === "auth_file" ? (names.get(key) ?? key) : key;
  const rows = summary?.rows ?? [];
  const ranked = rows
    .filter((row) => row.requests > 0)
    .toSorted((a, b) => b.requests - a.requests)
    .slice(0, 6);
  return (
    <section id="usage-view" className="panel">
      <div className="section-heading">
        <div>
          <h2>调用分布</h2>
          <p className="muted">按账户、模型或协议了解使用情况。</p>
        </div>
        <div className="actions">
          <label htmlFor="range">范围</label>
          <select
            id="range"
            value={days}
            onChange={(event) => setDays(event.target.value)}
          >
            <option value="1">最近 24 小时</option>
            <option value="7">最近 7 天</option>
            <option value="30">最近 30 天</option>
          </select>
          <label htmlFor="group">分组</label>
          <select
            id="group"
            value={group}
            onChange={(event) => setGroup(event.target.value)}
          >
            <option value="auth_file">账户</option>
            <option value="model">模型</option>
            <option value="provider">协议</option>
            <option value="day">日期（UTC）</option>
          </select>
        </div>
      </div>
      {ranked.length > 0 && (
        <div id="usage-distribution" className="usage-distribution">
          <span className="field-caption">请求数 · 前 6 项</span>
          <div id="usage-bars">
            {ranked.map((row) => (
              <div className="usage-bar" key={row.key}>
                <span>{label(row.key)}</span>
                <meter
                  min={0}
                  max={ranked[0].requests}
                  value={row.requests}
                  aria-label={`${label(row.key)}：${num(row.requests)} 次请求`}
                />
                <strong>{num(row.requests)}</strong>
              </div>
            ))}
          </div>
        </div>
      )}
      <p className="section-note">
        仅统计此服务记录的调用；缺失用量保持未知，费用尚未接入。
      </p>
      <div
        className="table-scroll"
        tabIndex={0}
        role="region"
        aria-label="统计汇总"
      >
        <table>
          <caption className="visually-hidden">调用汇总</caption>
          <thead>
            <tr>
              {[
                "分组",
                "请求数",
                "成功数",
                "输入 Token",
                "输出 Token",
                "未知用量请求",
              ].map((text) => (
                <th scope="col" key={text}>
                  {text}
                </th>
              ))}
            </tr>
          </thead>
          <tbody id="usage-body">
            {rows.map((row) => (
              <tr key={row.key}>
                <th scope="row">{label(row.key)}</th>
                {(
                  [
                    "requests",
                    "successes",
                    "input_tokens",
                    "output_tokens",
                    "unmetered_requests",
                  ] as const
                ).map((field) => (
                  <td key={field}>{num(row[field])}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!summary ? (
        <div className="empty">
          <RefreshCw className="spin" />
          <p>正在读取用量…</p>
        </div>
      ) : (
        !rows.length && (
          <div className="empty" id="usage-empty">
            <Activity />
            <h3>这里还很安静</h3>
            <p>经此服务调用模型后，用量记录会显示在这里。</p>
          </div>
        )
      )}
    </section>
  );
}

function ProxyView({
  capabilities,
  accounts,
}: {
  capabilities?: Capabilities;
  accounts: number;
}) {
  const origin = import.meta.env.DEV
    ? "http://127.0.0.1:8318"
    : location.origin;
  const input = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(`${origin}/v1`);
      setCopied("已复制");
    } catch {
      input.current?.focus();
      input.current?.select();
      setCopied("链接已选中，请手动复制。");
    }
  }
  return (
    <section id="proxy-view">
      <div className="proxy-hero">
        <div className="proxy-icon">
          <Server />
        </div>
        <div>
          <span className="eyebrow">LOCAL API GATEWAY</span>
          <h2>一个入口，连接所有应用。</h2>
          <p>已启用的 API Key 账户参与轮询；同协议转发与流式响应保持可用。</p>
        </div>
        <span className="pill">
          <i />
          {accounts} 个可中转账户
        </span>
      </div>
      <div className="proxy-grid">
        <section className="panel">
          <div className="section-heading">
            <div>
              <h2>客户端接入</h2>
              <p className="muted">将下面的地址填入兼容客户端。</p>
            </div>
            <KeyRound size={20} />
          </div>
          <div className="connection-form">
            <label htmlFor="proxy-base">OpenAI 兼容 Base URL</label>
            <div className="copy-field">
              <input
                ref={input}
                id="proxy-base"
                value={`${origin}/v1`}
                readOnly
              />
              <button
                className="secondary"
                onClick={() => void copy()}
                aria-label="复制中转地址"
              >
                {copied === "已复制" ? <Check /> : <Copy />}
              </button>
            </div>
            <p role="status" className="hint">
              {copied}
            </p>
            <div className="info-note">
              <ShieldCheck size={20} />
              <p>
                使用服务配置中的 <code>CPA_PROXY_KEY</code> 作为客户端 API
                Key。管理密钥仅用于账户管理，两者不能混用。
              </p>
            </div>
            <label htmlFor="proxy-example">请求示例</label>
            <textarea
              id="proxy-example"
              readOnly
              rows={5}
              value={`curl ${origin}/v1/chat/completions -H "Authorization: Bearer $CPA_PROXY_KEY" -H "Content-Type: application/json" -d '{"model":"<已接入模型>","messages":[{"role":"user","content":"hi"}]}'`}
            />
            <p className="hint">示例不会自动执行，也不会消耗模型额度。</p>
          </div>
        </section>
        <section className="panel">
          <div className="section-heading">
            <div>
              <h2>中转能力</h2>
              <p className="muted">由当前 Rust 服务声明的能力。</p>
            </div>
            <Activity size={20} />
          </div>
          <dl className="capability-list">
            {[
              ["流式响应", capabilities?.streaming],
              ["OAuth 账户代理", capabilities?.oauth_proxy],
              ["跨协议转换", capabilities?.cross_protocol_translation],
              ["WebSocket", capabilities?.websocket],
            ].map(([name, supported]) => (
              <div key={String(name)}>
                <dt>{name}</dt>
                <dd className={supported ? "supported" : ""}>
                  {supported == null ? "未知" : supported ? "已支持" : "迁移中"}
                </dd>
              </div>
            ))}
          </dl>
          <div className="route-list">
            <h3>原生 API 路由</h3>
            {[
              "/v1/chat/completions",
              "/v1/responses",
              "/v1/messages",
              "/v1/messages/count_tokens",
              "/v1beta/models/{model}:generateContent",
              "/v1beta/models/{model}:streamGenerateContent",
              "/v1beta/models/{model}:countTokens",
              "/v1/models",
            ].map((route) => (
              <code key={route}>{route}</code>
            ))}
          </div>
        </section>
      </div>
    </section>
  );
}
