import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';

export const ADMIN_PASSWORD = 'test-admin-pass';
export const PASSWORD = 'test-user-pass';

// 投稿の頻度の上限(1分に60回)を確かめるのではなく、投稿を溜めたいだけのテスト用
export const MANY_POSTS = { limits: { posts: [{ max: 10_000, span: 60_000 }] } };

export const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'innai-test-'));
export const newKey = () => crypto.randomBytes(16).toString('hex');
export const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

// 自分専用の一時フォルダと空きポートでサーバを起動する。
// t.after で必ず片付ける。時計は app.advance(ミリ秒) で進められる。
export async function startApp(t, { env = {}, config = {}, dir = tempDir(), options = {} } = {}) {
  let offset = 0;
  const logs = [];
  const app = await createApp(
    { ...loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD, ...env }), ...config },
    {
      now: () => Date.now() + offset,
      log: (entry) => logs.push(entry),
      notice: (text) => logs.push({ notice: text }),
      ...options,
    },
  );
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await app.close();
  };
  t.after(async () => {
    await close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    ...app, base, dir, logs, close,
    advance: (ms) => { offset += ms; },
    client: () => new Client(base),
  };
}

// 応答のCookieを覚える。cookieはログイン中を表すsid、deviceは使い慣れた端末の印。
export function keepCookies(holder, res) {
  for (const header of res.headers.getSetCookie()) {
    const [pair] = header.split(';');
    if (pair.startsWith('sid=')) holder.cookie = pair;
    if (pair.startsWith('device=')) holder.device = pair;
  }
}

export class Client {
  constructor(base, cookie = '', device = '') {
    this.base = base;
    this.cookie = cookie;
    this.device = device;
  }

  // 応答を { status, headers, body, text } にして返す
  async request(method, url, { json, body, headers = {}, csrf = true, raw = false } = {}) {
    const init = { method, headers: { ...headers } };
    if (csrf) init.headers['X-Requested-With'] = 'innai-chat';
    const cookies = [this.cookie, this.device].filter(Boolean);
    if (cookies.length) init.headers.Cookie = cookies.join('; ');
    if (json !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(json);
    } else if (body !== undefined) {
      init.body = body;
      if (body instanceof ReadableStream) init.duplex = 'half';
    }
    const res = await fetch(this.base + url, init);
    keepCookies(this, res);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (raw) return { status: res.status, headers: res.headers, bytes };
    const text = bytes.toString();
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = undefined; }
    return { status: res.status, headers: res.headers, text, body: parsed };
  }

  get(url, options) { return this.request('GET', url, options); }
  post(url, json, options) { return this.request('POST', url, { json, ...options }); }

  login(loginId, password = PASSWORD) {
    return this.post('/api/login', { loginId, password });
  }

  async sendText(channelId, body, clientKey = newKey()) {
    return this.post(`/api/channels/${channelId}/messages`, { body, clientKey });
  }

  async upload(channelId, data, { name = 'a.bin', type = '', clientKey = newKey(), headers } = {}) {
    const query = new URLSearchParams({ name, type, clientKey });
    return this.request('POST', `/api/channels/${channelId}/files?${query}`, {
      body: data, headers: { 'Content-Type': 'application/octet-stream', ...headers },
    });
  }
}

export function expectError(res, status, code) {
  assert.equal(res.status, status, res.text);
  assert.equal(res.body?.error?.code, code, res.text);
  assert.ok(res.body.error.message.length > 0);
}

export async function loginAdmin(app) {
  const admin = app.client();
  const res = await admin.login('admin', ADMIN_PASSWORD);
  assert.equal(res.status, 200, res.text);
  admin.id = res.body.user.id;
  return admin;
}

export async function apply(app, loginId, displayName = `${loginId}さん`, password = PASSWORD) {
  const res = await app.client().post('/api/register', { loginId, displayName, password });
  assert.equal(res.status, 201, res.text);
  return app.db.get('SELECT id FROM users WHERE login_id = ?', loginId.toLowerCase()).id;
}

// 申請 → 承認 → ログイン を済ませたClientを返す
export async function addUser(app, admin, loginId, displayName = loginId) {
  const id = await apply(app, loginId, displayName);
  const approved = await admin.post(`/api/admin/users/${id}/approve`);
  assert.equal(approved.status, 200, approved.text);
  const client = app.client();
  const res = await client.login(loginId);
  assert.equal(res.status, 200, res.text);
  client.id = id;
  return client;
}

export async function addChannel(client, members, name) {
  const res = await client.post('/api/channels', { name, memberIds: members.map((m) => m.id) });
  assert.equal(res.status, 201, res.text);
  return res.body.channel;
}

export const count = (app, table) => app.db.get(`SELECT count(*) AS n FROM ${table}`).n;
export const filesIn = (app, name) => fs.readdirSync(path.join(app.dir, name));

// SSEが「すぐに」切れたことを確かめる。25秒ごとの生存確認で切れたのでは遅い。
export async function closesSoon(stream) {
  const timeout = new Promise((_, reject) => {
    setTimeout(() => reject(new Error('1秒たっても接続が切れない')), 1000).unref();
  });
  await Promise.race([stream.closed, timeout]);
}

// 条件が満たされるまで短く待つ(サーバ側の後始末が終わるのを待つため)
export async function waitFor(check, message = '時間内に条件が満たされなかった') {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(message);
}
