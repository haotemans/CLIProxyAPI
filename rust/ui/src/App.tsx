import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import {
  Activity,
  ArrowDownToLine,
  ArrowRight,
  Check,
  CalendarDays,
  Clock3,
  X,
  Fingerprint,
  Copy,
  KeyRound,
  LayoutGrid,
  PanelsTopLeft,
  Layers2,
  Link2,
  LockKeyhole,
  LogOut,
  Plus,
  RefreshCw,
  Route,
  Search,
  Server,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import type { Account, Api, AccountKind, Bucket, Capabilities, Channel, LegacyAccount, LegacyInventory, Protocol, Summary } from "./types";
import {
  accountKindNames,
  channelNames,
  channelOrder,
  formatNumber as num,
  isOAuth,
  makeApi,
  message,
} from "./types";
import { AccountDialog, APIKeyChannelDialog, DeleteDialog, ImportDialog } from "./Dialogs";
import { OAuthDialog } from "./OAuthDialog";
import { LaunchDialog, type ClientLauncher, type LauncherSelection } from "./LaunchDialog";
import { ConnectionStatus } from "./ConnectionStatus";
import { ActivityHeatmap } from "./ActivityHeatmap";
import { TwoFactor } from "./TwoFactor";
import { quotaWindows } from "./AccountSnapshot";
import { ChannelLogo } from "./ChannelLogo";
import type { InlineAccount, OverviewSelection } from "./TwoFactor";

type Density = "compact" | "large";
type View = "accounts" | "usage" | "proxy" | "twofactor";
const accountChannel = (account: Account): Channel =>
  isOAuth(account) ? "codex" : (account.display_channel ?? account.protocol);
const accountKind = (account: Account): AccountKind => isOAuth(account) ? "oauth" : "api_key";
const legacyKind = (account: LegacyAccount): AccountKind => account.kind ?? "unknown";
function ChannelMark({ id }: { id: "all" | Channel }) {
  return <span className="channel-mark" data-tone={id} aria-hidden="true">
    {id === "all" ? <LayoutGrid size={16} /> : <ChannelLogo channel={id} />}
  </span>;
}

const kinds = Object.keys(accountKindNames) as AccountKind[];
const emptySummary: Summary = {
  rows: [],
  totals: { requests: 0, total_tokens: null, unmetered_requests: 0 },
};
const titles: Record<View, string> = {
  accounts: "账户管理",
  usage: "用量统计",
  proxy: "API 中转",
  twofactor: "两步验证",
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
            document.title = "登录 · RouteDeck";
          }}
        />
      ) : (
        <main id="content" className="login-page" tabIndex={-1}>
          <div className="login-brand">
            <Logo />
            <span>RouteDeck</span>

          </div>
          <div className="login-intro" aria-hidden="true">
            <RouteSignal />
          </div>
          <section className="login-card">
            <div className="login-symbol">
              <KeyRound />
            </div>
            <h1>登录工作台</h1>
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
              <ShieldCheck /> 退出或刷新后清除密钥。
            </p>
            <p role="alert" className="error">
              {error}
            </p>
          </section>
        </main>
      )}
    </>
  );
}

function Logo() {
  return (
    <span className="logo" aria-hidden="true">
      <Route size={22} strokeWidth={2} />
    </span>
  );
}

function RouteSignal() {
  return (
    <svg className="route-signal" aria-hidden="true" viewBox="0 0 340 120" fill="none">
      <path className="signal-grid" d="M20 20H320 M20 60H320 M20 100H320 M32 8V112 M101 8V112 M170 8V112 M239 8V112 M308 8V112" />
      <path className="signal-branch" d="M32 20H98L136 60H170 M32 100H98L136 60 M170 60H204L242 20H308 M204 60L242 100H308" />
      <path className="signal-main" d="M32 60H308" />
      <g className="signal-nodes">
        <circle cx="32" cy="20" r="4" /><circle cx="32" cy="100" r="4" />
        <circle cx="308" cy="20" r="4" /><circle cx="308" cy="100" r="4" />
        <circle cx="32" cy="60" r="5" /><circle cx="308" cy="60" r="5" />
      </g>
      <circle className="signal-halo" cx="170" cy="60" r="19" />
      <rect className="signal-hub" x="160" y="50" width="20" height="20" rx="5" />
      <path className="signal-arrow" d="M167 60h6m-2-2 2 2-2 2" />
    </svg>
  );
}

function Workspace({ api, logout }: { api: Api; logout: () => void }) {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [today, setToday] = useState<Summary>(emptySummary);
  const [capabilities, setCapabilities] = useState<Capabilities>();
  const [view, setView] = useState<View>("accounts");
  const [outputAccount, setOutputAccount] = useState("");
  const [vaultDirty, setVaultDirty] = useState(false);
  const [overview, setOverview] = useState<OverviewSelection>();
  const selectOverview = useCallback((target: InlineAccount, node: HTMLDivElement | null) => {
    setOverview(current => node ? { target, node } : current?.target.id === target.id ? undefined : current);
  }, []);
  useEffect(() => {
    if (!vaultDirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [vaultDirty]);
  const [query, setQuery] = useState("");
  const [channel, setChannel] = useState<Channel | "all">("all");
  const [inventory, setInventory] = useState<LegacyInventory>();
  const [inventoryUnavailable, setInventoryUnavailable] = useState(false);
  const [state, setState] = useState("");
  const [kind, setKind] = useState("");
  const [density, setDensity] = useState<Density>("compact");
  const [picked, setPicked] = useState<string>();
  const [openDetails, setOpenDetails] = useState<string>();
  const inspector = useRef<HTMLElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const closeDetails = () => {
    setOpenDetails(undefined);
    requestAnimationFrame(() => opener.current?.focus());
  };
  function pick(id: string) {
    setPicked(id);
    if (window.matchMedia("(max-width: 53rem)").matches) {
      requestAnimationFrame(() => inspector.current?.focus());
    }
  }
  const [filtersOpen, setFiltersOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const addMenu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (filtersOpen && view === "accounts") searchRef.current?.focus();
  }, [filtersOpen, view]);
  const runAddAction = (action: () => void) => {
    if (addMenu.current) addMenu.current.open = false;
    action();
  };
  const [editingChannel, setEditingChannel] = useState<Account>();
  const [busy, setBusy] = useState(true);
  const [notice, setNotice] = useState("");
  const [dialog, setDialog] = useState<"add" | "gemini-api" | "xai-api" | "import" | "oauth" | null>(null);
  const apiPreset = dialog === "gemini-api" ? "gemini" : dialog === "xai-api" ? "xai" : undefined;
  const [target, setTarget] = useState<Account>();
  const [launcher, setLauncher] = useState<ClientLauncher>();
  const [lastLaunch, setLastLaunch] = useState<LauncherSelection>();
  const [deleting, setDeleting] = useState<Account>();
  const [revision, setRevision] = useState(0);
  const request = useRef(0);
  const refresh = useCallback(async () => {
    const version = ++request.current;
    setBusy(true);
    const now = Date.now();
    const start = Math.floor(now / 86400000) * 86400000;
    const params = new URLSearchParams({
      from: String(start),
      to: String(Math.max(start + 1, now)),
      group_by: "auth_file",
    });
    void api<LegacyInventory>("/accounts/legacy-inventory").then(
      (value) => {
        if (request.current !== version) return;
        setInventory(value);
        setInventoryUnavailable(false);
      },
      () => {
        if (request.current !== version) return;
        setInventory(undefined);
        setInventoryUnavailable(true);
      },
    );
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
    document.title = `${titles[view]} · RouteDeck`;
  }, [view]);
  const legacy = inventory?.accounts ?? [];
  const totalAccounts = accounts.length + legacy.length;
  const needle = query.trim().toLowerCase();
  const stateMatches = (enabled: boolean) => !state || enabled === (state === "enabled");
  const groups = channelOrder.map((id) => {
    const native = accounts.filter((account) => accountChannel(account) === id);
    const readOnly = legacy.filter((account) => account.provider === id);
    return {
      id,
      total: native.length + readOnly.length,
      native: native.filter((account) =>
        (!kind || accountKind(account) === kind) && stateMatches(account.enabled) &&
        [account.name, account.note, account.codex?.email ?? "", ...account.models]
          .some((text) => text.toLowerCase().includes(needle)),
      ),
      readOnly: readOnly.filter((account) =>
        (!kind || legacyKind(account) === kind) && stateMatches(account.enabled) &&
        [account.name, account.email ?? ""].some((text) => text.toLowerCase().includes(needle)),
      ),
    };
  });
  const activeGroups = groups.filter((group) => channel === "all" || channel === group.id);
  const visible = activeGroups.flatMap(group => [
    ...group.native.map(account => ({ id: `native:${account.id}`, native: account } as const)),
    ...group.readOnly.map((account, index) => ({
      id: `legacy:${JSON.stringify([group.id, account.name, account.email, index])}`, legacy: account,
    } as const)),
  ]);
  const selected = visible.find(item => item.id === picked) ?? visible[0];
  const visibleCount = visible.length;
  useEffect(() => {
    if (openDetails && (view !== "accounts" || selected?.id !== openDetails)) {
      setOpenDetails(undefined);
    }
  }, [openDetails, selected?.id, view]);
  const groupTotal = activeGroups.reduce((sum, group) => sum + group.total, 0);
  const inventoryNote = inventoryUnavailable
    ? "无法读取已有 CLIProxyAPI 账号。请检查旧账号目录配置后刷新。"
    : !inventory?.configured
      ? "尚未连接已有 CLIProxyAPI 账号目录。在 RouteDeck 配置 legacy_auth_dir 后重启，即可查看。"
      : inventory.skipped
        ? `有 ${inventory.skipped} 个文件无法读取或识别，未计入渠道数量。`
        : "";
  const tokenRows = new Map(today.rows.map(row => [row.key, row]));
  const routable = accounts.filter((account) => account.enabled && !isOAuth(account));
  function openOAuth(account?: Account) {
    setTarget(account);
    setDialog("oauth");
  }
  const onSaved = async () => {
    await refresh().catch((error: unknown) => setNotice(message(error)));
  };
  return (
    <div id="workspace" className="app-shell light-app">
      <aside className="sidebar">
        <a className="brand" href="/">
          <Logo />
          <span>RouteDeck</span>
        </a>
        <nav aria-label="工作台导航">
          {(
            [
              { id: "accounts", icon: LayoutGrid, name: "账户管理" },
              { id: "usage", icon: Activity, name: "用量统计" },
              { id: "proxy", icon: Server, name: "API 中转" },
              { id: "twofactor", icon: Fingerprint, name: "两步验证" },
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
                <span className="nav-count">{totalAccounts}</span>
              )}
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <button id="logout" type="button" className="ghost" onClick={() => { if (!vaultDirty || window.confirm("两步验证保险库尚未保存，仍然退出？")) logout(); }}>
            <LogOut size={17} />
            退出
          </button>
        </div>
      </aside>
      <main id="content" tabIndex={-1} className="main-content">
        <div className="page-content">
          <div className={`page-heading deck-hero ${view === "accounts" ? "tile-header" : ""}`}>
            <h1 id="page-title">{titles[view]}{view === "accounts" && <span className="board-total" aria-label={`${totalAccounts} 个账号`}>{num(totalAccounts)}</span>}</h1>
            {view !== "twofactor" && <div className="heading-actions">
              {view === "accounts" && <>
                <button type="button" id="board-search" className="secondary" aria-label="搜索与筛选" title="搜索与筛选"
                  aria-expanded={filtersOpen} aria-controls="account-filters" onClick={() => setFiltersOpen(open => !open)}>
                  <Search size={17} aria-hidden="true" />
                </button>
                <details className="board-add" ref={addMenu} onKeyDown={event => {
                  if (event.key !== "Escape" || !event.currentTarget.open) return;
                  event.preventDefault();
                  event.currentTarget.open = false;
                  event.currentTarget.querySelector("summary")?.focus();
                }}>
                  <summary><Plus size={16} aria-hidden="true" />添加</summary>
                  <div className="board-add-options">
                    <button id="add-account" type="button" className="ghost" onClick={() => runAddAction(() => setDialog("add"))}><KeyRound size={16} />添加 API Key</button>
                    <button id="login-codex" type="button" className="ghost" onClick={() => runAddAction(() => openOAuth())}><Plus size={16} />登录 Codex</button>
                    <button id="import-codex" type="button" className="ghost" onClick={() => runAddAction(() => setDialog("import"))}><ArrowDownToLine size={16} />导入 Codex 账户</button>
                  </div>
                </details>
              </>}
              <button
                id="refresh"
                title="刷新"
                aria-label="刷新"
                className="secondary"
                disabled={busy}
                onClick={() =>
                  void refresh().catch((error: unknown) =>
                    setNotice(message(error)),
                  )
                }
              >
                <RefreshCw size={16} className={busy ? "spin" : ""} />
                {view !== "accounts" && "刷新"}
              </button>
            </div>}
          </div>
          {view === "accounts" && (
            <section id="accounts-view" className="account-deck tile-deck" aria-labelledby="accounts-heading">
              <h2 id="accounts-heading" className="visually-hidden">渠道与账号</h2>
              <div className="account-top-activity">
                <ActivityHeatmap api={api} revision={revision} variant="board" onUsage={() => setView("usage")} />
              </div>
              <ConnectionStatus api={api} revision={revision} launch={lastLaunch} accounts={accounts} pooled={routable.filter(account => account.in_pool)} />
              <div className="channel-workspace">
                <div className="channel-rail">
                  <div className="channel-strip" role="group" aria-label="按渠道查看账号">
                    <button type="button" className="secondary" aria-controls="accounts-body" aria-pressed={channel === "all"} onClick={() => setChannel("all")}>
                      <ChannelMark id="all" />全部 <span className="channel-count">{totalAccounts}</span>
                    </button>
                    {groups.map(({ id, total }) => (
                      <button key={id} type="button" className="secondary" aria-controls="accounts-body" aria-pressed={channel === id} onClick={() => setChannel(id)}>
                        <ChannelMark id={id} />{channelNames[id]} <span className="channel-count">{id === "antigravity" && !inventory?.configured && !total ? "未连接" : total}</span>
                      </button>
                    ))}
                  </div>
                  <div className="card-density" role="group" aria-label="账号卡片大小">
                    <button type="button" aria-pressed={density === "compact"} onClick={() => setDensity("compact")}>
                      <LayoutGrid size={16} aria-hidden="true" />小卡
                    </button>
                    <button type="button" aria-pressed={density === "large"} onClick={() => setDensity("large")}>
                      <PanelsTopLeft size={16} aria-hidden="true" />大卡
                    </button>
                  </div>
                </div>
                <div className="channel-content">
                  <search id="account-filters" className="filters" hidden={!filtersOpen}>
                    <div className="search-field">
                      <label htmlFor="search" className="visually-hidden">
                        搜索账户
                      </label>
                      <Search size={17} />
                      <input
                        id="search"
                        ref={searchRef}
                        type="search"
                        name="query"
                        placeholder="搜索"
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                      />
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
                    <div className="filter-field">
                      <label htmlFor="kind-filter">接入方式</label>
                      <select id="kind-filter" value={kind} onChange={(event) => setKind(event.target.value)}>
                        <option value="">全部方式</option>
                        {kinds.map((kind) => <option key={kind} value={kind}>{accountKindNames[kind]}</option>)}
                      </select>
                    </div>
                    <span className={needle || state || kind || (channel === "antigravity" && !inventory?.configured && !groupTotal) ? "result-count" : "visually-hidden"} role="status">
                      {channel === "antigravity" && !inventory?.configured && !groupTotal
                        ? "账号数量未读取"
                        : `显示 ${visibleCount} / ${groupTotal} 个`}
                    </span>
                  </search>
                  {!filtersOpen && (needle || state || kind) && (
                    <button id="board-clear-filters" type="button" className="ghost" onClick={() => { setQuery(""); setState(""); setKind(""); }}>
                      <X size={14} aria-hidden="true" />清除筛选
                    </button>
                  )}
                  {channel === "codex" && (
                    <div className="provider-entry" aria-label="Codex 接入">
                      <ChannelMark id="codex" />
                      <div><strong>Codex 订阅账号</strong><p>登录或导入后可查额度，不进入 API 中转。</p></div>
                      <div className="provider-actions">
                        <button type="button" className="secondary" onClick={() => setLauncher("codex")}><Server size={15} aria-hidden="true" />独立启动</button>
                        <button type="button" className="secondary" onClick={() => openOAuth()}><Plus size={15} aria-hidden="true" />登录 Codex</button>
                        <button type="button" className="ghost" onClick={() => setDialog("import")}><ArrowDownToLine size={15} aria-hidden="true" />导入账号</button>
                      </div>
                    </div>
                  )}
                  {channel === "antigravity" && (
                    <div className="provider-entry" aria-label="Antigravity 接入">
                      <ChannelMark id="antigravity" />
                      <div><strong>Antigravity <small>旧账号只读</small></strong>
                        <p className="channel-inventory-note">{inventoryNote || (groups.find(group => group.id === "antigravity")?.readOnly.length ? "可查看旧账号；订阅额度与登录请在官方客户端查看。" : "当前筛选下未显示旧账号。Google 登录请使用官方客户端。")}</p>
                      </div>
                      <div className="provider-actions">
                        <button type="button" className="secondary" onClick={() => setLauncher("antigravity")}><Server size={15} aria-hidden="true" />启动 CLI</button>
                        <a href="https://antigravity.google/docs/install/" target="_blank" rel="noreferrer">官方登录说明</a>
                        <button type="button" className="secondary" onClick={() => setDialog("gemini-api")}><KeyRound size={15} aria-hidden="true" />接入 Gemini API</button>
                      </div>
                    </div>
                  )}
                  {channel === "xai" && (
                    <div className="provider-entry" aria-label="Grok Build 接入">
                      <ChannelMark id="xai" />
                      <div><strong>Grok Build <small>xAI API</small></strong><p>订阅在官方客户端登录；中转使用独立的 API Key。</p></div>
                      <div className="provider-actions">
                        <a href="https://x.ai/build" target="_blank" rel="noreferrer">Grok Build 官网</a>
                        <button type="button" className="secondary" onClick={() => setDialog("xai-api")}><KeyRound size={15} aria-hidden="true" />接入 xAI API</button>
                      </div>
                    </div>
                  )}
                  {inventoryNote && channel !== "antigravity" && (inventory?.configured || inventoryUnavailable) && (
                    <p className="channel-inventory-note">{inventoryNote}</p>
                  )}
                  <div className="account-split" data-has-selection={Boolean(selected)}>
                    <div id="accounts-body" className="account-tiles" data-channel={channel} data-density={density}>
                      {visible.map(item => {
                        const controls = { selected: selected?.id === item.id, onSelect: () => pick(item.id),
                          open: openDetails === item.id && selected?.id === item.id, close: closeDetails };
                        return "native" in item
                          ? <AccountCard key={item.id} account={item.native} bucket={tokenRows.get(item.native.id)} density={density}
                            api={api} refresh={refresh} notify={setNotice} authorize={openOAuth}
                            editChannel={setEditingChannel} remove={setDeleting} selectOverview={selectOverview} {...controls} />
                          : <LegacyAccountCard key={item.id} account={item.legacy} selectOverview={selectOverview} density={density} {...controls} />;
                      })}
                    </div>
                    {selected && ("native" in selected
                      ? <AccountInspector refNode={inspector} opener={opener} account={selected.native} bucket={tokenRows.get(selected.native.id)}
                        onManage={() => setOpenDetails(selected.id)}
                        onEndpoint={capabilities?.pinned_api && selected.native.enabled && !isOAuth(selected.native) ? () => {
                          setOutputAccount(selected.native.id);
                          setView("proxy");
                        } : undefined} />
                      : <AccountInspector refNode={inspector} opener={opener} legacy={selected.legacy} onManage={() => setOpenDetails(selected.id)} />)}
                  </div>
                  {!visibleCount && (channel !== "antigravity" || inventory?.configured || groupTotal > 0) && (
                    <div id="account-empty" className="empty">
                      <LayoutGrid />
                      <h3>{groupTotal ? "没有找到匹配账户" : "此处暂无可显示的账户"}</h3>
                    </div>
                  )}
                </div>
              </div>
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
            <ProxyView capabilities={capabilities} accounts={routable} outputAccount={outputAccount} onOutputAccount={setOutputAccount}
              onAdd={() => { setChannel("all"); setView("accounts"); setDialog("add"); }} />
          )}
          <TwoFactor active={view === "twofactor"} inline={view === "accounts" ? overview : undefined}
            dirty={vaultDirty} onDirty={setVaultDirty} api={api} accounts={accounts} />
          <p id="status" role="status" className={notice === "数据已更新" || !notice ? "visually-hidden" : "status-message"}>
            {notice}
          </p>
        </div>
      </main>
      {(dialog === "add" || apiPreset) && (
        <AccountDialog
          api={api}
          channel={apiPreset ?? (channel === "all" ? undefined : channel)}
          preset={apiPreset}
          close={() => setDialog(null)}
          saved={apiPreset ? async () => {
            setChannel(apiPreset);
            setQuery("");
            setState("");
            setKind("");
            await onSaved();
          } : onSaved}
        />
      )}
      {launcher && <LaunchDialog client={launcher} onDownload={setLastLaunch} close={() => setLauncher(undefined)} />}
      {editingChannel && (
        <APIKeyChannelDialog api={api} account={editingChannel} close={() => setEditingChannel(undefined)} saved={onSaved} />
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

function accountWindows(quota?: Account["quota"]) {
  return quotaWindows(quota).map(window => ({
    ...window,
    label: window.seconds === 604800 ? "周额度" : window.label,
  }));
}

const resetFormat = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

function QuotaReset({ timestamp }: { timestamp: number | null }) {
  const date = timestamp == null ? undefined : new Date(timestamp);
  if (!date || !Number.isFinite(date.getTime())) return <small className="quota-reset">重置时间未知</small>;
  const past = date.getTime() <= Date.now();
  return <small className="quota-reset" title={`本地时间：${date.toLocaleString("zh-CN")}`}>
    <time dateTime={date.toISOString()}>{resetFormat.format(date)}</time> {past ? "已过 · 待刷新" : "重置"}
  </small>;
}

function AccountMeters({ quota, showReset = false }: { quota?: Account["quota"]; showReset?: boolean }) {
  return accountWindows(quota).map(window => <span className="quota-bar" key={window.index}>
    <span><span className="quota-label">
      {window.seconds === 604800 ? <CalendarDays size={13} aria-hidden="true" /> : <Clock3 size={13} aria-hidden="true" />}
      {window.label}
    </span><strong>{Math.round(window.left)}%</strong></span>
    <progress value={window.left} max={100} data-window={window.seconds === 604800 ? "week" : "short"}
      aria-label={`${window.label}剩余百分比`} />
    {showReset && <QuotaReset timestamp={window.resetAt} />}
  </span>);
}

function AccountInspector({ account, legacy, bucket, refNode, opener, onManage, onEndpoint }: {
  account?: Account; legacy?: LegacyAccount; bucket?: Bucket;
  refNode: React.RefObject<HTMLElement | null>; opener: React.RefObject<HTMLButtonElement | null>; onManage: () => void; onEndpoint?: () => void;
}) {
  const name = account?.name ?? legacy?.email ?? legacy?.name ?? "";
  const channel = account ? accountChannel(account) : legacy?.provider;
  if (!channel) return null;
  const enabled = account?.enabled ?? legacy?.enabled;
  const kind = account ? accountKindNames[accountKind(account)] : "只读";
  const email = account?.codex?.email;
  const tone = !enabled ? "已停用" : account && isOAuth(account) ? "仅管理" : "已启用";
  const tokens = bucket?.total_tokens == null ? "—" : `${bucket.unmetered_requests ? "≥ " : ""}${num(bucket.total_tokens)}`;
  return <aside className="account-inspector" id="account-inspector" data-tone={channel} tabIndex={-1}
    ref={refNode} aria-labelledby="account-inspector-name">
    <header className="inspector-heading">
      <ChannelMark id={channel} />
      <div><h3 id="account-inspector-name">{name}</h3><p>{email && email !== name ? email : `${channelNames[channel]} · ${kind}`}</p></div>
      <span className="inspector-state" data-enabled={Boolean(enabled)}>{tone}</span>
    </header>
    <div className="inspector-body">
      <section className="inspector-quota" aria-label="剩余额度">
        <h4>剩余额度 {accountWindows(account?.quota).length > 0 && <small>本地时间</small>}</h4>
        {accountWindows(account?.quota).length ? <AccountMeters quota={account?.quota} showReset /> : <p>未提供</p>}
      </section>
      <section className="inspector-usage" aria-label="今日用量">
        <h4>今日用量 <small>UTC</small></h4>
        <p id="inspector-token"><strong title={tokens === "—" ? "无已知 Token 用量" : undefined}>{tokens}</strong> <span>Token</span></p>
        {bucket?.requests != null && <p>{num(bucket.requests)} 次请求{bucket.unmetered_requests ? ` · ${num(bucket.unmetered_requests)} 次未计量` : ""}</p>}
        {legacy && <p>旧账号不提供用量</p>}
      </section>
      {account && !isOAuth(account) && <p className="inspector-pool-state">
        <Layers2 size={15} aria-hidden="true" /> {account.in_pool ? "已加入中转合集" : "未加入中转合集"}
      </p>}
      {onEndpoint && <button type="button" className="secondary inspector-output" onClick={onEndpoint}>
        <Server size={16} aria-hidden="true" /> 单账号 API
      </button>}
      <button ref={opener} type="button" className="secondary inspector-manage" onClick={onManage} aria-haspopup="dialog">
        <LockKeyhole size={16} aria-hidden="true" /> 管理账号与 2FA
      </button>
    </div>
  </aside>;
}

type SelectOverview = (target: InlineAccount, node: HTMLDivElement | null) => void;

function useOverview({ id, legacyCredential }: InlineAccount, select: SelectOverview) {
  return useCallback((node: HTMLDivElement | null) => select({ id, legacyCredential }, node), [id, legacyCredential, select]);
}

function TileDetails({ name, info, children, onClose }: { name: string; info: string; children: ReactNode; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const modal = ref.current;
    if (modal && !modal.open) modal.showModal();
  }, []);
  return <dialog id="account-tile-dialog" aria-labelledby="tile-title" ref={ref} onClose={onClose}>
    <header className="dialog-heading">
      <div><h2 id="tile-title">{name}</h2><p className="muted">{info}</p></div>
      <button type="button" className="icon-button" aria-label="关闭账号详情" autoFocus onClick={() => ref.current?.close()}><X size={20} /></button>
    </header>
    {children}
  </dialog>;
}

function TileFace({ name, channel, kind, enabled, onSelect, selected, readOnly, quota, bucket, density, email, plan, inPool }: {
  name: string; channel: Channel; kind: AccountKind; enabled: boolean; onSelect: () => void; selected: boolean;
  readOnly?: boolean; quota?: Account["quota"]; bucket?: Bucket; density: Density; email?: string; plan?: string; inPool?: boolean;
}) {
  const windows = accountWindows(quota);
  const statusText = !enabled ? "已停用" : kind === "oauth" && !readOnly ? "仅管理" : "已启用";
  const kindText = readOnly ? "只读" : kind === "oauth" ? "OAuth" : kind === "api_key" ? "API Key" : accountKindNames[kind];
  const knownTokens = bucket?.total_tokens == null ? undefined
    : `${bucket.unmetered_requests ? "≥" : ""}${num(bucket.total_tokens)}`;
  const quotaText = windows.length ? windows.map(window => `${window.label}剩余 ${Math.round(window.left)}%`).join("，")
    : "额度未知";
  const usageText = knownTokens ? `今日 Token ${knownTokens}` : readOnly ? "旧账号不提供用量" : bucket?.requests ? "Token 未计量" : "无已知用量";
  const requestsText = density === "large" && bucket ? `，${bucket.requests} 次请求${bucket.unmetered_requests ? `，${bucket.unmetered_requests} 次未计量` : ""}` : "";
  const routeLabel = inPool == null ? undefined : !enabled ? "中转已停用" : inPool ? "已加入中转合集" : "仅单账号 API";
  const badge = routeLabel && <span className="tile-route" data-route={!enabled ? "off" : inPool ? "pool" : "single"} title={routeLabel} aria-hidden="true">
    {!enabled ? <LockKeyhole size={13} /> : inPool ? <Layers2 size={13} /> : <Link2 size={13} />}
    <span>{!enabled ? "停用" : inPool ? "合集" : "独立"}</span>
  </span>;
  const description = `${statusText}，${channelNames[channel]}，${kindText}${density === "large" && email && email !== name ? `，${email}` : ""}，${quotaText}，${usageText}${requestsText}${routeLabel ? `，${routeLabel}` : ""}`;
  const expanded = density === "large";
  const identity = <span className="tile-identity">
    <strong title={name}>{name}</strong>
    {expanded && <span className="tile-subtitle">{email && email !== name ? email : channelNames[channel]}</span>}
  </span>;
  return <button type="button" className="account-tile" data-tone={channel} onClick={onSelect}
    aria-controls="account-inspector" aria-pressed={selected} aria-label={`查看账号：${name}`} aria-description={description}>
    <span className="tile-top">
      <ChannelMark id={channel} />
      <span className="tile-meta">
        <span className="tile-kind">{kindText}</span>
        <span className="tile-state" data-enabled={enabled} title={statusText} aria-hidden="true"><i /></span>
      </span>
    </span>
    {identity}
    <span className="magnet-meters" title={quotaText}><AccountMeters quota={quota} showReset={expanded} /></span>
    {expanded ? <span className="magnet-token" title={usageText}>
        <strong>{knownTokens ?? "—"}</strong><small>Token</small>
        {bucket && <small className="rich-usage" title={requestsText.replace(/^，/, "")}><Layers2 size={13} aria-hidden="true" />{num(bucket.requests)}</small>}
        {plan && <small className="tile-plan">{plan}</small>}
        {badge}
      </span> : <span className="magnet-footer" title={usageText}>
      <span><Activity size={13} aria-hidden="true" /><strong>{knownTokens ?? "—"}</strong><small>Token</small></span>
      {badge}
    </span>}
  </button>;
}

type TileControls = { selected: boolean; onSelect: () => void; open: boolean; close: () => void };

function LegacyAccountCard({ account, selectOverview, density, selected, onSelect, open, close }: TileControls & {
  account: LegacyAccount; selectOverview: SelectOverview; density: Density;
}) {
  const label = account.email ?? account.name;
  const kind = legacyKind(account);
  const slot = useOverview({
    id: `legacy:${JSON.stringify([account.provider, account.name, account.email ?? ""])}`,
    legacyCredential: accountKindNames[kind],
  }, selectOverview);
  return (
    <article className="tile-card inherited-account" aria-label={label} data-kind={kind}>
      <TileFace name={label} channel={account.provider} kind={kind} enabled={account.enabled} density={density} readOnly onSelect={onSelect} selected={selected} />
      {open && <TileDetails name={label} info="旧 CLIProxyAPI · 只读" onClose={close}><div ref={slot} /></TileDetails>}
    </article>
  );
}

function AccountCard({
  account,
  bucket,
  density,
  api,
  refresh,
  notify,
  authorize,
  editChannel,
  remove,
  selectOverview, selected, onSelect, open, close,
}: TileControls & {
  account: Account;
  bucket?: Bucket;
  density: Density;
  api: Api;
  refresh: () => Promise<void>;
  notify: (value: string) => void;
  authorize: (account: Account) => void;
  editChannel: (account: Account) => void;
  remove: (account: Account) => void;
  selectOverview: SelectOverview;
}) {
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const oauth = isOAuth(account);
  const slot = useOverview({ id: account.id }, selectOverview);
  async function run(path: string, method = "POST", body = "{}") {
    setBusy(true);
    setActionError("");
    try {
      await api(path, { method, body });
      await refresh();
    } catch (error) {
      setActionError(message(error));
      notify(message(error));
    } finally {
      setBusy(false);
    }
  }
  const path = `/accounts/${encodeURIComponent(account.id)}`;
  return (
    <article className="tile-card" aria-label={account.name} data-kind={accountKind(account)}>
      <TileFace name={account.name} channel={accountChannel(account)} kind={accountKind(account)} enabled={account.enabled}
        density={density} quota={account.quota} bucket={bucket} inPool={oauth ? undefined : account.in_pool} email={account.codex?.email} plan={account.codex?.plan_type} onSelect={onSelect} selected={selected} />
      {open && <TileDetails name={account.name} info={account.codex?.email ?? channelNames[accountChannel(account)]} onClose={() => { setActionError(""); close(); }}>
        <div className="account-expanded">
          <div ref={slot} />
          {account.note && <p className="account-note">{account.note}</p>}
          {!oauth && <label className="pool-setting">
            <input type="checkbox" checked={account.in_pool} disabled={busy}
              aria-describedby="pool-setting-help"
              onChange={event => void run(`${path}/pool`, "PATCH", JSON.stringify({ in_pool: event.target.checked }))} />
            <span><strong>加入中转合集</strong><small id="pool-setting-help">不影响单账号 API；停用账号会关闭两个出口。</small></span>
          </label>}
          <details className="account-secondary">
            <summary>接入详情</summary>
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
                  {account.codex?.plan_type && <span className="management-only">{account.codex.plan_type}</span>}
                </>
              ) : (
                <>
                  <Server size={14} />
                  {!account.enabled ? "已停用" : account.in_pool ? "合集与单账号 API" : "仅单账号 API"}
                </>
              )}
            </div>
          </details>
          <div className="card-actions">
            {!oauth && (
              <button className="ghost" type="button" disabled={busy} onClick={() => editChannel(account)}>
                改渠道
              </button>
            )}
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
          {actionError && <p className="error" role="alert">{actionError}</p>}
        </div>
      </TileDetails>}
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
  return (
    <section id="usage-view" className="panel">
      <ActivityHeatmap api={api} revision={revision} />
      <div className="section-heading">
        <div>
          <h2>用量明细</h2>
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
            <h3>暂无用量记录</h3>
          </div>
        )
      )}
    </section>
  );
}

function ProxyView({
  capabilities,
  accounts,
  outputAccount,
  onOutputAccount,
  onAdd,
}: {
  capabilities?: Capabilities;
  accounts: Account[];
  outputAccount: string;
  onOutputAccount: (id: string) => void;
  onAdd: () => void;
}) {
  const origin = import.meta.env.DEV
    ? "http://127.0.0.1:8318"
    : location.origin;
  const input = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState("");
  const selected = capabilities?.pinned_api ? accounts.find(account => account.id === outputAccount) : undefined;
  const unavailable = Boolean(outputAccount && !selected);
  const lastSingle = useRef(outputAccount);
  const selectOutput = (id: string) => {
    if (id) lastSingle.current = id;
    setCopied("");
    onOutputAccount(id);
  };
  const [poolProtocol, setPoolProtocol] = useState<Protocol>("openai");
  const protocol = selected?.protocol ?? poolProtocol;
  const root = selected ? `${origin}/by-account/${encodeURIComponent(selected.id)}` : origin;
  const poolCount = accounts.filter(account => account.in_pool).length;
  const base = unavailable || !(selected || poolCount) ? "" : protocol === "openai" ? `${root}/v1` : root;
  const endpoint = {
    openai: "/v1/chat/completions",
    anthropic: "/v1/messages",
    gemini: "/v1beta/models/<已接入模型>:generateContent",
  }[protocol];
  const payload = {
    openai: '{"model":"<已接入模型>","messages":[{"role":"user","content":"hi"}]}',
    anthropic: '{"model":"<已接入模型>","max_tokens":32,"messages":[{"role":"user","content":"hi"}]}',
    gemini: '{"contents":[{"parts":[{"text":"hi"}]}]}',
  }[protocol];
  async function copy() {
    if (!base) return;
    try {
      await navigator.clipboard.writeText(base);
      setCopied("已复制");
    } catch {
      input.current?.focus();
      input.current?.select();
      setCopied("链接已选中，请手动复制。");
    }
  }
  const protocolLabel = { openai: "OpenAI 兼容", anthropic: "Anthropic", gemini: "Gemini" }[protocol];
  return (
    <section id="proxy-view" className="personal-connect" aria-labelledby="connection-title">
      <div className="connection-intro">
        <div><h2 id="connection-title">连接你的客户端</h2><p>选用哪些账号，再复制 API 地址。</p></div>
        <span className="connection-count">{num(outputAccount ? accounts.length : poolCount)} {outputAccount ? "个可选账号" : "个合集账号"}</span>
      </div>
      {capabilities?.pinned_api && (
        <div className="output-choices" role="group" aria-label="选用账号">
          <button type="button" data-output="pool" aria-pressed={!outputAccount} onClick={() => selectOutput("")}>
            <Layers2 aria-hidden="true" />
            <span><strong>中转合集</strong><small>只从已加入的账号里选择</small></span>
          </button>
          <button type="button" data-output="single" aria-pressed={Boolean(outputAccount)} disabled={!accounts.length}
            onClick={() => selectOutput(selected?.id ?? accounts.find(account => account.id === lastSingle.current)?.id ?? accounts[0]?.id ?? "")}>
            <KeyRound aria-hidden="true" />
            <span><strong>单个账号</strong><small>只使用你选的账号</small></span>
          </button>
        </div>
      )}
      <div className="connection-card">
        {!accounts.length && !unavailable && (
          <div className="connection-empty">
            <div><strong>先添加一个 API Key</strong><p>订阅和只读账号不能用于中转。</p></div>
            <button type="button" className="secondary" onClick={onAdd}><Plus size={16} aria-hidden="true" /> 添加 API Key</button>
          </div>
        )}
        {!outputAccount && accounts.length > 0 && !poolCount &&
          <p className="connection-warning" role="status">合集还没有账号。在账号管理勾选「加入中转合集」，或使用单账号 API。</p>}
        {capabilities?.pinned_api && Boolean(outputAccount) && (
          <label className="connection-account">使用账号
            <select id="proxy-output" value={outputAccount} onChange={event => selectOutput(event.target.value)}>
              {unavailable && <option value={outputAccount} disabled>原账号已不可用</option>}
              {accounts.map(account => <option key={account.id} value={account.id}>{account.name} · {channelNames[accountChannel(account)]}</option>)}
            </select>
          </label>
        )}
        {unavailable && <p className="connection-warning" role="status">原账号已停用或删除。请重新选择，地址不会自动改用其他账号。</p>}
        {(base || unavailable) && <>
          <div className="address-heading"><label htmlFor="proxy-base">API 地址</label><span>{protocolLabel}</span></div>
          <div className="copy-field">
            <input ref={input} id="proxy-base" value={base} readOnly placeholder="没有可复制的地址" />
            <button type="button" className="secondary" onClick={() => void copy()} disabled={!base} aria-label="复制中转地址">
              {copied === "已复制" ? <Check size={17} aria-hidden="true" /> : <Copy size={17} aria-hidden="true" />} {copied === "已复制" ? "已复制" : "复制地址"}
            </button>
          </div>
          <p role="status" className={copied ? "connection-feedback" : "visually-hidden"}>{copied}</p>
          <p className="connection-key"><ShieldCheck size={18} aria-hidden="true" />客户端的 API Key 填 RouteDeck 中转密钥，不填管理密钥。</p>
        </>}
      </div>
      <details id="proxy-advanced" className="connection-advanced">
        <summary>高级设置与请求示例</summary>
        <div className="connection-advanced-body">
          {!outputAccount && (
            <label className="connection-account">客户端协议
              <select id="proxy-protocol" value={poolProtocol} onChange={event => { setCopied(""); setPoolProtocol(event.target.value as Protocol); }}>
                <option value="openai">OpenAI 兼容</option>
                <option value="anthropic">Anthropic</option>
                <option value="gemini">Gemini</option>
              </select>
            </label>
          )}
          <p className="hint">中转合集会在已加入且启用的账号中按模型和协议选择。单个账号不可用时不会回退到账号池。</p>
          <label htmlFor="proxy-example">请求示例</label>
          <textarea id="proxy-example" readOnly rows={4}
            value={base ? `curl "${root}${endpoint}" -H "Authorization: Bearer $CPA_PROXY_KEY" -H "Content-Type: application/json" -d '${payload}'` : ""} />
          <p className="hint"><code>CPA_PROXY_KEY</code> 是配置中的中转密钥。示例不会自动执行。</p>
          <dl className="capability-list">
            {[
              ["流式响应", capabilities?.streaming],
              ["OAuth 账号中转", capabilities?.oauth_proxy],
              ["跨协议转换", capabilities?.cross_protocol_translation],
              ["WebSocket", capabilities?.websocket],
            ].map(([name, supported]) => (
              <div key={String(name)}>
                <dt>{name}</dt>
                <dd className={supported ? "supported" : ""}>{supported == null ? "未知" : supported ? "已支持" : "暂不支持"}</dd>
              </div>
            ))}
          </dl>
        </div>
      </details>
    </section>
  );
}
