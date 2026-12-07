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
  const visible = accounts.filter((a) => (!protocol || a.protocol === protocol)
    && [a.name, a.note, ...a.models].join(' ').toLowerCase().includes(query));
  $('accounts-body').replaceChildren(...visible.map((account) => {
    const row = document.createElement('tr');
    const name = cell('th', account.name);
    name.append(cell('small', account.note));
    const provider = cell('td', account.protocol);
    provider.append(cell('small', account.base_url));
    const state = cell('td', '');
    const pill = cell('span', account.enabled ? '已启用' : '已停用');
    pill.className = account.enabled ? 'pill' : 'pill off';
    state.append(pill);
    const actions = cell('td', '');
    const group = document.createElement('div');
    group.className = 'table-actions';
    group.append(action(account.enabled ? '停用' : '启用', async () => {
      await api(`/accounts/${encodeURIComponent(account.id)}`, { method: 'PATCH', body: JSON.stringify({ enabled: !account.enabled }) });
      await refresh();
    }), action('删除', () => {
      deleting = account.id;
      $('delete-description').textContent = `即将删除「${account.name}」。`;
      $('delete-dialog').showModal();
    }));
    actions.append(group);
    row.append(name, provider, cell('td', account.models.join(', ')), state, actions);
    return row;
  }));
  $('account-empty').hidden = visible.length > 0;
  $('account-empty').textContent = accounts.length ? '没有匹配的账户。' : '还没有账户。添加一个 API Key 账户开始使用。';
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
  $('usage-body').replaceChildren(...summary.rows.map((bucket) => {
    const row = document.createElement('tr');
    row.append(cell('th', $('group').value === 'auth_file' ? names.get(bucket.key) ?? bucket.key : bucket.key));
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
for (const id of ['range', 'group']) $(id).addEventListener('change', () => loadUsage(generation).catch((error) => status(error.message)));
for (const button of document.querySelectorAll('[data-view]')) button.addEventListener('click', () => {
  const view = button.dataset.view;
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
