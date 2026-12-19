// H-1 回归：独立 agent-host 的非 GET/HEAD HTTP API 必须挡住同浏览器本地恶意网页的跨端口 CSRF。
// 覆盖 Cookie（浏览器/App）与 Bearer（host 自身 CLI）两条认证路径；测试只读临时目录。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { callHost, findHost } from '../agent-host/lib/instance.js';
import { startAgentHost } from '../agent-host/lib/server.js';

const home = mkdtempSync(join(tmpdir(), 'agent-host-csrf-home-'));
const savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = process.env.USERPROFILE = home;
after(() => {
  for (const [name, value] of Object.entries(savedHome)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  rmSync(home, { recursive: true, force: true });
});

const GATEWAY = '/dsh-go/v1/gateway';
const SERVICE = '/dsh-go/v1/agent-host';
const DSH = '/dsh-go/v1/dsh';
const OTHER_ORIGIN = 'http://127.0.0.1:1';

async function hostFor(t) {
  const root = mkdtempSync(join(tmpdir(), 'agent-host-csrf-data-'));
  const host = await startAgentHost({
    host: '127.0.0.1',
    dataRoot: root,
    gateway: {
      name: 'origin-check',
      listen: { host: '127.0.0.1', port: 0, discoveryPort: null },
      backoff: { min: 30, max: 250 },
    },
    dsh: { home, env: { PATH: '' } },
  });
  t.after(async () => {
    await host.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });
  const url = new URL(host.url);
  const token = url.searchParams.get('token');
  const login = await fetch(url, { redirect: 'manual' });
  assert.equal(login.status, 303);
  const setCookie = login.headers.get('set-cookie');
  assert.ok(setCookie?.startsWith('dsh-go-agents-auth='));
  await login.arrayBuffer();
  return { host, root, url, token, cookie: setCookie.split(';', 1)[0] };
}

function post(url, path, { headers = {}, body = {}, json = true } = {}) {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  return fetch(new URL(path, url), {
    method: 'POST',
    headers: { ...(json ? { 'content-type': 'application/json' } : {}), ...headers },
    body: payload,
  });
}

async function state(url, cookie) {
  const response = await fetch(new URL(GATEWAY, url), { headers: { cookie } });
  assert.equal(response.status, 200);
  return response.json();
}

test('跨站 Cookie POST 被拒绝且没有副作用；同源浏览器与无 Origin 的 App 路径正常', async t => {
  const { url, cookie } = await hostFor(t);
  assert.equal((await state(url, cookie)).name, 'origin-check');

  // 报告复现：不同端口属于 same-site，Cookie 会随 text/plain 简单请求发出。
  const rename = await post(url, GATEWAY, {
    headers: { cookie, origin: OTHER_ORIGIN, 'content-type': 'text/plain' },
    body: { action: 'rename', name: 'pwned' },
  });
  assert.equal(rename.status, 403);
  assert.equal((await rename.json()).error.code, 'forbidden');
  assert.equal((await state(url, cookie)).name, 'origin-check', '跨站请求不得改名');

  const stop = await post(url, SERVICE, {
    headers: { cookie, origin: OTHER_ORIGIN, 'content-type': 'text/plain' },
    body: { action: 'stop' },
  });
  assert.equal(stop.status, 403);
  const ping = await fetch(new URL(`${SERVICE}?ping=1`, url), { headers: { cookie } });
  assert.equal(ping.status, 200, '跨站请求不得停服');

  const install = await post(url, DSH, {
    headers: { cookie, origin: OTHER_ORIGIN, 'content-type': 'text/plain' },
    body: { action: 'install' },
  });
  assert.equal(install.status, 403);
  assert.equal((await install.json()).error.code, 'forbidden');

  // 同源浏览器请求：带自身 Origin 和 Sec-Fetch-Site: same-origin，正常执行。
  const sameOrigin = await post(url, GATEWAY, {
    headers: { cookie, origin: url.origin, 'sec-fetch-site': 'same-origin' },
    body: { action: 'rename', name: '同源浏览器' },
  });
  assert.equal(sameOrigin.status, 200);
  assert.equal((await state(url, cookie)).name, '同源浏览器');

  // App 的 Dart HttpClient 不发 Origin，但会带 JSON Content-Type 和 Cookie；保持兼容。
  const app = await post(url, GATEWAY, { headers: { cookie }, body: { action: 'rename', name: 'App 路径' } });
  assert.equal(app.status, 200);
  assert.equal((await state(url, cookie)).name, 'App 路径');

  const charset = await post(url, GATEWAY, {
    headers: { cookie, origin: url.origin, 'content-type': 'application/json; charset=utf-8' },
    body: { action: 'rename', name: 'charset' },
  });
  assert.equal(charset.status, 200);
  assert.equal((await state(url, cookie)).name, 'charset');

  // 同源但缺少 JSON Content-Type 仍拒绝，避免跨站简单请求的形态被接受。
  const plain = await post(url, GATEWAY, {
    headers: { cookie, origin: url.origin, 'content-type': 'text/plain' },
    body: { action: 'rename', name: 'plain' },
  });
  assert.equal(plain.status, 415);
  assert.equal((await plain.json()).error.code, 'unsupported-media-type');
  const missing = await post(url, GATEWAY, {
    headers: { cookie, origin: url.origin },
    json: false,
    body: Buffer.from(JSON.stringify({ action: 'rename', name: 'missing' })),
  });
  assert.equal(missing.status, 415);
  assert.equal((await state(url, cookie)).name, 'charset');

  // GET/HEAD 不需要 Origin 或 JSON Content-Type。
  const head = await fetch(new URL('/', url), { method: 'HEAD', headers: { cookie } });
  assert.equal(head.status, 200);
  assert.equal((await fetch(new URL(SERVICE, url), { headers: { cookie } })).status, 200);
});

test('Sec-Fetch-Site 与 Origin 校验覆盖 Bearer，Content-Type 同样约束 Bearer 与 callHost', async t => {
  const { root, url, token, cookie } = await hostFor(t);
  const bearer = { authorization: `Bearer ${token}` };

  for (const [index, headers] of [
    { cookie, origin: 'null' },
    { cookie, origin: OTHER_ORIGIN },
    { cookie, origin: url.origin, 'sec-fetch-site': 'cross-site' },
    { cookie, 'sec-fetch-site': 'cross-site' },
    { ...bearer, origin: OTHER_ORIGIN },
    { ...bearer, 'sec-fetch-site': 'cross-site' },
  ].entries()) {
    const response = await post(url, GATEWAY, { headers, body: { action: 'rename', name: 'pwned' } });
    assert.equal(response.status, 403, `case ${index}`);
    assert.equal((await response.json()).error.code, 'forbidden');
  }
  assert.equal((await state(url, cookie)).name, 'origin-check', '被拒绝的请求不得改名');

  // Bearer 带 JSON、无 Origin 是 host 自身 CLI 的合法路径。
  const bearerJson = await post(url, SERVICE, { headers: bearer, body: { action: 'nope' } });
  assert.equal(bearerJson.status, 400);
  const bearerPlain = await post(url, SERVICE, {
    headers: { ...bearer, 'content-type': 'text/plain' },
    body: { action: 'nope' },
  });
  assert.equal(bearerPlain.status, 415);
  assert.equal((await bearerPlain.json()).error.code, 'unsupported-media-type');

  // callHost 为带 body 的 POST 自动带 application/json，安装/重启等内部调用不被新校验误伤。
  const running = await findHost(root);
  assert.ok(running);
  const fromCallHost = await callHost(running, SERVICE, { method: 'POST', body: JSON.stringify({ action: 'nope' }) });
  assert.equal(fromCallHost.status, 400);
});
