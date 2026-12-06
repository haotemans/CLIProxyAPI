import { useEffect, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';

type Account = { name: string; provider: string | null; auth_index: string | null;
  status: string | null; disabled: boolean | null; runtime_only: boolean };
type Upstream = { name: string; disabled: boolean };
type Strategy = { value: string; etag: string | null };
const labels: Record<string, string> = {
  core_key_not_configured: '未设置本地管理密钥。请按文档启动管理端。',
  core_unreachable: '连接不到本机 CLIProxyAPI 服务。',
  core_auth_failed: 'CLIProxyAPI 未接受管理密钥。',
  state_changed_refresh: '设置已变化，请刷新后重试。',
  core_rejected_request: 'CLIProxyAPI 拒绝了操作，请检查原管理面板。',
  invalid_upstream_url: '上游地址必须是 HTTPS URL，不能附带登录信息、查询参数或锚点。',
  invalid_upstream_fields: '请检查渠道名称、模型、别名和 API 密钥。',
  upstream_name_exists: '已有同名渠道。',
  existing_upstream_keys_not_verified: '无法确认现有渠道密钥完整。为防止覆盖，请用原管理面板添加。',
};
let localSession: Promise<string> | undefined;
async function api<T>(path: string, method = 'GET', data?: unknown): Promise<T> {
  localSession ??= fetch('/api/session', { cache: 'no-store' }).then(async res => {
    if (!res.ok) throw new Error('不能建立本地连接，请重启应用。');
    return (await res.json() as { session: string }).session;
  }).catch(e => { localSession = undefined; throw e; });
  const headers = new Headers({ 'x-router-session': await localSession });
  if (data !== undefined) headers.set('content-type', 'application/json');
  const res = await fetch('/api/' + path, { method, headers, body: data === undefined ? undefined : JSON.stringify(data) });
  if (!res.ok) {
    const payload = await res.json().catch(() => ({})) as { error?: string };
    throw new Error(labels[payload.error ?? ''] ?? '操作未完成，请刷新后重试。');
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}

function App() {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [routes, setRoutes] = useState<Upstream[]>([]);
  const [strategy, setStrategy] = useState<Strategy>();
  const [draft, setDraft] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(true);
  const [ready, setReady] = useState(false);

  async function refresh() {
    const [a, r, s] = await Promise.all([api<{ files: Account[] }>('accounts'),
      api<Upstream[]>('upstreams'), api<Strategy>('strategy')]);
    setAccounts(a.files);
    setRoutes(r);
    setStrategy(s);
    setDraft(s.value);
    setReady(true);
  }

  async function action(fn: () => Promise<void>, done = '') {
    setNotice('');
    setBusy(true);
    try {
      await fn();
      if (done) setNotice(done);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '操作未完成。');
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => { void action(refresh); }, []);
  async function addRoute(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const payload = Object.fromEntries(new FormData(form));
    await action(async () => {
      await api('upstreams', 'PUT', payload);
      form.reset();
      await refresh();
    }, '渠道已写入 CLIProxyAPI。尚未发送模型请求。');
  }

  return <main>
    <header><div><small>CLIPROXYAPI · 本地管理台</small><h1>路由与账号</h1>
      <p>代理请求仍由 CLIProxyAPI 处理。这里管理上游渠道、路由策略和账号池。</p></div>
      <button disabled={busy} onClick={() => void action(refresh)}>{busy ? '处理中…' : '刷新状态'}</button>
    </header>
    <p className="notice" role="status">{notice || (busy ? '正在连接本地服务…' : '仅连接本机服务。')}</p>
    <section aria-labelledby="strategy">
      <h2 id="strategy">路由策略</h2>
      <label>账号选择方式<select value={draft} disabled={busy || !strategy?.etag} onChange={e => setDraft(e.target.value)}>
        {!['round-robin','weighted-round-robin','fill-first'].includes(draft) && <option value={draft}>{draft || '未读取'}</option>}
        <option value="round-robin">轮询</option><option value="weighted-round-robin">加权轮询</option>
        <option value="fill-first">优先首选</option>
      </select></label>
      <button disabled={busy || !strategy?.etag || draft === strategy.value}
        onClick={() => void action(async () => {
          if (!strategy?.etag) return;
          await api('strategy', 'PUT', { value: draft, etag: strategy.etag });
          await refresh();
        }, '路由策略已保存。')}>保存策略</button>
    </section>
    <section aria-labelledby="accounts">
      <h2 id="accounts">账号池 <span>{accounts.length}</span></h2>
      <p>开关控制账号是否参与路由，不删除凭据，也不强制独占某个账号。</p>
      {!accounts.length ? <p>{ready ? '没有读到账户。' : '尚未读取账户。'}</p> :
        <div className="table"><table><thead><tr><th>账号</th><th>提供方</th><th>状态</th><th>参与路由</th></tr></thead><tbody>
          {accounts.map((a, i) => <tr key={a.auth_index ?? `${a.name}-${i}`}>
            <td>{a.name}</td><td>{a.provider ?? '—'}</td><td>{a.status ?? '—'}</td>
            <td><button disabled={busy || a.runtime_only || !a.auth_index || a.disabled === null}
              aria-label={`${a.disabled ? '启用' : '暂停'} ${a.name}`}
              onClick={() => void action(async () => {
                if (!a.disabled && !window.confirm(`暂停 ${a.name} 参与路由？`)) return;
                await api('accounts/status', 'PATCH', { name: a.name, auth_index: a.auth_index, disabled: !a.disabled });
                await refresh();
              })}>{a.runtime_only ? '只读' : a.disabled ? '启用' : '暂停'}</button></td>
          </tr>)}
        </tbody></table></div>}
    </section>
    <section aria-labelledby="upstreams">
      <h2 id="upstreams">OpenAI 兼容上游 <span>{routes.length}</span></h2>
      <ul className="routes">{routes.map((r, i) => <li key={`${r.name}-${i}`}>{r.name} <b>{r.disabled ? '已暂停' : '已启用'}</b></li>)}</ul>
      <form onSubmit={addRoute}>
        <label>渠道名称<input required name="name" maxLength={100} placeholder="my-upstream"/></label>
        <label>上游地址<input required name="base_url" type="url" maxLength={2048} placeholder="https://api.example.com/v1"/></label>
        <label>上游模型<input required name="model" maxLength={100}/></label>
        <label>客户端模型别名<input required name="alias" maxLength={100}/></label>
        <label>上游密钥<input required name="key" type="password" maxLength={2048} autoComplete="off"/></label>
        <button disabled={busy || !ready} type="submit">新增渠道</button>
      </form>
    </section>
  </main>;
}

createRoot(document.getElementById('root')!).render(<App/>);
