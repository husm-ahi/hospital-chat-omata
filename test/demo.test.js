import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { openDb } from '../server/db.js';
import {
  addChannel, addUser, Client, count, expectError, filesIn, loginAdmin, startApp, tempDir,
} from './helpers.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const MARK = 1212367921;
const DAY = 24 * 60 * 60_000;
const DEMO = { env: { DEMO_DATA: '1' } };

const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');
const accounts = (dir) => fs.readFileSync(path.join(dir, 'demo-accounts.txt'), 'utf8');
const passwordIn = (dir) => /^パスワード\(全員同じ\): (.+)$/m.exec(accounts(dir))[1];
const markOf = (app) => app.db.get('PRAGMA application_id').application_id;
const TABLES = ['users', 'channels', 'channel_members', 'messages', 'files'];
const snapshot = (db) => JSON.stringify(TABLES.map((table) => db.all(`SELECT * FROM ${table}`)));

function newDir(t) {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function enter(app, loginId, password = passwordIn(app.dir)) {
  const client = app.client();
  const res = await client.login(loginId, password);
  assert.equal(res.status, 200, res.text);
  client.id = res.body.user.id;
  return client;
}

const NAMES = {
  'demo-admin': '管理者(例)', 'demo-sato': '佐藤 花子(例)', 'demo-suzuki': '鈴木 一郎(例)',
  'demo-takahashi': '高橋 美咲(例)', 'demo-tanaka': '田中 健(例)', 'demo-kobayashi': '小林 学(例)',
  'demo-ito': '伊藤 彩(例)', 'demo-watanabe': '渡辺 翔(例)', 'demo-kato': '加藤 蓮(例)',
};
const APPROVED = ['demo-admin', 'demo-sato', 'demo-suzuki', 'demo-takahashi', 'demo-tanaka'];

async function history(client, id) {
  const all = [];
  for (let after = 0, more = true; more; after = all.at(-1).id) {
    const { body } = await client.get(`/api/channels/${id}/messages?after=${after}&limit=100`);
    all.push(...body.messages);
    more = body.hasMore;
  }
  return all;
}

// ---- 設定ファイル ----

test('AT-93 イメージの名前を省略せず、2つのcomposeの違いは決めた点だけ', () => {
  const image = 'docker.io/library/node:22-alpine';
  assert.match(read('Dockerfile'), new RegExp(`^ARG NODE_IMAGE=${image}$`, 'm'));
  const lines = (name) => read(name).split('\n').filter((line) => !/^\s*(#|$)/.test(line));
  const [usual, demo] = [lines('compose.yaml'), lines('compose.demo.yaml')];
  for (const each of [usual, demo]) assert.ok(each.includes(`        NODE_IMAGE: \${NODE_IMAGE:-${image}}`));
  assert.doesNotMatch(read('compose.yaml'), /DEMO/);
  assert.deepEqual(demo.filter((line) => !usual.includes(line)), [
    'name: hospital-chat-omata-demo',
    '    restart: "no"',
    '      - "${DEMO_PORT:-8081}:8080"',
    '      DEMO_DATA: "1"',
    '    name: hospital-chat-omata-demo_data',
  ]);
  assert.deepEqual(usual.filter((line) => !demo.includes(line)), [
    'name: hospital-chat-omata',
    '    restart: unless-stopped',
    '      - "${PORT:-8080}:8080"',
    '      ADMIN_LOGIN_ID: ${ADMIN_LOGIN_ID:-admin}',
    '      ADMIN_PASSWORD: ${ADMIN_PASSWORD:-}',
    '      MAX_UPLOAD_MB: ${MAX_UPLOAD_MB:-100}',
    '      DAILY_UPLOAD_MB: ${DAILY_UPLOAD_MB:-2048}',
    '      MIN_FREE_MB: ${MIN_FREE_MB:-1024}',
  ]);
  for (const name of ['.gitignore', '.dockerignore']) assert.match(read(name), /^data-demo\/?$/m);
});

// 文書のコードの枠を、見出しと直前の文と一緒に取り出す
function blocksIn(name) {
  const blocks = [];
  let heading = '';
  let text = '';
  let code = null;
  for (const line of read(name).split('\n')) {
    if (code) {
      if (line === '```') {
        blocks.push({ name, heading, text, code });
        [text, code] = ['', null];
      } else code.push(line);
    } else if (line.startsWith('```')) code = [];
    else if (line.startsWith('#')) [heading, text] = [line.replace(/^#+ /, ''), ''];
    else text += `${line}\n`;
  }
  return blocks;
}

const KINDS = {
  起動: /compose .*\bup\b|compose start|podman (run -d|start)|node server\/index\.js/,
  確認: /cat \/data\/.+\.txt/,
  停止: /compose (-f \S+ )?(stop|down)\b|podman (stop|rm)/,
  消去: /down -v|podman volume rm/,
};

test('AT-104 コマンドの枠をまとめて貼っても、困ることが起きない', () => {
  const blocks = [...blocksIn('README.md'), ...blocksIn('docs/運用.md')]
    .map((block) => ({
      ...block,
      kinds: Object.keys(KINDS).filter((kind) => block.code.some((line) => KINDS[kind].test(line))),
    }));
  const having = (kind) => blocks.filter(({ kinds }) => kinds.includes(kind));

  // 更新と復元の一連は、1つの操作として同じ枠に入れてよい
  const isSeries = ({ heading, code }) => heading === '更新' || code[0] === 'git pull' || code.some((line) => /< backup|import/.test(line));
  assert.equal(blocks.filter(isSeries).length, 4);
  for (const { name, code, kinds } of blocks.filter((block) => !isSeries(block))) {
    const alone = kinds.filter((kind) => kind !== '停止' || !kinds.includes('消去')); // 消す前に止めるのは1つの操作
    assert.ok(alone.length <= 1, `${name}: ${code.join(' / ')}`);
  }

  // 添える文
  assert.equal(having('確認').length, 4);
  for (const { text } of having('確認')) assert.match(text, /出ないときは、数秒待ってからもう一度実行してください/);
  const erasing = having('消去').filter((block) => !isSeries(block));
  assert.equal(erasing.length, 4);
  for (const { text, code } of erasing) {
    assert.match(text, code.join().includes('demo') ? /試し終わったら、テストデータごと消します/ : /元に戻せません/);
  }
  const podman = having('確認').find(({ code }) => code[0].startsWith('podman exec hospital-chat '));
  assert.match(podman.text, /`admin`/);
  const erase = read('docs/運用.md').split('### 完全に消す')[1].split('\n###')[0];
  assert.match(erase, /`podman volume ls`.*`podman volume rm hospital-chat-omata_data`/);
});

// ---- 中身 ----

test('AT-96 空の領域に、決めた9人と6つのチャンネルができる', async (t) => {
  const app = await startApp(t, DEMO);
  assert.equal(markOf(app), MARK);
  const admin = await enter(app, 'demo-admin');
  const { users } = (await admin.get('/api/admin/users')).body;
  assert.deepEqual(
    Object.fromEntries(users.map((u) => [u.loginId, [u.displayName, u.role, u.status]])),
    Object.fromEntries(Object.entries({
      'demo-admin': ['admin', 'approved'], 'demo-sato': ['user', 'approved'], 'demo-suzuki': ['user', 'approved'],
      'demo-takahashi': ['user', 'approved'], 'demo-tanaka': ['user', 'approved'],
      'demo-kobayashi': ['user', 'disabled'], 'demo-ito': ['user', 'pending'],
      'demo-watanabe': ['user', 'pending'], 'demo-kato': ['user', 'rejected'],
    }).map(([id, rest]) => [id, [NAMES[id], ...rest]])),
  );
  for (const [loginId, code] of [
    ['demo-kobayashi', 'account_disabled'], ['demo-ito', 'account_pending'],
    ['demo-watanabe', 'account_pending'], ['demo-kato', 'account_rejected'],
  ]) expectError(await app.client().login(loginId, passwordIn(app.dir)), 403, code);

  const clients = {};
  for (const loginId of APPROVED) clients[loginId] = await enter(app, loginId);
  const rooms = [
    ['はじめに(テストデータ)', APPROVED],
    ['3階病棟 連絡', ['demo-sato', 'demo-suzuki', 'demo-takahashi', 'demo-kobayashi']],
    ['備品・修理', ['demo-sato', 'demo-suzuki', 'demo-tanaka']],
    ['勉強会の案内', ['demo-takahashi', 'demo-tanaka', 'demo-sato']],
    ['', ['demo-sato', 'demo-tanaka']],
    ['', APPROVED],
  ];
  assert.equal(count(app, 'channels'), rooms.length);
  for (const [i, [name, members]] of rooms.entries()) {
    const { channel } = (await clients['demo-sato'].get(`/api/channels/${i + 1}`)).body;
    assert.equal(channel.name, name);
    assert.deepEqual(channel.members.map((m) => m.loginId).sort(), [...members].sort());
    for (const { loginId, displayName, active } of channel.members) {
      assert.equal(displayName, NAMES[loginId]);
      assert.equal(active, loginId !== 'demo-kobayashi');
    }
    if (name) assert.equal(channel.title, name);
  }
  const titles = async (loginId) =>
    Object.fromEntries((await clients[loginId].get('/api/channels')).body.channels.map((c) => [c.id, c.title]));
  assert.equal((await titles('demo-sato'))[5], '田中 健(例)');
  assert.equal((await titles('demo-tanaka'))[5], '佐藤 花子(例)');
  assert.match((await titles('demo-sato'))[6], /^.+、.+、.+ ほか1人$/);

  // 停止、承認、却下を、ふつうの利用者と同じように試せる
  const id = (loginId) => users.find((u) => u.loginId === loginId).id;
  for (const [loginId, action] of [['demo-ito', 'approve'], ['demo-watanabe', 'reject'], ['demo-kobayashi', 'enable']]) {
    assert.equal((await admin.post(`/api/admin/users/${id(loginId)}/${action}`)).status, 200);
  }
  await enter(app, 'demo-ito');
});

test('AT-97 投稿、未読、ファイル、時刻がそろっている', async (t) => {
  const before = Date.now();
  const app = await startApp(t, DEMO);
  const after = Date.now();
  const sato = await enter(app, 'demo-sato');
  const admin = await enter(app, 'demo-admin');

  const ward = await history(sato, 2);
  assert.ok(ward.length >= 120, String(ward.length));
  assert.equal((await sato.get('/api/channels/2')).body.channel.unreadCount, 60);
  assert.ok(ward[0].createdAt < before - 2.5 * DAY);
  // 参加者の全員が発言し、未読の中には佐藤さん自身の投稿がない
  assert.equal(new Set(ward.map((m) => m.user.id)).size, 4);
  assert.ok(ward.slice(-60).every((m) => m.kind === 'text' && m.user.id !== sato.id));

  const intro = (await history(sato, 1)).map((m) => m.body).join('\n');
  for (const text of ['これはテストデータです', '実在の患者や職員の情報を書かないでください', '試し方']) assert.ok(intro.includes(text));
  const study = (await history(sato, 4)).map((m) => m.body).join('\n');
  assert.match(study, /https:\/\/example\.com\/\S{100,}/);
  assert.match(study, /\n\n/);

  // 時刻は3日前から1分前までで、idの順に進む
  for (const channel of app.db.all('SELECT * FROM channels')) {
    const times = app.db.all('SELECT created_at AS time, kind FROM messages WHERE channel_id = ? ORDER BY id', channel.id);
    assert.equal(times[0].kind, 'system');
    assert.ok(times.every(({ time }, i) => i === 0 || time >= times[i - 1].time));
    assert.ok(times[0].time >= channel.created_at);
  }
  const range = app.db.get(`SELECT min(time) AS first, max(time) AS last FROM (
    SELECT created_at AS time FROM users UNION ALL SELECT decided_at FROM users WHERE decided_at IS NOT NULL
    UNION ALL SELECT created_at FROM channels UNION ALL SELECT joined_at FROM channel_members
    UNION ALL SELECT created_at FROM messages UNION ALL SELECT created_at FROM files)`);
  assert.ok(range.first >= before - 3 * DAY && range.last <= after - 60_000);
  // 参加する前や、停止された後の投稿がない
  assert.equal(app.db.get(`SELECT count(*) AS n FROM messages m
    JOIN channel_members cm ON cm.channel_id = m.channel_id AND cm.user_id = m.user_id
    JOIN users u ON u.id = m.user_id
   WHERE m.created_at < cm.joined_at OR (u.status = 'disabled' AND m.created_at > u.decided_at)`).n, 0);
  assert.equal(app.db.get(`SELECT count(*) AS n FROM messages m WHERE NOT EXISTS (
    SELECT 1 FROM channel_members cm WHERE cm.channel_id = m.channel_id AND cm.user_id = m.user_id)`).n, 0);

  // ファイル
  const files = (await history(sato, 3)).filter((m) => m.kind === 'file').map((m) => m.file);
  assert.deepEqual(files.map((f) => [path.extname(f.name), f.inline]), [['.png', 'image'], ['.wav', 'audio'], ['.csv', null], ['.dat', null]]);
  const contents = [];
  for (const file of files) {
    const got = await sato.request('GET', `/api/files/${file.id}`, { raw: true });
    assert.equal(got.status, 200);
    assert.equal(got.bytes.length, file.size);
    assert.equal(got.headers.get('content-type'), file.mime);
    contents.push(got.bytes);
  }
  assert.deepEqual(filesIn(app, 'files').sort(), files.map((f) => f.id).sort());
  assert.ok(files.reduce((sum, f) => sum + f.size, 0) <= 1_000_000);
  const [png, wav, csv] = contents;
  assertPng(png);
  assert.equal(wav.toString('latin1', 0, 4) + wav.toString('latin1', 8, 12), 'RIFFWAVE');
  assert.equal(wav.readUInt32LE(4), wav.length - 8);
  const seconds = wav.readUInt32LE(40) / wav.readUInt32LE(28);
  assert.ok(seconds >= 1.5 && seconds <= 2.5, String(seconds));
  const samples = new Int16Array(wav.buffer.slice(wav.byteOffset + 44, wav.byteOffset + wav.length));
  const peak = samples.reduce((max, value) => Math.max(max, Math.abs(value)), 0);
  assert.ok(peak > 3000 && peak < 32_767, String(peak));
  assert.match(csv.toString(), /^\ufeff品名,/);

  // 参加していないチャンネルは、管理者でも見られない
  for (const id of [2, 3, 4, 5]) {
    expectError(await admin.get(`/api/channels/${id}`), 404, 'not_found');
    expectError(await admin.get(`/api/channels/${id}/messages`), 404, 'not_found');
  }
  expectError(await admin.get(`/api/files/${files[0].id}`), 404, 'not_found');
});

// 決まりどおりのPNGか: 印、各部の検査値、展開した後の大きさ
function assertPng(png) {
  assert.deepEqual(png.subarray(0, 8), Buffer.from('89504e470d0a1a0a', 'hex'));
  const parts = {};
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    const body = png.subarray(at + 4, at + 8 + length);
    assert.equal(png.readUInt32BE(at + 8 + length), zlib.crc32(body));
    parts[body.toString('latin1', 0, 4)] = body.subarray(4);
    at += length + 12;
  }
  assert.deepEqual(Object.keys(parts), ['IHDR', 'IDAT', 'IEND']);
  const [width, height] = [parts.IHDR.readUInt32BE(0), parts.IHDR.readUInt32BE(4)];
  assert.equal(zlib.inflateSync(parts.IDAT).length, (width * 3 + 1) * height);
}

test('AT-97 参加や作成を知らせる文が、実際に作られるものと同じ形', async (t) => {
  const demo = await startApp(t, DEMO);
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const [a, b, c] = [await addUser(app, admin, 'aaa', '佐藤 花子(例)'), await addUser(app, admin, 'bbb', '鈴木 一郎(例)'),
    await addUser(app, admin, 'ccc', '田中 健(例)')];
  const { id } = await addChannel(a, [b], '備品・修理');
  await a.post(`/api/channels/${id}/members`, { userIds: [c.id] });
  const system = (each, channel) =>
    each.db.all("SELECT body FROM messages WHERE kind = 'system' AND channel_id = ? ORDER BY id", channel).map((m) => m.body);
  assert.deepEqual(system(demo, 3), system(app, id));
});

// ---- 起動のしかた ----

test('AT-98 再起動しても何も増えず、加えた変更も残る', async (t) => {
  const app = await startApp(t, DEMO);
  const password = passwordIn(app.dir);
  const sato = await enter(app, 'demo-sato');
  assert.equal((await sato.sendText(2, '後から足した投稿')).status, 201);
  assert.equal((await sato.upload(3, 'x')).status, 201);
  assert.equal((await sato.post('/api/me/password', { currentPassword: password, newPassword: 'jibun-de-kaeta' })).status, 204);
  const before = snapshot(app.db);
  const file = accounts(app.dir);
  const files = filesIn(app, 'files').sort();
  await app.close();

  const again = await startApp(t, { ...DEMO, dir: app.dir });
  assert.equal(snapshot(again.db), before);
  assert.equal(accounts(again.dir), file);
  assert.deepEqual(filesIn(again, 'files').sort(), files);
  assert.equal(markOf(again), MARK);
  await enter(again, 'demo-sato', 'jibun-de-kaeta');
  await enter(again, 'demo-suzuki', password);
  expectError(await again.client().login('demo-sato', password), 401, 'invalid_credentials');
});

// 実際のプロセスとして起動する。待ち受けを始めるか終了するまで待つ。
async function run(t, env) {
  const child = spawn(process.execPath, [path.join(ROOT, 'server/index.js')], {
    env: { PATH: process.env.PATH, PORT: '0', NODE_NO_WARNINGS: '1', ...env }, cwd: env.DATA_DIR ?? env.cwd,
  });
  t.after(() => child.kill('SIGKILL'));
  const proc = { output: '', code: null };
  const exited = new Promise((resolve) => {
    child.on('close', (code) => { proc.code = code; resolve(); });
  });
  const started = new Promise((resolve) => {
    const onData = (data) => {
      proc.output += data;
      const match = /起動しました。http:\/\/localhost:(\d+)/.exec(proc.output);
      if (match) resolve(proc.base = `http://127.0.0.1:${match[1]}`);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
  });
  await Promise.race([started, exited]);
  proc.stop = () => { child.kill('SIGTERM'); return exited; };
  return proc;
}

const USUAL = { ADMIN_PASSWORD: 'first-password' };
const REFUSE_DEMO = '起動エラー: このデータ領域はテストデータ用です。ふだんの利用には、別のデータ領域を使ってください。';
const REFUSE_USUAL = '起動エラー: このデータ領域には、ふだんの利用のデータがあります。' +
  'テストデータは、空のデータ領域にだけ入れられます。';

function inspect(dir) {
  const db = new DatabaseSync(path.join(dir, 'app.db'));
  try {
    const all = { all: (sql) => db.prepare(sql).all() };
    return {
      mark: db.prepare('PRAGMA application_id').get().application_id,
      rows: snapshot(all),
      files: fs.readdirSync(path.join(dir, 'files')).sort(),
      top: fs.readdirSync(dir).filter((name) => name.endsWith('.txt')),
      users: all.all('SELECT login_id FROM users ORDER BY id').map((u) => u.login_id),
    };
  } finally {
    db.close();
  }
}

test('AT-99・AT-102 データ領域と起動方法が食い違えば、何も変えずに理由を出して終わる', async (t) => {
  const [usual, demo] = [newDir(t), newDir(t)];
  for (const [dir, env] of [[usual, USUAL], [demo, { DEMO_DATA: '1' }]]) {
    const proc = await run(t, { DATA_DIR: dir, ...env }); // 空の領域なら、どちらでも起動する
    assert.ok(proc.base, proc.output);
    await proc.stop();
    assert.equal(proc.code, 0);
  }
  const [usualBefore, demoBefore] = [inspect(usual), inspect(demo)];
  assert.deepEqual([usualBefore.mark, usualBefore.users, usualBefore.top], [0, ['admin'], []]); // 1.2までと同じ
  assert.deepEqual([demoBefore.mark, demoBefore.users.length], [MARK, 9]);

  for (const [dir, env, message] of [[usual, { DEMO_DATA: '1' }, REFUSE_USUAL], [demo, USUAL, REFUSE_DEMO]]) {
    const proc = await run(t, { DATA_DIR: dir, ...env });
    assert.equal(proc.code, 1);
    assert.equal(proc.output.trim(), message);
  }
  assert.deepEqual(inspect(usual), usualBefore);
  assert.deepEqual(inspect(demo), demoBefore);

  // 同じ組み合わせなら、続けて使える。空文字は指定なしと同じ
  for (const [dir, env] of [[usual, { ...USUAL, DEMO_DATA: '' }], [demo, { DEMO_DATA: '1' }]]) {
    const proc = await run(t, { DATA_DIR: dir, ...env });
    assert.ok(proc.base, proc.output);
    await proc.stop();
  }
  assert.deepEqual(inspect(usual), usualBefore);
  assert.deepEqual(inspect(demo), demoBefore);
});

test('AT-105 起動の記録に、開くべきアドレスが出る', async (t) => {
  const started = async (env) => {
    const proc = await run(t, { DATA_DIR: newDir(t), ...env });
    await proc.stop();
    const line = proc.output.split('\n').find((each) => each.startsWith('起動しました。'));
    return [line, new URL(proc.base).port];
  };
  const note = 'で開けます(公開するポートを変えたときは、その番号)。';
  const container = { ...USUAL, IN_CONTAINER: '1' };
  assert.equal((await started(container))[0], `起動しました。http://localhost:8080 ${note}`);
  assert.equal((await started({ ...container, DEMO_DATA: '1' }))[0], `起動しました。http://localhost:8081 ${note}`);
  for (const env of [USUAL, { DEMO_DATA: '1' }]) {
    const [line, port] = await started(env);
    assert.equal(line, `起動しました。http://localhost:${port}`);
    assert.ok(!['8080', '8081'].includes(port));
  }
  assert.match(read('Dockerfile'), /^ENV .*\bIN_CONTAINER=1$/m);
  assert.doesNotMatch(read('README.md') + read('docs/運用.md') + read('.env.example'), /IN_CONTAINER/);
});

test('AT-99 DEMO_DATAが1と空以外なら設定エラー。置き場所の既定も、ふだんと別になる', async (t) => {
  for (const value of ['0', 'true', '2', ' 1']) {
    const dir = newDir(t);
    const proc = await run(t, { DATA_DIR: dir, DEMO_DATA: value });
    assert.equal(proc.code, 1, value);
    assert.match(proc.output.trim(), /^設定エラー: DEMO_DATA .*$/);
    assert.deepEqual(fs.readdirSync(dir), []);
  }
  const cwd = newDir(t);
  const proc = await run(t, { cwd, DEMO_DATA: '1' });
  assert.ok(proc.base, proc.output);
  await proc.stop();
  assert.deepEqual(fs.readdirSync(cwd), ['data-demo']);
});

test('AT-100 パスワードは毎回違い、ファイル以外に出ない。ADMIN_PASSWORDは使われない', async (t) => {
  const seen = new Set();
  for (let i = 0; i < 2; i++) {
    const dir = newDir(t);
    const proc = await run(t, { DATA_DIR: dir, DEMO_DATA: '1', ADMIN_PASSWORD: 'honban-no-pass', ADMIN_LOGIN_ID: 'boss' });
    const password = passwordIn(dir);
    seen.add(password);
    assert.match(password, /^[a-hjkmnp-z2-9]{4}-[a-hjkmnp-z2-9]{4}-[a-hjkmnp-z2-9]{4}$/);
    assert.equal(fs.statSync(path.join(dir, 'demo-accounts.txt')).mode & 0o777, 0o600);
    assert.ok(!fs.existsSync(path.join(dir, 'initial-admin-password.txt')));
    for (const [loginId, name] of Object.entries(NAMES)) assert.match(accounts(dir), new RegExp(`${loginId} .*${name.replace(/[()]/g, '\\$&')}`));

    const texts = [];
    for (const loginId of ['demo-admin', 'demo-sato']) {
      const client = new Client(proc.base);
      expectError(await client.login(loginId, 'honban-no-pass'), 401, 'invalid_credentials');
      texts.push((await client.login(loginId, password)).text);
      for (const url of ['/api/me', '/api/users', '/api/channels', '/api/channels/1/messages', '/api/admin/users']) {
        texts.push((await client.get(url)).text);
      }
    }
    expectError(await new Client(proc.base).login('boss', 'honban-no-pass'), 401, 'invalid_credentials');
    await proc.stop();
    for (const text of [...texts, proc.output]) assert.ok(!text.includes(password));
    assert.ok(proc.output.includes('テストデータ入りで起動しました。実際の業務には使わないでください。'));
    for (const command of [
      'docker compose -f compose.demo.yaml exec app cat /data/demo-accounts.txt',
      'podman exec hospital-chat-demo cat /data/demo-accounts.txt',
      `cat ${path.join(dir, 'demo-accounts.txt')}`,
    ]) assert.ok(proc.output.includes(command), command);
  }
  assert.equal(seen.size, 2);
});

test('AT-100 ログインの制限と投稿の上限が、ふだんの版と同じ値で効く', async (t) => {
  const app = await startApp(t, DEMO);
  const password = passwordIn(app.dir);
  for (let i = 0; i < 10; i++) expectError(await app.client().login('demo-suzuki', 'wrong-password'), 401, 'invalid_credentials');
  expectError(await app.client().login('demo-suzuki', password), 429, 'too_many_attempts');
  const sato = await enter(app, 'demo-sato');
  for (let i = 0; i < 60; i++) assert.equal((await sato.sendText(2, `投稿${i}`)).status, 201); // 作った分は数えない
  expectError(await sato.sendText(2, '61回目'), 429, 'too_many_posts');
});

test('AT-101 作成の途中で失敗したら何も残らず、次の起動で正しく作られる', async (t) => {
  const dir = newDir(t);
  const db = openDb(path.join(dir, 'app.db'));
  // 最後の登録の直前で失敗させる
  db.run(`CREATE TRIGGER stop_here BEFORE INSERT ON channel_members WHEN NEW.channel_id = 6
          BEGIN SELECT RAISE(ABORT, '途中で失敗'); END`);
  db.close();
  await assert.rejects(startApp(t, { ...DEMO, dir }), /途中で失敗/);
  const failed = inspect(dir);
  assert.deepEqual([failed.mark, failed.users, JSON.parse(failed.rows)], [0, [], [[], [], [], [], []]]);
  assert.equal(failed.files.length, 4); // 本体だけが余っている
  const unused = passwordIn(dir);

  const repair = new DatabaseSync(path.join(dir, 'app.db'));
  repair.exec('DROP TRIGGER stop_here');
  repair.close();
  const app = await startApp(t, { ...DEMO, dir });
  assert.notEqual(passwordIn(dir), unused);
  await enter(app, 'demo-sato');
  assert.equal(count(app, 'users'), 9);
  assert.equal(count(app, 'files'), 4);
  assert.deepEqual(filesIn(app, 'files').sort(), app.db.all('SELECT id FROM files ORDER BY id').map((f) => f.id));
  assert.ok(!filesIn(app, 'files').some((id) => failed.files.includes(id)));
  assert.equal(markOf(app), MARK);
});

test('AT-102 指定なしの起動では、試用アカウントも印もない', async (t) => {
  const app = await startApp(t);
  assert.equal(markOf(app), 0);
  assert.deepEqual(app.db.all('SELECT login_id FROM users').map((u) => u.login_id), ['admin']);
  assert.deepEqual(TABLES.slice(1).map((table) => count(app, table)), [0, 0, 0, 0]);
  assert.ok(!fs.existsSync(path.join(app.dir, 'demo-accounts.txt')));
  expectError(await app.client().login('demo-admin', 'x'.repeat(14)), 401, 'invalid_credentials');
});
