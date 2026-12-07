import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { chromium } from 'playwright';

const accounts = [{ id: 'existing', name: 'Existing subscription', protocol: 'openai', credential_kind: 'codex_oauth', base_url: 'https://chatgpt.com/backend-api/codex', models: [], enabled: true, note: '', codex: { email: 'test@example.com', plan_type: 'plus' } }];
const sessions = new Map();
const calls = [];
let holdStart = false;
let startReceived;
let releaseStart;
const startWaiting = new Promise((resolve) => { startReceived = resolve; });
const startRelease = new Promise((resolve) => { releaseStart = resolve; });
const summary = { rows: [], totals: { requests: 0, unmetered_requests: 0, total_tokens: null } };
const server = createServer(async (request, response) => {
  try {
    const path = new URL(request.url, 'http://localhost').pathname;
    if (!path.startsWith('/api/')) {
      const file = ({ '/': 'index.html', '/app.js': 'app.js', '/app.css': 'app.css' })[path];
      if (!file) { response.writeHead(404).end(); return; }
      const type = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html';
      response.writeHead(200, { 'content-type': `${type}; charset=utf-8` });
      response.end(await readFile(new URL(`../ui/${file}`, import.meta.url)));
      return;
    }
    assert.equal(request.headers.authorization, 'Bearer ui-test-management');
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    calls.push({ method: request.method, path, body });
    response.setHeader('content-type', 'application/json');
    if (path === '/api/v1/accounts') { response.end(JSON.stringify({ accounts })); return; }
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
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.locator('#management-key').fill('ui-test-management');
  await page.locator('#login-form button').click();
  await page.getByRole('rowheader', { name: /Existing subscription/ }).waitFor();
  assert.equal(await page.getByRole('button', { name: '重新授权', exact: true }).count(), 1);

  await page.locator('#login-codex').click();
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
  await page.getByRole('rowheader', { name: /New browser subscription/ }).waitFor();

  await page.getByRole('row').filter({ has: page.getByRole('rowheader', { name: /Existing subscription/ }) }).getByRole('button', { name: '重新授权' }).click();
  assert.equal(await page.locator('#oauth-name').inputValue(), 'Existing subscription');
  await page.locator('#oauth-start').click();
  await page.locator('#oauth-link-panel').waitFor();
  assert.equal(calls.filter((call) => call.method === 'POST' && call.path === '/api/v1/oauth/codex').at(-1).body.account_id, 'existing');
  await page.locator('#oauth-close').click();
  await page.locator('#oauth-dialog').waitFor({ state: 'hidden' });
  assert.equal(sessions.get('session-1').status, 'cancelled');
  assert.equal(accounts.length, 2);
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
  console.log('OAuth UI passed: existing OAuth rows, login, manual callback, reauthorization target, cancellation, no unsolicited provider queries.');
} finally {
  await browser.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
