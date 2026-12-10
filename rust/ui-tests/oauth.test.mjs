import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { once } from 'node:events';
import { chromium } from 'playwright';

const accounts = [{ id: 'existing', name: 'Existing subscription', protocol: 'openai', credential_kind: 'codex_oauth', base_url: 'https://chatgpt.com/backend-api/codex', models: [], enabled: true, note: '', codex: { email: 'test@example.com', plan_type: 'plus' } }];
accounts.push(
  { id: 'claude', name: 'Claude · 开发工作区', protocol: 'anthropic', credential_kind: 'api_key', base_url: 'https://api.anthropic.com/v1', models: ['claude-sonnet'], enabled: true, note: '日常开发与代码审查' },
  { id: 'gemini', name: 'Gemini · 备用账户', protocol: 'gemini', credential_kind: 'api_key', base_url: 'https://generativelanguage.googleapis.com/v1beta', models: ['gemini-pro'], enabled: false, note: '按需启用' },
);
accounts[0].quota = { observed_at: Date.now(), rate_limit: { primary_window: { used_percent: 38, limit_window_seconds: 18000, reset_at: Date.now() + 3600000 }, secondary_window: { used_percent: 62, limit_window_seconds: 604800, reset_at: Date.now() + 86400000 } } };
const sessions = new Map();
const calls = [];
let holdStart = false;
let startReceived;
let releaseStart;
const startWaiting = new Promise((resolve) => { startReceived = resolve; });
const startRelease = new Promise((resolve) => { releaseStart = resolve; });
let summary = { rows: [], totals: { requests: 0, unmetered_requests: 0, total_tokens: null } };
let dailyRows = [];
let dailyFailure = false;
let legacyInventory = { configured: false, accounts: [], skipped: 0 };
const server = createServer(async (request, response) => {
  try {
    const parsedUrl = new URL(request.url, 'http://localhost');
    const path = parsedUrl.pathname;
    response.setHeader('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (!path.startsWith('/api/')) {
      const file = ({ '/': 'index.html', '/app.js': 'app.js', '/app.css': 'app.css' })[path];
      if (!file) { response.writeHead(404).end(); return; }
      const type = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html';
      response.writeHead(200, { 'content-type': `${type}; charset=utf-8` });
      response.end(await readFile(new URL(`../ui/dist/${file}`, import.meta.url)));
      return;
    }
    assert.equal(request.headers.authorization, 'Bearer ui-test-management');
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    calls.push({ method: request.method, path, body, query: Object.fromEntries(parsedUrl.searchParams) });
    response.setHeader('content-type', 'application/json');
    if (path === '/api/v1/accounts/legacy-inventory') { response.end(JSON.stringify(legacyInventory)); return; }
    if (path === '/api/v1/accounts' && request.method === 'GET') { response.end(JSON.stringify({ accounts })); return; }
    if ((path === '/api/v1/accounts' || path === '/api/v1/accounts/import/codex') && request.method === 'POST') {
      const imported = path.endsWith('/codex');
      const value = imported ? { ...accounts[0], id: 'imported', name: body.name, note: body.note } : { id: 'created', name: body.name, protocol: body.protocol, display_channel: body.display_channel, base_url: body.base_url, models: body.models, note: body.note, enabled: true, credential_kind: 'api_key' };
      accounts.push(value);
      response.writeHead(201).end(JSON.stringify(value)); return;
    }
    const channelPath = path.match(/^\/api\/v1\/accounts\/([^/]+)\/display-channel$/);
    if (channelPath && request.method === 'POST') {
      const account = accounts.find((value) => value.id === channelPath[1]);
      assert.ok(account && account.credential_kind === 'api_key');
      account.display_channel = body.display_channel;
      response.end(JSON.stringify(account));
      return;
    }
    const accountPath = path.match(/^\/api\/v1\/accounts\/([^/]+)$/);
    if (accountPath && ['PATCH', 'DELETE'].includes(request.method)) {
      const index = accounts.findIndex((account) => account.id === accountPath[1]);
      assert.ok(index >= 0);
      if (request.method === 'PATCH') { accounts[index].enabled = body.enabled; response.end(JSON.stringify(accounts[index])); }
      else { accounts.splice(index, 1); response.writeHead(204).end(); }
      return;
    }
    if (path === '/api/v1/capabilities') { response.end(JSON.stringify({ protocols: ['openai', 'anthropic', 'gemini'], streaming: true, oauth_proxy: false, websocket: false, cross_protocol_translation: false })); return; }
    if (path.startsWith('/api/v1/usage/') && parsedUrl.searchParams.get('group_by') === 'day') {
      if (dailyFailure) { response.writeHead(503).end(JSON.stringify({ error: { message: 'mock daily history unavailable' } })); return; }
      response.end(JSON.stringify({ rows: dailyRows, totals: summary.totals })); return;
    }
    if (path.startsWith('/api/v1/usage/')) { response.end(JSON.stringify(summary)); return; }
    if (path === '/api/v1/oauth/codex' && request.method === 'POST') {
      const id = `session-${sessions.size}`;
      const value = { id, status: 'pending', expires_at: Date.now() + 600000, target: body.account_id, name: body.name };
      sessions.set(id, value);
      if (holdStart) { startReceived(); await startRelease; }
      response.writeHead(201).end(JSON.stringify({ ...value, authorization_url: `https://auth.openai.com/oauth/authorize?state=${id}`, redirect_uri: 'http://localhost:1455/auth/callback' }));
      return;
    }
    const match = path.match(/^\/api\/v1\/oauth\/codex\/([^/]+)(\/callback)?$/);
    if (match && sessions.has(match[1])) {
      const value = sessions.get(match[1]);
      if (request.method === 'DELETE') value.status = 'cancelled';
      if (match[2] && request.method === 'POST') {
        assert.equal(new URL(body.callback_url).searchParams.get('state'), value.id);
        value.status = 'succeeded';
        value.account_id = value.target ?? `account-${accounts.length}`;
        if (!value.target) accounts.push({ ...accounts[0], id: value.account_id, name: value.name });
      }
      response.end(JSON.stringify(value));
      return;
    }
    response.writeHead(404).end(JSON.stringify({ error: { message: 'unexpected mock route' } }));
  } catch (error) {
    response.writeHead(500).end(JSON.stringify({ error: { message: error.message } }));
  }
});

server.listen(0, '127.0.0.1');
await once(server, 'listening');
const browser = await chromium.launch();
try {
  await mkdir(new URL('./screenshots/', import.meta.url), { recursive: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, timezoneId: 'America/Los_Angeles' });
  const screenshot = (name) => page.screenshot({ path: new URL(`./screenshots/${name}.png`, import.meta.url).pathname, fullPage: true, animations: 'disabled' });
  const errors = [];
  await page.addInitScript(() => {
    globalThis.cspViolations = [];
    document.addEventListener('securitypolicyviolation', (event) => globalThis.cspViolations.push(event.violatedDirective));
  });
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  assert.equal(await page.title(), 'RouteDeck');
  await screenshot('login');
  await page.setViewportSize({ width: 375, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await screenshot('login-mobile');
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.keyboard.press('Tab');
  assert.equal(await page.locator('.skip-link').evaluate((element) => element === document.activeElement), true);
  await page.locator('#management-key').fill('ui-test-management');
  await page.locator('#login-form button').click();
  await page.getByRole('article', { name: 'Existing subscription' }).waitFor();
  const existing = page.getByRole('article', { name: 'Existing subscription', exact: true });
  const existingSummary = existing.locator('summary');
  const reauthorize = existing.getByRole('button', { name: '重新授权', exact: true });
  assert.equal(await reauthorize.count(), 0);
  await existingSummary.focus();
  await page.keyboard.press('Enter');
  await reauthorize.waitFor();
  await page.keyboard.press('Space');
  await reauthorize.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#account-count').textContent(), '3');
  await screenshot('accounts-desktop');
  await page.locator('#search').fill('example.com');
  assert.equal(await page.locator('#accounts-body article').count(), 1);
  await page.locator('#search').fill('');
  await page.locator('#state-filter').selectOption('disabled');
  assert.equal(await page.locator('#accounts-body article').count(), 1);
  await page.locator('#state-filter').selectOption('');
  const channels = page.getByRole('group', { name: '按渠道查看账号' });
  await channels.getByRole('button', { name: /Claude/ }).click();
  assert.equal(await page.locator('#accounts-body article').count(), 1);
  const antigravity = channels.getByRole('button', { name: /^Antigravity/ });
  await antigravity.focus();
  await page.keyboard.press('Enter');
  assert.equal(await antigravity.getAttribute('aria-pressed'), 'true');
  await page.locator('.channel-inventory-note').filter({ hasText: '尚未连接' }).waitFor();
  legacyInventory = { configured: true, skipped: 0, accounts: [
    { provider: 'antigravity', kind: 'oauth', name: 'ag-1', email: 'demo-one@example.test', enabled: true },
    { provider: 'antigravity', kind: 'oauth', name: 'ag-2', email: 'demo-two@example.test', enabled: false },
  ] };
  await page.locator('#refresh').click();
  await channels.getByRole('button', { name: 'Antigravity 2' }).waitFor();
  assert.equal(await page.locator('#accounts-body article').count(), 2);
  assert.equal(await page.locator('#accounts-body .card-actions').count(), 0);
  assert.equal(await page.getByRole('region', { name: 'OAuth 账号 2' }).locator('article').count(), 2);
  await page.locator('#kind-filter').selectOption('api_key');
  assert.equal(await page.locator('#accounts-body article').count(), 0);
  await page.locator('#kind-filter').selectOption('');
  await screenshot('channel-antigravity');
  await page.locator('#state-filter').selectOption('disabled');
  assert.equal(await page.locator('#accounts-body article').count(), 1);
  assert.match(await page.locator('#accounts-body').textContent(), /demo-two@example.test/);
  await page.locator('#state-filter').selectOption('');
  await page.locator('#search').fill('demo-one@example.test');
  assert.equal(await page.locator('#accounts-body article').count(), 1);
  assert.match(await antigravity.textContent(), /2/);
  await page.locator('#search').fill('');
  await channels.getByRole('button', { name: /^全部渠道/ }).click();
  assert.equal(await page.locator('#accounts-body article').count(), 5);
  await page.setViewportSize({ width: 375, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  const navBounds = await page.locator('nav button').evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().top));
  assert.equal(navBounds[0], navBounds[1]);
  await screenshot('accounts-mobile');
  for (const width of [320, 720, 1024]) {
    await page.setViewportSize({ width, height: 840 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `Account workspace overflows at ${width}px`);
    assert.equal(await page.getByRole('navigation').count(), 1);
    assert.equal(await page.getByRole('button', { name: /账户管理/ }).getAttribute('aria-pressed'), 'true');
  }
  await page.setViewportSize({ width: 375, height: 844 });
  assert.equal(await page.locator('#accounts-body summary').first().isVisible(), true);
  await page.locator('#add-account').click();
  await page.locator('#account-dialog').waitFor();
  const scrollBeforeModalWheel = await page.evaluate(() => window.scrollY);
  await page.mouse.move(2, 400);
  await page.mouse.wheel(0, 250);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.evaluate(() => window.scrollY), scrollBeforeModalWheel, 'Scrolling the modal backdrop must not scroll the account list');
  await page.keyboard.press('Escape');
  await page.locator('#account-dialog').waitFor({ state: 'hidden' });
  await page.mouse.wheel(0, 250);
  await page.waitForFunction((before) => window.scrollY > before, scrollBeforeModalWheel);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator('[data-view="usage"]').click();
  await page.locator('#usage-empty').waitFor();
  assert.equal(await page.title(), '用量统计 · RouteDeck');
  await page.locator('#heatmap-grid button').first().waitFor();
  await page.waitForFunction(() => document.querySelectorAll('#heatmap-grid button').length === 365);
  const yearCall = calls.filter((call) => call.query.group_by === 'day').at(-1);
  const utcToday = Math.floor(Number(yearCall.query.to) / 86400000) * 86400000;
  assert.equal(Number(yearCall.query.from), utcToday - 364 * 86400000);
  await page.locator('#heatmap-range').selectOption('90');
  await page.waitForFunction(() => document.querySelectorAll('#heatmap-grid button').length === 90);
  assert.equal(await page.locator('#heatmap-total').textContent(), '0');
  assert.equal(await page.locator('#heatmap-grid button:not(.heat-level-0)').count(), 0);
  const dayMs = 86400000;
  const todayUtc = Math.floor(Date.now() / dayMs) * dayMs;
  const todayKey = new Date(todayUtc).toISOString().slice(0, 10);
  dailyRows = Array.from({ length: 90 }, (_, index) => {
    const key = new Date(todayUtc - (89 - index) * dayMs).toISOString().slice(0, 10);
    if (index === 89) return { key, requests: 36, total_tokens: 123456, unmetered_requests: 2 };
    if (index === 88 || index % 11 === 0) return { key, requests: 130, total_tokens: null, unmetered_requests: 130 };
    if (index === 87) return { key, requests: 130, total_tokens: 0, unmetered_requests: 0 };
    if (index === 86) return { key, requests: 130, total_tokens: 999, unmetered_requests: 0 };
    if (index % 6 === 0) return { key, requests: 0, total_tokens: null, unmetered_requests: 0 };
    return { key, requests: ((index * 17) % 127) + 1, total_tokens: [754, 9076, 42201, 234400, 6200, 13970, 150500][index % 7], unmetered_requests: 0 };
  });
  summary = { rows: [{ key: 'existing', requests: 24, successes: 23, input_tokens: 1200, output_tokens: 800, unmetered_requests: 1 }, { key: 'claude', requests: 12, successes: 12, input_tokens: null, output_tokens: null, unmetered_requests: 12 }], totals: { requests: 36, total_tokens: 2000, unmetered_requests: 13 } };
  await page.locator('#refresh').click();
  const totalDaily = dailyRows.reduce((sum, row) => sum + (row.total_tokens ?? 0), 0);
  await page.locator('#heatmap-total').filter({ hasText: totalDaily.toLocaleString('zh-CN') }).waitFor();
  assert.equal(await page.locator('#heatmap-grid button[tabindex="0"]').count(), 1);
  const todayCell = page.locator(`#heatmap-grid button[data-date="${todayKey}"]`);
  assert.equal(await todayCell.getAttribute('data-requests'), '36');
  assert.match(await todayCell.getAttribute('aria-label'), /UTC.*至少 123,456 Token.*36 次请求/);
  assert.match(await todayCell.getAttribute('class'), /heat-level-4 heat-partial/);
  const cellAt = (index) => page.locator(`#heatmap-grid button[data-date="${dailyRows[index].key}"]`);
  assert.match(await cellAt(88).getAttribute('class'), /heat-level-unknown/);
  assert.match(await cellAt(88).getAttribute('aria-label'), /Token 未知/);
  assert.match(await cellAt(87).getAttribute('class'), /heat-level-0/);
  assert.match(await cellAt(86).getAttribute('class'), /heat-level-1/);
  assert.equal(await cellAt(86).getAttribute('data-requests'), '130');

  await todayCell.focus();
  await page.keyboard.press('ArrowLeft');
  const previousWeek = new Date(todayUtc - 7 * dayMs).toISOString().slice(0, 10);
  assert.equal(await page.evaluate(() => document.activeElement.dataset.date), previousWeek);
  await page.keyboard.press('Home');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.date), dailyRows[0].key);
  await page.keyboard.press('End');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.date), todayKey);
  assert.match(await page.locator('#heatmap-detail').textContent(), /至少 123,456 Token.*36 次请求.*2 次缺少 Token/);
  const dailyCall = calls.filter((call) => call.query.group_by === 'day').at(-1);
  assert.equal(Number(dailyCall.query.from), todayUtc - 89 * dayMs);
  assert.equal(Number(dailyCall.query.from) % dayMs, 0);
  assert.equal(await page.locator('#usage-body tr').count(), 2);
  assert.match(await page.locator('#usage-body').textContent(), /未知/);
  await screenshot('usage-desktop');
  await page.locator('.heatmap-stage').screenshot({ path: new URL('./screenshots/token-heatmap.png', import.meta.url).pathname });
  await page.setViewportSize({ width: 375, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await page.locator('[data-view="accounts"]').click();
  await page.locator('[data-view="usage"]').click();
  await page.locator('#heatmap-range').selectOption('90');
  await page.locator('#heatmap-total').filter({ hasText: totalDaily.toLocaleString('zh-CN') }).waitFor();
  await page.waitForFunction(() => document.querySelector('.heatmap-scroll').scrollLeft > 0);
  await page.evaluate(() => window.scrollTo(0, 0));
  await screenshot('usage-mobile');
  await page.setViewportSize({ width: 320, height: 840 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  assert.equal(await page.locator('.heatmap-scroll').evaluate((el) => el.scrollWidth > el.clientWidth), true);
  await page.setViewportSize({ width: 1440, height: 1000 });
  dailyFailure = true;
  await page.locator('#refresh').click();
  await page.locator('#heatmap-error').waitFor();
  assert.equal(await page.locator('#heatmap-grid').count(), 0);
  dailyFailure = false;
  await page.locator('#heatmap-error button').click();
  await page.locator('#heatmap-total').filter({ hasText: totalDaily.toLocaleString('zh-CN') }).waitFor();
  const olderKey = new Date(todayUtc - 120 * dayMs).toISOString().slice(0, 10);
  dailyRows.push({ key: olderKey, requests: 2, total_tokens: 123000, unmetered_requests: 0 });
  await page.locator('#heatmap-range').selectOption('365');
  await page.locator(`#heatmap-grid button[data-date="${olderKey}"]`).waitFor();
  assert.equal(await page.locator('#heatmap-grid button').count(), 365);
  assert.equal(await page.locator('#heatmap-total').textContent(), (totalDaily + 123000).toLocaleString('zh-CN'));
  await page.locator('#heatmap-range').selectOption('90');
  await page.waitForFunction(() => document.querySelectorAll('#heatmap-grid button').length === 90);
  await page.locator('[data-view="proxy"]').click();
  await page.locator('#proxy-view').waitFor();
  assert.equal(await page.locator('#proxy-base').inputValue(), `http://127.0.0.1:${server.address().port}/v1`);
  assert.match(await page.locator('#proxy-view').textContent(), /CPA_PROXY_KEY/);
  assert.match(await page.locator('#proxy-view').textContent(), /迁移中/);
  await screenshot('proxy-desktop');
  await page.locator('[data-view="accounts"]').click();
  await page.locator('#add-account').click();
  await page.keyboard.press('Escape');
  await page.locator('#account-dialog').waitFor({ state: 'hidden' });
  await page.locator('#add-account').click();
  await page.locator('#account-name').fill('Created API account');
  await page.locator('#account-channel').selectOption('antigravity');
  await page.locator('#account-base').fill('https://api.openai.com/v1');
  await page.locator('#account-key').fill('private-ui-upstream-secret');
  await page.locator('#account-models').fill('model-a, model-b, model-a');
  await page.locator('#account-form button[type=submit]').click();
  await page.getByRole('article', { name: 'Created API account' }).waitFor();
  assert.deepEqual(calls.find((call) => call.method === 'POST' && call.path === '/api/v1/accounts').body.models, ['model-a', 'model-b']);
  assert.equal((await page.content()).includes('private-ui-upstream-secret'), false);
  const createdCard = page.getByRole('article', { name: 'Created API account', exact: true });
  await channels.getByRole('button', { name: 'Antigravity 3' }).click();
  assert.equal(await page.getByRole('region', { name: 'OAuth 账号 2' }).locator('article').count(), 2);
  assert.equal(await page.getByRole('region', { name: 'API Key 接入 1' }).locator('article').count(), 1);
  await screenshot('antigravity-oauth-api');
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await screenshot('antigravity-mobile');
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator('#kind-filter').selectOption('api_key');
  assert.equal(await page.locator('#accounts-body article').count(), 1);
  assert.match(await createdCard.textContent(), /OpenAI/);
  await createdCard.locator('summary').click();
  await createdCard.getByRole('button', { name: '改渠道', exact: true }).click();
  await page.locator('#account-channel').selectOption('');
  await page.getByRole('button', { name: '保存渠道' }).click();
  await createdCard.waitFor({ state: 'hidden' });
  await page.locator('#kind-filter').selectOption('');
  await channels.getByRole('button', { name: 'OpenAI 1' }).click();
  await createdCard.waitFor();
  assert.equal(accounts.find((account) => account.id === 'created').protocol, 'openai');
  assert.equal(accounts.find((account) => account.id === 'created').base_url, 'https://api.openai.com/v1');
  await channels.getByRole('button', { name: /^全部渠道/ }).click();
  await createdCard.locator('summary').click();
  await createdCard.getByRole('button', { name: '停用', exact: true }).click();
  await createdCard.getByRole('button', { name: '启用', exact: true }).waitFor();
  assert.equal(accounts.find((account) => account.id === 'created').enabled, false);
  await createdCard.getByRole('button', { name: '删除 Created API account', exact: true }).click();
  await page.locator('#cancel-delete').click();
  assert.ok(accounts.some((account) => account.id === 'created'));
  await createdCard.getByRole('button', { name: '删除 Created API account', exact: true }).click();
  await page.locator('#confirm-delete').click();
  await page.getByRole('article', { name: 'Created API account' }).waitFor({ state: 'hidden' });
  await page.locator('#import-codex').click();
  await page.locator('#import-name').fill('Imported test account');
  await page.locator('#import-file').setInputFiles({ name: 'oversize.json', mimeType: 'application/json', buffer: Buffer.alloc(129 * 1024, ' ') });
  await page.locator('#import-form button[type=submit]').click();
  await page.locator('#import-error').filter({ hasText: '128 KiB' }).waitFor();
  assert.equal(calls.some((call) => call.path === '/api/v1/accounts/import/codex'), false);
  await page.locator('#import-file').setInputFiles({ name: 'auth.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ type: 'codex', access_token: 'private-test-import-token' })) });
  await page.locator('#import-form button[type=submit]').click();
  await page.getByRole('article', { name: 'Imported test account' }).waitFor();
  assert.equal((await page.content()).includes('private-test-import-token'), false);
  await page.getByRole('article', { name: 'Imported test account', exact: true }).locator('summary').click();
  await page.getByRole('button', { name: '删除 Imported test account', exact: true }).click();
  await page.locator('#confirm-delete').click();
  await page.getByRole('article', { name: 'Imported test account' }).waitFor({ state: 'hidden' });
  assert.equal(accounts.length, 3);

  await page.locator('#login-codex').click();
  await screenshot('oauth-dialog');
  await page.locator('#oauth-name').fill('New browser subscription');
  await page.locator('#oauth-loopback').uncheck();
  await page.locator('#oauth-start').click();
  await page.locator('#oauth-link-panel').waitFor();
  const authorization = new URL(await page.locator('#oauth-url').inputValue());
  assert.equal(authorization.origin, 'https://auth.openai.com');
  assert.equal(await page.locator('#oauth-link').getAttribute('target'), '_blank');
  assert.equal(await page.locator('#oauth-link').getAttribute('rel'), 'noopener noreferrer');
  const callback = new URL('http://localhost:1455/auth/callback');
  callback.searchParams.set('state', authorization.searchParams.get('state'));
  callback.searchParams.set('code', 'fake-code');
  await page.locator('#oauth-callback-url').fill(callback.href);
  await page.locator('#oauth-submit').click();
  await page.locator('#oauth-status').filter({ hasText: '授权成功' }).waitFor();
  await page.locator('#oauth-close').click();
  await page.getByRole('article', { name: 'New browser subscription' }).waitFor();

  await existingSummary.click();
  await reauthorize.click();
  assert.equal(await page.locator('#oauth-name').inputValue(), 'Existing subscription');
  await page.locator('#oauth-start').click();
  await page.locator('#oauth-link-panel').waitFor();
  assert.equal(calls.filter((call) => call.method === 'POST' && call.path === '/api/v1/oauth/codex').at(-1).body.account_id, 'existing');
  await page.locator('#oauth-close').click();
  await page.locator('#oauth-dialog').waitFor({ state: 'hidden' });
  assert.equal(sessions.get('session-1').status, 'cancelled');
  assert.equal(accounts.length, 4);
  const delayedId = `session-${sessions.size}`;
  holdStart = true;
  await page.locator('#login-codex').click();
  await page.locator('#oauth-name').fill('Delayed login');
  await page.locator('#oauth-start').click();
  await startWaiting;
  await page.locator('#oauth-close').click();
  await page.locator('#oauth-dialog').waitFor({ state: 'hidden' });
  await page.locator('#login-codex').click();
  await page.locator('#oauth-name').fill('Current login');
  const delayedCancelled = page.waitForResponse((response) => response.request().method() === 'DELETE' && response.url().endsWith(`/oauth/codex/${delayedId}`));
  releaseStart();
  await delayedCancelled;
  assert.equal(sessions.get(delayedId).status, 'cancelled');
  assert.equal(await page.locator('#oauth-name').inputValue(), 'Current login');
  assert.equal(await page.locator('#oauth-link-panel').isVisible(), false);
  assert.equal(await page.locator('#oauth-settings').isDisabled(), false);
  await page.locator('#oauth-close').click();
  assert.equal(calls.filter((call) => call.path.includes('/quota') || call.path.includes('/refresh')).length, 0);
  const twoClick = (name) => page.getByRole('button', { name, exact: true }).click();
  const open2fa = () => page.locator('[data-view="twofactor"]').click();
  const originalCalls = calls.length;
  const sent = [];
  const watchApi = (request) => { if (request.url().includes('/api/')) sent.push(request.postData()); };
  page.on('request', watchApi);
  const passphrase = 'example test passphrase';
  const setupKey = 'JBSWY3DPEHPK3PXP';
  await open2fa();
  await page.locator('#factor-phrase').fill(passphrase);
  await page.locator('#factor-confirm').fill(passphrase);
  await twoClick('创建保险库');
  const addFactor = async (type, detail, newAccount) => {
    if (newAccount && await page.getByRole('button', { name: '添加账号', exact: true }).count()) {
      await twoClick('添加账号');
    } else if (!newAccount) {
      await twoClick('添加验证方式');
    }
    await page.locator('#factor-kind').selectOption(type);
    if (newAccount && newAccount !== 'uri') {
      await page.locator('#factor-service').fill(newAccount[0]);
      await page.locator('#factor-account').fill(newAccount[1]);
    }
    await page.locator('#factor-content').fill(detail);
    await twoClick('添加到保险库');
    await page.locator('#factor-add form').waitFor({ state: 'hidden' });
  };
  await addFactor('totp', `otpauth://totp/Google:test-user%40example.test?secret=${setupKey}&issuer=Google`, 'uri');
  await addFactor('backup', '1111 2222\n3333 4444');
  await addFactor('prompt', '备用手机');
  await addFactor('passkey', 'Windows Hello');
  await addFactor('hardware', '备用安全密钥');
  await addFactor('backup', '9999 0000', ['gOoGLE', 'studio@example.test']);
  await addFactor('hardware', '工作安全密钥', ['GitHub', 'studio']);
  const testAccount = page.locator('.factor-accounts').getByRole('button', { name: /^test-user@example\.test/ });
  const studioAccount = page.locator('.factor-accounts').getByRole('button', { name: /^studio@example\.test/ });
  await testAccount.focus();
  await page.keyboard.press('Enter');
  assert.equal(await testAccount.getAttribute('aria-pressed'), 'true');
  assert.equal(await studioAccount.getAttribute('aria-pressed'), 'false');
  assert.match(await page.locator('.factor-provider h3').first().textContent(), /Google2/);
  assert.equal(await page.locator('.factor-provider').count(), 2);
  assert.equal(await page.locator('.factor-group').count(), 1);
  assert.equal(await page.locator('.factor-row').count(), 5);
  assert.equal(await page.locator('output').count(), 0);
  await page.setViewportSize({ width: 320, height: 840 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await screenshot('two-factor-vault');
  await page.setViewportSize({ width: 390, height: 844 });
  const localLayout = await page.locator('.factor-accounts').evaluate(rail => {
    const railRect = rail.getBoundingClientRect();
    return [...rail.querySelectorAll('.factor-provider button')].every(button => {
      const rect = button.getBoundingClientRect();
      return rect.left >= railRect.left && rect.right <= railRect.right;
    });
  });
  assert.ok(localLayout, 'Factor account rows must fit inside the account rail.');
  await screenshot('two-factor-mobile');
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator('#factor-search').fill('studio@example.test');
  assert.equal(await page.locator('.factor-provider button').count(), 1);
  assert.equal(await studioAccount.getAttribute('aria-pressed'), 'true');
  await page.locator('#factor-search').fill('');
  await studioAccount.click();
  assert.equal(await page.locator('.factor-row').count(), 1);
  await twoClick('添加验证方式');
  assert.equal(await page.locator('#factor-account').count(), 0);
  await page.locator('#factor-content').fill(`otpauth://totp/Google:test-user%40example.test?secret=${setupKey}&issuer=Google`);
  await twoClick('添加到保险库');
  await page.getByText('链接里的账号或服务与当前账号不符，未添加。请切到对应账号。').waitFor();
  assert.equal(await page.locator('#factor-content').inputValue(), '');
  await twoClick('取消添加');
  await twoClick('显示下一枚');
  assert.equal(await page.locator('output[aria-label="备用验证码"]').textContent(), '9999 0000');
  await testAccount.click();
  assert.equal(await page.locator('output').count(), 0);
  await twoClick('显示动态码');
  await page.locator('output[aria-label="动态验证码"]').filter({ hasText: /^\d{6}$/ }).waitFor();
  await twoClick('隐藏');
  await twoClick('显示下一枚');
  assert.equal(await page.locator('output[aria-label="备用验证码"]').textContent(), '1111 2222');
  await twoClick('标记已用');
  await page.getByText('1 个未用', { exact: true }).waitFor();
  await twoClick('显示下一枚');
  assert.equal(await page.locator('output[aria-label="备用验证码"]').textContent(), '3333 4444');
  await twoClick('隐藏');
  assert.ok(!(await page.content()).includes(setupKey));

  const started = page.waitForEvent('download');
  await twoClick('保存加密文件');
  const download = await started;
  assert.equal(download.suggestedFilename(), 'RouteDeck-2FA.rdvault');
  const exported = await readFile(await download.path());
  for (const secret of [passphrase, setupKey, '1111 2222', 'test-user@example.test']) assert.ok(!exported.includes(secret));
  await twoClick('确认文件已保存');
  await page.locator('[data-view="accounts"]').click();
  await open2fa();
  assert.equal(await page.locator('.factor-row').count(), 0);
  assert.ok(!(await page.content()).includes('test-user@example.test'));
  await page.locator('#factor-file').setInputFiles({ name: download.suggestedFilename(), mimeType: 'application/json', buffer: exported });
  await page.getByText('已读取加密文件，请输入保险库口令。').waitFor();
  await page.locator('#factor-phrase').fill('wrong test passphrase');
  await twoClick('解锁');
  await page.getByText('无法解锁。请检查口令或保险库文件。').waitFor();
  await page.locator('#factor-phrase').fill(passphrase);
  await twoClick('解锁');
  await testAccount.click();
  await page.getByText('1 个未用', { exact: true }).waitFor();
  await twoClick('显示下一枚');
  assert.equal(await page.locator('output[aria-label="备用验证码"]').textContent(), '3333 4444');
  await studioAccount.click();
  assert.equal(await page.locator('output').count(), 0);
  await twoClick('显示下一枚');
  assert.equal(await page.locator('output[aria-label="备用验证码"]').textContent(), '9999 0000');
  assert.equal(calls.length, originalCalls);
  assert.deepEqual(sent, []);
  await testAccount.click();
  await addFactor('private', 'sample-not-a-real-password');
  const card = page.getByRole('group', { name: '账号概览' });
  const cardSecret = card.locator('output[aria-label="本机密钥或密码"]');
  assert.equal(await cardSecret.count(), 0);
  await twoClick('显示密钥');
  assert.equal(await cardSecret.textContent(), 'sample-not-a-real-password');
  await studioAccount.click();
  assert.equal(await cardSecret.count(), 0);
  await testAccount.click();
  assert.equal(await cardSecret.count(), 0);
  assert.equal(await page.locator('#snapshot-tokens').textContent(), '未关联');

  summary = { rows: [
    {key: 'existing', requests: 4, total_tokens: 1234, unmetered_requests: 1},
    {key: 'claude', requests: 1, total_tokens: 99999, unmetered_requests: 0},
  ], totals: {requests: 5, total_tokens: 101233, unmetered_requests: 1} };
  await page.locator('#snapshot-account').selectOption('existing');
  await page.locator('#snapshot-tokens').filter({hasText: '≥ 1,234'}).waitFor();
  assert.match(await card.textContent(), /62%/);
  assert.match(await card.textContent(), /38%/);
  assert.equal((await card.textContent()).includes('99,999'), false);
  const cardRequest = calls.filter(call => call.query.auth_file === 'existing').at(-1);
  assert.equal(cardRequest.query.group_by, 'auth_file');
  assert.equal(Number(cardRequest.query.from) % 86400000, 0);
  assert.equal(cardRequest.method, 'GET');
  await studioAccount.click();
  assert.equal(await page.locator('#snapshot-tokens').textContent(), '未关联');
  assert.ok(await page.locator('#snapshot-account option[value="existing"]').isDisabled());
  await testAccount.click();
  await page.locator('#snapshot-tokens').filter({hasText: '≥ 1,234'}).waitFor();
  await screenshot('account-snapshot');
  const cardFile = page.waitForEvent('download');
  await twoClick('保存加密文件');
  const snapshotDownload = await cardFile;
  const snapshotBytes = await readFile(await snapshotDownload.path());
  for (const text of ['sample-not-a-real-password', 'linkedAccountId', 'test-user@example.test']) assert.ok(!snapshotBytes.includes(text));
  await twoClick('确认文件已保存');
  await twoClick('锁定');
  assert.equal(await page.locator('output').count(), 0);
  assert.ok(sent.every(body => body === null));
  assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);
  page.off('request', watchApi);
  assert.deepEqual(errors, []);
  assert.deepEqual(await page.evaluate(() => globalThis.cspViolations), []);
  console.log('2FA vault and OAuth UI passed: existing OAuth rows, login, manual callback, reauthorization target, cancellation, no unsolicited provider queries.');
} finally {
  await browser.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
