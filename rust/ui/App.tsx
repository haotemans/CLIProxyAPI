import { Clipboard, effect, mount, openUrl, Picker, platform, Scroll, signal, Text, View, type JSX } from "nsh";
import { Button, Input } from "nsh/base";
import { Window } from "nsh/desktop";
import { DesktopServer } from "cpa-desktop";

type Protocol = "openai" | "anthropic" | "gemini";
type ViewName = "accounts" | "usage" | "proxy";
type ModalName = "add" | "import" | "oauth" | "delete" | "";
type Account = {
  id: string; name: string; note: string; protocol: Protocol; base_url: string;
  models: string[]; enabled: boolean; credential_kind: "api_key" | "codex_oauth";
  codex?: { email?: string; plan_type?: string; expires_at?: number | null };
  quota?: { observed_at: number; rate_limit?: RateLimit; code_review_rate_limit?: RateLimit; additional_rate_limits?: { name?: string; rate_limit?: RateLimit }[] };
};
type QuotaWindow = { used_percent: number | null; limit_window_seconds: number | null; reset_at: number | null };
type RateLimit = { primary_window?: QuotaWindow; secondary_window?: QuotaWindow; allowed?: boolean; limit_reached?: boolean };
type Bucket = { key: string; requests: number; successes: number; input_tokens: number | null; output_tokens: number | null; unmetered_requests: number };
type Summary = { rows: Bucket[]; totals: { requests: number; total_tokens: number | null; unmetered_requests: number } };
type Capabilities = { protocols: string[]; streaming: boolean; oauth_proxy: boolean; cross_protocol_translation: boolean; websocket: boolean };
type Session = { id: string; status: "pending" | "exchanging" | "succeeded" | "failed" | "cancelled" | "expired"; expires_at: number; account_id?: string; error?: string; authorization_url?: string; redirect_uri?: string; loopback?: boolean };
type Api = <T>(path: string, options?: RequestInit) => Promise<T>;
type SignalValue<T> = (() => T) & { set: (value: T) => void; update: (update: (value: T) => T) => void };

const ink = "#26242d";
const muted = "#777482";
const purple = "#6654c8";
const line = "#e9e6ef";
const bg = "#f7f6fa";
const number = (value: number | null | undefined) => value == null ? "未知" : value.toLocaleString("zh-CN");
const errorText = (error: unknown) => error instanceof Error ? error.message : "操作失败，请重试。";
const providerName = (protocol: Protocol) => ({ openai: "OpenAI", anthropic: "Claude", gemini: "Gemini" })[protocol];
const oauth = (account: Account) => account.credential_kind === "codex_oauth";

const serviceOrigin = signal("");
const serviceReady = signal(platform.os === "web");
const serviceError = signal("");
if (platform.os !== "web") {
  void DesktopServer.start()
    .then((origin) => { serviceOrigin.set(origin); serviceReady.set(true); })
    .catch((cause) => serviceError.set(errorText(cause)));
}

function apiFor(key: () => string, origin: () => string): Api {
  return async <T,>(path: string, options: RequestInit = {}) => {
    const response = await fetch(`${origin()}/api/v1${path}`, {
      ...options,
      credentials: "omit",
      cache: "no-store",
      headers: { Authorization: `Bearer ${key()}`, "Content-Type": "application/json", ...options.headers },
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => null) as { error?: { message?: string } } | null;
      throw new Error(payload?.error?.message ?? `请求失败（${response.status}）`);
    }
    return response.status === 204 ? undefined as T : await response.json() as T;
  };
}

function Label(props: { children: string }) {
  return <Text style={{ color: muted, fontSize: 12, fontWeight: "600" }}>{props.children}</Text>;
}

function Field(props: { label: string; value: string; onChange: (value: string) => void; placeholder?: string; secret?: boolean; multiline?: boolean; maxLength?: number }) {
  return (
    <View style={{ gap: 6, minWidth: 0 }}>
      <Label>{props.label}</Label>
      <Input
        value={props.value}
        onChange={({ value }) => props.onChange(value)}
        placeholder={props.placeholder}
        masked={props.secret}
        multiline={props.multiline}
        maxLength={props.maxLength}
        autoCapitalize="none"
        autoCorrect={false}
        style={{ minHeight: props.multiline ? 92 : 40, paddingHorizontal: 12, paddingVertical: 10, borderWidth: 1, borderColor: line, borderRadius: 10, backgroundColor: "#ffffff", color: ink, fontSize: 14 }}
      />
    </View>
  );
}

function Action(props: { label: string; onPress: () => void; quiet?: boolean; danger?: boolean; disabled?: boolean; selected?: boolean }) {
  const backgroundColor = props.danger ? "#fff0f1" : props.selected ? "#eeeafd" : props.quiet ? "#ffffff" : purple;
  const color = props.danger ? "#c43848" : props.selected ? purple : props.quiet ? ink : "#ffffff";
  return (
    <Button
      onPress={props.onPress}
      disabled={props.disabled}
      selected={props.selected}
      style={{ minHeight: 38, paddingHorizontal: 13, paddingVertical: 8, borderRadius: 10, borderWidth: props.quiet || props.selected ? 1 : 0, borderColor: props.selected ? "#dcd5fa" : line, backgroundColor, alignItems: "center", justifyContent: "center" }}
    >
      <Text style={{ fontSize: 13, fontWeight: "600", color }}>{props.label}</Text>
    </Button>
  );
}

function App() {
  const key = signal("");
  const connected = signal(false);
  const busy = signal(false);
  const error = signal("");
  const api = apiFor(() => key(), () => serviceOrigin());
  const login = async () => {
    error.set(""); busy.set(true);
    try { await api<{ accounts: Account[] }>("/accounts"); connected.set(true); }
    catch (cause) { error.set(errorText(cause)); }
    finally { busy.set(false); }
  };
  return <View style={{ flex: 1, backgroundColor: bg }}>
    <If when={!connected()}><Login keyValue={key} busy={busy} error={error} serviceReady={serviceReady()} serviceFailed={!!serviceError()} serviceStatus={platform.os === "web" ? "管理服务由当前网页地址提供。" : serviceError() || (serviceReady() ? "本地 Rust 服务已启动。" : "正在启动本地 Rust 服务…")} login={login} /></If>
    <If when={connected()}><Workspace api={api} serviceOrigin={serviceOrigin} logout={() => { key.set(""); connected.set(false); }} /></If>
  </View>;
}

function Login(props: { keyValue: SignalValue<string>; busy: SignalValue<boolean>; error: SignalValue<string>; serviceReady: boolean; serviceFailed: boolean; serviceStatus: string; login: () => Promise<void> }) {
  return (
    <Scroll style={{ flex: 1 }}>
      <View style={{ minHeight: "100%", padding: 28, gap: 22, justifyContent: "center", alignItems: "center", backgroundColor: "#f3f0ff" }}>
        <View style={{ width: "100%", maxWidth: 920, flexDirection: "row", flexWrap: "wrap", gap: 24, alignItems: "center", justifyContent: "center" }}>
          <View style={{ flex: 1, minWidth: 280, gap: 18, padding: 26 }}>
            <Text style={{ color: purple, fontSize: 13, fontWeight: "700" }}>CPA · ACCOUNT CENTER</Text>
            <Text style={{ color: ink, fontSize: 38, fontWeight: "700" }}>账户管理，清楚简单。</Text>
            <Text style={{ color: muted, fontSize: 16, lineHeight: 25 }}>连接账户、查看额度、管理 API 中转。你的凭据由本地 Rust 服务加密保存。</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <Tag text="凭据加密" /><Tag text="用量可查" /><Tag text="NativeShell" />
            </View>
          </View>
          <View style={{ width: "100%", maxWidth: 390, gap: 16, padding: 24, borderRadius: 18, backgroundColor: "#ffffff", borderWidth: 1, borderColor: line }}>
            <Text style={{ color: ink, fontSize: 22, fontWeight: "700" }}>连接管理服务</Text>
            <Text style={{ color: muted, fontSize: 13 }}>输入 `CPA_MANAGEMENT_KEY` 对应的管理密钥。</Text>
            <Field label="管理密钥" value={props.keyValue()} onChange={(value) => props.keyValue.set(value)} secret placeholder="输入管理密钥" />
            <Action label={props.busy() ? "正在连接…" : props.serviceReady ? "进入工作台" : props.serviceFailed ? "服务启动失败" : "正在启动服务…"} disabled={props.busy() || !props.serviceReady || !props.keyValue().trim()} onPress={() => void props.login()} />
            <Text style={{ color: "#bc3f4f", fontSize: 13 }}>{props.error()}</Text>
            <Text style={{ color: props.serviceReady ? muted : "#bc3f4f", fontSize: 12 }}>{props.serviceStatus}</Text>
            <Text style={{ color: muted, fontSize: 12 }}>密钥只保存在当前运行中的界面状态中；退出后会清除。</Text>
          </View>
        </View>
      </View>
    </Scroll>
  );
}

function Tag(props: { text: string }) {
  return <View style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 99, backgroundColor: "#ffffff", borderWidth: 1, borderColor: line }}><Text style={{ color: muted, fontSize: 12 }}>{props.text}</Text></View>;
}

function Workspace(props: { api: Api; serviceOrigin: SignalValue<string>; logout: () => void }) {
  const accounts = signal<Account[]>([]);
  const today = signal<Summary>({ rows: [], totals: { requests: 0, total_tokens: null, unmetered_requests: 0 } });
  const capabilities = signal<Capabilities>();
  const view = signal<ViewName>("accounts");
  const query = signal("");
  const protocol = signal("");
  const status = signal("");
  const notice = signal("");
  const updated = signal("");
  const loading = signal(false);
  const modal = signal<ModalName>("");
  const target = signal<Account | undefined>(undefined);
  const revision = signal(0);
  const refresh = async () => {
    loading.set(true);
    try {
      const now = Date.now();
      const start = new Date(); start.setHours(0, 0, 0, 0);
      const params = new URLSearchParams({ from: String(start.getTime()), to: String(now) });
      const [list, summary, caps] = await Promise.all([
        props.api<{ accounts: Account[] }>("/accounts"),
        props.api<Summary>(`/usage/summary?${params}`),
        props.api<Capabilities>("/capabilities"),
      ]);
      accounts.set(list.accounts); today.set(summary); capabilities.set(caps);
      updated.set(new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }));
      notice.set("数据已更新"); revision.update((value) => value + 1);
    } catch (cause) { notice.set(errorText(cause)); }
    finally { loading.set(false); }
  };
  void refresh();
  const shown = () => accounts().filter((account) =>
    (!protocol() || account.protocol === protocol()) &&
    (!status() || account.enabled === (status() === "enabled")) &&
    [account.name, account.note, account.codex?.email ?? "", ...account.models].join(" ").toLowerCase().includes(query().toLowerCase()),
  );
  const enabled = () => accounts().filter((account) => account.enabled).length;
  const routable = () => accounts().filter((account) => account.enabled && !oauth(account)).length;
  const open = (name: ModalName, account?: Account) => { target.set(account); modal.set(name); };
  const saved = async () => { modal.set(""); await refresh(); };
  return (
    <View style={{ flex: 1, flexDirection: platform.idiom === "phone" ? "column" : "row", backgroundColor: bg }}>
      <View style={{ width: platform.idiom === "phone" ? "100%" : 220, padding: 18, gap: 12, backgroundColor: "#ffffff", borderRightWidth: platform.idiom === "phone" ? 0 : 1, borderBottomWidth: platform.idiom === "phone" ? 1 : 0, borderColor: line }}>
        <View style={{ paddingVertical: 8, gap: 4 }}><Text style={{ color: purple, fontWeight: "800", fontSize: 18 }}>CPA</Text><Text style={{ color: muted, fontSize: 12 }}>ACCOUNT CENTER</Text></View>
        <View style={{ padding: 12, borderRadius: 12, backgroundColor: "#f7f5fc", gap: 4 }}><Text style={{ color: ink, fontSize: 13, fontWeight: "600" }}>我的工作空间</Text><Text style={{ color: muted, fontSize: 11 }}>本地管理服务已连接</Text></View>
        <Text style={{ color: muted, fontSize: 11, fontWeight: "700", paddingTop: 8 }}>工作空间</Text>
        <Action label={`账户管理 · ${accounts().length}`} selected={view() === "accounts"} quiet onPress={() => view.set("accounts")} />
        <Action label="用量统计" selected={view() === "usage"} quiet onPress={() => view.set("usage")} />
        <Action label="API 中转" selected={view() === "proxy"} quiet onPress={() => view.set("proxy")} />
        <View style={{ flex: platform.idiom === "phone" ? 0 : 1 }} />
        <Text style={{ color: muted, fontSize: 12, lineHeight: 18 }}>凭据加密存储，历史调用记录独立保留。</Text>
        <Action label="退出工作台" quiet onPress={props.logout} />
      </View>
      <Scroll style={{ flex: 1 }}>
        <View style={{ flex: 1, padding: 24, gap: 18 }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
            <Text style={{ color: muted, fontSize: 12 }}>工作空间　›　{view() === "accounts" ? "账户管理" : view() === "usage" ? "用量统计" : "API 中转"}</Text>
            <Text style={{ color: muted, fontSize: 12 }}>管理会话已连接</Text>
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
            <View style={{ gap: 5 }}><Text style={{ color: ink, fontSize: 28, fontWeight: "700" }}>{view() === "accounts" ? "账户管理" : view() === "usage" ? "用量统计" : "API 中转"}</Text><Text style={{ color: muted, fontSize: 14 }}>{view() === "accounts" ? "所有 AI 账户，一个清晰的工作空间。" : view() === "usage" ? "了解每一次调用，让使用心中有数。" : "一个入口，连接你的模型与应用。"}</Text></View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}><Text style={{ color: muted, fontSize: 12 }}>{updated() ? `更新于 ${updated()}` : "等待数据"}</Text><Action label={loading() ? "刷新中…" : "刷新"} quiet disabled={loading()} onPress={() => void refresh()} /></View>
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
            <Metric label="全部账户" value={accounts().length} detail={`${enabled()} 个已启用`} />
            <Metric label="今日请求" value={today().totals.requests} detail="今日经此服务的调用" />
            <Metric label="今日 Token" value={today().totals.total_tokens} detail={`${today().totals.unmetered_requests} 个请求用量未知`} />
            <Metric label="可中转账户" value={routable()} detail="已启用的 API Key 账户" />
          </View>
          <If when={view() === "accounts"}>
            <View style={{ gap: 14 }}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
                <View style={{ gap: 4 }}><Text style={{ color: ink, fontSize: 20, fontWeight: "700" }}>你的账户 · {accounts().length}</Text><Text style={{ color: muted, fontSize: 13 }}>订阅与 API Key，统一收纳在这里。</Text></View>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}><Action label="导入 Codex 账户" quiet onPress={() => open("import")} /><Action label="添加 API Key" quiet onPress={() => open("add")} /><Action label="登录 Codex" onPress={() => open("oauth")} /></View>
              </View>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
                <View style={{ flex: 1, minWidth: 230 }}><Input value={query()} onChange={({ value }) => query.set(value)} placeholder="搜索名称、邮箱、模型或备注" style={{ minHeight: 40, paddingHorizontal: 12, borderWidth: 1, borderColor: line, borderRadius: 10, backgroundColor: "#ffffff", color: ink }} /></View>
                {[["", "全部协议"], ["openai", "OpenAI"], ["anthropic", "Claude"], ["gemini", "Gemini"]].map(([id, label]) => <Action label={label} quiet selected={protocol() === id} onPress={() => protocol.set(id)} />)}
                {[["", "全部状态"], ["enabled", "已启用"], ["disabled", "已停用"]].map(([id, label]) => <Action label={label} quiet selected={status() === id} onPress={() => status.set(id)} />)}
                <Text style={{ color: muted, fontSize: 12 }}>显示 {shown().length} / {accounts().length}</Text>
              </View>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "stretch", gap: 12 }}>
                <Each of={shown()}>{(account) => <AccountCard account={account()} api={props.api} refresh={refresh} notify={notice.set} edit={(value) => open("oauth", value)} remove={(value) => open("delete", value)} />}</Each>
                <If when={shown().length === 0}><Empty title={accounts().length ? "没有找到匹配账户" : "从第一个账户开始"} detail="添加 API Key 进行中转，或登录 Codex 管理订阅。" /></If>
              </View>
              <Text style={{ color: muted, fontSize: 12 }}>订阅额度仅在你主动查询时更新；登录和浏览页面不会发送推理请求。</Text>
            </View>
          </If>
          <If when={view() === "usage"}><Usage api={props.api} accounts={accounts()} revision={revision()} /></If>
          <If when={view() === "proxy"}><Proxy capabilities={capabilities()} count={routable()} serviceOrigin={props.serviceOrigin} /></If>
          <Text style={{ color: muted, fontSize: 12 }}>{notice()}</Text>
          <View style={{ height: 20 }} />
        </View>
      </Scroll>
      <If when={modal() === "add"}><AccountForm api={props.api} close={() => modal.set("")} saved={saved} /></If>
      <If when={modal() === "import"}><ImportForm api={props.api} close={() => modal.set("")} saved={saved} /></If>
      <If when={modal() === "oauth"}><OAuthForm api={props.api} account={target()} close={() => modal.set("")} saved={saved} /></If>
      <If when={modal() === "delete" && !!target()}><DeleteForm api={props.api} account={target()!} close={() => modal.set("")} saved={saved} /></If>
    </View>
  );
}

function Metric(props: { label: string; value: number | null; detail: string }) {
  return <View style={{ flexGrow: 1, minWidth: 170, padding: 15, gap: 7, borderWidth: 1, borderColor: line, borderRadius: 14, backgroundColor: "#ffffff" }}><Text style={{ color: muted, fontSize: 12 }}>{props.label}</Text><Text style={{ color: ink, fontSize: 24, fontWeight: "700" }}>{number(props.value)}</Text><Text style={{ color: muted, fontSize: 11 }}>{props.detail}</Text></View>;
}

function Empty(props: { title: string; detail: string }) {
  return <View style={{ flexGrow: 1, minWidth: 280, padding: 30, gap: 8, alignItems: "center", justifyContent: "center", borderWidth: 1, borderColor: line, borderRadius: 14, backgroundColor: "#ffffff" }}><Text style={{ color: ink, fontSize: 17, fontWeight: "700" }}>{props.title}</Text><Text style={{ color: muted, fontSize: 13 }}>{props.detail}</Text></View>;
}

function AccountCard(props: { account: Account; api: Api; refresh: () => Promise<void>; notify: (value: string) => void; edit: (account: Account) => void; remove: (account: Account) => void }) {
  const busy = signal(false);
  const account = props.account;
  const isOAuth = oauth(account);
  const run = async (path: string, method = "POST", body = "{}") => {
    busy.set(true);
    try { await props.api(path, { method, body }); await props.refresh(); }
    catch (cause) { props.notify(errorText(cause)); }
    finally { busy.set(false); }
  };
  return <View style={{ flexGrow: 1, flexBasis: 300, maxWidth: 520, padding: 16, gap: 10, borderWidth: 1, borderColor: line, borderRadius: 15, backgroundColor: account.enabled ? "#ffffff" : "#f0eef3" }}>
    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}><Text style={{ color: purple, fontSize: 12, fontWeight: "700" }}>{isOAuth ? "CODEX SUBSCRIPTION" : providerName(account.protocol).toUpperCase()}</Text><Tag text={account.enabled ? (isOAuth ? "账户管理" : "已启用") : "已停用"} /></View>
    <Text style={{ color: ink, fontSize: 18, fontWeight: "700" }}>{account.name}</Text>
    <Text style={{ color: muted, fontSize: 12 }}>{isOAuth ? (account.codex?.email ?? "邮箱未知") : providerName(account.protocol)}　·　{isOAuth ? (account.codex?.plan_type ?? "套餐未知") : "API Key"}</Text>
    <Text style={{ color: muted, fontSize: 13 }}>{account.note || (isOAuth ? "Codex 订阅账户" : "用于同协议原生 API 转发")}</Text>
    <View style={{ padding: 12, gap: 8, borderRadius: 10, backgroundColor: bg }}>
      <If when={!isOAuth}><Text style={{ color: muted, fontSize: 11 }}>接入模型</Text><Text style={{ color: ink, fontSize: 13 }}>{account.models.join(" · ") || "未配置模型"}</Text><Text style={{ color: muted, fontSize: 11 }}>{account.base_url}</Text></If>
      <If when={isOAuth}><Quota account={account} /></If>
    </View>
    <Text style={{ color: muted, fontSize: 11 }}>{isOAuth ? "Codex 订阅凭据仅用于账户管理" : account.enabled ? "参与 API 中转" : "已从中转池停用"}</Text>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 7 }}>
      <If when={isOAuth}><Action label="查询额度" quiet disabled={busy()} onPress={() => void run(`/accounts/${encodeURIComponent(account.id)}/quota`)} /><Action label="重新授权" quiet disabled={busy()} onPress={() => props.edit(account)} /><Action label="刷新凭据" quiet disabled={busy()} onPress={() => void run(`/accounts/${encodeURIComponent(account.id)}/refresh`)} /></If>
      <Action label={account.enabled ? "停用" : "启用"} quiet disabled={busy()} onPress={() => void run(`/accounts/${encodeURIComponent(account.id)}`, "PATCH", JSON.stringify({ enabled: !account.enabled }))} />
      <Action label="删除" danger disabled={busy()} onPress={() => props.remove(account)} />
    </View>
  </View>;
}

function Quota(props: { account: Account }) {
  const quota = props.account.quota;
  if (!quota) return <Text style={{ color: muted, fontSize: 12 }}>额度尚未查询；主动查询后显示订阅用量。</Text>;
  const windows: { label: string; value?: QuotaWindow }[] = [];
  const add = (label: string, limit?: RateLimit) => {
    if (limit?.primary_window) windows.push({ label: `${label} · ${windowName(limit.primary_window)}`, value: limit.primary_window });
    if (limit?.secondary_window) windows.push({ label: `${label} · ${windowName(limit.secondary_window)}`, value: limit.secondary_window });
  };
  add("调用", quota.rate_limit); add("代码审查", quota.code_review_rate_limit);
  for (const entry of quota.additional_rate_limits ?? []) add(entry.name ?? "附加额度", entry.rate_limit);
  return <View style={{ gap: 6 }}><Each of={windows}>{(item) => <Text style={{ color: ink, fontSize: 12 }}>{item().label}: {item().value?.used_percent == null ? "未知" : `${item().value?.used_percent}% 已用`}</Text>}</Each><Text style={{ color: muted, fontSize: 10 }}>查询于 {new Date(quota.observed_at).toLocaleString("zh-CN")}</Text></View>;
}
function windowName(window: QuotaWindow) { return window.limit_window_seconds === 18000 ? "5 小时" : window.limit_window_seconds === 604800 ? "7 天" : window.limit_window_seconds == null ? "窗口未知" : `${window.limit_window_seconds} 秒`; }

function Modal(props: { title: string; close: () => void; children: JSX.Element }) {
  return <View style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, zIndex: 100, alignItems: "center", justifyContent: "center", padding: 16, backgroundColor: "#17131c88" }}>
    <View style={{ width: "100%", maxWidth: 580, maxHeight: "90%", padding: 20, gap: 14, borderRadius: 18, backgroundColor: "#ffffff", borderWidth: 1, borderColor: line }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}><Text style={{ color: ink, fontSize: 19, fontWeight: "700" }}>{props.title}</Text><Action label="关闭" quiet onPress={props.close} /></View>
      {props.children}
    </View>
  </View>;
}

function AccountForm(props: { api: Api; close: () => void; saved: () => Promise<void> }) {
  const name = signal(""); const protocol = signal<Protocol>("openai"); const base = signal("https://api.openai.com/v1"); const secret = signal(""); const models = signal(""); const note = signal(""); const error = signal(""); const busy = signal(false);
  const save = async () => {
    error.set(""); busy.set(true);
    try {
      await props.api("/accounts", { method: "POST", body: JSON.stringify({ name: name(), protocol: protocol(), base_url: base(), api_key: secret(), models: [...new Set(models().split(",").map((value) => value.trim()).filter(Boolean))], note: note() }) });
      secret.set(""); await props.saved();
    } catch (cause) { error.set(errorText(cause)); }
    finally { busy.set(false); }
  };
  return <Modal title="添加 API Key 账户" close={props.close}><Scroll style={{ maxHeight: 560 }}><View style={{ gap: 12 }}>
    <Field label="账户名称（必填）" value={name()} onChange={(value) => name.set(value)} maxLength={200} />
    <Label>协议</Label><View style={{ flexDirection: "row", gap: 8 }}>{([["openai", "OpenAI"], ["anthropic", "Claude"], ["gemini", "Gemini"]] as [Protocol, string][]).map(([id, label]) => <Action label={label} quiet selected={protocol() === id} onPress={() => { protocol.set(id); base.set(id === "openai" ? "https://api.openai.com/v1" : id === "anthropic" ? "https://api.anthropic.com/v1" : "https://generativelanguage.googleapis.com/v1beta"); }} />)}</View>
    <Field label="上游基础地址（包含版本路径）" value={base()} onChange={(value) => base.set(value)} />
    <Field label="API Key（必填）" value={secret()} onChange={(value) => secret.set(value)} secret />
    <Field label="模型 ID（逗号分隔）" value={models()} onChange={(value) => models.set(value)} placeholder="model-a, model-b" />
    <Field label="备注" value={note()} onChange={(value) => note.set(value)} maxLength={1000} />
    <Text style={{ color: "#bc3f4f", fontSize: 12 }}>{error()}</Text><View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}><Action label="取消" quiet disabled={busy()} onPress={props.close} /><Action label={busy() ? "正在保存…" : "保存账户"} disabled={busy()} onPress={() => void save()} /></View>
  </View></Scroll></Modal>;
}

function ImportForm(props: { api: Api; close: () => void; saved: () => Promise<void> }) {
  const name = signal(""); const note = signal(""); const raw = signal(""); const error = signal(""); const busy = signal(false);
  const chooseFile = async () => {
    error.set("");
    try {
      const [picked] = await Picker.pickFiles({ multiple: false, filters: [{ name: "JSON", extensions: ["json"] }], maxSize: 128 * 1024 });
      if (!picked) return;
      if (!picked.file) { error.set("凭据 JSON 不能超过 128 KiB。"); return; }
      raw.set(await picked.file.text());
    } catch (cause) { error.set(errorText(cause)); }
  };
  const save = async () => {
    error.set("");
    if (new TextEncoder().encode(raw()).length > 128 * 1024) { error.set("凭据 JSON 不能超过 128 KiB。"); return; }
    let credentials: unknown;
    try { credentials = JSON.parse(raw()); } catch { error.set("无法读取凭据 JSON，请检查内容格式。"); return; }
    busy.set(true);
    try { await props.api("/accounts/import/codex", { method: "POST", body: JSON.stringify({ name: name(), note: note(), credentials }) }); raw.set(""); await props.saved(); }
    catch (cause) { error.set(errorText(cause)); }
    finally { busy.set(false); }
  };
  return <Modal title="导入 Codex 订阅账户" close={props.close}><Scroll style={{ maxHeight: 560 }}><View style={{ gap: 12 }}>
    <Text style={{ color: muted, fontSize: 12 }}>粘贴官方 auth.json 或旧版 type=codex JSON（最大 128 KiB）。凭据会加密保存，不会发送推理请求。</Text>
    <Field label="账户名称" value={name()} onChange={(value) => name.set(value)} maxLength={200} />
    <Label>凭据 JSON</Label><View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}><Action label="选择 JSON 文件" quiet onPress={() => void chooseFile()} /><Text style={{ color: muted, fontSize: 12 }}>{raw() ? `${new TextEncoder().encode(raw()).length.toLocaleString()} bytes 已载入` : "也可以直接粘贴内容"}</Text></View>
    <Field label="粘贴或编辑凭据 JSON" value={raw()} onChange={(value) => raw.set(value)} multiline placeholder="粘贴完整 JSON" />
    <Field label="备注" value={note()} onChange={(value) => note.set(value)} maxLength={1000} />
    <Text style={{ color: "#bc3f4f", fontSize: 12 }}>{error()}</Text><View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}><Action label="取消" quiet disabled={busy()} onPress={props.close} /><Action label={busy() ? "正在导入…" : "加密导入账户"} disabled={busy() || !name().trim() || !raw().trim()} onPress={() => void save()} /></View>
  </View></Scroll></Modal>;
}

function OAuthForm(props: { api: Api; account?: Account; close: () => void; saved: () => Promise<void> }) {
  const name = signal(props.account?.name ?? ""); const loopback = signal(true); const session = signal<Session | undefined>(undefined); const url = signal(""); const callback = signal(""); const error = signal(""); const busy = signal(false); const copied = signal(false);
  const start = async () => {
    error.set(""); busy.set(true);
    try {
      const started = await props.api<Session>("/oauth/codex", { method: "POST", body: JSON.stringify({ name: name(), loopback: loopback(), account_id: props.account?.id ?? null }) });
      const parsed = new URL(started.authorization_url ?? "");
      if (parsed.origin !== "https://auth.openai.com" || parsed.pathname !== "/oauth/authorize") throw new Error("授权链接来源不正确，请检查服务。");
      session.set(started); url.set(parsed.href); void poll(started.id);
    } catch (cause) { error.set(errorText(cause)); }
    finally { busy.set(false); }
  };
  const poll = async (id: string) => {
    setTimeout(async () => {
      if (session()?.id !== id || session()?.status !== "pending") return;
      try { const updated = await props.api<Session>(`/oauth/codex/${encodeURIComponent(id)}`); session.set(updated); if (updated.status === "pending" || updated.status === "exchanging") void poll(id); else if (updated.status === "succeeded") await props.saved(); }
      catch (cause) { error.set(errorText(cause)); }
    }, 1500);
  };
  const submitCallback = async () => {
    if (!session()) return;
    busy.set(true); error.set("");
    try { const updated = await props.api<Session>(`/oauth/codex/${encodeURIComponent(session()!.id)}/callback`, { method: "POST", body: JSON.stringify({ callback_url: callback() }) }); session.set(updated); if (updated.status === "succeeded") await props.saved(); }
    catch (cause) { error.set(errorText(cause)); }
    finally { busy.set(false); }
  };
  const cancel = async () => {
    const current = session();
    if (current && (current.status === "pending" || current.status === "exchanging")) {
      try { await props.api(`/oauth/codex/${encodeURIComponent(current.id)}`, { method: "DELETE" }); }
      catch (cause) { error.set(`取消尚未确认：${errorText(cause)}`); return; }
    }
    props.close();
  };
  const statusText = () => ({ pending: "等待浏览器授权…", exchanging: "正在校验授权并保存账户…", succeeded: "授权成功，账户已保存。", failed: "授权未完成。", cancelled: "授权已取消。", expired: "授权已过期，请重新发起。" }[session()?.status ?? "pending"]);
  return <Modal title={props.account ? "重新授权 Codex 账户" : "登录 Codex"} close={() => void cancel()}><Scroll style={{ maxHeight: 560 }}><View style={{ gap: 12 }}>
    <Text style={{ color: muted, fontSize: 12 }}>在浏览器完成官方授权。本机服务可自动接收回调；远程服务请粘贴完整回调地址。登录只保存账户，不发送推理请求。</Text>
    <Field label="账户名称" value={name()} onChange={(value) => name.set(value)} maxLength={200} />
    <Action label={loopback() ? "本机自动回调：开启" : "本机自动回调：关闭"} quiet selected={loopback()} onPress={() => loopback.update((value) => !value)} />
    <Action label={busy() ? "正在处理…" : "生成授权链接"} disabled={busy() || !name().trim() || !!session()} onPress={() => void start()} />
    <If when={url().length > 0}><View style={{ padding: 12, gap: 10, borderRadius: 12, backgroundColor: bg }}>
      <Text style={{ color: ink, fontSize: 14, fontWeight: "700" }}>在浏览器中授权</Text>
      <Action label="打开官方授权页面" onPress={() => void openUrl(url())} />
      <Field label="授权链接（可复制）" value={url()} onChange={() => {}} />
      <Action label={copied() ? "已复制链接" : "复制授权链接"} quiet onPress={() => { void Clipboard.writeText(url()); copied.set(true); }} />
      <If when={session()?.status === "pending"}><Text style={{ color: muted, fontSize: 12 }}>若 localhost 页面无法打开，粘贴浏览器地址栏中的完整回调地址。</Text><Field label="完整回调地址" value={callback()} onChange={(value) => callback.set(value)} /><Action label="提交回调" quiet disabled={busy() || !callback().trim()} onPress={() => void submitCallback()} /></If>
    </View></If>
    <Text style={{ color: purple, fontSize: 13 }}>{session() ? statusText() : ""}</Text><Text style={{ color: "#bc3f4f", fontSize: 12 }}>{error()}</Text><Action label={session()?.status === "succeeded" ? "关闭" : "取消授权"} quiet onPress={() => void cancel()} />
  </View></Scroll></Modal>;
}

function DeleteForm(props: { api: Api; account: Account; close: () => void; saved: () => Promise<void> }) {
  const error = signal(""); const busy = signal(false);
  const remove = async () => { busy.set(true); error.set(""); try { await props.api(`/accounts/${encodeURIComponent(props.account.id)}`, { method: "DELETE" }); await props.saved(); } catch (cause) { error.set(errorText(cause)); } finally { busy.set(false); } };
  return <Modal title="删除账户？" close={props.close}><View style={{ gap: 12 }}><Text style={{ color: muted, fontSize: 14 }}>即将删除「{props.account.name}」。凭据将被移除，历史调用记录保留。</Text><Text style={{ color: "#bc3f4f", fontSize: 12 }}>{error()}</Text><View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}><Action label="取消" quiet onPress={props.close} /><Action label={busy() ? "正在删除…" : "确认删除"} danger disabled={busy()} onPress={() => void remove()} /></View></View></Modal>;
}

function Usage(props: { api: Api; accounts: Account[]; revision: number }) {
  const days = signal("7"); const group = signal("auth_file"); const summary = signal<Summary | undefined>(undefined);
  const activity = signal<{ days: { key: string; requests: number }[]; total: number; active: number; peak: number } | undefined>(undefined);
  const selectedDay = signal("");
  const loadActivity = async () => {
    const dayMs = 86400000;
    const now = Date.now();
    const today = Math.floor(now / dayMs) * dayMs;
    const start = today - 89 * dayMs;
    const query = new URLSearchParams({ from: String(start), to: String(now), group_by: "day" });
    try {
      const value = await props.api<Summary>(`/usage/summary?${query}`);
      const counts = new Map(value.rows.map((row) => [row.key, row.requests]));
      const rows = Array.from({ length: 90 }, (_, index) => {
        const key = new Date(start + index * dayMs).toISOString().slice(0, 10);
        return { key, requests: counts.get(key) ?? 0 };
      });
      activity.set({ days: rows, total: rows.reduce((sum, row) => sum + row.requests, 0), active: rows.filter((row) => row.requests > 0).length, peak: Math.max(0, ...rows.map((row) => row.requests)) });
      selectedDay.set(rows.at(-1)?.key ?? "");
    } catch { activity.set({ days: [], total: 0, active: 0, peak: 0 }); }
  };
  const load = async () => {
    const query = new URLSearchParams({ from: String(Date.now() - Number(days()) * 86400000), to: String(Date.now()), group_by: group() });
    summary.set(undefined);
    try { summary.set(await props.api<Summary>(`/usage/summary?${query}`)); } catch { summary.set({ rows: [], totals: { requests: 0, total_tokens: null, unmetered_requests: 0 } }); }
  };
  effect(() => {
    props.revision;
    void load();
    void loadActivity();
  });
  const label = (key: string) => group() === "auth_file" ? (props.accounts.find((account) => account.id === key)?.name ?? key) : key;
  return <View style={{ padding: 16, gap: 14, borderWidth: 1, borderColor: line, borderRadius: 14, backgroundColor: "#ffffff" }}>
    <View style={{ padding: 14, gap: 12, borderRadius: 12, backgroundColor: "#f6f4fb" }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", gap: 8 }}><View style={{ gap: 4 }}><Text style={{ color: ink, fontSize: 17, fontWeight: "700" }}>调用活跃度</Text><Text style={{ color: muted, fontSize: 12 }}>近 90 天 · UTC</Text></View><Text style={{ color: muted, fontSize: 12 }}>{activity() ? `${number(activity()!.total)} 次 · ${activity()!.active} 个活跃日 · 峰值 ${number(activity()!.peak)}` : "正在读取…"}</Text></View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}><Each of={activity()?.days ?? []}>{(day) => {
        const peak = activity()?.peak ?? 0;
        const count = day().requests;
        const level = count === 0 ? 0 : Math.max(1, Math.ceil(count / Math.max(peak, 1) * 4));
        const colors = ["#e9e6ef", "#d9d1fa", "#b8aaf4", "#927de8", "#6654c8"];
        return <Button accessibilityLabel={`${day().key}，${count} 次请求`} selected={selectedDay() === day().key} onPress={() => selectedDay.set(day().key)} style={{ width: 11, height: 11, padding: 0, borderRadius: 3, backgroundColor: colors[level] }} />;
      }}</Each></View>
      <Text style={{ color: muted, fontSize: 12 }}>{selectedDay() ? `${selectedDay()}：${number(activity()?.days.find((day) => day.key === selectedDay())?.requests)} 次请求` : "选中日期查看请求数"}</Text>
    </View>
    <View style={{ gap: 5 }}><Text style={{ color: ink, fontSize: 20, fontWeight: "700" }}>用量明细</Text><Text style={{ color: muted, fontSize: 13 }}>按账户、模型、协议或日期查看服务记录。</Text></View>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}><Action label="24 小时" quiet selected={days() === "1"} onPress={() => { days.set("1"); void load(); }} /><Action label="7 天" quiet selected={days() === "7"} onPress={() => { days.set("7"); void load(); }} /><Action label="30 天" quiet selected={days() === "30"} onPress={() => { days.set("30"); void load(); }} />{[["auth_file", "账户"], ["model", "模型"], ["provider", "协议"], ["day", "日期 UTC"]].map(([id, name]) => <Action label={name} quiet selected={group() === id} onPress={() => { group.set(id); void load(); }} />)}</View>
    <Text style={{ color: muted, fontSize: 12 }}>仅统计此服务记录的调用；缺失用量保持未知，费用尚未接入。</Text>
    <Scroll horizontal><View style={{ minWidth: 700 }}>
      <View style={{ flexDirection: "row", paddingVertical: 9, borderBottomWidth: 1, borderColor: line }}><Text style={{ flex: 2, color: muted, fontSize: 11 }}>分组</Text><Text style={{ flex: 1, color: muted, fontSize: 11 }}>请求</Text><Text style={{ flex: 1, color: muted, fontSize: 11 }}>成功</Text><Text style={{ flex: 1, color: muted, fontSize: 11 }}>输入 Token</Text><Text style={{ flex: 1, color: muted, fontSize: 11 }}>输出 Token</Text><Text style={{ flex: 1, color: muted, fontSize: 11 }}>未知用量</Text></View>
      <Each of={summary()?.rows ?? []}>{(row) => <View style={{ flexDirection: "row", paddingVertical: 10, borderBottomWidth: 1, borderColor: line }}><Text style={{ flex: 2, color: ink, fontSize: 12 }}>{label(row().key)}</Text><Text style={{ flex: 1, color: ink, fontSize: 12 }}>{number(row().requests)}</Text><Text style={{ flex: 1, color: ink, fontSize: 12 }}>{number(row().successes)}</Text><Text style={{ flex: 1, color: ink, fontSize: 12 }}>{number(row().input_tokens)}</Text><Text style={{ flex: 1, color: ink, fontSize: 12 }}>{number(row().output_tokens)}</Text><Text style={{ flex: 1, color: ink, fontSize: 12 }}>{number(row().unmetered_requests)}</Text></View>}</Each>
    </View></Scroll>
    <If when={summary()?.rows.length === 0}><Text style={{ color: muted, fontSize: 13 }}>这里还很安静。经此服务调用模型后，用量记录会显示在这里。</Text></If>
  </View>;
}

function Proxy(props: { capabilities?: Capabilities; count: number; serviceOrigin: SignalValue<string> }) {
  const origin = signal(props.serviceOrigin());
  const copyStatus = signal("");
  effect(() => {
    if (platform.os !== "web") { origin.set(props.serviceOrigin()); return; }
    void fetch("/healthz", { cache: "no-store" })
      .then((response) => origin.set(new URL(response.url).origin))
      .catch(() => origin.set(""));
  });
  const capabilities = props.capabilities;
  const items: [string, boolean | undefined][] = [["流式响应", capabilities?.streaming], ["OAuth 账户代理", capabilities?.oauth_proxy], ["跨协议转换", capabilities?.cross_protocol_translation], ["WebSocket", capabilities?.websocket]];
  const routes = ["/v1/chat/completions", "/v1/responses", "/v1/messages", "/v1/messages/count_tokens", "/v1beta/models/{model}:generateContent", "/v1beta/models/{model}:streamGenerateContent", "/v1beta/models/{model}:countTokens", "/v1/models"];
  return <View style={{ padding: 18, gap: 14, borderWidth: 1, borderColor: line, borderRadius: 14, backgroundColor: "#ffffff" }}>
    <Text style={{ color: ink, fontSize: 20, fontWeight: "700" }}>一个入口，连接你的应用。</Text>
    <Text style={{ color: muted, fontSize: 13 }}>已启用的 API Key 账户参与轮询；服务只声明实际实现的能力。</Text>
    <View style={{ padding: 14, gap: 8, borderRadius: 12, backgroundColor: bg }}><Text style={{ color: muted, fontSize: 12 }}>OpenAI 兼容 Base URL</Text><Text style={{ color: ink, fontSize: 15, fontWeight: "600" }}>{origin() ? `${origin()}/v1` : "正在读取服务地址…"}</Text><Text style={{ color: muted, fontSize: 12 }}>使用服务配置中的 CPA_PROXY_KEY。管理密钥仅用于账户管理。</Text><Text style={{ color: purple, fontSize: 12 }}>{copyStatus()}</Text></View>
    <Text style={{ color: ink, fontSize: 15, fontWeight: "700" }}>中转能力 · {props.count} 个可中转账户</Text>
    <Each of={items}>{(item) => <View style={{ flexDirection: "row", justifyContent: "space-between", paddingVertical: 8, borderBottomWidth: 1, borderColor: line }}><Text style={{ color: ink, fontSize: 13 }}>{item()[0]}</Text><Text style={{ color: item()[1] ? "#25875b" : muted, fontSize: 13 }}>{item()[1] == null ? "未知" : item()[1] ? "已支持" : "迁移中"}</Text></View>}</Each>
    <Text style={{ color: ink, fontSize: 15, fontWeight: "700" }}>原生 API 路由</Text><Each of={routes}>{(route) => <Text style={{ color: muted, fontSize: 12, paddingVertical: 3 }}>{route()}</Text>}</Each>
    <Text style={{ color: muted, fontSize: 12 }}>请求不会自动执行；页面不会发送测试请求或消耗模型额度。</Text>
  </View>;
}

mount(() => platform.os === "web" ? <App /> : <Window id="main">{App}</Window>);
