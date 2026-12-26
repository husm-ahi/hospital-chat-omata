import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addChannel, addUser, closesSoon, expectError, loginAdmin, PASSWORD, startApp, waitFor,
} from './helpers.js';
import { openEvents } from './sse.js';

const HOUR = 60 * 60_000;

async function setup(t, options) {
  const app = await startApp(t, options);
  const admin = await loginAdmin(app);
  const hanako = await addUser(app, admin, 'hanako');
  const taro = await addUser(app, admin, 'taro');
  const jiro = await addUser(app, admin, 'jiro');
  return { app, admin, hanako, taro, jiro };
}

test('AT-31 投稿・作成・招待の合図が、参加者だけに届く', async (t) => {
  const { admin, hanako, taro, jiro } = await setup(t);
  const seen = {
    hanako: await openEvents(t, hanako),
    taro: await openEvents(t, taro),
    jiro: await openEvents(t, jiro),
    admin: await openEvents(t, admin),
  };
  assert.match(seen.taro.headers.get('content-type'), /^text\/event-stream/);
  assert.equal(seen.taro.headers.get('cache-control'), 'no-store');
  assert.equal(seen.taro.headers.get('x-accel-buffering'), 'no');

  const { id } = await addChannel(hanako, [taro]);
  await waitFor(() => seen.taro.events.length === 1);
  assert.deepEqual(seen.taro.events[0], { event: 'channels', data: {} });

  await hanako.sendText(id, 'ひみつの本文');
  await hanako.upload(id, 'x', { name: 'ひみつ.txt' });
  await waitFor(() => seen.taro.events.length === 3 && seen.hanako.events.length === 3);
  assert.deepEqual(seen.taro.events[1], { event: 'message', data: { channelId: id } });
  assert.deepEqual(seen.taro.events[2], { event: 'message', data: { channelId: id } });
  assert.deepEqual(seen.jiro.events, []);

  await taro.post(`/api/channels/${id}/members`, { userIds: [jiro.id] });
  await waitFor(() => seen.jiro.events.length === 1 && seen.hanako.events.length === 4);
  assert.deepEqual(seen.jiro.events[0], { event: 'channels', data: {} });
  await taro.sendText(id, '招待後');
  await waitFor(() => seen.jiro.events.length === 2);

  assert.deepEqual(seen.admin.events, []);
  for (const stream of Object.values(seen)) assert.doesNotMatch(stream.raw, /ひみつ|招待後/);
});

test('AT-31 ログアウトとパスワード変更で、該当する接続だけが切れる', async (t) => {
  const { app, hanako } = await setup(t);
  const other = app.client();
  await other.login('hanako');
  const third = app.client();
  await third.login('hanako');
  const [a, b, c] = [await openEvents(t, hanako), await openEvents(t, other), await openEvents(t, third)];

  await other.post('/api/logout');
  await closesSoon(b);
  assert.equal(app.events.size, 2);
  await hanako.post('/api/me/password', { currentPassword: PASSWORD, newPassword: 'brand-new-pass' });
  await closesSoon(c);
  assert.equal(app.events.size, 1);
  a.abort();
  await waitFor(() => app.events.size === 0);
});

test('AT-31 1人10接続まで', async (t) => {
  const { app, hanako, taro } = await setup(t);
  const streams = [];
  for (let i = 0; i < 10; i++) streams.push(await openEvents(t, hanako));
  const extra = await openEvents(t, hanako);
  expectError({ ...extra, text: '' }, 429, 'too_many_connections');
  assert.equal((await openEvents(t, taro)).status, 200);
  streams[0].abort();
  await waitFor(() => app.events.size === 10);
  assert.equal((await openEvents(t, hanako)).status, 200);
});

test('AT-31 生存確認でセッションを延長し、無効になっていれば切る', async (t) => {
  const { app, hanako } = await setup(t);
  const stream = await openEvents(t, hanako);
  app.events.ping();
  await waitFor(() => stream.raw.includes(': ping\n\n'));

  // 接続している間は利用中とみなす
  for (let i = 0; i < 3; i++) {
    app.advance(8 * HOUR);
    app.events.ping();
  }
  assert.equal((await hanako.get('/api/me')).status, 200);

  app.advance(13 * HOUR);
  app.events.ping();
  await closesSoon(stream);
  assert.equal(app.events.size, 0);
});
