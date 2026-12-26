import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import {
  addChannel, addUser, ADMIN_PASSWORD, apply, Client, closesSoon, count, expectError, loginAdmin, newKey, PASSWORD, startApp,
} from './helpers.js';
import { openEvents } from './sse.js';

const DEVICE_RE = /^device=([^;]*); HttpOnly; SameSite=Strict; Path=\/api\/; Max-Age=15552000$/;
const items = (client) => client.device.slice('device='.length).split('~');
const lastDevice = (res) => res.headers.getSetCookie().find((c) => c.startsWith('device='));

async function setup(t) {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const hanako = await addUser(app, admin, 'hanako');
  const taro = await addUser(app, admin, 'taro');
  return { app, admin, hanako, taro };
}

async function failTimes(n, login) {
  for (let i = 0; i < n; i++) expectError(await login(), 401, 'invalid_credentials');
}

// ---- 使い慣れた端末の印 ----

test('AT-81 印のない端末から失敗を重ねられても、いつもの端末からは入れる', async (t) => {
  const { app, admin } = await setup(t);
  const stranger = app.client();
  await failTimes(10, () => stranger.login('admin', 'wrong-password'));
  const locked = await stranger.login('admin', ADMIN_PASSWORD);
  expectError(locked, 429, 'too_many_attempts');
  assert.match(locked.body.error.message,
    /^失敗が続いたため、このIDのログインを一時的に止めています。\d+秒ほど待つか、いつも使っている端末からお試しください。$/);

  // ログアウトしても印は残る
  assert.equal((await admin.post('/api/logout')).status, 204);
  assert.equal((await admin.login('admin', ADMIN_PASSWORD)).status, 200);

  // 印のある端末も10回で止まるが、ほかの端末の枠には影響しない
  app.advance(61_000);
  const another = await loginAdmin(app);
  await failTimes(10, () => admin.login('admin', 'wrong-password'));
  const own = await admin.login('admin', ADMIN_PASSWORD);
  expectError(own, 429, 'too_many_attempts');
  assert.match(own.body.error.message, /^失敗が続いたため、一時的に止めています。\d+秒ほど待ってからもう一度お試しください。$/);
  assert.equal((await another.login('admin', ADMIN_PASSWORD)).status, 200);
  assert.equal((await app.client().login('admin', ADMIN_PASSWORD)).status, 200);
  app.advance(61_000);
  assert.equal((await admin.login('admin', ADMIN_PASSWORD)).status, 200);
});

test('AT-81 印の属性と渡し方。前からのログインにも、/api/meで渡る', async (t) => {
  const { app, hanako } = await setup(t);
  const client = app.client();
  const first = await client.login('hanako');
  const cookies = first.headers.getSetCookie();
  assert.equal(cookies.length, 2);
  assert.match(cookies[0], /^sid=/); // sidが先
  assert.match(cookies[1], DEVICE_RE);
  const [id, nonce, signature] = items(client)[0].split('.');
  assert.equal(id, String(hanako.id));
  const { password_hash: key } = app.db.get('SELECT password_hash FROM users WHERE id = ?', hanako.id);
  assert.equal(signature, crypto.createHmac('sha256', key).update(`device-v1|${id}|${nonce}`).digest('base64url'));

  const mark = client.device;
  assert.equal(lastDevice(await client.get('/api/me')), undefined); // 有効な印があれば渡し直さない
  const again = await client.login('hanako');
  assert.match(lastDevice(again), DEVICE_RE); // 期限を延ばす
  assert.equal(client.device, mark); // 乱数は同じまま

  const old = new Client(app.base, client.cookie); // 印がない、1.0からのセッション
  const me = await old.get('/api/me');
  assert.equal(me.status, 200);
  assert.match(lastDevice(me), DEVICE_RE);
  assert.notEqual(old.device, mark);
  assert.equal(lastDevice(await old.get('/api/me')), undefined);
  assert.equal(lastDevice(await old.get('/api/channels')), undefined);

  for (const res of [await app.client().login('hanako', 'wrong-password'), await app.client().get('/api/me')]) {
    assert.deepEqual(res.headers.getSetCookie(), []);
  }
});

test('AT-82 締め出されている間も、ログイン中の人はパスワードを変えられる', async (t) => {
  const { app, hanako } = await setup(t);
  await failTimes(10, () => app.client().login('hanako', 'wrong-password'));
  const change = await hanako.post('/api/me/password', { currentPassword: PASSWORD, newPassword: 'brand-new-pass' });
  assert.equal(change.status, 204);
  assert.match(lastDevice(change), DEVICE_RE);
  expectError(await app.client().login('hanako', 'brand-new-pass'), 429, 'too_many_attempts');
  assert.equal((await hanako.login('hanako', 'brand-new-pass')).status, 200); // 新しい印が効く
});

test('AT-82 改ざんした印、他人の印、パスワードを変える前の印は効かない', async (t) => {
  const { app, hanako, taro } = await setup(t);
  await hanako.login('hanako');
  const [good] = items(hanako);
  const [id, nonce, signature] = good.split('.');
  const [taroItem] = items(taro);
  const flip = (text) => (text[0] === 'A' ? 'B' : 'A') + text.slice(1);
  await failTimes(10, () => app.client().login('hanako', 'wrong-password'));

  const loginWith = (value, password = PASSWORD) => new Client(app.base, '', `device=${value}`).login('hanako', password);
  assert.equal((await loginWith(good)).status, 200);
  for (const value of [
    `${id}.${flip(nonce)}.${signature}`,
    `${id}.${nonce}.${flip(signature)}`,
    `${taro.id}.${nonce}.${signature}`,
    `${id}.${taroItem.split('.').slice(1).join('.')}`,
    taroItem,
    `${id}.${nonce}`, `${id}.${nonce}.`, `0${good}`, `${good}x`, good.slice(0, -1), `${good}.x`,
    '~', '~~~~~', '%', '.', '..', '__proto__.x.y', 'x'.repeat(5000), `~~~~~${good}`,
  ]) {
    expectError(await loginWith(value), 429, 'too_many_attempts');
  }
  assert.equal((await loginWith(`x~~${taroItem}~y~${good}`)).status, 200); // 5項目目までは見る

  await hanako.post('/api/me/password', { currentPassword: PASSWORD, newPassword: 'brand-new-pass' });
  expectError(await loginWith(good, 'brand-new-pass'), 429, 'too_many_attempts');

  // 壊れた印があっても、ふつうにログインでき、正しい印に置き換わる
  app.advance(61_000);
  const broken = new Client(app.base, '', 'device=kowareta~~%%');
  assert.equal((await broken.login('hanako', 'brand-new-pass')).status, 200);
  assert.equal(items(broken).length, 1);
});

test('AT-82 印だけでは、どのAPIも使えない', async (t) => {
  const { app, admin, hanako } = await setup(t);
  const { id } = await addChannel(admin, [hanako]);
  const { file } = (await admin.upload(id, 'x')).body.message;
  const thief = new Client(app.base, '', admin.device);
  for (const [method, url, json] of [
    ['GET', '/api/me'], ['GET', '/api/users'], ['GET', '/api/channels'], ['GET', `/api/channels/${id}`],
    ['GET', `/api/channels/${id}/messages`], ['GET', `/api/files/${file.id}`], ['GET', '/api/events'],
    ['GET', '/api/admin/users'], ['POST', '/api/channels', { memberIds: [hanako.id] }],
    ['POST', `/api/channels/${id}/messages`, { body: 'x', clientKey: newKey() }],
    ['POST', `/api/admin/users/${hanako.id}/disable`, {}],
    ['POST', '/api/me/password', { currentPassword: ADMIN_PASSWORD, newPassword: 'brand-new-pass' }],
  ]) {
    const res = await thief.request(method, url, { json });
    expectError(res, 401, 'unauthorized');
    assert.deepEqual(res.headers.getSetCookie(), []);
  }
});

test('AT-82 共用の端末では5人分まで覚え、6人目で一番古い人が消える', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const names = ['a01', 'a02', 'a03', 'a04', 'a05', 'a06'];
  const ids = [];
  for (const name of names) ids.push((await addUser(app, admin, name)).id);
  const shared = app.client();
  const held = () => items(shared).map((item) => Number(item.split('.')[0]));
  for (const name of names.slice(0, 5)) await shared.login(name);
  assert.deepEqual(held(), [...ids.slice(0, 5)].reverse());
  await shared.login('a01'); // もう一度使えば新しい扱いになる
  assert.deepEqual(held(), [ids[0], ids[4], ids[3], ids[2], ids[1]]);
  await shared.login('a06');
  assert.deepEqual(held(), [ids[5], ids[0], ids[4], ids[3], ids[2]]);

  for (const name of ['a01', 'a02']) await failTimes(10, () => app.client().login(name, 'wrong-password'));
  const box = shared.device;
  assert.equal((await new Client(app.base, '', box).login('a01')).status, 200);
  expectError(await new Client(app.base, '', box).login('a02'), 429, 'too_many_attempts');
});

// ---- 画面とセッションの利用者の照合 ----

test('AT-83 違う利用者idを付けた要求は、すべて401で何も変わらない', async (t) => {
  const { app, admin, hanako, taro } = await setup(t);
  const { id } = await addChannel(admin, [hanako]);
  await admin.sendText(id, '未読');
  const { file } = (await admin.upload(id, 'x')).body.message;
  const pending = await apply(app, 'machi');
  const tables = ['users', 'sessions', 'channels', 'channel_members', 'messages', 'files'];
  const snapshot = () => JSON.stringify(tables.map((table) => app.db.all(`SELECT * FROM ${table}`)));
  const before = snapshot();
  const requests = [
    ['GET', '/api/me'], ['GET', '/api/users'], ['GET', '/api/channels'], ['GET', `/api/channels/${id}`],
    ['GET', `/api/channels/${id}/messages`], ['GET', `/api/files/${file.id}`], ['GET', '/api/events'],
    ['GET', '/api/admin/users'],
    ['POST', `/api/admin/users/${pending}/approve`, {}],
    ['POST', `/api/admin/users/${taro.id}/disable`, {}],
    ['POST', '/api/channels', { memberIds: [taro.id] }],
    ['POST', `/api/channels/${id}/members`, { userIds: [taro.id] }],
    ['POST', `/api/channels/${id}/read`, { messageId: 1 }],
    ['POST', `/api/channels/${id}/messages`, { body: 'x', clientKey: newKey() }],
    ['POST', `/api/channels/${id}/files?name=a&type=&clientKey=${newKey()}`, {}],
    ['POST', '/api/me/password', { currentPassword: ADMIN_PASSWORD, newPassword: 'brand-new-pass' }],
    ['POST', '/api/logout', {}],
  ];
  for (const claimed of [String(hanako.id), `0${admin.id}`, 'x', '', `${admin.id}, ${admin.id}`]) {
    for (const [method, url, json] of requests) {
      const res = await admin.request(method, url, { json, headers: { 'X-User-Id': claimed } });
      expectError(res, 401, 'session_changed');
      assert.equal(res.body.error.message, '別の人がログインしたため、この画面を閉じました。もう一度ログインしてください。');
      assert.deepEqual(res.headers.getSetCookie(), []);
    }
  }
  expectError(await admin.get(`/api/events?user=${hanako.id}`), 401, 'session_changed');
  assert.equal(snapshot(), before);
  assert.equal(app.events.size, 0);

  // 管理者でない人には、403より先に伝える
  expectError(await hanako.get('/api/admin/users', { headers: { 'X-User-Id': String(admin.id) } }), 401, 'session_changed');

  // 合っていれば、これまでどおり動く
  const right = { headers: { 'X-User-Id': String(admin.id) } };
  assert.equal((await admin.get('/api/me', right)).status, 200);
  assert.equal((await openEvents(t, admin, `?user=${admin.id}`)).status, 200);
  assert.equal((await openEvents(t, admin)).status, 200);
  assert.equal((await admin.get(`/api/channels?user=${hanako.id}`)).status, 200); // SSE以外のクエリは見ない
  // ログインと申請では見ない
  assert.equal((await app.client().post('/api/login', { loginId: 'taro', password: PASSWORD }, right)).status, 200);
  assert.equal((await app.client().post('/api/register', {
    loginId: 'shinki', displayName: 'x', password: PASSWORD,
  }, right)).status, 201);
  assert.equal((await admin.post('/api/logout', {}, right)).status, 204);
  expectError(await admin.get('/api/me'), 401, 'unauthorized');
  assert.equal((await admin.post('/api/logout', {}, right)).status, 204); // ログインしていなければ照合しない
});

test('AT-83 本文を送っている間に別の人へ入れ替わったら401で、投稿されない', async (t) => {
  const { app, admin, hanako } = await setup(t);
  const { id } = await addChannel(admin, [hanako]);
  const before = count(app, 'messages');
  const { cookie } = hanako;
  const text = JSON.stringify({ body: '前の人の投稿', clientKey: newKey() });
  let finish;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      finish = () => controller.close();
    },
  });
  const posting = new Client(app.base, cookie).request('POST', `/api/channels/${id}/messages`, {
    body, headers: { 'X-User-Id': String(hanako.id) },
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await hanako.login('taro')).status, 200); // 同じブラウザで別の人がログイン
  finish();
  expectError(await posting, 401, 'unauthorized');
  assert.equal(count(app, 'messages'), before);
});

test('AT-84 同じブラウザで別の人がログインすると、前のセッションが終わる', async (t) => {
  const { app, hanako } = await setup(t);
  const { cookie } = hanako;
  const elsewhere = app.client();
  await elsewhere.login('hanako');
  const stream = await openEvents(t, hanako);
  const kept = await openEvents(t, elsewhere);
  const sessions = count(app, 'sessions');

  // 失敗したログインでは、前のセッションが残る
  expectError(await hanako.login('taro', 'wrong-password'), 401, 'invalid_credentials');
  await apply(app, 'machi');
  expectError(await hanako.login('machi'), 403, 'account_pending');
  assert.equal((await hanako.get('/api/me')).body.user.loginId, 'hanako');

  assert.equal((await hanako.login('taro')).status, 200);
  await closesSoon(stream);
  assert.equal(app.events.size, 1);
  expectError(await new Client(app.base, cookie).get('/api/me'), 401, 'unauthorized');
  assert.equal((await hanako.get('/api/me')).body.user.loginId, 'taro');
  assert.equal((await elsewhere.get('/api/me')).status, 200); // 別の端末はそのまま
  assert.equal(count(app, 'sessions'), sessions);
  kept.abort();

  // 同じ人がもう一度ログインしても、前のものは残らない
  const { cookie: first } = hanako;
  assert.equal((await hanako.login('taro')).status, 200);
  expectError(await new Client(app.base, first).get('/api/me'), 401, 'unauthorized');
  assert.equal(count(app, 'sessions'), sessions);
});
