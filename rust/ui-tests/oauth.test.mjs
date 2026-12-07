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
const server = createServer(async (request, response) => {
  try {
    const path = new URL(request.url, 'http://localhost').pathname;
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
    calls.push({ method: request.method, path, body });
    response.setHeader('content-type', 'application/json');
    if (path === '/api/v1/accounts') { response.end(JSON.stringify({ accounts })); return; }
    if (path === '/api/v1/capabilities') { response.end(JSON.stringify({ protocols: ['openai', 'anthropic', 'gemini'], streaming: true, oauth_proxy: false, websocket: false, cross_protocol_translation: false })); return; }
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
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const screenshot = (name) => page.screenshot({ path: new URL(`./screenshots/${name}.png`, import.meta.url).pathname, fullPage: true });
  const errors = [];
  await page.addInitScript(() => {
    globalThis.cspViolations = [];
    document.addEventListener('securitypolicyviolation', (event) => globalThis.cspViolations.push(event.violatedDirective));
  });
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await screenshot('login');
  await page.keyboard.press('Tab');
  assert.equal(await page.locator('.skip-link').evaluate((element) => element === document.activeElement), true);
  await page.locator('#management-key').fill('ui-test-management');
  await page.locator('#login-form button').click();
  await page.getByRole('heading', { name: 'Existing subscription' }).waitFor();
  assert.equal(await page.getByRole('button', { name: '重新授权', exact: true }).count(), 1);
  assert.equal(await page.locator('#account-count').textContent(), '3');
  await screenshot('accounts-desktop');
  await page.locator('#search').fill('example.com');
  assert.equal(await page.locator('#accounts-body article').count(), 1);
  await page.locator('#search').fill('');
  await page.locator('#state-filter').selectOption('disabled');
  assert.equal(await page.locator('#accounts-body article').count(), 1);
  await page.locator('#state-filter').selectOption('');
  await page.locator('#protocol-filter').selectOption('anthropic');
  assert.equal(await page.locator('#accounts-body article').count(), 1);
  await page.locator('#protocol-filter').selectOption('');
  await page.setViewportSize({ width: 375, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  const navBounds = await page.locator('nav button').evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().top));
  assert.equal(navBounds[0], navBounds[1]);
  await screenshot('accounts-mobile');
  assert.equal(await page.locator('#accounts-body button').first().isVisible(), true);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator('[data-view="usage"]').click();
  await page.locator('#usage-empty').waitFor();
  assert.equal(await page.title(), '用量统计 · CPA 账户中心');
  assert.equal(await page.locator('#usage-distribution').isVisible(), false);
  summary = { rows: [{ key: 'existing', requests: 24, successes: 23, input_tokens: 1200, output_tokens: 800, unmetered_requests: 1 }, { key: 'claude', requests: 12, successes: 12, input_tokens: null, output_tokens: null, unmetered_requests: 12 }], totals: { requests: 36, total_tokens: 2000, unmetered_requests: 13 } };
  await page.locator('#refresh').click();
  await page.locator('#usage-bars meter').first().waitFor();
  assert.equal(await page.locator('#usage-bars meter').first().getAttribute('aria-label'), 'Existing subscription：24 次请求');
  assert.equal(await page.locator('#usage-body tr').count(), 2);
  assert.match(await page.locator('#usage-body').textContent(), /未知/);
  await screenshot('usage-desktop');
  await page.locator('[data-view="proxy"]').click();
  await page.locator('#proxy-view').waitFor();
  assert.equal(await page.locator('#proxy-base').inputValue(), `http://127.0.0.1:${server.address().port}/v1`);
  assert.match(await page.locator('#proxy-view').textContent(), /CPA_PROXY_KEY/);
  assert.match(await page.locator('#proxy-view').textContent(), /迁移中/);
  await screenshot('proxy-desktop');
  await page.locator('[data-view="accounts"]').click();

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
  await page.getByRole('heading', { name: 'New browser subscription' }).waitFor();

  await page.locator('.account-card').filter({ has: page.getByRole('heading', { name: 'Existing subscription', exact: true }) }).getByRole('button', { name: '重新授权', exact: true }).click();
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
  assert.deepEqual(errors, []);
  assert.deepEqual(await page.evaluate(() => globalThis.cspViolations), []);
  console.log('OAuth UI passed: existing OAuth rows, login, manual callback, reauthorization target, cancellation, no unsolicited provider queries.');
} finally {
  await browser.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
