import assert from 'node:assert/strict';
import net from 'node:net';
import { test } from 'node:test';
import {
  addChannel, addUser, apply, count, expectError, loginAdmin, newKey, PASSWORD, startApp,
} from './helpers.js';

// fetchはパスの「..」を先に整理してしまうので、生の要求を送る
function rawRequest(base, target) {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(port), hostname, () => {
      socket.write(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
    });
    let text = '';
    socket.on('data', (data) => { text += data; });
    socket.on('end', () => resolve({ status: Number(text.split(' ')[1]), text }));
    socket.on('error', reject);
  });
}

test('AT-66 CSRFヘッダのない更新はすべて403で、何も変わらない', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const user = await addUser(app, admin, 'hanako');
  const channel = await addChannel(admin, [user]);
  const pending = await apply(app, 'machi');
  const tables = ['users', 'sessions', 'channels', 'channel_members', 'messages', 'files'];
  const snapshot = () => JSON.stringify(tables.map((table) => app.db.all(`SELECT * FROM ${table}`)));
  const before = snapshot();

  const id = channel.id;
  for (const [url, json] of [
    ['/api/register', { loginId: 'warui', displayName: 'x', password: PASSWORD }],
    ['/api/login', { loginId: 'hanako', password: PASSWORD }],
    ['/api/logout', {}],
    ['/api/me/password', { currentPassword: PASSWORD, newPassword: 'brand-new-pass' }],
    [`/api/admin/users/${pending}/approve`, {}],
    [`/api/admin/users/${pending}/reject`, {}],
    [`/api/admin/users/${user.id}/disable`, {}],
    [`/api/admin/users/${user.id}/enable`, {}],
    ['/api/channels', { memberIds: [user.id] }],
    [`/api/channels/${id}/members`, { userIds: [user.id] }],
    [`/api/channels/${id}/read`, { messageId: 1 }],
    [`/api/channels/${id}/messages`, { body: 'x', clientKey: newKey() }],
    [`/api/channels/${id}/files?name=a&type=&clientKey=${newKey()}`, {}],
    ['/api/nai', {}],
  ]) {
    expectError(await admin.post(url, json, { csrf: false }), 403, 'csrf');
    expectError(await admin.post(url, json, { csrf: false, headers: { 'X-Requested-With': 'other' } }), 403, 'csrf');
  }
  for (const method of ['PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
    const res = await admin.request(method, '/api/channels', { csrf: false });
    expectError(res, 403, 'csrf');
    assert.equal(res.headers.get('access-control-allow-origin'), null);
  }
  assert.equal(snapshot(), before);
});

test('AT-67 壊れた入力は400か413になり、500にならない', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const user = await addUser(app, admin, 'hanako');
  const { id } = await addChannel(admin, [user]);
  const urls = ['/api/register', '/api/login', '/api/me/password', '/api/channels',
    `/api/channels/${id}/members`, `/api/channels/${id}/read`, `/api/channels/${id}/messages`];
  const messages = count(app, 'messages');

  for (const url of urls) {
    for (const body of ['', '{', '[]', '[1]', '"x"', '1', 'null', 'true', Buffer.from([0x7b, 0xff, 0x7d])]) {
      expectError(await admin.request('POST', url, { body }), 400, 'invalid_json');
    }
    expectError(await admin.post(url, {}), 400, 'invalid_input');
    const large = JSON.stringify({ body: 'x'.repeat(64 * 1024) });
    expectError(await admin.request('POST', url, { body: large }), 413, 'body_too_large');
    const chunked = new Blob([large]).stream(); // Content-Lengthなし
    expectError(await admin.request('POST', url, { body: chunked }), 413, 'body_too_large');
  }

  const wrongTypes = [1, true, null, [], {}, [['x']], 1.5];
  for (const value of wrongTypes) {
    for (const [url, json] of [
      ['/api/register', { loginId: value, displayName: 'x', password: PASSWORD }],
      ['/api/register', { loginId: 'abc', displayName: value, password: PASSWORD }],
      ['/api/register', { loginId: 'abc', displayName: 'x', password: value }],
      ['/api/login', { loginId: value, password: PASSWORD }],
      ['/api/login', { loginId: 'abc', password: value }],
      ['/api/me/password', { currentPassword: value, newPassword: PASSWORD }],
      ['/api/me/password', { currentPassword: PASSWORD, newPassword: value }],
      ['/api/channels', { name: value, memberIds: [user.id] }],
      ['/api/channels', { memberIds: value }],
      ['/api/channels', { memberIds: [String(user.id)] }],
      ['/api/channels', { memberIds: [value] }],
      [`/api/channels/${id}/members`, { userIds: value }],
      [`/api/channels/${id}/messages`, { body: value, clientKey: newKey() }],
      [`/api/channels/${id}/messages`, { body: 'x', clientKey: value }],
    ]) {
      // 1は「存在する利用者id」として正しい型なので除く
      if (value === 1 && url.startsWith('/api/channels') && json.memberIds?.[0] === 1) continue;
      expectError(await admin.post(url, json), 400, 'invalid_input');
    }
    if (value !== 1) expectError(await admin.post(`/api/channels/${id}/read`, { messageId: value }), 400, 'invalid_input');
  }
  assert.equal(count(app, 'messages'), messages);
  assert.equal(count(app, 'channels'), 1);
  assert.ok(!app.logs.some((entry) => entry.status >= 500));
});

test('AT-67 64KiBちょうどの本文は受け付ける', async (t) => {
  const app = await startApp(t);
  const shell = JSON.stringify({ loginId: 'abc', password: '' });
  const at = (size) => app.client().request('POST', '/api/login', {
    body: JSON.stringify({ loginId: 'abc', password: 'x'.repeat(size - shell.length) }),
  });
  expectError(await at(64 * 1024), 401, 'invalid_credentials');
  expectError(await at(64 * 1024 + 1), 413, 'body_too_large');
});

test('AT-67 存在しないAPIは404、メソッド違いは405', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  for (const url of ['/api/nai', '/api/', '/api/channels/1/nai', '/api//channels']) {
    expectError(await admin.get(url), 404, 'not_found');
  }
  const res = await admin.request('PUT', '/api/channels');
  expectError(res, 405, 'method_not_allowed');
  assert.equal(res.headers.get('allow'), 'GET, POST');
  expectError(await admin.get('/api/login'), 405, 'method_not_allowed');
});

test('AT-67 public/の外は404', async (t) => {
  const app = await startApp(t);
  for (const target of [
    '/../package.json', '/../server/app.js', '/%2e%2e/package.json', '/..%2fpackage.json',
    '/%2e%2e%2fpackage.json', '/..\\package.json', '/..%5cpackage.json', '//etc/passwd',
    '/./../package.json', '/%00', '/%', '/server/app.js', '/index.html/', '/app.js/../../package.json',
    'http://x/../package.json',
  ]) {
    const res = await rawRequest(app.base, target);
    assert.equal(res.status, 404, target);
    assert.doesNotMatch(res.text, /hospital-chat-omata/);
  }
});

test('AT-67 すべての応答に安全のためのヘッダが付く', async (t) => {
  const app = await startApp(t);
  const anon = app.client();
  for (const url of ['/', '/app.js', '/nai', '/healthz', '/api/me', '/api/nai']) {
    const { headers } = await anon.get(url);
    assert.equal(headers.get('x-content-type-options'), 'nosniff', url);
    assert.equal(headers.get('referrer-policy'), 'no-referrer', url);
    assert.equal(
      headers.get('content-security-policy'),
      "default-src 'self'; img-src 'self'; media-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    );
    assert.equal(headers.get('strict-transport-security'), null);
  }
  assert.equal((await anon.get('/api/me')).headers.get('cache-control'), 'no-store');

  const page = await anon.get('/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /^text\/html/);
  assert.equal(page.headers.get('cache-control'), 'no-cache');
  const cached = await anon.get('/', { headers: { 'If-None-Match': page.headers.get('etag') } });
  assert.equal(cached.status, 304);
});

test('AT-67 ログには1要求1行で、クエリや本文を出さない', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const user = await addUser(app, admin, 'hanako', 'ひみつの名前');
  const { id } = await addChannel(admin, [user]);
  await admin.sendText(id, 'ひみつの本文');
  await admin.upload(id, 'x', { name: 'ひみつのファイル名.txt' });
  await admin.get('/api/me?token=himitsu');
  const entry = app.logs.findLast((e) => e.path === '/api/me');
  assert.deepEqual(Object.keys(entry), ['time', 'method', 'path', 'status', 'ms', 'userId']);
  assert.equal(entry.userId, admin.id);
  const text = JSON.stringify(app.logs);
  for (const secret of ['ひみつ', encodeURIComponent('ひみつ'), 'himitsu', PASSWORD, admin.cookie.slice(4)]) {
    assert.ok(!text.includes(secret), secret);
  }
});

test('AT-67 想定外の例外は500と定型文になり、詳細はログだけに残る', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  app.db.run('DROP TABLE files');
  const res = await admin.get(`/api/files/${'0'.repeat(32)}`);
  expectError(res, 500, 'internal');
  assert.doesNotMatch(res.text, /files|SQL/i);
  assert.ok(app.logs.some((e) => e.level === 'error' && e.stack.includes('no such table')));
});
