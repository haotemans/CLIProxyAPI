import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { createPortal } from "react-dom";
import { Download, ExternalLink, Fingerprint, LockKeyhole, Plus, ShieldCheck, UserRound } from "lucide-react";
import { AccountSnapshot } from "./AccountSnapshot";
import type { Account, Api } from "./types";
import type { Factor, FactorType, VaultFile } from "./twoFactorVault";
import { factorNames, newSalt, parseTotp, readEnvelope, seal, totp, unseal, vaultFileLimit, vaultKey } from "./twoFactorVault";

const googleSecurity = "https://myaccount.google.com/security";
const lockAfter = 5 * 60_000;
const canUseVault = () => window.top === window && isSecureContext && Boolean(crypto.subtle)
  && ["127.0.0.1", "[::1]", "localhost"].includes(location.hostname);
const field = (data: FormData, name: string) => String(data.get(name) ?? "");
const kinds = Object.entries(factorNames) as [FactorType, string][];
const serviceName = (service: string) => /^google$/i.test(service.trim()) ? "Google" : service.trim();
function identity(service: string, account: string) {
  const name = serviceName(service);
  return JSON.stringify([name, name === "Google" ? account.trim().toLowerCase() : account.trim()]);
}

export type InlineAccount = { id: string; legacyCredential?: string };
export type OverviewSelection = { target: InlineAccount; node: HTMLDivElement };

export function TwoFactor({ active, inline, dirty, onDirty, api, accounts }: {
  active: boolean; inline?: OverviewSelection; dirty: boolean; onDirty: (dirty: boolean) => void; api: Api; accounts: Account[];
}) {
  const inlineId = inline?.target.id;
  const scope = active ? "vault" : inlineId ? `account:${inlineId}` : null;
  const [file, setFile] = useState<VaultFile>();
  const [stored, setSession] = useState<{ key: CryptoKey; factors: Factor[]; scope: string | null }>();
  const session = stored?.scope === scope ? stored : undefined;
  const [showGate, setShowGate] = useState(false);
  const [kind, setKind] = useState<FactorType>("totp");
  const [adding, setAdding] = useState<"account" | "factor" | null>(null);
  const [selectedId, select] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [downloaded, setDownloaded] = useState(false);
  const [search, setSearch] = useState("");
  const [deleting, setDeleting] = useState<string>();
  const generation = useRef(0);
  const pending = useRef(false);
  const section = useRef<HTMLElement>(null);

  function lock() {
    generation.current++;
    setSession(undefined);
    setSearch("");
    select(undefined);
    setAdding(null);
    setDeleting(undefined);
    setNotice("");
  }

  useLayoutEffect(() => {
    lock();
    setShowGate(false);
  }, [scope]);

  useEffect(() => {
    if (scope === null) return;
    const hide = () => { if (document.visibilityState === "hidden") lock(); };
    document.addEventListener("visibilitychange", hide);
    return () => document.removeEventListener("visibilitychange", hide);
  }, [scope]);

  useEffect(() => {
    if (scope === null || !session) return;
    let timer: number;
    function reset() {
      clearTimeout(timer);
      timer = window.setTimeout(lock, lockAfter);
    }
    reset();
    const current = section.current;
    current?.addEventListener("pointerdown", reset);
    current?.addEventListener("keydown", reset);
    return () => {
      clearTimeout(timer);
      current?.removeEventListener("pointerdown", reset);
      current?.removeEventListener("keydown", reset);
    };
  }, [scope, session]);

  async function run(task: (version: number) => Promise<void>, error: string) {
    if (pending.current) return;
    pending.current = true;
    const version = generation.current;
    setBusy(true);
    setNotice("");
    try {
      await task(version);
    } catch {
      if (version === generation.current) setNotice(error);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function unlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const password = field(data, "phrase");
    const confirm = field(data, "confirm");
    form.reset();
    if (!file && (password.length < 12 || password !== confirm)) {
      setNotice("首次使用请输入至少 12 个字符，并确认两次输入一致。");
      return;
    }
    void run(async (version) => {
      const salt = file?.salt ?? newSalt();
      const key = await vaultKey(password, salt);
      const factors = file ? await unseal(key, file) : [];
      const next = file ?? await seal(key, salt, factors);
      if (generation.current !== version) return;
      if (!file) {
        setFile(next);
        onDirty(true);
      }
      setSession({ key, factors, scope });
    }, file ? "无法解锁。请检查口令或保险库文件。" : "无法创建本机保险库。");
  }

  async function load(input: File) {
    if (dirty && !window.confirm("打开另一个保险库会丢弃当前未保存的改动。继续吗？")) return;
    lock();
    await run(async (version) => {
      if (input.size > vaultFileLimit) throw new Error();
      const envelope = readEnvelope(await input.text());
      if (generation.current !== version) return;
      setFile(envelope);
      setDownloaded(false);
      onDirty(false);
      setNotice("已读取加密文件，请输入保险库口令。");
    }, "无法读取：只接受 RouteDeck 加密保险库文件。");
  }

  function save(next: Factor[], selectAfterSave?: string) {
    if (!session || !file) return;
    void run(async (version) => {
      const encrypted = await seal(session.key, file.salt, next);
      if (generation.current !== version) return;
      setFile(encrypted);
      setSession({ key: session.key, factors: next, scope });
      if (selectAfterSave) {
        select(selectAfterSave);
        setSearch("");
      }
      onDirty(true);
      setDownloaded(false);
      setAdding(null);
      setDeleting(undefined);
    }, "未保存这次更改。请检查记录数量或输入内容。");
  }

  function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session || !mode || (mode === "factor" && !selected)) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const isNew = mode === "account";
    const bound = isNew ? undefined : selected?.[0];
    let service = bound?.service ?? serviceName(field(data, "service"));
    let account = bound?.account ?? field(data, "account").trim();
    const raw = field(data, "details");
    const details = kind === "private" ? raw : raw.trim();
    // Clear secrets on every attempt, but keep the account and method fields.
    const secretField = form.elements.namedItem("details");
    if (secretField instanceof HTMLInputElement || secretField instanceof HTMLTextAreaElement) secretField.value = "";
    let entry: Factor;
    const id = crypto.randomUUID();
    try {
      if (kind === "totp") {
        const parsed = parseTotp(details);
        const indicatedService = serviceName(parsed.issuer ?? "");
        const indicatedAccount = parsed.account?.trim() ?? "";
        service ||= indicatedService;
        account ||= indicatedAccount;
        if ((indicatedService && indicatedService !== serviceName(service)) ||
            (indicatedAccount && identity(service, indicatedAccount) !== identity(service, account))) {
          setNotice("链接里的账号或服务与当前账号不符，未添加。请切到对应账号。");
          return;
        }
        entry = { id, service, account, type: kind, otp: parsed.otp };
      } else if (kind === "backup") {
        const codes = [...new Set(details.split(/\r?\n/).map(x => x.trim()).filter(Boolean))];
        if (!codes.length || codes.length > 30 || codes.some(x => x.length > 64)) throw new Error();
        entry = { id, service, account, type: kind, codes: codes.map(code => ({ code, used: false })) };
      } else if (kind === "private") {
        if (!details || /[\x00-\x1f\x7f]/.test(details)) {
          setNotice("请填写单行密钥或密码。");
          return;
        }
        entry = { id, service, account, type: kind, value: details };
      } else {
        entry = { id, service, account, type: kind, label: details };
      }
      if (!service || !account || service.length > 80 || account.length > 160) {
        setNotice("请填服务和账号；标准验证器链接也可以自动带出这两项。");
        return;
      }
      const accountId = identity(entry.service, entry.account);
      const existing = groups.get(accountId);
      if (isNew && existing) {
        setNotice("这个账号已在列表中。请选择它，再添加验证方式。");
        return;
      }
      if (existing?.some(item => item.type === entry.type && item.type !== "hardware" && item.type !== "passkey" && item.type !== "other")) {
        setNotice("这组账号已经记录了这种方式，未覆盖原记录。");
        return;
      }
      const boundId = existing?.find(item => item.linkedAccountId)?.linkedAccountId;
      if (boundId || inlineId) entry.linkedAccountId = boundId ?? inlineId;
      save([...session.factors, entry], accountId);
    } catch {
      setNotice(kind === "totp" ? "无法识别。请输入 Base32 设置密钥或 otpauth://totp 链接。" : "请每行填一个备用码，最多 30 个。");
    }
  }

  function download() {
    if (!file) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(file)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "RouteDeck-2FA.rdvault";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    setDownloaded(true);
    setNotice("已请求下载。确认加密文件已保存后再退出。");
  }

  const groups = new Map<string, Factor[]>();
  for (const item of session?.factors ?? []) {
    const id = identity(item.service, item.account);
    const group = groups.get(id);
    if (group) group.push(item); else groups.set(id, [item]);
  }
  const providers = new Map<string, { id: string; entries: Factor[] }[]>();
  for (const [id, entries] of groups) {
    const name = serviceName(entries[0].service);
    const provider = providers.get(name);
    if (provider) provider.push({ id, entries }); else providers.set(name, [{ id, entries }]);
  }
  const needle = search.trim().toLowerCase();
  const shown = [...providers].sort(([a], [b]) => a === b ? 0 : a === "Google" ? -1 : b === "Google" ? 1 : a.localeCompare(b))
    .map(([name, accounts]) => ({ name, total: accounts.length, accounts: accounts
      .filter(({ entries }) => !needle || [name, entries[0].account].some(value => value.toLowerCase().includes(needle)))
      .sort((a, b) => a.entries[0].account.localeCompare(b.entries[0].account)) }))
    .filter(provider => provider.accounts.length);
  const visibleIds = shown.flatMap(provider => provider.accounts.map(account => account.id));
  const inlineGroup = inlineId ? [...groups].find(([, entries]) => entries.some(item => item.linkedAccountId === inlineId)) : undefined;
  const currentId = inlineId ? inlineGroup?.[0] : selectedId && visibleIds.includes(selectedId) ? selectedId : visibleIds[0];
  const selected = currentId ? groups.get(currentId) : undefined;
  const mode = adding ?? (active && !groups.size ? "account" : null);
  const otp = selected?.find(entry => entry.type === "totp");
  const privateFactor = selected?.find(entry => entry.type === "private");

  function linkVaultIdentity(id: string) {
    if (!session || !inlineId || (id && !groups.has(id))) return;
    if (id && groups.get(id)?.some(item => item.linkedAccountId && item.linkedAccountId !== inlineId)) {
      setNotice("该保险库账号已关联其他账号。");
      return;
    }
    save(session.factors.map(entry =>
      identity(entry.service, entry.account) === id ? { ...entry, linkedAccountId: inlineId }
      : entry.linkedAccountId === inlineId ? { ...entry, linkedAccountId: undefined } : entry));
  }
  const unlocked = Boolean(session);

  useEffect(() => {
    if (scope && unlocked && mode) section.current?.querySelector<HTMLElement>(
      mode === "account" ? "#factor-service" : "#factor-kind",
    )?.focus();
  }, [scope, unlocked, mode]);

  function startAdd(next: "account" | "factor") {
    setNotice("");
    setDeleting(undefined);
    setKind("totp");
    setAdding(next);
  }

  if (scope === null) return null;
  const localAllowed = canUseVault();
  const gate = (
    <div className="panel factor-gate">
          <h2><LockKeyhole aria-hidden="true" size={20} />{file ? "解锁保险库" : "创建本机保险库"}</h2>
          <p>验证码和密钥不会发送到服务器。保存加密文件，下次打开后用口令解锁。口令丢失无法找回。</p>
          <form key={file?.salt ?? "new"} onSubmit={unlock} method="post" autoComplete="off">
            <label htmlFor="factor-phrase">保险库口令</label>
            <input id="factor-phrase" name="phrase" type="password" required maxLength={256} autoComplete={file ? "off" : "new-password"} />
            {!file && <>
              <label htmlFor="factor-confirm">确认口令</label>
              <input id="factor-confirm" name="confirm" type="password" required maxLength={256} autoComplete="new-password" />
            </>}
            <button disabled={busy}>{file ? "解锁" : "创建保险库"}</button>
          </form>
          <label htmlFor="factor-file">打开已有加密文件</label>
          <input id="factor-file" type="file" accept=".rdvault,application/json" disabled={busy} onChange={event => {
            const picked = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (picked) void load(picked);
          }} />
        </div>
  );
  const addForm = (
    <div id="factor-add" hidden={!mode}>
              {mode && <form key={`${mode}:${mode === "factor" ? currentId : ""}`} className="factor-form" onSubmit={add} method="post" autoComplete="off">
                {mode === "account" && <>
                  <label htmlFor="factor-service">服务</label>
                  <input id="factor-service" name="service" placeholder="例如 Google" required={kind !== "totp"} maxLength={80} />
                  <label htmlFor="factor-account">账号</label>
                  <input id="factor-account" name="account" placeholder="邮箱或名称" required={kind !== "totp"} maxLength={160} />
                </>}
                <label htmlFor="factor-kind">类型</label>
                <select id="factor-kind" value={kind} onChange={e => setKind(e.target.value as FactorType)}>
                  {kinds.map(([id, label]) => <option value={id} key={id}>{label}</option>)}
                </select>
                <label htmlFor="factor-content">{kind === "totp" ? "设置密钥或验证器链接" : kind === "backup" ? "备用验证码（每行一个）" : kind === "private" ? "密钥或密码（仅保存在本机保险库）" : "设备或方式备注（可选）"}</label>
                {kind === "backup" ? <textarea id="factor-content" name="details" required maxLength={2048} spellCheck={false} autoComplete="off" /> :
                  <input key={kind} id="factor-content" name="details" type={kind === "totp" || kind === "private" ? "password" : "text"} required={kind === "totp" || kind === "private"}
                    maxLength={kind === "totp" || kind === "private" ? 2048 : 160} spellCheck={false} autoComplete="off" />}
                {notice && <p className="status-message" role="status">{notice}</p>}
                <div className="factor-actions">
                  <button disabled={busy}>添加到保险库</button>
                  {(inline || groups.size > 0) && <button type="button" className="secondary" onClick={() => { setAdding(null); setNotice(""); }}>取消添加</button>}
                </div>
              </form>}
            </div>
  );
  const vaultButtons = <>
    {file && <button type="button" className="secondary" disabled={busy} onClick={download}><Download size={16} aria-hidden="true" />保存加密文件</button>}
    {downloaded && dirty && <button type="button" className="ghost" onClick={() => { onDirty(false); setDownloaded(false); setNotice(""); }}>确认文件已保存</button>}
    {session && <button type="button" className="ghost" onClick={() => { lock(); setShowGate(false); }}><LockKeyhole size={16} aria-hidden="true" />锁定</button>}
  </>;

  if (inline && !active) {
    const native = inline.target.legacyCredential ? undefined : accounts.find(account => account.id === inlineId);
    return createPortal(
      <section className="inline-account-overview" ref={section} aria-label="账号总览卡">
        <AccountSnapshot api={api} account={native} inventoryOnly={Boolean(inline.target.legacyCredential)}
          credential={inline.target.legacyCredential}
          otp={otp ? <Code key={otp.id} factor={otp} notify={setNotice} /> : !session && localAllowed ? <span>保险库已锁定</span> : undefined}
          secret={privateFactor && <PrivateValue key={privateFactor.id} value={privateFactor.value} notify={setNotice} />} />
        {localAllowed && <div className="inline-vault">
          <div className="factor-actions inline-vault-actions">
            {!session && <button type="button" className="secondary" aria-expanded={showGate} aria-controls="inline-vault-gate"
              onClick={() => { setNotice(""); setShowGate(!showGate); }}>
              <LockKeyhole size={16} aria-hidden="true" />{showGate ? "收起保险库" : "打开本机保险库"}
            </button>}
            {session && <button type="button" className="secondary" disabled={busy || Boolean(mode)}
              onClick={() => startAdd(selected ? "factor" : "account")}>添加密钥或 2FA</button>}
            {vaultButtons}
            {dirty && <small>有未保存更改</small>}
          </div>
          {session && groups.size > 0 && !mode && <div className="snapshot-link">
            <label htmlFor="inline-vault-account">关联保险库账号</label>
            <select id="inline-vault-account" value={currentId ?? ""} disabled={busy} onChange={e => linkVaultIdentity(e.target.value)}>
              <option value="">不关联</option>
              {[...groups].map(([id, entries]) => <option key={id} value={id}
                disabled={entries.some(item => item.linkedAccountId && item.linkedAccountId !== inlineId)}>
                {entries[0].service} · {entries[0].account}
              </option>)}
            </select>
          </div>}
          {notice && !mode && <p className="status-message" role="status">{notice}</p>}
          <div id="inline-vault-gate" hidden={!showGate || Boolean(session)}>
            {showGate && !session && gate}
          </div>
          {session && addForm}
        </div>}
      </section>, inline.node
    );
  }
  if (!canUseVault()) return <section className="panel"><p>两步验证仅在本机 RouteDeck 可用。请使用 Windows 桌面端或打开本机工作台。</p></section>;

  return (
    <section className="factor-workspace" ref={section} aria-label="本机两步验证保险库">
      <div className="factor-toolbar">
        <span className="factor-badge"><ShieldCheck size={16} aria-hidden="true" />本机保险库</span>
        <span>{dirty ? "有未保存更改" : file ? "加密文件" : "尚未创建"}</span>
        <a href={googleSecurity} target="_blank" rel="noopener noreferrer">Google 账号安全 <ExternalLink size={14} aria-hidden="true" /></a>
        {vaultButtons}
      </div>
      {notice && (!session || !mode) && <p className="status-message" role="status">{notice}</p>}
      {!session ? (
        gate
      ) : (
        <div className="factor-layout">
          <aside className="panel factor-accounts" aria-labelledby="factor-accounts-heading">
            <div className="factor-accounts-title">
              <h2 id="factor-accounts-heading"><UserRound size={18} aria-hidden="true" />账号</h2>
              <span className="factor-number">{groups.size}<span className="visually-hidden"> 个账号</span></span>
            </div>
            {groups.size > 0 && <>
              <label htmlFor="factor-search" className="visually-hidden">筛选验证账号</label>
              <input id="factor-search" type="search" value={search} onChange={e => {
                setAdding(null); setDeleting(undefined); setNotice(""); setSearch(e.target.value);
              }} placeholder="搜索服务或账号" />
            </>}
            {shown.map(({ name, total, accounts }) => (
              <div className="factor-provider" key={name}>
                <h3>{name}<span className="factor-number">{total}<span className="visually-hidden"> 个账号</span></span></h3>
                <ul role="list">
                  {accounts.map(({ id, entries }) => <li key={id}>
                    <button type="button" className="secondary" aria-pressed={id === currentId && mode !== "account"} aria-controls="factor-detail" onClick={() => {
                      select(id); setNotice(""); setAdding(null); setDeleting(undefined);
                    }}>
                      <span>{entries[0].account}</span>
                      <span className="factor-number">{entries.length}<span className="visually-hidden"> 种验证方式</span></span>
                    </button>
                  </li>)}
                </ul>
              </div>
            ))}
            {!shown.length && <p>{groups.size ? "未找到匹配账号" : "还没有账号"}</p>}
            {groups.size > 0 && <button type="button" className="secondary factor-new" disabled={busy} onClick={() => startAdd("account")}>
              <Plus size={16} aria-hidden="true" />添加账号
            </button>}
          </aside>

          <section id="factor-detail" className="panel factor-list" aria-labelledby="factor-detail-heading">
            <div className="section-heading">
              <div className="factor-detail-title">
                {selected && mode !== "account" && <span>{serviceName(selected[0].service)}</span>}
                <h2 id="factor-detail-heading">
                  <Fingerprint size={20} aria-hidden="true" />
                  {mode === "account" ? "添加账号" : selected ? selected[0].account : "验证方式"}
                </h2>
              </div>
              {selected && !mode && <button type="button" disabled={busy} onClick={() => startAdd("factor")}>
                <Plus size={16} aria-hidden="true" />添加验证方式
              </button>}
            </div>
            {addForm}
            {!selected && !mode && <p>在账号列表中选择一个账号。</p>}
            {selected && mode !== "account" && <div className="factor-group" key={currentId}>
              {selected.map(item => <article className="factor-row" key={item.id}>
                <strong>{factorNames[item.type]}</strong>
                <div className="factor-value">
                  {item.type === "totp" ? <Code factor={item} notify={setNotice} />
                    : item.type === "private" ? <PrivateValue value={item.value} notify={setNotice} /> : item.type === "backup" ?
                    <BackupCodes factor={item} busy={busy} notify={setNotice} onUsed={index => save(session.factors.map(current =>
                      current.id === item.id ? { ...item, codes: item.codes.map((code, i) => i === index ? { ...code, used: true } : code) } : current
                    ))} /> : <span>{item.label && `${item.label} · `}仅记录</span>}
                </div>
                {deleting === item.id ? <div className="factor-actions">
                  <button type="button" className="secondary" disabled={busy} onClick={() => setDeleting(undefined)}>取消</button>
                  <button type="button" disabled={busy} onClick={() => save(session.factors.filter(entry => entry.id !== item.id))}>确认移除记录</button>
                </div> : <button type="button" className="ghost" disabled={busy} aria-label={`移除 ${factorNames[item.type]}：${item.service} ${item.account}`} onClick={() => setDeleting(item.id)}>移除</button>}
              </article>)}
            </div>}
          </section>
        </div>
      )}
    </section>
  );
}

function PrivateValue({ value, notify }: { value: string; notify: (text: string) => void }) {
  const [visible, show] = useState(false);
  useEffect(() => {
    if (!visible) return;
    const timeout = window.setTimeout(() => show(false), 20_000);
    return () => window.clearTimeout(timeout);
  }, [visible]);
  return (
    <div className="factor-actions">
      {visible ? <output aria-label="本机密钥或密码">{value}</output>
        : <strong aria-label="密钥已遮住">••••••••</strong>}
      <button type="button" className="secondary" onClick={() => show(!visible)}>{visible ? "隐藏密钥" : "显示密钥"}</button>
      {visible && <button type="button" className="ghost" onClick={() => {
        void (async () => {
          try { await navigator.clipboard.writeText(value); notify("已复制密钥。"); }
          catch { notify("无法访问剪贴板，可以手动复制。"); }
        })();
      }}>复制密钥</button>}
    </div>
  );
}

function Code({ factor, notify }: {factor: Extract<Factor, { type: "totp" }>; notify: (text: string) => void}) {
  const [revealed, setRevealed] = useState(false);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [value, setValue] = useState<{ slot: number; code: string }>();
  const period = factor.otp.period;
  const slot = Math.floor(now / period);
  const code = value?.slot === slot ? value.code : "";
  useEffect(() => {
    if (!revealed) return;
    const timer = window.setInterval(() => setNow(Math.floor(Date.now() / 1000)), 250);
    return () => clearInterval(timer);
  }, [revealed]);
  useEffect(() => {
    if (!revealed) return;
    let mounted = true;
    void totp(factor.otp, slot * period).then(code => {
      if (mounted) setValue({ slot, code });
    }).catch(() => { if (mounted) setValue(undefined); });
    return () => { mounted = false; };
  }, [factor.otp, period, revealed, slot]);

  return revealed ? <div className="factor-actions">
    <output aria-label="动态验证码">{code || "…"}</output>
    <span className="factor-countdown">{period - now % period} 秒</span>
    <button type="button" className="secondary" disabled={!code} onClick={() => {
      void (async () => {
        if (Math.floor(Date.now() / 1000 / period) !== slot) {
          notify("验证码正在更新，请再试一次。");
          return;
        }
        try { await navigator.clipboard.writeText(code); notify("已复制当前动态码。"); }
        catch { notify("无法访问剪贴板，可以手动复制。"); }
      })();
    }}>复制</button>
    <button type="button" className="ghost" onClick={() => { setRevealed(false); setValue(undefined); }}>隐藏</button>
  </div> : <button type="button" className="secondary" onClick={() => { setNow(Math.floor(Date.now() / 1000)); setRevealed(true); }}>显示动态码</button>;
}

function BackupCodes({ factor, onUsed, notify, busy }: {
  factor: Extract<Factor, { type: "backup" }>; onUsed: (i: number) => void; notify: (text: string) => void; busy: boolean;
}) {
  const [reveal, setReveal] = useState<number>();
  const next = factor.codes.findIndex(code => !code.used);
  const code = reveal === next ? factor.codes[next]?.code : undefined;
  return <div className="factor-actions">
    <span>{factor.codes.filter(code => !code.used).length} 个未用</span>
    {next >= 0 && (code ? <>
      <output aria-label="备用验证码">{code}</output>
      <button type="button" className="secondary" onClick={() => {
        void (async () => {
          try { await navigator.clipboard.writeText(code); notify("已复制备用码。"); }
          catch { notify("无法访问剪贴板，可以手动复制。"); }
        })();
      }}>复制</button>
      <button type="button" className="ghost" disabled={busy} onClick={() => { setReveal(undefined); onUsed(next); }}>标记已用</button>
      <button type="button" className="ghost" onClick={() => setReveal(undefined)}>隐藏</button>
    </> : <button type="button" className="secondary" onClick={() => setReveal(next)}>显示下一枚</button>)}
  </div>;
}
