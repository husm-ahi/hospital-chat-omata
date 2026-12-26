import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ADMIN_PASSWORD, addUser, apply, Client, count, expectError, loginAdmin, PASSWORD, startApp,
} from './helpers.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

test('AT-01 未ログインで申請でき、管理者の申請一覧に出る', async (t) => {
  const app = await startApp(t);
  const res = await app.client().post('/api/register', {
    loginId: 'hanako', displayName: '山田 花子', password: PASSWORD,
  });
  assert.equal(res.status, 201);
  assert.deepEqual(res.body, { status: 'pending' });

  const admin = await loginAdmin(app);
  const list = await admin.get('/api/admin/users?status=pending');
  assert.equal(list.status, 200);
  assert.deepEqual(
    list.body.users.map((u) => [u.loginId, u.displayName, u.role, u.status]),
    [['hanako', '山田 花子', 'user', 'pending']],
  );
});

test('AT-02 登録の入力値の境界と、使用中のID', async (t) => {
  const app = await startApp(t);
  const anon = app.client();
  let n = 0;
  const register = (over) => anon.post('/api/register', {
    loginId: `user${++n}`, displayName: '名前', password: PASSWORD, ...over,
  });
  const ok = async (over) => assert.equal((await register(over)).status, 201, JSON.stringify(over));
  const ng = async (over) => expectError(await register(over), 400, 'invalid_input');

  await t.test('AT-02 ログインID', async () => {
    await ng({ loginId: 'ab' });
    await ok({ loginId: 'abc' });
    await ok({ loginId: 'a'.repeat(32) });
    await ng({ loginId: 'a'.repeat(33) });
    await ok({ loginId: '0a.b_c-d' });
    for (const loginId of ['', '.abc', '_abc', '-abc', 'a bc', 'abc ', 'あいう', 'ab\n', 'abc\n', 'a/bc', 'ab\u212A', 'ａｂｃ', 123, null, undefined, ['abc'], {}]) {
      await ng({ loginId });
    }
  });
  await t.test('AT-02 表示名(絵文字も1文字と数える)', async () => {
    await ng({ displayName: '' });
    await ng({ displayName: '   ' });
    await ok({ displayName: 'あ' });
    await ok({ displayName: '😀'.repeat(50) });
    await ok({ displayName: '👨‍👩‍👧' }); // 幅のない文字でつないだ絵文字は使える
    await ng({ displayName: '😀'.repeat(51) });
    for (const displayName of ['a\nb', 'a\u202Eb', '\0', '\uD800', '\u200B', ' \u2060\u200D ', '\u3164', '\u2800', 1, null, undefined]) await ng({ displayName });
  });
  await t.test('AT-02 パスワード', async () => {
    await ng({ password: '1234567' });
    await ok({ password: '12345678' });
    await ok({ password: '🔑'.repeat(8) });
    await ok({ password: 'x'.repeat(128) });
    await ng({ password: 'x'.repeat(129) });
    for (const password of [12345678, null, undefined]) await ng({ password });
  });
  await t.test('AT-02 使用中のIDは409、大文字は小文字にそろえる', async () => {
    await ok({ loginId: 'Taro.Y' });
    assert.ok(app.db.get("SELECT 1 FROM users WHERE login_id = 'taro.y'"));
    expectError(await register({ loginId: 'taro.y' }), 409, 'login_id_taken');
    expectError(await register({ loginId: 'TARO.Y' }), 409, 'login_id_taken');
    expectError(await register({ loginId: 'admin' }), 409, 'login_id_taken');
  });
  await t.test('AT-02 停止中のIDも409', async () => {
    const admin = await loginAdmin(app);
    const user = await addUser(app, admin, 'teishi');
    await admin.post(`/api/admin/users/${user.id}/disable`);
    expectError(await register({ loginId: 'teishi' }), 409, 'login_id_taken');
  });
  await t.test('AT-02 roleやstatusを混ぜても一般ユーザの承認待ちになる', async () => {
    await ok({ loginId: 'warui', role: 'admin', status: 'approved' });
    const row = app.db.get("SELECT role, status FROM users WHERE login_id = 'warui'");
    assert.deepEqual({ ...row }, { role: 'user', status: 'pending' });
  });
  await t.test('AT-02 同じIDの同時申請は1件だけ通る', async () => {
    const results = await Promise.all([1, 2, 3, 4].map(() => register({ loginId: 'douji' })));
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409, 409, 409]);
  });
});

test('AT-02 承認待ちが500件に達している間は新規申請を受け付けない', async (t) => {
  const app = await startApp(t);
  const insert = `INSERT INTO users (login_id, display_name, password_hash, role, status, created_at)
                  VALUES (?, 'x', 'x', 'user', 'pending', 0)`;
  app.db.tx(() => { for (let i = 0; i < 499; i++) app.db.run(insert, `bulk${i}`); });
  await apply(app, 'gohyaku');
  const body = { loginId: 'afureta', displayName: 'x', password: PASSWORD };
  expectError(await app.client().post('/api/register', body), 429, 'too_many_pending');
  app.db.run("DELETE FROM users WHERE login_id = 'bulk0'");
  assert.equal((await app.client().post('/api/register', body)).status, 201);
});

test('AT-03 承認後にログインでき、Cookieの属性が正しい', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const id = await apply(app, 'hanako', '花子');
  await admin.post(`/api/admin/users/${id}/approve`);

  const client = app.client();
  const res = await client.login('Hanako');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { user: { id, loginId: 'hanako', displayName: '花子', role: 'user' } });
  const cookie = res.headers.get('set-cookie');
  assert.match(cookie, /^sid=[A-Za-z0-9_-]{43}; /);
  for (const attribute of ['HttpOnly', 'SameSite=Strict', 'Path=/', 'Max-Age=604800']) {
    assert.ok(cookie.includes(attribute), attribute);
  }
  assert.doesNotMatch(cookie, /secure/i);

  const me = await client.get('/api/me');
  assert.equal(me.status, 200);
  assert.deepEqual(me.body, { ...res.body, maxUploadBytes: 100 * 1024 * 1024 });

  // DBにはトークンそのものを残さない。ログインのたびに新しくする。
  const token = client.cookie.slice(4);
  assert.equal(app.db.get('SELECT 1 FROM sessions WHERE token_hash = ?', token), undefined);
  const again = app.client();
  await again.login('hanako');
  assert.notEqual(again.cookie, client.cookie);
  assert.equal((await client.get('/api/me')).status, 200);
});

test('AT-03 パスワードはNFCで正規化し、前後の空白を区別する', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const composed = ' がぎぐげご12 ';
  const id = await apply(app, 'nfc', 'nfc', composed.normalize('NFD'));
  await admin.post(`/api/admin/users/${id}/approve`);
  assert.equal((await app.client().login('nfc', composed)).status, 200);
  assert.equal((await app.client().login('nfc', composed.trim())).status, 401);
});

test('AT-04 IDなしとパスワード違いで同じ応答を返す', async (t) => {
  const app = await startApp(t);
  const missing = await app.client().login('dare-mo-inai', 'wrong-password');
  const wrong = await app.client().login('admin', 'wrong-password');
  expectError(missing, 401, 'invalid_credentials');
  assert.equal(wrong.status, missing.status);
  assert.equal(wrong.text, missing.text);
  assert.equal(missing.headers.get('set-cookie'), null);
});

test('AT-05 10回続けて失敗すると60秒間は正しいパスワードでも429', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  await addUser(app, admin, 'betsu');
  const client = app.client();
  for (let i = 0; i < 10; i++) expectError(await client.login('admin', 'wrong-password'), 401, 'invalid_credentials');

  const locked = await client.login('ADMIN', ADMIN_PASSWORD);
  expectError(locked, 429, 'too_many_attempts');
  const retryAfter = Number(locked.headers.get('retry-after'));
  assert.ok(retryAfter >= 1 && retryAfter <= 60, String(retryAfter));
  assert.equal((await app.client().login('betsu')).status, 200);

  app.advance(61_000);
  // 60秒たつと回数も0に戻るので、続けて失敗してもすぐには止まらない
  expectError(await client.login('admin', 'wrong-password'), 401, 'invalid_credentials');
  assert.equal((await client.login('admin', ADMIN_PASSWORD)).status, 200);
});

test('AT-05 成功または10分の経過で失敗回数が0に戻る', async (t) => {
  const app = await startApp(t);
  const client = app.client();
  const failTimes = async (n) => {
    for (let i = 0; i < n; i++) expectError(await client.login('admin', 'wrong-password'), 401, 'invalid_credentials');
  };
  await failTimes(9);
  assert.equal((await client.login('admin', ADMIN_PASSWORD)).status, 200);
  await failTimes(9);
  app.advance(11 * MINUTE);
  await failTimes(9);
  assert.equal((await client.login('admin', ADMIN_PASSWORD)).status, 200);
});

test('AT-05 同時に大量に送っても、照合されるのは10回まで', async (t) => {
  const app = await startApp(t);
  const results = await Promise.all(
    Array.from({ length: 25 }, () => app.client().login('admin', 'wrong-password')),
  );
  assert.equal(results.filter((r) => r.status === 401).length, 10);
  assert.equal(results.filter((r) => r.status === 429).length, 15);
});

test('AT-06 承認待ち・却下・停止の人はログインできない', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const pending = await apply(app, 'machi');
  const rejected = await apply(app, 'kyakka');
  await admin.post(`/api/admin/users/${rejected}/reject`);
  const disabled = await addUser(app, admin, 'teishi');
  await admin.post(`/api/admin/users/${disabled.id}/disable`);
  assert.ok(pending);

  for (const [loginId, code] of [
    ['machi', 'account_pending'], ['kyakka', 'account_rejected'], ['teishi', 'account_disabled'],
  ]) {
    const res = await app.client().login(loginId);
    expectError(res, 403, code);
    assert.equal(res.headers.get('set-cookie'), null);
    expectError(await app.client().login(loginId, 'wrong-password'), 401, 'invalid_credentials');
  }
});

test('AT-07 ログアウト後は同じCookieが使えない', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const { cookie } = admin;
  const other = await loginAdmin(app);

  const res = await admin.post('/api/logout');
  assert.equal(res.status, 204);
  assert.match(res.headers.get('set-cookie'), /^sid=;.*Max-Age=0/);
  expectError(await new Client(app.base, cookie).get('/api/me'), 401, 'unauthorized');
  assert.equal((await other.get('/api/me')).status, 200);
  assert.equal((await app.client().post('/api/logout')).status, 204);
});

test('AT-08 12時間使わないとセッションが切れる', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  app.advance(11 * HOUR);
  assert.equal((await admin.get('/api/me')).status, 200);
  app.advance(11 * HOUR); // 前回の利用からは11時間
  assert.equal((await admin.get('/api/me')).status, 200);
  app.advance(12 * HOUR);
  expectError(await admin.get('/api/me'), 401, 'unauthorized');
});

test('AT-08 使い続けても7日でセッションが切れる', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  for (let hours = 10; hours < 7 * 24; hours += 10) {
    app.advance(10 * HOUR);
    assert.equal((await admin.get('/api/me')).status, 200, `${hours}時間後`);
  }
  app.advance(10 * HOUR);
  expectError(await admin.get('/api/me'), 401, 'unauthorized');
});

test('AT-09 パスワード変更', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const here = await addUser(app, admin, 'hanako');
  const elsewhere = app.client();
  await elsewhere.login('hanako');
  const change = (currentPassword, newPassword) =>
    here.post('/api/me/password', { currentPassword, newPassword });

  expectError(await change('wrong-password', 'brand-new-pass'), 403, 'wrong_password');
  expectError(await change(PASSWORD, 'short'), 400, 'invalid_input');
  assert.equal((await elsewhere.get('/api/me')).status, 200);

  const oldMark = here.device;
  const changed = await change(PASSWORD, 'brand-new-pass');
  assert.equal(changed.status, 204);
  assert.match(changed.headers.get('set-cookie'), /^device=/); // 新しい印が渡る
  assert.notEqual(here.device, oldMark);
  expectError(await app.client().login('hanako'), 401, 'invalid_credentials');
  assert.equal((await app.client().login('hanako', 'brand-new-pass')).status, 200);
  expectError(await elsewhere.get('/api/me'), 401, 'unauthorized');
  assert.equal((await here.get('/api/me')).status, 200);
});

test('AT-09 パスワード変更の失敗は、ログインとは別の枠で数える', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const user = await addUser(app, admin, 'hanako');
  const body = { currentPassword: 'wrong-password', newPassword: 'brand-new-pass' };
  for (let i = 0; i < 10; i++) expectError(await user.post('/api/me/password', body), 403, 'wrong_password');
  expectError(await user.post('/api/me/password', { ...body, currentPassword: PASSWORD }), 429, 'too_many_attempts');
  assert.equal((await app.client().login('hanako')).status, 200);
  app.advance(61_000);
  assert.equal((await user.post('/api/me/password', { ...body, currentPassword: PASSWORD })).status, 204);
});

test('AT-08 期限切れのセッションの行は起動時に消える', async (t) => {
  const app = await startApp(t);
  await loginAdmin(app);
  await app.close();
  const later = await startApp(t, { dir: app.dir, options: { now: () => Date.now() + 13 * HOUR } });
  assert.equal(count(later, 'sessions'), 0);
});
