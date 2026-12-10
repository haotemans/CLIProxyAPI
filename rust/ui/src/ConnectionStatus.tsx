import { useEffect, useState } from "react";
import { Boxes, Route, Terminal } from "lucide-react";
import type { LauncherSelection } from "./LaunchDialog";
import { channelNames, type Account, type Api } from "./types";

interface RouteEvent {
  ts: number;
  auth_file: string;
  model: string;
  status: string;
}

export function ConnectionStatus({ api, revision, launch, accounts, routable }: {
  api: Api;
  revision: number;
  launch?: LauncherSelection;
  accounts: Account[];
  routable: Account[];
}) {
  const [result, setResult] = useState<{ revision: number; event?: RouteEvent; failed?: true }>();
  useEffect(() => {
    const controller = new AbortController();
    void api<{ rows: RouteEvent[] }>("/usage/events?page_size=1", { signal: controller.signal })
      .then(({ rows }) => {
        if (!controller.signal.aborted) setResult({ revision, event: rows[0] });
      })
      .catch(() => {
        if (!controller.signal.aborted) setResult({ revision, failed: true });
      });
    return () => controller.abort();
  }, [api, revision]);

  const current = result?.revision === revision ? result : undefined;
  const route = current?.event;
  const account = route && accounts.find(item => item.id === route.auth_file);
  const configured = routable.filter(item => item.models.length > 0);
  const modelCount = new Set(configured.flatMap(item => item.models)).size;
  const clientLabel = launch?.client === "codex" ? "Codex" : "Antigravity CLI";
  const loginLabel = launch?.mode === "api-key" ? "API Key" : launch?.client === "codex" ? "ChatGPT 登录" : "Google 登录";
  const status = route?.status === "ok" ? "成功" : route?.status === "error" ? "失败" : route?.status === "cancelled" ? "取消" : "状态未知";

  return <section className="route-status" aria-label="启动与中转">
    <div className="route-status-tiles">
      <div className="route-status-tile">
        <Terminal size={18} aria-hidden="true" />
        <div>
          <span>最近下载的启动配置</span>
          <strong>{launch ? [clientLabel, launch.profile, loginLabel].filter(Boolean).join(" · ") : "未下载启动脚本"}</strong>
          {launch && <small>运行与模型以客户端为准（/model）</small>}
        </div>
      </div>
      <div className="route-status-tile">
        <Route size={18} aria-hidden="true" />
        <div>
          <span>最近中转 · 24 小时</span>
          <strong>{route ? account?.name ?? "账号已移除或不可见" : !current ? "正在读取" : current.failed ? "记录暂不可读" : "还没有记录"}</strong>
          {route && <small>
            <code>{route.model || "模型未知"}</code> · {status} · <time dateTime={new Date(route.ts).toISOString()}>{new Date(route.ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}</time>
          </small>}
        </div>
      </div>
    </div>
    <details className="route-status-models">
      <summary><Boxes size={16} aria-hidden="true" /> 中转模型 <span>{modelCount}</span></summary>
      {configured.length ? <>
        <p>已启用账号的配置清单，未验证上游权限。</p>
        <ul>{configured.map(item => <li key={item.id}>
          <strong>{channelNames[item.display_channel ?? item.protocol]} · {item.name}</strong>
          <div>{[...new Set(item.models)].map(model => <code key={model}>{model}</code>)}</div>
        </li>)}</ul>
      </> : <p>还没有为启用的 API Key 配置模型。</p>}
    </details>
  </section>;
}
