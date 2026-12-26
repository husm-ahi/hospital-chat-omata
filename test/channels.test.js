import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addChannel, addUser, apply, count, expectError, loginAdmin, MANY_POSTS, newKey, startApp,
} from './helpers.js';

async function setup(t, names = ['hanako', 'taro', 'jiro'], options = undefined) {
  const app = await startApp(t, { options });
  const admin = await loginAdmin(app);
  const users = [];
  for (const name of names) users.push(await addUser(app, admin, name));
  return { app, admin, users };
}

const list = async (client) => (await client.get('/api/channels')).body.channels;
const history = async (client, id, query = '') =>
  (await client.get(`/api/channels/${id}/messages${query}`)).body;

test('AT-20 1対1のチャンネルを作ると、相手の一覧にも出る', async (t) => {
  const { admin, users: [hanako, taro] } = await setup(t);
  const others = (await hanako.get('/api/users')).body.users;
  assert.deepEqual(others.map((u) => u.loginId).sort(), ['admin', 'jiro', 'taro']);
  assert.deepEqual(Object.keys(others[0]).sort(), ['displayName', 'id', 'loginId']);

  const channel = await addChannel(hanako, [taro]);
  assert.equal(channel.name, '');
  assert.equal(channel.title, 'taro');
  assert.deepEqual(channel.members, [
    { id: hanako.id, loginId: 'hanako', displayName: 'hanako', active: true },
    { id: taro.id, loginId: 'taro', displayName: 'taro', active: true },
  ]);
  assert.equal(channel.lastMessage.kind, 'system');
  assert.equal(channel.lastMessage.body, 'hanakoさんがチャンネルを作成しました');

  const [seen] = await list(taro);
  assert.equal(seen.id, channel.id);
  assert.equal(seen.title, 'hanako');
  assert.equal(seen.unreadCount, 0);
  assert.deepEqual(await list(admin), []);
});

test('AT-20 同じ相手とのチャンネルを複数作れる', async (t) => {
  const { users: [hanako, taro] } = await setup(t);
  await addChannel(hanako, [taro], '申し送り');
  await addChannel(hanako, [taro], '備品');
  assert.deepEqual((await list(taro)).map((c) => c.title).sort(), ['備品', '申し送り']);
});

test('AT-21 複数人のチャンネルと題名', async (t) => {
  const { users } = await setup(t, ['a01', 'a02', 'a03', 'a04', 'a05', 'a06']);
  const [me, ...others] = users;
  const three = await addChannel(me, others.slice(0, 2));
  assert.equal(three.title, 'a02、a03');
  assert.equal((await addChannel(me, others.slice(0, 3))).title, 'a02、a03、a04');
  assert.equal((await addChannel(me, others.slice(0, 4))).title, 'a02、a03、a04 ほか1人');
  assert.equal((await addChannel(me, others.slice(0, 5))).title, 'a02、a03、a04 ほか2人');
  assert.equal((await addChannel(me, others, ' 病棟連絡 ')).title, '病棟連絡');
  // 見る人によって自分を除く
  const mine = (await list(others[0])).find((c) => c.id === three.id);
  assert.equal(mine.title, 'a01、a03');
});

test('AT-21 チャンネル名は50文字まで、重複と自分は除いて数える', async (t) => {
  const { users: [hanako, taro] } = await setup(t);
  await addChannel(hanako, [taro], 'あ'.repeat(50));
  expectError(await hanako.post('/api/channels', { name: 'あ'.repeat(51), memberIds: [taro.id] }), 400, 'invalid_input');
  const channel = await addChannel(hanako, [taro, taro, hanako]);
  assert.equal(channel.members.length, 2);
});

test('AT-22 選べない相手を含む作成は400で、何も作られない', async (t) => {
  const { app, admin, users: [hanako, taro, jiro] } = await setup(t);
  const pending = await apply(app, 'machi');
  const rejected = await apply(app, 'kyakka');
  await admin.post(`/api/admin/users/${rejected}/reject`);
  await admin.post(`/api/admin/users/${jiro.id}/disable`);

  const create = (memberIds) => hanako.post('/api/channels', { memberIds });
  expectError(await create([]), 400, 'invalid_input');
  expectError(await create([hanako.id]), 400, 'invalid_input');
  expectError(await create(Array.from({ length: 101 }, (_, i) => i + 1000)), 400, 'invalid_input');
  for (const bad of [99999, pending, rejected, jiro.id]) {
    expectError(await create([taro.id, bad]), 400, 'invalid_member');
  }
  for (const table of ['channels', 'channel_members', 'messages']) assert.equal(count(app, table), 0);
});

test('AT-23 作成者でない参加者が招待でき、招待された人は過去の履歴とファイルを見られる', async (t) => {
  const { users: [hanako, taro, jiro] } = await setup(t);
  const channel = await addChannel(hanako, [taro]);
  await hanako.sendText(channel.id, '招待前の投稿');
  const { body: { message: { file } } } = await hanako.upload(channel.id, 'file-data');

  const res = await taro.post(`/api/channels/${channel.id}/members`, { userIds: [jiro.id] });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.channel.members.map((m) => m.id), [hanako.id, taro.id, jiro.id]);

  const { messages } = await history(jiro, channel.id);
  assert.deepEqual(messages.map((m) => m.kind), ['system', 'text', 'file', 'system']);
  assert.equal(messages[1].body, '招待前の投稿');
  assert.equal(messages[3].body, 'taroさんがjiroさんを招待しました');
  assert.equal((await jiro.get(`/api/files/${file.id}`)).text, 'file-data');
  // 過去分は未読にしない。以後の投稿は数える。
  assert.equal((await list(jiro))[0].unreadCount, 0);
  await hanako.sendText(channel.id, '招待後の投稿');
  assert.equal((await list(jiro))[0].unreadCount, 1);
});

test('AT-24 招待の拒否と、参加済みの人の再招待', async (t) => {
  const { app, users: [hanako, taro, jiro] } = await setup(t);
  const saburo = await apply(app, 'saburo');
  const channel = await addChannel(hanako, [taro]);
  const url = `/api/channels/${channel.id}/members`;

  expectError(await jiro.post(url, { userIds: [jiro.id] }), 404, 'not_found');
  expectError(await hanako.post(url, { userIds: [jiro.id, saburo] }), 400, 'invalid_member');
  expectError(await hanako.post(url, { userIds: [] }), 400, 'invalid_input');
  assert.equal(count(app, 'channel_members'), 2);

  const before = count(app, 'messages');
  const again = await hanako.post(url, { userIds: [taro.id, hanako.id] });
  assert.equal(again.status, 200);
  assert.equal(again.body.channel.members.length, 2);
  assert.equal(count(app, 'messages'), before);

  const mixed = await hanako.post(url, { userIds: [taro.id, jiro.id, jiro.id] });
  assert.equal(mixed.body.channel.members.length, 3);
  assert.equal(mixed.body.channel.lastMessage.body, 'hanakoさんがjiroさんを招待しました');
});

test('AT-25 一覧の並びと未読件数', async (t) => {
  const { app, users: [hanako, taro, jiro] } = await setup(t);
  const one = await addChannel(hanako, [taro], '1');
  app.advance(1000);
  const two = await addChannel(hanako, [taro], '2');
  app.advance(1000);
  await addChannel(hanako, [jiro], '他の人');
  const names = async () => (await list(taro)).map((c) => c.name);
  assert.deepEqual(await names(), ['2', '1']);
  assert.deepEqual(Object.keys((await list(taro))[0]).sort(), ['createdAt', 'id', 'lastMessage', 'name', 'title', 'unreadCount']);

  app.advance(1000);
  await hanako.sendText(one.id, 'a');
  await hanako.sendText(one.id, 'b');
  const last = (await hanako.upload(one.id, 'c')).body.message;
  assert.deepEqual(await names(), ['1', '2']);
  const unread = async (client) => (await list(client)).find((c) => c.id === one.id).unreadCount;
  assert.equal(await unread(taro), 3);
  assert.equal(await unread(hanako), 0);

  const read = (messageId) => taro.post(`/api/channels/${one.id}/read`, { messageId });
  assert.equal((await read(last.id - 1)).status, 204);
  assert.equal(await unread(taro), 1);
  await read(last.id);
  assert.equal(await unread(taro), 0);
  await read(1);
  assert.equal(await unread(taro), 0);
  // 先のidを送っても、まだない投稿まで既読にしない
  await read(999_999);
  await hanako.sendText(one.id, 'd');
  assert.equal(await unread(taro), 1);
  // 自分が投稿すると、そこまで読んだことになる
  await taro.sendText(one.id, 'e');
  assert.equal(await unread(taro), 0);
  assert.equal(await unread(hanako), 1);
  assert.equal((await list(taro)).find((c) => c.id === two.id).unreadCount, 0);
});

test('AT-26 投稿した内容がそのまま他の参加者に届く', async (t) => {
  const { users: [hanako, taro] } = await setup(t);
  const { id } = await addChannel(hanako, [taro]);
  const bodies = [
    '日本語のメッセージ', '😀👨‍👩‍👧 絵文字', '1行目\n2行目\n\n4行目',
    '<script>alert(1)</script>&amp;"\'`', "'; DROP TABLE users; --", '  前後の空白  ', '%00 \\u0000 \u200d',
  ];
  for (const body of bodies) {
    const res = await hanako.sendText(id, body);
    assert.equal(res.status, 201);
    assert.equal(res.body.message.body, body);
  }
  const { messages } = await history(taro, id);
  assert.deepEqual(messages.slice(1).map((m) => m.body), bodies);
  const [, first] = messages;
  assert.deepEqual(Object.keys(first).sort(), ['body', 'channelId', 'createdAt', 'file', 'id', 'kind', 'user']);
  assert.deepEqual(first.user, { id: hanako.id, displayName: 'hanako' });
  assert.equal(first.file, null);

  await hanako.sendText(id, 'a\r\nb\rc');
  assert.equal((await history(taro, id, '?limit=1')).messages[0].body, 'a\nb\nc');
});

test('AT-27 本文の長さの境界', async (t) => {
  const { app, users: [hanako, taro] } = await setup(t);
  const { id } = await addChannel(hanako, [taro]);
  for (const body of ['', ' ', '\n\n', ' \u3000\t ', 'あ'.repeat(4001), '😀'.repeat(4001), 'a\0b']) {
    expectError(await hanako.sendText(id, body), 400, 'invalid_input');
  }
  assert.equal(count(app, 'messages'), 1);
  assert.equal((await hanako.sendText(id, 'あ'.repeat(4000))).status, 201);
  assert.equal((await hanako.sendText(id, '😀'.repeat(4000))).status, 201);
  assert.equal((await hanako.sendText(id, 'a')).status, 201);
});

test('AT-28 120件をbeforeとafterでたどる', async (t) => {
  const { users: [hanako, taro] } = await setup(t, undefined, MANY_POSTS);
  const other = await addChannel(hanako, [taro]);
  const { id } = await addChannel(hanako, [taro]);
  const expected = [];
  for (let i = 1; i <= 120; i++) {
    expected.push((await hanako.sendText(id, `投稿${i}`)).body.message.id);
    if (i % 10 === 0) await hanako.sendText(other.id, '別のチャンネル');
  }
  const firstId = (await history(taro, id, '?after=0&limit=1')).messages[0].id;
  expected.unshift(firstId); // 作成時のsystem

  const latest = await history(taro, id);
  assert.equal(latest.messages.length, 50);
  assert.equal(latest.hasMore, true);
  let seen = latest.messages.map((m) => m.id);
  let more = latest.hasMore;
  while (more) {
    const page = await history(taro, id, `?before=${seen[0]}&limit=30`);
    seen = [...page.messages.map((m) => m.id), ...seen];
    more = page.hasMore;
  }
  assert.deepEqual(seen, expected);

  seen = [];
  more = true;
  while (more) {
    const page = await history(taro, id, `?after=${seen.at(-1) ?? 0}&limit=40`);
    seen.push(...page.messages.map((m) => m.id));
    more = page.hasMore;
  }
  assert.deepEqual(seen, expected);

  // 残りがちょうどlimit件ならhasMoreはfalse
  assert.equal((await history(taro, id, `?after=${expected[20]}&limit=100`)).hasMore, false);
  assert.equal((await history(taro, id, `?before=${expected[50]}&limit=50`)).hasMore, false);
  assert.equal((await history(taro, id, `?before=${expected[51]}&limit=50`)).hasMore, true);
  assert.deepEqual(await history(taro, id, `?after=${expected.at(-1)}`), { messages: [], hasMore: false });

  for (const query of ['?limit=0', '?limit=101', '?limit=x', '?limit=1.5', '?limit=', '?before=x',
    '?before=-1', '?after=1e3', '?after=', '?before=5&after=1']) {
    expectError(await taro.get(`/api/channels/${id}/messages${query}`), 400, 'invalid_input');
  }
});

test('AT-29 同じclientKeyの再送で二重にならない', async (t) => {
  const { app, users: [hanako, taro] } = await setup(t);
  const { id } = await addChannel(hanako, [taro]);
  const key = newKey();
  const first = await hanako.sendText(id, '一度だけ', key);
  assert.equal(first.status, 201);
  const second = await hanako.sendText(id, '一度だけ', key);
  assert.equal(second.status, 200);
  assert.deepEqual(second.body, first.body);

  const together = newKey();
  const results = await Promise.all(Array.from({ length: 8 }, () => hanako.sendText(id, '同時', together)));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 200, 200, 200, 200, 200, 201]);
  assert.equal(new Set(results.map((r) => r.body.message.id)).size, 1);
  assert.equal(count(app, 'messages'), 3);

  // 別の人や別のチャンネルなら、同じキーでも別の投稿
  assert.equal((await taro.sendText(id, '別の人', key)).status, 201);
  const other = await addChannel(hanako, [taro]);
  assert.equal((await hanako.sendText(other.id, '別の所', key)).status, 201);
  for (const bad of ['short', 'a'.repeat(65), 'あ'.repeat(10), 'with_underscore', undefined]) {
    expectError(await hanako.post(`/api/channels/${id}/messages`, { body: 'x', clientKey: bad }), 400, 'invalid_input');
  }
});

test('AT-29 ファイルも同じclientKeyの再送で二重にならない', async (t) => {
  const { app, users: [hanako, taro] } = await setup(t);
  const { id } = await addChannel(hanako, [taro]);
  const clientKey = newKey();
  const results = await Promise.all(Array.from({ length: 3 }, () => hanako.upload(id, 'data', { clientKey })));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 201]);
  assert.equal(count(app, 'files'), 1);
  const fs = await import('node:fs');
  assert.deepEqual(fs.readdirSync(`${app.dir}/files`), [results[0].body.message.file.id]);
  assert.deepEqual(fs.readdirSync(`${app.dir}/tmp`), []);
});

test('AT-30 非参加者は管理者でもすべて404で、存在しない場合と区別できない', async (t) => {
  const { app, admin, users: [hanako, taro, jiro] } = await setup(t);
  const { id } = await addChannel(hanako, [taro]);
  const { body: { message: { file } } } = await hanako.upload(id, 'secret');
  const before = count(app, 'messages');

  const requests = (channelId, fileId) => [
    ['GET', `/api/channels/${channelId}`],
    ['GET', `/api/channels/${channelId}/messages`],
    ['GET', `/api/channels/${channelId}/messages?limit=x`],
    ['POST', `/api/channels/${channelId}/messages`, { body: 'x', clientKey: newKey() }],
    ['POST', `/api/channels/${channelId}/messages`, {}],
    ['POST', `/api/channels/${channelId}/read`, { messageId: 1 }],
    ['POST', `/api/channels/${channelId}/members`, { userIds: [jiro.id] }],
    ['POST', `/api/channels/${channelId}/files?name=a&type=&clientKey=${newKey()}`, {}],
    ['GET', `/api/files/${fileId}`],
    ['GET', `/api/files/${fileId}?inline=1`],
  ];
  for (const client of [admin, jiro]) {
    const real = requests(id, file.id);
    const fake = requests(99999, 'f'.repeat(32));
    for (let i = 0; i < real.length; i++) {
      const [a, b] = [await client.request(real[i][0], real[i][1], { json: real[i][2] }),
        await client.request(fake[i][0], fake[i][1], { json: fake[i][2] })];
      expectError(a, 404, 'not_found');
      assert.equal(a.text, b.text);
      assert.deepEqual([...a.headers.keys()].sort(), [...b.headers.keys()].sort());
    }
  }
  for (const bad of ['0', '-1', 'abc', '1.5', '01', '99999999999999999999']) {
    expectError(await hanako.get(`/api/channels/${bad}`), 404, 'not_found');
  }
  for (const bad of ['x', '%2e%2e%2fapp.db', `${file.id}0`]) {
    expectError(await hanako.get(`/api/files/${bad}`), 404, 'not_found');
  }
  assert.equal(count(app, 'messages'), before);
  assert.equal(count(app, 'files'), 1);
});
