import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDiskFull } from '../server/errors.js';
import {
  addChannel, addUser, Client, loginAdmin, startApp, tempDir, waitFor,
} from './helpers.js';
import { openEvents } from './sse.js';

const HOUR = 60 * 60_000;
const files = (name) => fileURLToPath(new URL(name, import.meta.url));

const FAIL_SESSIONS = `
  CREATE TRIGGER fail_update BEFORE UPDATE ON sessions BEGIN SELECT RAISE(FAIL, '更新できない'); END;
  CREATE TRIGGER fail_delete BEFORE DELETE ON sessions BEGIN SELECT RAISE(FAIL, '削除できない'); END;`;
const broken = (app) => {
  for (const sql of FAIL_SESSIONS.trim().split('\n')) app.db.run(sql);
};

test('AT-73 セッションの更新と削除が失敗し続けても、定期処理で落ちず、接続も切れない', async (t) => {
  const app = await startApp(t, { options: { pingInterval: 20 } });
  const admin = await loginAdmin(app);
  const user = await addUser(app, admin, 'hanako');
  const { id } = await addChannel(admin, [user]);
  const stream = await openEvents(t, admin);
  broken(app);
  app.advance(6 * 60_000); // 利用時刻を更新する頃
  const pings = () => stream.raw.split(': ping').length;
  const before = pings();
  await waitFor(() => pings() >= before + 5);
  assert.equal((await admin.get('/api/me')).status, 200);
  assert.equal((await user.sendText(id, '届く')).status, 201);
  await waitFor(() => stream.events.some((e) => e.event === 'message'));
  const failures = () => app.logs.filter((e) => e.event === 'session_touch_failed');
  assert.equal(failures().length, 1); // 1分に1回まで
  assert.match(failures()[0].stack, /更新できない/);
  app.advance(61_000);
  await admin.get('/api/me');
  assert.equal(failures().length, 2);
  assert.equal(app.events.size, 1);
});

test('AT-73 確認できない接続があっても、残りの接続には生存確認が届く', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const user = await addUser(app, admin, 'hanako');
  const streams = [await openEvents(t, admin), await openEvents(t, user)];
  const { sessions } = app.events;
  const { check } = sessions;
  let n = 0;
  sessions.check = (...args) => {
    if (n++ === 0) throw new Error('読めない');
    return check.apply(sessions, args);
  };
  app.events.ping();
  await waitFor(() => streams[1].raw.includes(': ping'));
  assert.ok(!streams[0].raw.includes(': ping'));
  assert.equal(app.events.size, 2); // 切らずに、次の回に任せる
  app.events.ping();
  await waitFor(() => streams[0].raw.includes(': ping'));
  assert.equal(app.logs.filter((e) => e.event === 'ping_failed').length, 1);
});

test('AT-73 期限切れの削除が失敗しても、起動し、定期の削除でも落ちない', async (t) => {
  const app = await startApp(t);
  await loginAdmin(app);
  broken(app);
  await app.close();

  t.mock.timers.enable({ apis: ['setInterval'] });
  const later = await startApp(t, { dir: app.dir, options: { now: () => Date.now() + 13 * HOUR } });
  const failures = () => later.logs.filter((e) => e.event === 'session_cleanup_failed').length;
  assert.equal(failures(), 1);
  t.mock.timers.tick(HOUR);
  t.mock.timers.reset();
  assert.equal((await later.client().get('/healthz')).status, 200);
  assert.equal(failures(), 1); // 同じ種類は1分に1回まで
  await loginAdmin(later);
});

test('AT-74 ディスクが満杯とみなすエラー', () => {
  for (const err of [{ code: 'ENOSPC' }, { code: 'EDQUOT' }, { errcode: 13 }, { errcode: 4874 }]) assert.ok(isDiskFull(err));
  for (const err of [{ code: 'ENOENT' }, { errcode: 1 }, { errcode: 10 }, new Error('x'), null, undefined]) assert.ok(!isDiskFull(err));
});

test('AT-87 長いパスは、ログでは200文字までに切る', async (t) => {
  const app = await startApp(t);
  const at = async (url) => {
    await app.client().get(url);
    await waitFor(() => app.logs.at(-1).method === 'GET');
    return app.logs.pop().path;
  };
  assert.equal(await at(`/${'a'.repeat(9_999)}`), `/${'a'.repeat(199)}…`);
  assert.equal(await at(`/api/${'b'.repeat(9_995)}`), `/api/${'b'.repeat(195)}…`);
  assert.equal(await at(`/${'c'.repeat(199)}`), `/${'c'.repeat(199)}`);
});

// ---- 1.0からの更新 ----

const T0 = Date.UTC(2026, 11, 1); // 写しを作ったときの時計
const FILE_ID = '107c3fb7dd4dec0a4f4ff98b49dd9303';
const PASSWORD_128 = 'がぎぐげござじずぜぞだぢづでど'.repeat(9).slice(0, 128);

function oldData(t) {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(path.join(dir, 'app.db'));
  db.exec(fs.readFileSync(files('fixtures/v1.0.sql'), 'utf8'));
  db.close();
  fs.mkdirSync(path.join(dir, 'files'));
  fs.writeFileSync(path.join(dir, 'files', FILE_ID), '1.0のファイル');
  return dir;
}
const indexes = (db) => db.all("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'files_created'").length;

test('AT-89 1.0のデータをそのまま開け、利用者・投稿・ファイル・セッションが残る', async (t) => {
  const app = await startApp(t, { dir: oldData(t), options: { now: () => T0 + HOUR } });
  assert.equal(indexes(app.db), 1);
  assert.equal(app.db.get('PRAGMA user_version').user_version, 1);

  const hanako = new Client(app.base, 'sid=token-from-1.0'); // ログインしたまま更新した人
  const me = await hanako.get('/api/me');
  assert.equal(me.status, 200, me.text);
  assert.equal(me.body.user.displayName, '花子');
  assert.ok(hanako.device.startsWith('device=2.'));
  const { channels: [channel] } = (await hanako.get('/api/channels')).body;
  assert.equal(channel.title, '太郎');
  const { messages } = (await hanako.get(`/api/channels/${channel.id}/messages`)).body;
  assert.deepEqual(messages.map((m) => m.body), ['花子さんがチャンネルを作成しました', '1.0の投稿', '']);
  assert.equal((await hanako.get(`/api/files/${messages[2].file.id}`)).text, '1.0のファイル');
  assert.equal((await hanako.sendText(channel.id, '1.1の投稿')).status, 201);
  assert.equal((await hanako.upload(channel.id, 'x')).status, 201);
  assert.equal((await loginAdmin(app)).id, 1);
});

test('AT-77 1.0で作った128文字のパスワードで、濁点を分けて入力してもログインできる', async (t) => {
  const app = await startApp(t, { dir: oldData(t), options: { now: () => T0 + HOUR } });
  assert.equal([...PASSWORD_128].length, 128);
  assert.equal(PASSWORD_128.normalize('NFD').length, 256);
  for (const loginId of ['hanako', 'taro']) { // 太郎は、濁点を分けた入力で申請した
    for (const form of ['NFC', 'NFD']) {
      assert.equal((await app.client().login(loginId, PASSWORD_128.normalize(form))).status, 200);
    }
  }
});

test('AT-89 索引を作れなくても起動し、ログに残す', async (t) => {
  const dir = oldData(t);
  const db = new DatabaseSync(path.join(dir, 'app.db'));
  db.exec('CREATE TABLE files_created (x INTEGER) STRICT'); // 同じ名前があると作れない
  db.close();
  const app = await startApp(t, { dir, options: { now: () => T0 + HOUR } });
  assert.equal(indexes(app.db), 0);
  assert.equal(app.logs.filter((e) => e.event === 'index_failed').length, 1);
  const hanako = new Client(app.base, 'sid=token-from-1.0');
  assert.equal((await hanako.upload(1, 'x')).status, 201);
});

test('AT-89 24時間の合計は、足した索引を使って求める', async (t) => {
  const app = await startApp(t);
  const plan = app.db.all(
    `EXPLAIN QUERY PLAN SELECT coalesce(sum(f.size), 0) FROM files f JOIN messages m ON m.id = f.message_id
      WHERE f.created_at > ? AND m.user_id = ?`, 0, 1,
  ).map((row) => row.detail).join('\n');
  assert.match(plan, /files_created/);
});
