import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  addChannel, addUser, Client, filesIn, loginAdmin, newKey, startApp, tempDir, waitFor,
} from './helpers.js';

const INDEX = fileURLToPath(new URL('../server/index.js', import.meta.url));

// 実際のプロセスとして起動する。起動できたら base、終了したら code が分かる。
async function run(t, env) {
  const child = spawn(process.execPath, [INDEX], {
    env: { PATH: process.env.PATH, PORT: '0', ...env }, cwd: env.DATA_DIR,
  });
  t.after(() => child.kill('SIGKILL'));
  const proc = { child, output: '' };
  proc.exited = new Promise((resolve) => {
    child.on('exit', (code, signal) => { proc.code = code; proc.signal = signal; });
    child.on('close', resolve);
  });
  await new Promise((resolve) => {
    const onData = (data) => {
      proc.output += data;
      const match = /起動しました。http:\/\/localhost:(\d+)/.exec(proc.output);
      if (match) {
        proc.base = `http://127.0.0.1:${match[1]}`;
        resolve();
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    proc.exited.then(resolve);
  });
  proc.stop = async (signal = 'SIGTERM') => {
    child.kill(signal);
    await proc.exited;
  };
  return proc;
}

function dataDir(t) {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const status = async (proc, loginId, password) =>
  (await new Client(proc.base).login(loginId, password)).status;

test('AT-16 設定なしで起動しても管理者がログインでき、初期パスワードはログに出ない', async (t) => {
  const dir = dataDir(t);
  const file = path.join(dir, 'initial-admin-password.txt');
  const proc = await run(t, { DATA_DIR: dir });
  assert.ok(proc.base, proc.output);

  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const password = fs.readFileSync(file, 'utf8').trim();
  assert.ok(password.length >= 16);
  assert.ok(proc.output.includes('initial-admin-password.txt'));

  const admin = new Client(proc.base);
  const login = await admin.login('admin', password);
  assert.equal(login.status, 200);
  assert.deepEqual([login.body.user.displayName, login.body.user.role], ['管理者', 'admin']);
  assert.equal((await admin.get('/healthz')).text, '{"ok":true}');

  const change = await admin.post('/api/me/password', { currentPassword: password, newPassword: 'changed-pass' });
  assert.equal(change.status, 204);
  assert.ok(!fs.existsSync(file));
  assert.equal(await status(proc, 'admin', 'changed-pass'), 200);

  await proc.stop();
  assert.equal(proc.code, 0, proc.output);
  assert.ok(!proc.output.includes(password));
  assert.ok(!proc.output.includes('changed-pass'));
});

test('AT-17 再起動しても管理者は増えず、ADMIN_PASSWORDを変えても上書きしない', async (t) => {
  const dir = dataDir(t);
  const first = await run(t, { DATA_DIR: dir, ADMIN_LOGIN_ID: 'Boss', ADMIN_PASSWORD: 'first-password' });
  assert.ok(!fs.existsSync(path.join(dir, 'initial-admin-password.txt')));
  assert.equal(await status(first, 'boss', 'first-password'), 200);
  await first.stop('SIGINT');
  assert.equal(first.code, 0);

  const second = await run(t, { DATA_DIR: dir, ADMIN_LOGIN_ID: 'other', ADMIN_PASSWORD: 'second-password' });
  assert.equal(await status(second, 'other', 'second-password'), 401);
  assert.equal(await status(second, 'boss', 'second-password'), 401);
  const boss = new Client(second.base);
  assert.equal((await boss.login('boss', 'first-password')).status, 200);
  assert.equal((await boss.get('/api/admin/users')).body.users.length, 1);
  await second.stop();
});

test('AT-17・AT-89 誤った設定では、理由を日本語で1行出して終了コード1で終わる', async (t) => {
  for (const [name, value] of [
    ['ADMIN_PASSWORD', 'short'],
    ['ADMIN_PASSWORD', 'x'.repeat(129)],
    ['ADMIN_LOGIN_ID', 'a b'],
    ['PORT', 'abc'],
    ['PORT', '70000'],
    ['MAX_UPLOAD_MB', '0'],
    ['MAX_UPLOAD_MB', '2049'],
    ['MAX_UPLOAD_MB', '1.5'],
    ['DAILY_UPLOAD_MB', '0'],
    ['DAILY_UPLOAD_MB', '1000001'],
    ['DAILY_UPLOAD_MB', '99'], // MAX_UPLOAD_MB(既定100)より小さい
    ['MIN_FREE_MB', '-1'],
    ['MIN_FREE_MB', '1000001'],
    ['MIN_FREE_MB', 'x'],
  ]) {
    const proc = await run(t, { DATA_DIR: dataDir(t), [name]: value });
    assert.equal(proc.code, 1, `${name}=${value}`);
    assert.match(proc.output.trim(), new RegExp(`^設定エラー: ${name} .*$`));
    if (name === 'ADMIN_PASSWORD') assert.ok(!proc.output.includes(value));
  }
});

test('AT-17 管理者がいないのにADMIN_LOGIN_IDが使われていれば起動しない', async (t) => {
  const dir = dataDir(t);
  const first = await run(t, { DATA_DIR: dir, ADMIN_PASSWORD: 'first-password' });
  await first.stop();
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(dir, 'app.db'));
  db.exec("UPDATE users SET role = 'user'");
  db.close();
  const second = await run(t, { DATA_DIR: dir });
  assert.equal(second.code, 1);
  assert.match(second.output, /ADMIN_LOGIN_ID の admin は別の利用者が使っています/);
});

test('AT-63 SSEがつながったままでも、すぐに終了コード0で止まる', async (t) => {
  const proc = await run(t, { DATA_DIR: dataDir(t), ADMIN_PASSWORD: 'first-password' });
  const admin = new Client(proc.base);
  await admin.login('admin', 'first-password');
  const res = await fetch(`${proc.base}/api/events`, { headers: { Cookie: admin.cookie } });
  const reader = res.body.getReader();
  await reader.read();
  const started = Date.now();
  await proc.stop();
  assert.equal(proc.code, 0, proc.output);
  assert.ok(Date.now() - started < 3000);
  assert.equal((await reader.read()).done, true);
});

test('AT-63 送信中のファイルがあっても、待つ時間を過ぎれば止まり、何も残らない', async (t) => {
  const app = await startApp(t, { options: { shutdownWait: 200 } });
  const admin = await loginAdmin(app);
  const user = await addUser(app, admin, 'hanako');
  const { id } = await addChannel(admin, [user]);
  const request = http.request(
    `${app.base}/api/channels/${id}/files?name=a&type=&clientKey=${newKey()}`,
    { method: 'POST', headers: { Cookie: admin.cookie, 'X-Requested-With': 'innai-chat', 'Content-Length': 1000 } },
  );
  request.on('error', () => {});
  request.write('half');
  await waitFor(() => filesIn(app, 'tmp').length === 1);
  const started = Date.now();
  await app.close();
  assert.ok(Date.now() - started < 1500);
  assert.deepEqual([filesIn(app, 'tmp'), filesIn(app, 'files')], [[], []]);
  assert.ok(!app.logs.some((entry) => entry.level === 'error'));
});

test('AT-103 127.0.0.1でも、IPv6が使える環境なら[::1]でも応答する', async (t) => {
  const proc = await run(t, { DATA_DIR: dataDir(t) });
  assert.ok(proc.base, proc.output);
  const { port } = new URL(proc.base);
  const ipv6 = Object.values(os.networkInterfaces()).flat().some(({ address }) => address === '::1');
  for (const host of ipv6 ? ['127.0.0.1', '[::1]'] : ['127.0.0.1']) {
    const res = await fetch(`http://${host}:${port}/healthz`);
    assert.equal(await res.text(), '{"ok":true}', host);
  }
  await proc.stop();
  assert.equal(proc.code, 0);
});

test('AT-103 使用中のポートでは、理由を出して終了コード1で終わる', async (t) => {
  const first = await run(t, { DATA_DIR: dataDir(t) });
  const { port } = new URL(first.base);
  const second = await run(t, { DATA_DIR: dataDir(t), PORT: port, ADMIN_PASSWORD: 'first-password', NODE_NO_WARNINGS: '1' });
  assert.equal(second.base, undefined);
  assert.equal(second.code, 1);
  assert.equal(second.output.trim().split('\n').at(-1), `起動エラー: ポート ${port} は別のプログラムが使っています。PORT を変えてください。`);
  await first.stop();
});
