import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { test } from 'node:test';
import {
  addChannel, addUser, count, expectError, filesIn, loginAdmin, newKey, PASSWORD, startApp, waitFor,
} from './helpers.js';

const HOUR = 60 * 60_000;
const MB = 1024 * 1024;

async function setup(t, options) {
  const app = await startApp(t, options);
  const admin = await loginAdmin(app);
  const hanako = await addUser(app, admin, 'hanako');
  const taro = await addUser(app, admin, 'taro');
  const { id } = await addChannel(hanako, [taro]);
  return { app, admin, hanako, taro, id };
}

// 本文を少しずつ送れるアップロード。sizeはContent-Lengthで伝える大きさ(nullなら付けない)。
function slowUpload(app, client, id, size) {
  const request = http.request(`${app.base}/api/channels/${id}/files?name=a&type=&clientKey=${newKey()}`, {
    method: 'POST',
    headers: {
      Cookie: client.cookie, 'X-Requested-With': 'innai-chat', 'X-User-Id': String(client.id),
      ...(size === null ? {} : { 'Content-Length': size }),
    },
  });
  request.on('error', () => {});
  request.flushHeaders();
  const response = new Promise((resolve) => {
    request.on('response', async (res) => {
      let text = '';
      for await (const chunk of res) text += chunk;
      resolve({ status: res.statusCode, headers: res.headers, text, body: JSON.parse(text) });
    });
  });
  return { request, response };
}
const receiving = (app, n) => waitFor(() => filesIn(app, 'tmp').length === n, `受信中が${n}個にならない`);

test('AT-70 24時間に送れる合計を超えると429。時間がたてばまた送れ、再起動しても引き継ぐ', async (t) => {
  const config = { dailyUploadBytes: 1000 };
  const { app, hanako, taro, id } = await setup(t, { config });
  assert.equal((await hanako.upload(id, Buffer.alloc(600))).status, 201);
  app.advance(HOUR);
  const over = await hanako.upload(id, Buffer.alloc(401));
  expectError(over, 429, 'upload_quota');
  assert.equal(over.headers.get('retry-after'), '3600');
  assert.equal((await hanako.upload(id, Buffer.alloc(400))).status, 201); // ちょうど1000
  expectError(await hanako.upload(id, Buffer.alloc(1)), 429, 'upload_quota');
  assert.equal((await taro.upload(id, Buffer.alloc(1000))).status, 201);

  await app.close();
  let offset = HOUR;
  const again = await startApp(t, { dir: app.dir, config, options: { now: () => Date.now() + offset } });
  const client = again.client();
  await client.login('hanako');
  expectError(await client.upload(id, Buffer.alloc(1)), 429, 'upload_quota');
  offset += 23 * HOUR; // 最初の600バイトから24時間
  await client.login('hanako');
  assert.equal((await client.upload(id, Buffer.alloc(600))).status, 201);
  expectError(await client.upload(id, Buffer.alloc(1)), 429, 'upload_quota');
});

test('AT-70 受信中の分も合計に入れ、大きさが分からなければ1個の上限とみなす', async (t) => {
  const { app, hanako, id } = await setup(t, { config: { dailyUploadBytes: 1000, maxUploadBytes: 500 } });
  const unknown = () => new Blob([Buffer.alloc(1)]).stream(); // Content-Lengthなし
  const first = slowUpload(app, hanako, id, 500);
  await receiving(app, 1);
  assert.equal((await hanako.upload(id, Buffer.alloc(1))).status, 201);
  expectError(await hanako.upload(id, unknown()), 429, 'upload_quota'); // 500 + 1 + 500
  assert.equal((await hanako.upload(id, Buffer.alloc(499))).status, 201);
  first.request.destroy(); // 途中でやめた分は数えない
  await waitFor(async () => (await hanako.upload(id, unknown())).status === 201);
  expectError(await hanako.upload(id, Buffer.alloc(500)), 429, 'upload_quota');
});

test('AT-70 上限の表示は、設定に合わせてGBかMBになる', async (t) => {
  for (const [mb, shown] of [['2048', '2GB'], ['500', '500MB'], ['1536', '1536MB']]) {
    const { app, hanako, id } = await setup(t, { env: { DAILY_UPLOAD_MB: mb } });
    const { lastInsertRowid } = app.db.run(
      "INSERT INTO messages (channel_id, user_id, kind, body, created_at) VALUES (?, ?, 'file', '', 0)", id, hanako.id,
    );
    app.db.run(
      "INSERT INTO files VALUES (?, ?, 'x', 'application/octet-stream', ?, ?)",
      'a'.repeat(32), lastInsertRowid, Number(mb) * MB, Date.now(),
    );
    const res = await hanako.upload(id, 'x');
    expectError(res, 429, 'upload_quota');
    assert.ok(res.body.error.message.startsWith(`24時間に送れるファイルの合計(${shown})に達しました。`), res.text);
  }
});

test('AT-71 空き容量が残すべき量を割るなら507。投稿とログインは続けられる', async (t) => {
  let free = 1500;
  const { app, hanako, id } = await setup(t, {
    config: { minFreeBytes: 1000 }, options: { freeSpace: async () => free },
  });
  assert.equal((await hanako.upload(id, Buffer.alloc(500))).status, 201);
  expectError(await hanako.upload(id, Buffer.alloc(501)), 507, 'storage_full');
  expectError(await hanako.upload(id, Buffer.alloc(501)), 507, 'storage_full');
  assert.deepEqual(app.logs.filter((e) => e.event === 'storage_low').map((e) => e.freeBytes), [1500]); // 1分に1回まで
  assert.deepEqual(filesIn(app, 'tmp'), []);

  free = 0;
  expectError(await hanako.upload(id, ''), 507, 'storage_full');
  assert.equal((await hanako.sendText(id, '空きがなくても送れる')).status, 201);
  assert.equal((await app.client().login('hanako')).status, 200);
  app.advance(61_000);
  expectError(await hanako.upload(id, 'x'), 507, 'storage_full');
  assert.equal(app.logs.filter((e) => e.event === 'storage_low').length, 2);
});

test('AT-71 受信中の残りも差し引き、同時に始めた2件がそろって通ることはない', async (t) => {
  const { app, hanako, taro, id } = await setup(t, {
    config: { minFreeBytes: 1000 }, options: { freeSpace: async () => 2000 },
  });
  const results = await Promise.all([hanako, taro].map((client) => client.upload(id, Buffer.alloc(600))));
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 507]);

  // 書いた分は空き容量にもう表れているので、残りだけを引く
  const slow = slowUpload(app, hanako, id, 1000);
  await receiving(app, 1);
  expectError(await taro.upload(id, Buffer.alloc(1)), 507, 'storage_full');
  slow.request.write(Buffer.alloc(400));
  await waitFor(async () => (await taro.upload(id, Buffer.alloc(400))).status === 201);
  expectError(await taro.upload(id, Buffer.alloc(401)), 507, 'storage_full');
  slow.request.end(Buffer.alloc(600));
  assert.equal((await slow.response).status, 201);
  assert.equal((await taro.upload(id, Buffer.alloc(1000))).status, 201);
});

test('AT-71 空き容量を調べられなければ、その確認だけを省く', async (t) => {
  const { app, hanako, id } = await setup(t, {
    options: { freeSpace: async () => { throw new Error('調べられない'); } },
  });
  assert.equal((await hanako.upload(id, 'x')).status, 201);
  assert.equal((await hanako.upload(id, 'x')).status, 201);
  assert.equal(app.logs.filter((e) => e.event === 'free_space_unknown').length, 1);
});

test('AT-71 ふだんは、データ領域の実際の空き容量を調べる', async (t) => {
  const { app, hanako, id } = await setup(t, { config: { minFreeBytes: 0 } });
  assert.equal((await hanako.upload(id, 'x')).status, 201);
  assert.ok(!app.logs.some((e) => e.event === 'free_space_unknown'));
  const { bavail, bsize } = fs.statfsSync(app.dir);
  const strict = await setup(t, { config: { minFreeBytes: bavail * bsize * 2 } });
  expectError(await strict.hanako.upload(strict.id, 'x'), 507, 'storage_full');
  const [{ freeBytes }] = strict.app.logs.filter((e) => e.event === 'storage_low');
  assert.ok(Math.abs(freeBytes - bavail * bsize) < bavail * bsize * 0.2);
});

test('AT-72 同時に送れるのは3個まで。終わる、失敗する、切れる、のどの後でも次を送れる', async (t) => {
  const { app, hanako, taro, id } = await setup(t, { config: { maxUploadBytes: 1000 } });
  const start = () => slowUpload(app, hanako, id, null);
  const uploads = [start(), start(), start()];
  await receiving(app, 3);
  const refused = async () => {
    const res = await hanako.upload(id, 'x');
    expectError(res, 429, 'too_many_uploads');
    assert.equal(res.headers.get('retry-after'), '10');
    assert.equal(filesIn(app, 'tmp').length, 3); // 断ったときは一時ファイルを作らない
  };
  await refused();
  assert.equal((await taro.upload(id, 'x')).status, 201);

  uploads[0].request.end('終わり'); // 成功
  assert.equal((await uploads[0].response).status, 201);
  uploads[0] = start();
  await receiving(app, 3);
  await refused();

  uploads[1].request.end(Buffer.alloc(1001)); // 失敗(大きすぎる)
  assert.equal((await uploads[1].response).status, 413);
  uploads[1] = start();
  await receiving(app, 3);
  await refused();

  uploads[2].request.destroy(); // 切断
  await receiving(app, 2);
  await waitFor(async () => (await hanako.upload(id, 'x')).status === 201);

  for (const { request } of uploads) request.destroy();
  await receiving(app, 0);
});

test('AT-88 受信中にログアウトするか、別の端末でパスワードを変えると401になり、何も残らない', async (t) => {
  const { app, hanako, id } = await setup(t);
  const before = count(app, 'messages');
  const other = app.client();
  await other.login('hanako');
  for (const interrupt of [
    () => hanako.post('/api/logout'),
    () => other.post('/api/me/password', { currentPassword: PASSWORD, newPassword: 'brand-new-pass' }),
  ]) {
    await hanako.login('hanako');
    const { request, response } = slowUpload(app, hanako, id, 10);
    request.write('12345');
    await receiving(app, 1);
    assert.equal((await interrupt()).status, 204);
    request.end('67890');
    expectError(await response, 401, 'unauthorized');
    assert.equal(count(app, 'messages'), before);
    assert.deepEqual([filesIn(app, 'files'), filesIn(app, 'tmp')], [[], []]);
  }
});

test('AT-90 何も届かなくなった受信は打ち切り、枠と容量をすぐに戻す', { timeout: 15_000 }, async (t) => {
  const idle = 1000;
  const { app, hanako, id } = await setup(t, {
    config: { dailyUploadBytes: 1000 }, options: { limits: { uploadIdle: idle } },
  });
  const before = count(app, 'messages');
  // 1バイトも届かないものと、途中で止まるもの
  for (const sent of [0, 100]) {
    const started = performance.now();
    const stalled = Array.from({ length: 3 }, () => slowUpload(app, hanako, id, 300));
    const cut = stalled.map(({ request }) => new Promise((resolve) => { request.on('close', resolve); }));
    if (sent) for (const { request } of stalled) request.write(Buffer.alloc(sent));
    await receiving(app, 3);
    expectError(await hanako.upload(id, 'x'), 429, 'too_many_uploads');
    assert.ok(performance.now() - started < idle);

    await Promise.all(cut); // 応答はなく、接続が切れる
    assert.ok(performance.now() - started >= idle - 20);
    await receiving(app, 0);
    assert.equal(count(app, 'messages'), before);
    assert.deepEqual(filesIn(app, 'files'), []);
  }
  // 止まった分は24時間の合計に数えない。ちょうどまで送れる
  assert.equal((await hanako.upload(id, Buffer.alloc(1000))).status, 201);
  assert.ok(!app.logs.some((e) => e.level === 'error'));
  assert.equal(app.logs.filter((e) => e.status === 499).length, 6);
});

test('AT-91 遅くても届き続けている送信は、合計の時間が長くても成功する', { timeout: 15_000 }, async (t) => {
  const idle = 400;
  const { hanako, taro, app, id } = await setup(t, { options: { limits: { uploadIdle: idle } } });
  const data = crypto.randomBytes(1000);
  const started = performance.now();
  const { request, response } = slowUpload(app, hanako, id, data.length);
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    request.write(data.subarray(i * 100, (i + 1) * 100));
  }
  request.end();
  const { status, body, text } = await response;
  assert.equal(status, 201, text);
  assert.ok(performance.now() - started > idle * 2);
  const got = await taro.request('GET', `/api/files/${body.message.file.id}`, { raw: true });
  assert.deepEqual(got.bytes, data);
});
