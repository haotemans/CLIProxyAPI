export const channelNames = {
  antigravity: "Antigravity",
  codex: "Codex",
  xai: "Grok Build",
  openai: "OpenAI",
  anthropic: "Claude",
  gemini: "Gemini",
};
export type Channel = keyof typeof channelNames;
export const channelOrder = Object.keys(channelNames) as Channel[];
export type AccountKind = "oauth" | "api_key" | "unknown";
export const accountKindNames: Record<AccountKind, string> = {
  oauth: "OAuth 账号",
  api_key: "API Key 接入",
  unknown: "待确认接入方式",
};
export type Protocol = "openai" | "anthropic" | "gemini";
export interface QuotaWindow {
  used_percent: number | null;
  limit_window_seconds: number | null;
  reset_at: number | null;
}
export interface RateLimit {
  primary_window?: QuotaWindow;
  secondary_window?: QuotaWindow;
  allowed?: boolean;
  limit_reached?: boolean;
}
export interface Quota {
  observed_at: number;
  rate_limit?: RateLimit;
  code_review_rate_limit?: RateLimit;
  additional_rate_limits?: { name?: string; rate_limit?: RateLimit }[];
}
export interface Account {
  id: string;
  name: string;
  note: string;
  protocol: Protocol;
  display_channel?: Channel | null;
  base_url: string;
  models: string[];
  enabled: boolean;
  in_pool: boolean;
  credential_kind: "api_key" | "codex_oauth";
  codex?: { email?: string; plan_type?: string; expires_at?: number | null };
  quota?: Quota;
}
export interface LegacyAccount {
  provider: "antigravity" | "anthropic" | "gemini";
  kind?: AccountKind;
  name: string;
  email?: string | null;
  enabled: boolean;
}
export interface LegacyInventory {
  configured: boolean;
  accounts: LegacyAccount[];
  skipped: number;
}
export interface Bucket {
  key: string;
  requests: number;
  successes: number;
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  unmetered_requests: number;
}
export interface Summary {
  rows: Bucket[];
  totals: {
    requests: number;
    total_tokens: number | null;
    unmetered_requests: number;
  };
}
export interface Capabilities {
  protocols: string[];
  streaming: boolean;
  oauth_proxy: boolean;
  pinned_api?: boolean;
  session_affinity?: boolean;
  cross_protocol_translation: boolean;
  websocket: boolean;
}
export interface LoginSession {
  id: string;
  status:
    | "pending"
    | "exchanging"
    | "succeeded"
    | "failed"
    | "cancelled"
    | "expired";
  expires_at: number;
  account_id?: string;
  error?: string;
}
export interface StartedLogin extends LoginSession {
  authorization_url: string;
  redirect_uri: string;
  loopback: boolean;
}
export type Api = <T>(path: string, options?: RequestInit) => Promise<T>;
export const formatNumber = (value: number | null | undefined) =>
  value == null ? "未知" : value.toLocaleString("zh-CN");
export const message = (error: unknown) =>
  error instanceof Error ? error.message : "操作失败，请重试。";
export const providerNames: Record<Protocol, string> = {
  openai: "OpenAI",
  anthropic: "Claude",
  gemini: "Gemini",
};
export const isOAuth = (account: Account) =>
  account.credential_kind === "codex_oauth";
export function makeApi(key: string): Api {
  return async <T>(path: string, options: RequestInit = {}): Promise<T> => {
    const response = await fetch(`/api/v1${path}`, {
      ...options,
      credentials: "omit",
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
    });
    if (!response.ok) {
      const value = (await response.json().catch(() => null)) as {
        error?: { message?: string };
      } | null;
      throw new Error(
        value?.error?.message ?? `请求失败（${response.status}）`,
      );
    }
    return response.status === 204
      ? (undefined as T)
      : (response.json() as Promise<T>);
  };
}
