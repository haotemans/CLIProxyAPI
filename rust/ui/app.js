const $ = (id) => document.getElementById(id);
let key = '';
let accounts = [];
let deleting = null;
let generation = 0;
let usageGeneration = 0;

const number = (value) => value == null ? '未知' : Number(value).toLocaleString('zh-CN');
const status = (message) => { $('status').textContent = message; };

async function api(path, options = {}) {
  const response = await fetch(`/api/v1${path}`, {
    ...options,
    headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
    cache: 'no-store',
    credentials: 'omit',
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.error?.message ?? `请求失败（${response.status}）`);
  }
  return response.status === 204 ? null : response.json();
}

function cell(tag, text) {
  const element = document.createElement(tag);
  element.textContent = text;
  if (tag === 'th') element.scope = 'row';
  return element;
}

function action(text, handler) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = text;
  button.className = 'secondary';
  button.addEventListener('click', async () => {
    button.disabled = true;
    try { await handler(); } catch (error) { status(error.message); }
    finally { button.disabled = false; }
  });
  return button;
}

function renderAccounts() {
  const query = $('search').value.toLowerCase();
  const protocol = $('protocol-filter').value;
  const stateFilter = $('state-filter').value;
  const visible = accounts.filter((a) => (!protocol || a.protocol === protocol)
    && (!stateFilter || a.enabled === (stateFilter === 'enabled'))
    && [a.name, a.note, a.codex?.email ?? '', ...a.models].join(' ').toLowerCase().includes(query));
  $('accounts-body').replaceChildren(...visible.map((account) => {
    const row = document.createElement('tr');
    const name = cell('th', '');
    const identity = document.createElement('div');
    identity.className = 'account-identity';
    const avatar = cell('span', account.credential_kind === 'codex_oauth' ? 'C' : ({ openai: 'O', anthropic: 'A', gemini: 'G' })[account.protocol] ?? '·');
    avatar.className = `account-avatar ${account.protocol}`;
    avatar.setAttribute('aria-hidden', 'true');
    const details = document.createElement('div');
    details.id = `account-label-${account.id}`;
    details.append(cell('span', account.name));
    if (account.note) details.append(cell('small', account.note));
    identity.append(avatar, details);
    name.append(identity);
    const oauth = account.credential_kind === 'codex_oauth';
    if (oauth) {
      details.append(cell('small', account.codex?.email ?? '邮箱未知'));
      details.append(cell('small', `套餐${account.quota ? '' : '（导入声明）'}：${account.codex?.plan_type ?? '未知'}`));
    }
    const provider = cell('td', '');
    const providerLabel = cell('span', oauth ? 'Codex · OAuth' : `${({ openai: 'OpenAI', anthropic: 'Claude', gemini: 'Gemini' })[account.protocol] ?? account.protocol} · API Key`);
    providerLabel.className = 'provider-label';
    provider.append(providerLabel);
    provider.append(cell('small', account.base_url));
    if (oauth) provider.append(cell('small', account.codex?.expires_at == null ? '凭据到期时间未知' : `到期：${new Date(account.codex.expires_at).toLocaleString('zh-CN')}`));
    const state = cell('td', '');
    const pill = cell('span', account.enabled ? (oauth ? '账户管理' : '已启用') : '已停用');
    pill.className = account.enabled ? 'pill' : 'pill off';
    state.append(pill);
    const actions = cell('td', '');
    const group = document.createElement('div');
    group.className = 'table-actions';
    if (oauth) {
      group.append(action('重新授权', () => openOAuth(account)));
      group.append(action('查询额度', async () => {
        await api(`/accounts/${encodeURIComponent(account.id)}/quota`, { method: 'POST', body: '{}' });
        await refresh();
      }), action('刷新凭据', async () => {
        await api(`/accounts/${encodeURIComponent(account.id)}/refresh`, { method: 'POST', body: '{}' });
        await refresh();
      }));
    }
    group.append(action(account.enabled ? '停用' : '启用', async () => {
      await api(`/accounts/${encodeURIComponent(account.id)}`, { method: 'PATCH', body: JSON.stringify({ enabled: !account.enabled }) });
      await refresh();
    }), action('删除', () => {
      deleting = account.id;
      $('delete-description').textContent = `即将删除「${account.name}」。`;
      $('delete-dialog').showModal();
    }));
    actions.append(group);
    for (const button of group.querySelectorAll('button')) button.setAttribute('aria-describedby', details.id);
    const model = cell('td', oauth ? '订阅账户' : account.models.join(', '));
    model.className = 'model-cell';
    if (oauth) model.append(cell('small', '代理执行待接入'));
    row.append(name, provider, model, quotaCell(account), state, actions);
    return row;
  }));
  $('account-empty').hidden = visible.length > 0;
  $('list-count').textContent = number(accounts.length);
  $('nav-account-count').textContent = number(accounts.length);
  $('filtered-count').textContent = `显示 ${visible.length} / ${accounts.length} 个账户`;
  $('account-empty').textContent = accounts.length ? '没有匹配的账户。' : '还没有账户。添加一个 API Key 账户开始使用。';
}

function quotaCell(account) {
  const result = cell('td', '');
  result.className = 'quota-cell';
  if (account.credential_kind !== 'codex_oauth') { result.textContent = '暂不支持查询'; return result; }
  const quota = account.quota;
  if (!quota) { result.textContent = '尚未查询'; return result; }
  const limits = [['调用', quota.rate_limit], ['代码审查', quota.code_review_rate_limit],
    ...(quota.additional_rate_limits ?? []).map((limit) => [limit.name ?? '附加额度', limit.rate_limit])];
  for (const [label, limit] of limits) {
    if (!limit) continue;
    for (const [fallback, window] of [['主窗口', limit.primary_window], ['次窗口', limit.secondary_window]]) {
      if (!window) continue;
      const duration = window.limit_window_seconds;
      const interval = duration === 18000 ? '5 小时' : duration === 604800 ? '7 天' : duration === 2592000 ? '30 天' : duration == null ? fallback : `${duration} 秒`;
      const used = window.used_percent;
      result.append(cell('small', `${label} · ${interval}：${used == null ? '用量未知' : `${used}% 已用`}`));
      if (used != null) {
        const meter = document.createElement('meter');
        meter.min = 0;
        meter.max = 100;
        meter.value = used;
        meter.setAttribute('aria-label', `${label} ${interval}已用 ${used}%`);
        result.append(meter);
      }
      result.append(cell('small', window.reset_at == null ? '重置时间未知' : `重置于 ${new Date(window.reset_at).toLocaleString('zh-CN')}`));
    }
    if (limit.limit_reached === true || limit.allowed === false) result.append(cell('small', `${label}：当前受限`));
  }
  result.append(cell('small', `查询于 ${new Date(quota.observed_at).toLocaleString('zh-CN')}`));
  return result;
}

function queryWindow(days) {
  const to = Date.now();
  return new URLSearchParams({ from: String(to - days * 86400000), to: String(to) });
}

async function loadUsage(currentGeneration) {
  const usageRequest = ++usageGeneration;
  const query = queryWindow(Number($('range').value));
  query.set('group_by', $('group').value);
  const summary = await api(`/usage/summary?${query}`);
  if (currentGeneration !== generation || usageRequest !== usageGeneration) return;
  const names = new Map(accounts.map((a) => [a.id, a.name]));
  const label = (bucket) => $('group').value === 'auth_file' ? names.get(bucket.key) ?? bucket.key : bucket.key;
  const ranked = summary.rows.filter((bucket) => bucket.requests > 0).toSorted((a, b) => b.requests - a.requests).slice(0, 6);
  $('usage-distribution').hidden = ranked.length === 0;
  $('usage-bars').replaceChildren(...ranked.map((bucket) => {
    const row = document.createElement('div');
    row.className = 'usage-bar';
    const meter = document.createElement('meter');
    meter.min = 0;
    meter.max = ranked[0].requests;
    meter.value = bucket.requests;
    meter.setAttribute('aria-label', `${label(bucket)}：${number(bucket.requests)} 次请求`);
    row.append(cell('span', label(bucket)), meter, cell('strong', number(bucket.requests)));
    return row;
  }));
  $('usage-body').replaceChildren(...summary.rows.map((bucket) => {
    const row = document.createElement('tr');
    row.append(cell('th', label(bucket)));
    for (const field of ['requests', 'successes', 'input_tokens', 'output_tokens', 'unmetered_requests']) row.append(cell('td', number(bucket[field])));
    return row;
  }));
  $('usage-empty').hidden = summary.rows.length > 0;
}

async function refresh() {
  const request = ++generation;
  $('refresh').disabled = true;
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const query = new URLSearchParams({ from: String(today.getTime()), to: String(Date.now()) });
    const [list, summary] = await Promise.all([api('/accounts'), api(`/usage/summary?${query}`)]);
    if (request !== generation) return;
    accounts = list.accounts;
    $('account-count').textContent = number(accounts.length);
    $('enabled-count').textContent = `${accounts.filter((a) => a.enabled).length} 个已启用`;
    $('request-count').textContent = number(summary.totals?.requests ?? 0);
    $('token-count').textContent = number(summary.totals?.total_tokens);
    $('unmetered-count').textContent = `${summary.totals?.unmetered_requests ?? 0} 个请求未返回用量`;
    const subscriptions = accounts.filter((a) => a.credential_kind === 'codex_oauth');
    $('quota-count').textContent = subscriptions.length ? `${subscriptions.filter((a) => a.quota).length} / ${subscriptions.length} 已查询` : '暂无订阅账户';
    $('last-updated').textContent = `更新于 ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`;
    renderAccounts();
    await loadUsage(request);
    if (request === generation) status('数据已更新');
  } finally { if (request === generation) $('refresh').disabled = false; }
}

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  key = $('management-key').value;
  try {
    await refresh();
    $('management-key').value = '';
    $('login').hidden = true;
    $('workspace').hidden = false;
  } catch (error) { key = ''; status(error.message); }
  finally { button.disabled = false; }
});

let oauthSession = null;
let oauthTarget = null;
let oauthEpoch = 0;
let oauthPollSequence = 0;
let oauthTimer;
let oauthCopyTimer;

function openOAuth(account = null) {
  oauthEpoch++;
  oauthPollSequence++;
  clearTimeout(oauthTimer);
  oauthSession = null;
  oauthTarget = account?.id ?? null;
  $('oauth-start-form').reset();
  $('oauth-settings').disabled = false;
  $('oauth-name').value = account?.name ?? '';
  $('oauth-name').readOnly = Boolean(account);
  $('oauth-title').textContent = account ? '重新授权 Codex 账户' : '登录 Codex';
  $('oauth-loopback').checked = ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
  $('oauth-link-panel').hidden = true;
  $('oauth-poll-retry').hidden = true;
  $('oauth-close').textContent = '取消';
  $('oauth-close').disabled = false;
  $('oauth-status').textContent = '';
  $('oauth-error').textContent = '';
  $('oauth-url').value = '';
  $('oauth-callback-url').value = '';
  $('oauth-submit').disabled = false;
  $('oauth-force-close').hidden = true;
  $('oauth-copy-status').textContent = '';
  $('oauth-dialog').showModal();
}

async function showOAuthStatus(view, epoch) {
  if (epoch !== oauthEpoch || !$('oauth-dialog').open) return;
  oauthSession = view;
  const active = ['pending', 'exchanging'].includes(view.status);
  $('oauth-status').textContent = ({ pending: '等待浏览器授权…', exchanging: '正在校验授权并保存账户…', succeeded: '授权成功，账户已保存。', cancelled: '授权已取消。', expired: '授权已过期，请关闭后重新发起。', failed: '授权未完成。' })[view.status] ?? '未知授权状态';
  $('oauth-error').textContent = view.error ?? '';
  $('oauth-callback-form').hidden = view.status !== 'pending';
  $('oauth-poll-retry').hidden = true;
  if (active) {
    clearTimeout(oauthTimer);
    oauthTimer = setTimeout(() => pollOAuth(epoch), 1500);
  } else {
    clearTimeout(oauthTimer);
    $('oauth-close').textContent = '关闭';
    $('oauth-link-panel').hidden = true;
    $('oauth-url').value = '';
    $('oauth-callback-url').value = '';
    $('oauth-link').removeAttribute('href');
    if (view.status === 'succeeded') {
      try { await refresh(); } catch { if (epoch === oauthEpoch) $('oauth-error').textContent = '账户已保存，但列表刷新失败；关闭后点击刷新即可。'; }
    }
  }
}

async function pollOAuth(epoch) {
  if (!oauthSession || epoch !== oauthEpoch || !$('oauth-dialog').open) return;
  clearTimeout(oauthTimer);
  const sequence = ++oauthPollSequence;
  try {
    const view = await api(`/oauth/codex/${encodeURIComponent(oauthSession.id)}`);
    if (sequence !== oauthPollSequence) return;
    await showOAuthStatus(view, epoch);
  } catch (error) {
    if (epoch !== oauthEpoch || sequence !== oauthPollSequence) return;
    $('oauth-error').textContent = `${error.message}。可重新检查状态或取消授权。`;
    $('oauth-poll-retry').hidden = false;
  }
}

async function closeOAuth() {
  const button = $('oauth-close');
  if (button.disabled) return;
  button.disabled = true;
  oauthPollSequence++;
  clearTimeout(oauthTimer);
  try {
    if (oauthSession && ['pending', 'exchanging'].includes(oauthSession.status)) {
      const view = await api(`/oauth/codex/${encodeURIComponent(oauthSession.id)}`, { method: 'DELETE' });
      await showOAuthStatus(view, oauthEpoch);
    }
    $('oauth-dialog').close();
  } catch (error) {
    $('oauth-error').textContent = `取消尚未确认：${error.message}。请重试；会话会在到期后停止。`;
    $('oauth-force-close').hidden = false;
  }
  finally { button.disabled = false; }
}

$('login-codex').addEventListener('click', () => openOAuth());
$('oauth-start-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const epoch = oauthEpoch;
  $('oauth-settings').disabled = true;
  $('oauth-error').textContent = '';
  try {
    const started = await api('/oauth/codex', { method: 'POST', body: JSON.stringify({
      name: $('oauth-name').value, loopback: $('oauth-loopback').checked, account_id: oauthTarget,
    }) });
    if (epoch !== oauthEpoch || !$('oauth-dialog').open) {
      api(`/oauth/codex/${encodeURIComponent(started.id)}`, { method: 'DELETE' }).catch(() => {});
      return;
    }
    oauthSession = started;
    const link = new URL(started.authorization_url);
    if (link.origin !== 'https://auth.openai.com' || link.pathname !== '/oauth/authorize') throw new Error('授权链接来源不正确，请取消并检查服务。');
    $('oauth-url').value = link.href;
    $('oauth-link').href = link.href;
    $('oauth-link-panel').hidden = false;
    await showOAuthStatus(started, epoch);
  } catch (error) {
    if (epoch !== oauthEpoch) return;
    $('oauth-error').textContent = error.message;
    if (!oauthSession) $('oauth-settings').disabled = false;
  }
});
$('oauth-callback-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!oauthSession || oauthSession.status !== 'pending') return;
  const epoch = oauthEpoch;
  oauthPollSequence++;
  $('oauth-submit').disabled = true;
  clearTimeout(oauthTimer);
  try {
    const view = await api(`/oauth/codex/${encodeURIComponent(oauthSession.id)}/callback`, { method: 'POST', body: JSON.stringify({ callback_url: $('oauth-callback-url').value }) });
    if (epoch !== oauthEpoch) return;
    $('oauth-callback-url').value = '';
    await showOAuthStatus(view, epoch);
  } catch (error) {
    if (epoch !== oauthEpoch) return;
    $('oauth-error').textContent = error.message;
    oauthTimer = setTimeout(() => pollOAuth(epoch), 1500);
  } finally { if (epoch === oauthEpoch) $('oauth-submit').disabled = false; }
});
$('oauth-close').addEventListener('click', closeOAuth);
$('oauth-force-close').addEventListener('click', () => $('oauth-dialog').close());
$('oauth-dialog').addEventListener('cancel', (event) => {
  event.preventDefault();
  closeOAuth();
});
$('oauth-dialog').addEventListener('close', () => {
  if (oauthSession && ['pending', 'exchanging'].includes(oauthSession.status)) {
    api(`/oauth/codex/${encodeURIComponent(oauthSession.id)}`, { method: 'DELETE', keepalive: true }).catch(() => {});
    status('授权窗口已关闭，取消状态尚未确认；该会话会在到期后停止。');
  }
  oauthEpoch++;
  oauthPollSequence++;
  clearTimeout(oauthTimer);
  clearTimeout(oauthCopyTimer);
  oauthSession = null;
  oauthTarget = null;
  $('oauth-url').value = '';
  $('oauth-callback-url').value = '';
  $('oauth-copy-status').textContent = '';
  $('oauth-link').removeAttribute('href');
});
$('oauth-poll-retry').addEventListener('click', () => pollOAuth(oauthEpoch));
async function copyOAuthLink() {
  if (!$('oauth-url').value) return;
  clearTimeout(oauthCopyTimer);
  try {
    await navigator.clipboard.writeText($('oauth-url').value);
    $('oauth-copy-status').textContent = '已复制授权链接。';
  } catch {
    $('oauth-url').focus();
    $('oauth-url').select();
    $('oauth-copy-status').textContent = '自动复制不可用，链接已选中，请手动复制。';
  }
  oauthCopyTimer = setTimeout(() => { $('oauth-copy-status').textContent = ''; }, 4000);
}
if ('CommandEvent' in window) {
  document.addEventListener('command', (event) => {
    if (event.command === '--copy' && event.target === $('oauth-url')) copyOAuthLink();
  }, true);
} else {
  $('oauth-copy').addEventListener('click', copyOAuthLink);
}

$('logout').addEventListener('click', () => {
  generation++;
  key = '';
  accounts = [];
  $('accounts-body').replaceChildren();
  $('usage-body').replaceChildren();
  $('workspace').hidden = true;
  $('login').hidden = false;
  status('已退出');
  $('management-key').focus();
});
$('refresh').addEventListener('click', () => refresh().catch((error) => status(error.message)));
$('search').addEventListener('input', renderAccounts);
$('protocol-filter').addEventListener('change', renderAccounts);
$('state-filter').addEventListener('change', renderAccounts);
for (const id of ['range', 'group']) $(id).addEventListener('change', () => loadUsage(generation).catch((error) => status(error.message)));
for (const button of document.querySelectorAll('[data-view]')) button.addEventListener('click', () => {
  const view = button.dataset.view;
  const title = view === 'accounts' ? '账户管理' : '用量统计';
  $('page-title').textContent = title;
  $('breadcrumb').textContent = title;
  $('page-description').textContent = view === 'accounts' ? '每个账户的状态与额度，一目了然。' : '让每一次调用，都有迹可循。';
  document.title = `${title} · CPA 账户中心`;
  $('accounts-view').hidden = view !== 'accounts';
  $('usage-view').hidden = view !== 'usage';
  for (const item of document.querySelectorAll('[data-view]')) item.setAttribute('aria-pressed', String(item === button));
});
$('add-account').addEventListener('click', () => { $('form-error').textContent = ''; $('account-dialog').showModal(); });
$('cancel-account').addEventListener('click', () => $('account-dialog').close());
$('account-dialog').addEventListener('close', () => $('account-form').reset());
$('account-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  const values = Object.fromEntries(new FormData(event.currentTarget));
  values.models = [...new Set(values.models.split(',').map((v) => v.trim()).filter(Boolean))];
  try {
    await api('/accounts', { method: 'POST', body: JSON.stringify(values) });
    $('account-dialog').close();
    await refresh();
  } catch (error) { $('form-error').textContent = error.message; }
  finally { values.api_key = ''; button.disabled = false; }
});
$('cancel-delete').addEventListener('click', () => $('delete-dialog').close());
$('delete-dialog').addEventListener('close', () => { deleting = null; });
$('confirm-delete').addEventListener('click', async () => {
  if (!deleting) return;
  const button = $('confirm-delete');
  button.disabled = true;
  try {
    await api(`/accounts/${encodeURIComponent(deleting)}`, { method: 'DELETE' });
    $('delete-dialog').close();
    await refresh();
  } catch (error) { status(error.message); }
  finally { button.disabled = false; }
});

$('import-codex').addEventListener('click', () => {
  $('import-error').textContent = '';
  $('import-dialog').showModal();
});
$('cancel-import').addEventListener('click', () => $('import-dialog').close());
$('import-dialog').addEventListener('close', () => {
  $('import-form').reset();
  $('import-file').setCustomValidity('');
  $('import-file').removeAttribute('aria-invalid');
});
$('import-file').addEventListener('change', () => {
  $('import-file').setCustomValidity('');
  $('import-file').removeAttribute('aria-invalid');
  $('import-error').textContent = '';
});
$('import-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const file = $('import-file').files[0];
  if (!file) return;
  if (file.size > 128 * 1024) {
    $('import-file').setCustomValidity('凭据文件不能超过 128 KiB。');
    $('import-file').setAttribute('aria-invalid', 'true');
    $('import-file').reportValidity();
    return;
  }
  const button = event.submitter;
  const sessionKey = key;
  button.disabled = true;
  let credentials;
  try {
    try { credentials = JSON.parse(await file.text()); }
    catch { throw new Error('无法读取凭据 JSON，请检查文件格式。'); }
    if (key !== sessionKey || !$('import-dialog').open) return;
    await api('/accounts/import/codex', { method: 'POST', body: JSON.stringify({
      name: $('import-name').value, note: $('import-note').value, credentials,
    }) });
    if (key !== sessionKey) return;
    $('import-dialog').close();
    await refresh();
    status('Codex 账户已加密导入。点击“查询额度”获取订阅快照。');
  } catch (error) {
    $('import-error').textContent = error.message;
    $('import-error').tabIndex = -1;
    $('import-error').focus();
  } finally { credentials = null; button.disabled = false; }
});
