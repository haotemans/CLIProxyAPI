Warning: truncated output (original token count: 10679)
Total output lines: 486

import { Clipboard, effect, mount, openUrl, Picker, platform, Scroll, signal, Text, View, type JSX } from "nsh";
import { Button, Input } from "nsh/base";
import { Window } from "nsh/desktop";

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

function apiFor(key: () => string): Api {
  return async <T,>(path: string, options: RequestInit = {}) => {
    const origin = platform.os === "web" ? "" : "http://127.0.0.1:8318";
    const response = await fetch(`${origin}/api/v1${path}`, {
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
  const api = apiFor(() => key());
  const login = async () => {
    error.set(""); busy.set(true);
    try { await api<{ accounts: Account[] }>("/accounts"); connected.set(true); }
    catch (cause) { error.set(errorText(cause)); }
    finally { busy.set(false); }
  };
  return <View style={{ flex: 1, backgroundColor: bg }}>
    <If when={!connected()}><Login keyValue={key} busy={busy} error={error} login={login} /></If>
    <If when={connected()}><Workspace api={api} logout={() => { key.set(""); connected.set(false); }} /></If>
  </View>;
}

function Login(props: { keyValue: SignalValue<string>; busy: SignalValue<boolean>; error: SignalValue<string>; login: () => Promise<void> }) {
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
            <Action label={props.busy() ? "正在连接…" : "进入工作台"} disabled={props.busy() || !props.keyValue().trim()} onPress={() => void props.login()} />
            <Text style={{ color: "#bc3f4f", fontSize: 13 }}>{props.error()}</Text>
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

function Workspace(props: { api: Api; logout: () => void }) {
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
  const routable = () => accounts().filter((account) => account.enabled && !oauth(account)).len…5679 tokens truncated…}</Text><Text style={{ color: "#bc3f4f", fontSize: 12 }}>{error()}</Text><Action label={session()?.status === "succeeded" ? "关闭" : "取消授权"} quiet onPress={() => void cancel()} />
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

function Proxy(props: { capabilities?: Capabilities; count: number }) {
  const origin = signal(platform.os === "web" ? "" : "http://127.0.0.1:8318");
  const copyStatus = signal("");
  effect(() => {
    if (platform.os !== "web") return;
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
