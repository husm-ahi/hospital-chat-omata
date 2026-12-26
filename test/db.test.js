import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { test } from 'node:test';
import { openDb } from '../server/db.js';
import {
  addChannel, addUser, apply, expectError, loginAdmin, newKey, PASSWORD, startApp, tempDir,
} from './helpers.js';

test('AT-67 トランザクション中の例外は取り消され、次の更新に影響しない', (t) => {
  const dir = tempDir();
  const db = openDb(path.join(dir, 'app.db'));
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const insert = (id) => db.run(
    `INSERT INTO users (login_id, display_name, password_hash, role, status, created_at)
     VALUES (?, 'x', 'x', 'user', 'pending', 0)`, id,
  );
  const ids = () => db.all('SELECT login_id FROM users ORDER BY id').map((row) => row.login_id);

  assert.throws(() => db.tx(() => { insert('a'); throw new Error('途中で失敗'); }), /途中で失敗/);
  assert.deepEqual(ids(), []);
  assert.throws(() => db.tx(() => { insert('b'); insert('b'); }), /UNIQUE/);
  assert.throws(() => db.tx(async () => insert('c')), /非同期/);
  // SQLiteの側で取り消し済みでも、元のエラーが伝わる
  assert.throws(() => db.tx(() => {
    insert('d');
    db.run('ROLLBACK');
    throw new Error('元のエラー');
  }), /元のエラー/);
  db.tx(() => insert('e'));
  assert.deepEqual(ids(), ['e']);
});

test('AT-24 招待・承認・申請のエラーの後も、投稿などの更新ができる', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const user = await addUser(app, admin, 'hanako');
  const { id } = await addChannel(admin, [user]);
  const failures = [
    async () => expectError(await admin.post(`/api/channels/${id}/members`, { userIds: [99999] }), 400, 'invalid_member'),
    async () => expectError(await admin.post('/api/channels', { memberIds: [99999] }), 400, 'invalid_member'),
    async () => expectError(await admin.post(`/api/admin/users/${user.id}/approve`), 409, 'invalid_state'),
    async () => expectError(await admin.post('/api/admin/users/99999/approve'), 404, 'not_found'),
    async () => {
      // 同時の申請は、片方がトランザクションの中で409になる
      const body = { loginId: `douji${newKey().slice(0, 6)}`, displayName: 'x', password: PASSWORD };
      const results = await Promise.all([1, 2].map(() => app.client().post('/api/register', body)));
      assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
    },
  ];
  for (const [i, fail] of failures.entries()) {
    await fail();
    assert.equal((await user.sendText(id, `投稿${i}`)).status, 201);
    assert.equal((await user.upload(id, 'x')).status, 201);
    await apply(app, `shinsei${i}`);
  }
});
