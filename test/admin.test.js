import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addChannel, addUser, apply, closesSoon, count, expectError, loginAdmin, newKey, PASSWORD, startApp,
} from './helpers.js';
import { openEvents } from './sse.js';

const ADMIN_APIS = [
  ['GET', '/api/admin/users'],
  ['POST', '/api/admin/users/1/approve'],
  ['POST', '/api/admin/users/1/reject'],
  ['POST', '/api/admin/users/1/disable'],
  ['POST', '/api/admin/users/1/enable'],
];

test('AT-10 管理APIは一般ユーザに403、未ログインに401', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const user = await addUser(app, admin, 'ippan');
  for (const [method, url] of ADMIN_APIS) {
    expectError(await user.request(method, url), 403, 'forbidden');
    expectError(await user.request(method, url.replace('/1/', '/99999/')), 403, 'forbidden');
    expectError(await app.client().request(method, url), 401, 'unauthorized');
  }
  assert.equal(app.db.get('SELECT status FROM users WHERE id = 1').status, 'approved');
});

test('AT-11 承認するとログインできる。2回目の承認は409', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const id = await apply(app, 'hanako');
  const res = await admin.post(`/api/admin/users/${id}/approve`);
  assert.equal(res.status, 200);
  assert.equal(res.body.user.status, 'approved');
  assert.ok(res.body.user.decidedAt > 0);
  assert.equal((await app.client().login('hanako')).status, 200);
  expectError(await admin.post(`/api/admin/users/${id}/approve`), 409, 'invalid_state');
  assert.equal(app.db.get('SELECT decided_by FROM users WHERE id = ?', id).decided_by, admin.id);
});

test('AT-11 表にない状態遷移は409、存在しない人は404', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const act = (id, action) => admin.post(`/api/admin/users/${id}/${action}`);

  const pending = await apply(app, 'machi');
  for (const action of ['disable', 'enable']) expectError(await act(pending, action), 409, 'invalid_state');
  const rejected = await apply(app, 'kyakka');
  await act(rejected, 'reject');
  for (const action of ['approve', 'reject', 'disable', 'enable']) expectError(await act(rejected, action), 409, 'invalid_state');
  const approved = await addUser(app, admin, 'shounin');
  for (const action of ['approve', 'reject', 'enable']) expectError(await act(approved.id, action), 409, 'invalid_state');
  await act(approved.id, 'disable');
  for (const action of ['approve', 'reject', 'disable']) expectError(await act(approved.id, action), 409, 'invalid_state');
  for (const id of ['99999', '0', '-1', 'abc', '1.5']) expectError(await act(id, 'approve'), 404, 'not_found');
});

test('AT-12 却下後に同じIDで再申請できる', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const id = await apply(app, 'hanako', '入力ミス');
  assert.equal((await admin.post(`/api/admin/users/${id}/reject`)).body.user.status, 'rejected');

  app.advance(1000);
  assert.equal(await apply(app, 'hanako', '正しい名前', 'second-password'), id);
  const [user] = (await admin.get('/api/admin/users?status=pending')).body.users;
  assert.deepEqual([user.id, user.displayName, user.status, user.decidedAt], [id, '正しい名前', 'pending', null]);

  await admin.post(`/api/admin/users/${id}/approve`);
  expectError(await app.client().login('hanako', PASSWORD), 401, 'invalid_credentials');
  assert.equal((await app.client().login('hanako', 'second-password')).status, 200);
});

test('AT-13 未ログインと承認待ちの人はチャット機能に届かない', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const user = await addUser(app, admin, 'hanako');
  const channel = await addChannel(admin, [user]);
  const { body: { message } } = await admin.upload(channel.id, 'data');
  await apply(app, 'machi');
  const pending = app.client();
  await pending.login('machi'); // 403になり、Cookieは渡されない

  const id = channel.id;
  for (const client of [app.client(), pending]) {
    for (const [method, url] of [
      ['GET', '/api/users'],
      ['GET', '/api/channels'],
      ['POST', '/api/channels'],
      ['GET', `/api/channels/${id}`],
      ['POST', `/api/channels/${id}/members`],
      ['POST', `/api/channels/${id}/read`],
      ['GET', `/api/channels/${id}/messages`],
      ['POST', `/api/channels/${id}/messages`],
      ['POST', `/api/channels/${id}/files?name=a&type=&clientKey=${newKey()}`],
      ['GET', `/api/files/${message.file.id}`],
      ['GET', '/api/events'],
      ['GET', '/api/channels/99999'],
    ]) {
      const res = await client.request(method, url, method === 'POST' ? { json: {} } : {});
      expectError(res, 401, 'unauthorized');
    }
  }
  assert.equal(count(app, 'messages'), 2);
});

test('AT-14 一覧に全利用者の状態が出て、ハッシュはどこにも出ない', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  await apply(app, 'machi');
  app.advance(1000);
  await apply(app, 'machi2');
  await admin.post(`/api/admin/users/${await apply(app, 'kyakka')}/reject`);
  const disabled = await addUser(app, admin, 'teishi');
  await admin.post(`/api/admin/users/${disabled.id}/disable`);
  const user = await addUser(app, admin, 'hanako');
  const channel = await addChannel(user, [admin]);

  const all = await admin.get('/api/admin/users');
  const statuses = Object.fromEntries(all.body.users.map((u) => [u.loginId, u.status]));
  assert.deepEqual(statuses, {
    admin: 'approved', machi: 'pending', machi2: 'pending',
    kyakka: 'rejected', teishi: 'disabled', hanako: 'approved',
  });
  assert.deepEqual(Object.keys(all.body.users[0]).sort(), [
    'createdAt', 'decidedAt', 'displayName', 'id', 'loginId', 'role', 'status',
  ]);
  const pending = await admin.get('/api/admin/users?status=pending');
  assert.deepEqual(pending.body.users.map((u) => u.loginId), ['machi', 'machi2']);
  expectError(await admin.get('/api/admin/users?status=unknown'), 400, 'invalid_input');

  const hashes = app.db.all('SELECT password_hash FROM users').map((r) => r.password_hash);
  const texts = [all, pending, await user.get('/api/me'), await user.get('/api/users'),
    await user.get('/api/channels'), await user.get(`/api/channels/${channel.id}/messages`),
    await app.client().login('hanako')].map((r) => r.text);
  for (const text of texts) {
    assert.doesNotMatch(text, /password|scrypt/i);
    for (const hash of hashes) assert.ok(!text.includes(hash));
  }
});

test('AT-15 停止すると即座に使えなくなり、再開で戻る', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const user = await addUser(app, admin, 'hanako', '花子');
  const other = await addUser(app, admin, 'taro');
  const channel = await addChannel(admin, [other]);
  const joined = await addChannel(admin, [user]);
  const events = await openEvents(t, user);

  const res = await admin.post(`/api/admin/users/${user.id}/disable`);
  assert.equal(res.body.user.status, 'disabled');
  expectError(await user.get('/api/me'), 401, 'unauthorized');
  await closesSoon(events);

  expectError(await admin.post('/api/channels', { memberIds: [user.id] }), 400, 'invalid_member');
  expectError(await admin.post(`/api/channels/${channel.id}/members`, { userIds: [user.id] }), 400, 'invalid_member');
  assert.ok(!(await admin.get('/api/users')).body.users.some((u) => u.id === user.id));
  const members = (await admin.get(`/api/channels/${joined.id}`)).body.channel.members;
  assert.deepEqual(members.map((m) => m.active), [true, false]);

  assert.equal((await admin.post(`/api/admin/users/${user.id}/enable`)).status, 200);
  expectError(await user.get('/api/me'), 401, 'unauthorized'); // 古いセッションは戻らない
  assert.equal((await app.client().login('hanako')).status, 200);
  expectError(await admin.post(`/api/admin/users/${admin.id}/disable`), 409, 'cannot_disable_self');
  assert.equal((await admin.get('/api/me')).status, 200);
});
