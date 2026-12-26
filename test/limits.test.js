import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hashPassword, verifyPassword } from '../server/auth.js';
import { loadConfig } from '../server/config.js';
import { DEFAULT_LIMITS, RateLimit, Turns } from '../server/limits.js';
import {
  addChannel, addUser, ADMIN_PASSWORD, apply, count, expectError, loginAdmin, newKey, PASSWORD, startApp, waitFor,
} from './helpers.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MB = 1024 * 1024;

async function setup(t, options) {
  const app = await startApp(t, options);
  const admin = await loginAdmin(app);
  const hanako = await addUser(app, admin, 'hanako');
  const taro = await addUser(app, admin, 'taro');
  return { app, admin, hanako, taro };
}

// 終わらせる時を手で決められるパスワード計算。gate.openの間は、本物をそのまま使う。
function gatedPasswords() {
  const gate = { open: true, calls: 0, running: 0, most: 0, waiting: [] };
  const wrap = (compute) => async (...args) => {
    gate.calls++;
    gate.most = Math.max(gate.most, ++gate.running);
    try {
      if (!gate.open) await new Promise((resolve, reject) => { gate.waiting.push({ resolve, reject, password: args[0] }); });
      return await compute(...args);
    } finally {
      gate.running--;
    }
  };
  gate.passwords = { hash: wrap(hashPassword), verify: wrap(verifyPassword) };
  gate.release = () => {
    gate.open = true;
    for (const { resolve } of gate.waiting.splice(0)) resolve();
  };
  return gate;
}

test('既定の上限が設計書どおりになっている', () => {
  assert.deepEqual(DEFAULT_LIMITS, {
    posts: [{ max: 60, span: MINUTE }],
    channels: [{ max: 30, span: HOUR }, { max: 100, span: DAY }],
    invites: [{ max: 60, span: HOUR }],
    uploadsAtOnce: 3,
    uploadIdle: MINUTE,
    hashesAtOnce: 2,
    hashesWaiting: 100,
  });
  const config = loadConfig({});
  assert.deepEqual([config.dailyUploadBytes, config.minFreeBytes], [2048 * MB, 1024 * MB]);
  assert.equal(loadConfig({ MIN_FREE_MB: '0' }).minFreeBytes, 0);
  assert.equal(loadConfig({ DAILY_UPLOAD_MB: '100' }).dailyUploadBytes, 100 * MB); // MAX_UPLOAD_MBと同じ
});

// ---- パスワード計算の順番待ち ----

test('AT-75 同時に動くのは2つまで。優先の列が先で、例外の後も次へ進む', async () => {
  const turns = new Turns(2, 100);
  const order = [];
  const finish = {};
  let running = 0;
  const job = (name) => () => new Promise((resolve, reject) => {
    order.push(name);
    assert.ok(++running <= 2);
    finish[name] = (err) => { running--; (err ? reject : resolve)(err ?? name); };
  });
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  const a = turns.run(job('a'));
  const b = turns.run(job('b'));
  const c = turns.run(job('c'));
  const d = turns.run(job('d'));
  const e = turns.run(job('e'), { first: true });
  const f = turns.run(job('f'), { first: true });
  assert.deepEqual(order, ['a', 'b']);
  finish.a();
  assert.equal(await a, 'a');
  await tick();
  assert.deepEqual(order, ['a', 'b', 'e']);
  finish.b(new Error('計算の失敗'));
  await assert.rejects(b, /計算の失敗/);
  await tick();
  finish.e();
  await tick();
  assert.deepEqual(order, ['a', 'b', 'e', 'f', 'c']);
  finish.f();
  finish.c();
  await tick();
  finish.d();
  assert.deepEqual(await Promise.all([c, d, e, f]), ['c', 'd', 'e', 'f']);
  // 計算がすぐに例外を投げても、空きは戻る
  for (let i = 0; i < 5; i++) await assert.rejects(turns.run(() => { throw new Error('すぐ失敗'); }), /すぐ失敗/);
  assert.equal(await turns.run(async () => '次'), '次');
});

test('AT-75 待ちが上限を超えると計算せずに503。切断した人の分は計算しない', async (t) => {
  const gate = gatedPasswords();
  const { app } = await setup(t, {
    options: { passwords: gate.passwords, limits: { hashesWaiting: 3 } },
  });
  gate.open = false;
  gate.calls = 0;
  gate.most = 0;
  const abort = new AbortController();
  const send = (loginId, signal) => fetch(`${app.base}/api/login`, {
    method: 'POST', signal, headers: { 'X-Requested-With': 'innai-chat' },
    body: JSON.stringify({ loginId, password: PASSWORD }),
  });
  const running = [send('hanako'), send('taro')];
  await waitFor(() => gate.calls === 2);
  const gone = send('dare1', abort.signal).catch(() => 'aborted');
  await new Promise((resolve) => setTimeout(resolve, 30));
  const waiting = [send('hanako'), send('taro')];
  await new Promise((resolve) => setTimeout(resolve, 30));

  const refused = await app.client().login('hanako');
  expectError(refused, 503, 'busy');
  assert.equal(refused.headers.get('retry-after'), '3');
  expectError(await app.client().post('/api/register', {
    loginId: 'shinki', displayName: 'x', password: PASSWORD,
  }), 503, 'busy');
  assert.equal(gate.calls, 2);

  abort.abort();
  assert.equal(await gone, 'aborted');
  await waitFor(() => app.logs.some((e) => e.path === '/api/login' && e.status === 499));
  gate.release();
  const statuses = (await Promise.all([...running, ...waiting])).map((res) => res.status);
  assert.deepEqual(statuses, [200, 200, 200, 200]);
  assert.equal(gate.calls, 4); // 切断した1件は計算していない
  assert.equal(gate.most, 2);
});

test('AT-76 通常の列が埋まっていても、印のある端末とログイン中の変更は先に通る。混雑は失敗に数えない', async (t) => {
  const gate = gatedPasswords();
  const { app, hanako, taro } = await setup(t, {
    options: { passwords: gate.passwords, limits: { hashesWaiting: 2 } },
  });
  gate.open = false;
  gate.calls = 0;
  const strangers = Array.from({ length: 4 }, (_, i) => app.client().login(`dare${i}`, 'nise-password'));
  await waitFor(() => gate.calls === 2);
  await new Promise((resolve) => setTimeout(resolve, 50));
  for (let i = 0; i < 12; i++) expectError(await app.client().login('hanako'), 503, 'busy');

  const marked = hanako.login('hanako');
  const change = taro.post('/api/me/password', { currentPassword: PASSWORD, newPassword: 'brand-new-pass' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  // 動いている2つだけを終わらせると、次に動くのは優先の2つ
  for (const { resolve } of gate.waiting.splice(0)) resolve();
  await waitFor(() => gate.waiting.length === 2);
  assert.deepEqual(gate.waiting.map((w) => w.password), [PASSWORD, PASSWORD]);
  for (const { resolve } of gate.waiting.splice(0)) resolve();
  assert.equal((await marked).status, 200);
  gate.release();
  assert.equal((await change).status, 204);
  assert.deepEqual((await Promise.all(strangers)).map((r) => r.status), [401, 401, 401, 401]);
  // 12回の503のあとでも、締め出されていない
  assert.equal((await app.client().login('hanako')).status, 200);
});

test('AT-76 偽のログインを大量に送っている間も、ファイルの取得が1秒以内に終わる', async (t) => {
  const { app, hanako, taro } = await setup(t);
  const { id } = await addChannel(hanako, [taro]);
  const { file } = (await hanako.upload(id, Buffer.alloc(200_000))).body.message;
  let flooding = true;
  let n = 0;
  const statuses = new Set();
  const flood = Array.from({ length: 150 }, async () => {
    while (flooding) statuses.add((await app.client().login(`nise${n++}`)).status);
  });
  await waitFor(() => statuses.has(503));
  for (let i = 0; i < 5; i++) {
    const started = performance.now();
    assert.equal((await taro.request('GET', `/api/files/${file.id}`, { raw: true })).status, 200);
    assert.ok(performance.now() - started < 1000);
  }
  const started = performance.now();
  assert.equal((await hanako.login('hanako')).status, 200); // いつもの端末からは待たされずに入れる
  assert.ok(performance.now() - started < 2000);
  flooding = false;
  await Promise.all(flood);
  assert.deepEqual([...statuses].sort(), [401, 503]);
});

test('AT-77 形の合わないIDと長すぎるパスワードは、計算せずに断り、失敗にも数えない', async (t) => {
  const gate = gatedPasswords();
  const { app, hanako } = await setup(t, { options: { passwords: gate.passwords } });
  const usual = await app.client().login('hanako', 'wrong-password');
  gate.calls = 0;
  const long = 'x'.repeat(1025);
  for (let i = 0; i < 11; i++) {
    const res = await app.client().login('hanako', long);
    expectError(res, 401, 'invalid_credentials');
    assert.equal(res.text, usual.text);
  }
  for (const loginId of ['', 'ab', 'a'.repeat(33), 'a b c', '.abc', 'ab\u212A', 'あいう', 'x'.repeat(5000)]) {
    const res = await app.client().login(loginId);
    expectError(res, 401, 'invalid_credentials');
    assert.equal(res.text, usual.text);
  }
  const change = (currentPassword, newPassword) => hanako.post('/api/me/password', { currentPassword, newPassword });
  for (let i = 0; i < 11; i++) expectError(await change(long, 'brand-new-pass'), 403, 'wrong_password');
  const tooLong = [
    await change(PASSWORD, long),
    await app.client().post('/api/register', { loginId: 'shinki', displayName: 'x', password: long }),
  ];
  for (const res of tooLong) {
    expectError(res, 400, 'invalid_input');
    assert.equal(res.body.error.message, 'パスワードは8〜128文字にしてください。');
  }
  assert.equal(gate.calls, 0);
  expectError(await app.client().login('hanako', 'x'.repeat(1024)), 401, 'invalid_credentials'); // ちょうどは計算する
  assert.equal(gate.calls, 1);
  assert.equal((await app.client().login('hanako')).status, 200);
  assert.equal((await change(PASSWORD, 'brand-new-pass')).status, 204);
});

test('AT-77 結合文字を並べた大きな要求を続けて送っても、すぐに応答する', async (t) => {
  const app = await startApp(t);
  const password = 'a' + '\u0301\u0327'.repeat(16_000); // UTF-8で約64KB
  const normalize = t.mock.method(String.prototype, 'normalize');
  const started = performance.now();
  const requests = Array.from({ length: 20 }, (_, i) => (i % 2
    ? app.client().login('admin', password)
    : app.client().post('/api/register', { loginId: `abc${i}`, displayName: 'x', password })));
  assert.equal((await app.client().get('/healthz')).status, 200);
  assert.ok(performance.now() - started < 1000);
  assert.deepEqual([...new Set((await Promise.all(requests)).map((r) => r.status))].sort(), [400, 401]);
  // 重い正規化は、長さで断った後にしか行わない
  assert.ok(normalize.mock.calls.every((call) => call.this.length <= 1024));
});

// ---- 一覧 ----

test('AT-78 一覧は軽い形で、題名と件数は詳細と合う', async (t) => {
  const { app, admin, hanako, taro } = await setup(t);
  const more = [];
  for (const name of ['jiro', 'saburo', 'shiro']) more.push(await addUser(app, admin, name));
  const rooms = [
    await addChannel(hanako, [taro]),
    await addChannel(hanako, [taro, ...more]),
    await addChannel(hanako, [more[2], more[0], taro]),
    await addChannel(hanako, [taro, more[1]], '名前つき'),
  ];
  await admin.post(`/api/admin/users/${more[0].id}/disable`);
  app.db.tx(() => {
    for (let i = 0; i < 101; i++) {
      app.db.run(
        "INSERT INTO messages (channel_id, user_id, kind, body, created_at) VALUES (?, ?, 'text', ?, ?)",
        rooms[0].id, hanako.id, i === 100 ? '😀'.repeat(4000) : 'x', Date.now(),
      );
    }
  });
  for (const client of [hanako, taro, more[2]]) {
    const { channels } = (await client.get('/api/channels')).body;
    assert.equal(channels.length, client === more[2] ? 2 : 4);
    for (const row of channels) {
      assert.deepEqual(Object.keys(row).sort(), ['createdAt', 'id', 'lastMessage', 'name', 'title', 'unreadCount']);
      const { channel } = (await client.get(`/api/channels/${row.id}`)).body;
      assert.equal(row.title, channel.title);
      assert.equal(row.name, channel.name);
      assert.equal(row.createdAt, channel.createdAt);
      assert.equal(row.unreadCount, Math.min(channel.unreadCount, 100));
      const { body, ...rest } = channel.lastMessage;
      assert.deepEqual(row.lastMessage, { ...rest, body: [...body].slice(0, 200).join('') });
    }
  }
  const row = (await taro.get('/api/channels')).body.channels.find((c) => c.id === rooms[0].id);
  assert.equal(row.unreadCount, 100);
  assert.equal([...row.lastMessage.body].length, 200);
  assert.equal((await taro.get(`/api/channels/${rooms[0].id}`)).body.channel.unreadCount, 101);
  // 参加者が4人を超えるときの題名
  assert.match((await taro.get('/api/channels')).body.channels.find((c) => c.id === rooms[1].id).title, / ほか1人$/);
});

test('AT-78 101人のチャンネルが1,000個あっても、一覧は1MB以下', async (t) => {
  const { app, hanako } = await setup(t);
  app.db.tx(() => {
    const ids = [hanako.id];
    for (let i = 0; i < 100; i++) {
      ids.push(Number(app.db.run(
        "INSERT INTO users (login_id, display_name, password_hash, role, status, created_at) VALUES (?, ?, 'x', 'user', 'approved', 0)",
        `many${i}`, `名前の長い職員${i}`,
      ).lastInsertRowid));
    }
    for (let c = 0; c < 1000; c++) {
      const id = Number(app.db.run("INSERT INTO channels (name, created_by, created_at) VALUES ('', ?, ?)", ids[1], c).lastInsertRowid);
      for (const user of ids) app.db.run('INSERT INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, ?)', id, user, c);
      app.db.run("INSERT INTO messages (channel_id, user_id, kind, body, created_at) VALUES (?, ?, 'text', ?, ?)", id, ids[1], 'あ'.repeat(4000), c);
    }
  });
  const started = performance.now();
  const res = await hanako.get('/api/channels');
  assert.ok(performance.now() - started < 1000);
  assert.equal(res.body.channels.length, 1000);
  assert.ok(Buffer.byteLength(res.text) <= 1_000_000, String(Buffer.byteLength(res.text)));
});

// ---- 頻度 ----

test('AT-79 チャンネルの作成は1時間に30個、24時間に100個まで。400は数えない', async (t) => {
  const { app, hanako, taro } = await setup(t);
  const create = (client = hanako, memberIds = [taro.id]) => client.post('/api/channels', { memberIds });
  const make = async (n) => { for (let i = 0; i < n; i++) assert.equal((await create()).status, 201); };
  for (let i = 0; i < 5; i++) expectError(await create(hanako, [99999]), 400, 'invalid_member');
  await make(1);
  app.advance(10 * MINUTE);
  await make(29);
  const refused = await create();
  expectError(refused, 429, 'too_many_channels');
  assert.match(refused.body.error.message, /。50分ほど待ってから/);
  const wait = Number(refused.headers.get('retry-after'));
  assert.ok(wait > 49 * 60 && wait <= 50 * 60, String(wait));
  assert.equal(count(app, 'channels'), 30);
  expectError(await create(hanako, [99999]), 400, 'invalid_member'); // 入力の誤りを先に伝える
  assert.equal((await create(taro, [hanako.id])).status, 201);
  app.advance(50 * MINUTE);
  await make(1); // 最初の1個から1時間
  expectError(await create(), 429, 'too_many_channels');

  app.advance(HOUR);
  await make(30);
  app.advance(HOUR);
  await make(30);
  app.advance(HOUR);
  await hanako.login('hanako');
  await make(9); // 合わせて100個
  const daily = await create();
  expectError(daily, 429, 'too_many_channels');
  assert.match(daily.body.error.message, /。(20|21)時間ほど待ってから/);
  app.advance(11 * HOUR);
  await hanako.login('hanako');
  expectError(await create(), 429, 'too_many_channels');
  app.advance(10 * HOUR);
  await hanako.login('hanako');
  await make(30);
});

test('AT-80 投稿は1分に60回まで。ファイルも数え、同じ投稿の再送は通す', async (t) => {
  const { app, hanako, taro } = await setup(t);
  const { id } = await addChannel(hanako, [taro]);
  const key = newKey();
  assert.equal((await hanako.sendText(id, '最初', key)).status, 201);
  expectError(await hanako.sendText(id, ''), 400, 'invalid_input'); // 数えない
  for (let i = 0; i < 3; i++) assert.equal((await hanako.sendText(id, '最初', key)).status, 200); // 数えない
  assert.equal((await hanako.upload(id, 'x')).status, 201);
  for (let i = 0; i < 58; i++) assert.equal((await hanako.sendText(id, `投稿${i}`)).status, 201);

  const refused = await hanako.sendText(id, '61回目');
  expectError(refused, 429, 'too_many_posts');
  const wait = Number(refused.headers.get('retry-after'));
  assert.ok(wait >= 1 && wait <= 60);
  assert.ok(refused.body.error.message.includes(`${wait}秒ほど待ってから`));
  expectError(await hanako.upload(id, 'x'), 429, 'too_many_posts');
  assert.equal((await hanako.sendText(id, '最初', key)).status, 200);
  assert.equal((await taro.sendText(id, '別の人')).status, 201);
  app.advance(MINUTE);
  assert.equal((await hanako.sendText(id, '1分後')).status, 201);
});

test('AT-80 途中で切れたファイルも1回と数える', async (t) => {
  const { hanako, taro } = await setup(t, {
    config: { maxUploadBytes: 10 }, options: { limits: { posts: [{ max: 2, span: MINUTE }] } },
  });
  const { id } = await addChannel(hanako, [taro]);
  const large = () => new Blob([Buffer.alloc(11)]).stream();
  for (let i = 0; i < 2; i++) expectError(await hanako.upload(id, large()), 413, 'file_too_large');
  expectError(await hanako.sendText(id, 'x'), 429, 'too_many_posts');
});

test('AT-80 招待は1時間に60回まで。新しく加わる人がいなければ数えない', async (t) => {
  const { app, hanako, taro } = await setup(t);
  const { id } = await addChannel(hanako, [taro]);
  const ids = [];
  app.db.tx(() => {
    for (let i = 0; i < 62; i++) {
      ids.push(Number(app.db.run(
        "INSERT INTO users (login_id, display_name, password_hash, role, status, created_at) VALUES (?, 'x', 'x', 'user', 'approved', 0)",
        `many${i}`,
      ).lastInsertRowid));
    }
  });
  const invite = (userId, client = hanako) => client.post(`/api/channels/${id}/members`, { userIds: [userId] });
  for (let i = 0; i < 3; i++) assert.equal((await invite(taro.id)).status, 200);
  for (const userId of ids.slice(0, 60)) assert.equal((await invite(userId)).status, 200);
  const refused = await invite(ids[60]);
  expectError(refused, 429, 'too_many_invites');
  assert.match(refused.body.error.message, /(60分|1時間)ほど待ってから/);
  assert.equal((await invite(taro.id)).status, 200); // 何も起きない招待は、上限中でもこれまでどおり
  assert.equal((await invite(ids[60], taro)).status, 200);
  app.advance(HOUR);
  assert.equal((await invite(ids[61])).status, 200);
});

test('使われなくなった頻度の記録は捨てる', () => {
  let now = 0;
  const limit = new RateLimit('posts', [{ max: 2, span: MINUTE }], () => now);
  limit.count(1);
  now = 30_000;
  limit.count(2);
  now = 60_000;
  limit.cleanup();
  assert.equal(limit.size, 1);
  now = 90_000;
  limit.cleanup();
  assert.equal(limit.size, 0);
});
