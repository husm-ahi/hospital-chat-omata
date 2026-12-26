import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import {
  addChannel, addUser, count, expectError, filesIn, loginAdmin, newKey, sha256, startApp, waitFor,
} from './helpers.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

async function setup(t, options) {
  const app = await startApp(t, options);
  const admin = await loginAdmin(app);
  const hanako = await addUser(app, admin, 'hanako');
  const taro = await addUser(app, admin, 'taro');
  const outsider = await addUser(app, admin, 'soto');
  const { id } = await addChannel(hanako, [taro]);
  return { app, admin, hanako, taro, outsider, id };
}

test('AT-40 画像・音声・バイナリ・0バイトが、別の参加者に同じ内容で届く', async (t) => {
  const { app, hanako, taro, id } = await setup(t);
  const cases = [
    ['photo.png', 'image/png', PNG, 'image/png', 'image'],
    ['voice.m4a', 'audio/x-m4a', crypto.randomBytes(50_000), 'audio/mp4', 'audio'],
    ['録音.wav', 'audio/wave', crypto.randomBytes(1000), 'audio/wav', 'audio'],
    ['voice.webm', 'Audio/WebM;codecs=opus', crypto.randomBytes(1000), 'audio/webm', 'audio'],
    ['data.bin', '', crypto.randomBytes(3_000_000), 'application/octet-stream', null],
    ['report.pdf', 'application/pdf', crypto.randomBytes(1000), 'application/octet-stream', null],
    ['empty.txt', 'text/plain', Buffer.alloc(0), 'application/octet-stream', null],
  ];
  for (const [name, type, data, mime, inline] of cases) {
    const res = await hanako.upload(id, data, { name, type });
    assert.equal(res.status, 201, res.text);
    const { message } = res.body;
    assert.equal(message.kind, 'file');
    assert.equal(message.body, '');
    assert.deepEqual(message.file, { id: message.file.id, name, mime, size: data.length, inline });

    const got = await taro.request('GET', `/api/files/${message.file.id}`, { raw: true });
    assert.equal(got.status, 200);
    assert.equal(sha256(got.bytes), sha256(data));
    assert.equal(got.headers.get('content-type'), mime);
    assert.equal(got.headers.get('content-length'), String(data.length));
    assert.match(got.headers.get('content-disposition'), /^attachment;/);

    const head = await taro.request('HEAD', `/api/files/${message.file.id}`, { raw: true });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(data.length));
    assert.equal(head.bytes.length, 0);
  }
  const { messages } = (await taro.get(`/api/channels/${id}/messages`)).body;
  assert.deepEqual(messages.slice(1).map((m) => m.file.name), cases.map((c) => c[0]));
  assert.deepEqual(filesIn(app, 'tmp'), []);
});

test('AT-41 上限ちょうどは成功し、1バイトでも超えると413で何も残らない', async (t) => {
  const limit = 200_000;
  const { app, hanako, id } = await setup(t, { config: { maxUploadBytes: limit } });
  const chunked = (size) => new Blob([crypto.randomBytes(size)]).stream(); // Content-Lengthなし

  assert.equal((await hanako.upload(id, crypto.randomBytes(limit))).status, 201);
  assert.equal((await hanako.upload(id, chunked(limit))).status, 201);
  const messages = count(app, 'messages');

  expectError(await hanako.upload(id, crypto.randomBytes(limit + 1)), 413, 'file_too_large');
  expectError(await hanako.upload(id, chunked(limit + 1)), 413, 'file_too_large');
  expectError(await hanako.upload(id, chunked(limit * 4)), 413, 'file_too_large');
  assert.equal(count(app, 'messages'), messages);
  assert.equal(filesIn(app, 'files').length, 2);
  assert.deepEqual(filesIn(app, 'tmp'), []);
  assert.equal((await hanako.get('/api/me')).body.maxUploadBytes, limit);
});

test('AT-41 MAX_UPLOAD_MBが上限に反映される', async (t) => {
  const { hanako, id } = await setup(t, { env: { MAX_UPLOAD_MB: '1' } });
  assert.equal((await hanako.upload(id, Buffer.alloc(1024 * 1024))).status, 201);
  const res = await hanako.upload(id, Buffer.alloc(1024 * 1024 + 1));
  expectError(res, 413, 'file_too_large');
  assert.match(res.body.error.message, /1MB/);
});

test('AT-42 変わったファイル名が安全に扱われる', async (t) => {
  const { app, hanako, taro, id } = await setup(t);
  const parent = path.dirname(app.dir);
  const before = fs.readdirSync(parent).filter((n) => !n.startsWith('innai-test-'));
  for (const [given, expected] of [
    ['申し送り 12月.txt', '申し送り 12月.txt'],
    ['a"b\'c(d)*e%f;g.txt', 'a"b\'c(d)*e%f;g.txt'],
    ['a\r\nSet-Cookie: x=y\r\n\r\n.txt', 'aSet-Cookie: x=y.txt'],
    ['../../etc/passwd', 'passwd'],
    ['..\\..\\x', 'x'],
    ['..', 'file'],
    ['', 'file'],
    ['dir/', 'file'],
    ['\0\u0007', 'file'],
    ['exe\u202Etxt.jpg', 'exetxt.jpg'],
    ['か\u3099.txt', 'が.txt'],
    ['😀'.repeat(300), '😀'.repeat(255)],
    ['<img src=x onerror=alert(1)>.png', '<img src=x onerror=alert(1)>.png'],
  ]) {
    const res = await hanako.upload(id, 'x', { name: given });
    assert.equal(res.status, 201, res.text);
    const { file } = res.body.message;
    assert.equal(file.name, expected);
    assert.match(file.id, /^[0-9a-f]{32}$/);

    const got = await taro.get(`/api/files/${file.id}`);
    assert.equal(got.status, 200);
    assert.equal(got.text, 'x');
    assert.equal(got.headers.get('set-cookie'), null);
    const match = /^attachment; filename="([\x20-\x7e]*)"; filename\*=UTF-8''([A-Za-z0-9%._~!-]+)$/
      .exec(got.headers.get('content-disposition'));
    assert.ok(match, got.headers.get('content-disposition'));
    assert.doesNotMatch(match[1], /["\\]/);
    assert.equal(decodeURIComponent(match[2]), expected);
  }
  assert.deepEqual(fs.readdirSync(app.dir).sort(), ['app.db', 'app.db-shm', 'app.db-wal', 'files', 'tmp']);
  assert.ok(filesIn(app, 'files').every((name) => /^[0-9a-f]{32}$/.test(name)));
  assert.deepEqual(fs.readdirSync(parent).filter((n) => !n.startsWith('innai-test-')), before);
});

test('AT-43 Rangeと条件付き取得', async (t) => {
  const { hanako, taro, outsider, id } = await setup(t);
  const data = crypto.randomBytes(100);
  const { file } = (await hanako.upload(id, data, { type: 'audio/mpeg' })).body.message;
  const url = `/api/files/${file.id}?inline=1`;
  const get = (headers, client = taro) => client.request('GET', url, { headers, raw: true });

  for (const [range, start, end] of [
    ['bytes=0-9', 0, 10], ['bytes=10-', 10, 100], ['bytes=-5', 95, 100],
    ['bytes=0-', 0, 100], ['bytes=90-500', 90, 100], ['bytes=-500', 0, 100], ['bytes=99-99', 99, 100],
  ]) {
    const res = await get({ Range: range });
    assert.equal(res.status, 206, range);
    assert.deepEqual(res.bytes, data.subarray(start, end), range);
    assert.equal(res.headers.get('content-range'), `bytes ${start}-${end - 1}/100`);
    assert.equal(res.headers.get('content-length'), String(end - start));
    assert.equal(res.headers.get('accept-ranges'), 'bytes');
  }
  for (const range of ['bytes=100-', 'bytes=200-300', 'bytes=-0']) {
    const res = await get({ Range: range });
    assert.equal(res.status, 416, range);
    assert.equal(res.headers.get('content-range'), 'bytes */100');
  }
  for (const range of ['bytes=0-1,5-6', 'bytes=x-y', 'bytes=-', 'bytes=9-1', 'items=0-1']) {
    const res = await get({ Range: range });
    assert.equal(res.status, 200, range);
    assert.deepEqual(res.bytes, data);
  }

  const etag = (await get({})).headers.get('etag');
  assert.equal(etag, `"${file.id}"`);
  const notModified = await get({ 'If-None-Match': etag });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.bytes.length, 0);
  assert.equal((await get({ 'If-None-Match': etag }, outsider)).status, 404);
  assert.equal((await get({ Range: 'bytes=0-9' }, outsider)).status, 404);
  assert.equal((await get({ Range: 'bytes=0-9', 'If-Range': etag })).status, 206);
  assert.equal((await get({ Range: 'bytes=0-9', 'If-Range': '"old"' })).status, 200);
});

test('AT-44 画面内表示は安全な形式だけ', async (t) => {
  const { hanako, taro, id } = await setup(t);
  for (const [type, name] of [
    ['image/svg+xml', 'a.svg'], ['text/html', 'a.html'], ['application/xhtml+xml', 'a.xhtml'],
    ['text/html;image/png', 'b.html'], ['application/javascript', 'a.js'], ['image/png\nx', 'c'],
    ['constructor', 'd'],
  ]) {
    const { file } = (await hanako.upload(id, '<script>alert(1)</script>', { type, name })).body.message;
    assert.equal(file.inline, null, type);
    const { headers } = await taro.get(`/api/files/${file.id}?inline=1`);
    assert.match(headers.get('content-disposition'), /^attachment;/);
    assert.equal(headers.get('content-type'), 'application/octet-stream');
  }

  const { file } = (await hanako.upload(id, PNG, { type: 'image/jpg', name: '写真.png' })).body.message;
  assert.equal(file.mime, 'image/jpeg');
  const inline = await taro.request('GET', `/api/files/${file.id}?inline=1`, { raw: true });
  assert.match(inline.headers.get('content-disposition'), /^inline;/);
  assert.equal(inline.headers.get('content-type'), 'image/jpeg');
  assert.equal(inline.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  assert.equal(inline.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(inline.headers.get('cache-control'), 'private, no-cache');
  assert.match((await taro.get(`/api/files/${file.id}`)).headers.get('content-disposition'), /^attachment;/);
});

test('AT-92 ログインが切れた後にリンクから開くと、ログイン画面へ移る', async (t) => {
  const { app, hanako, outsider, id } = await setup(t);
  const data = crypto.randomBytes(100);
  const { file } = (await hanako.upload(id, data, { type: 'image/png', name: '写真.png' })).body.message;
  const page = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
  const open = (client, url, headers, method = 'GET') => fetch(app.base + url, {
    method, redirect: 'manual', headers: { ...(client ? { Cookie: client.cookie } : {}), ...headers },
  });
  // 日時だけを除いて、応答のすべてを比べる
  const whole = async (res) => {
    const { date, ...headers } = Object.fromEntries(res.headers);
    return { status: res.status, headers, body: Buffer.from(await res.arrayBuffer()).toString('hex') };
  };
  const expired = app.client();
  expired.cookie = 'sid=kireta';

  const urls = [`/api/files/${file.id}`, `/api/files/${file.id}?inline=1`, `/api/files/${'0'.repeat(32)}`, '/api/files/x'];
  for (const client of [null, expired]) {
    const moved = [];
    for (const url of urls) moved.push(await whole(await open(client, url, { Accept: page })));
    assert.equal(moved[0].status, 303);
    assert.equal(moved[0].headers.location, '/#/login');
    assert.equal(moved[0].headers['cache-control'], 'no-store');
    assert.equal(moved[0].body, '');
    for (const other of moved) assert.deepEqual(other, moved[0]); // ファイルがあるかどうかを伝えない
    for (const url of urls) {
      for (const accept of ['image/avif,image/webp,image/*,*/*;q=0.8', '*/*', 'application/json']) {
        const res = await open(client, url, { Accept: accept });
        assert.equal(res.status, 401);
        assert.equal((await res.json()).error.code, 'unauthorized');
      }
    }
    for (const url of ['/api/me', '/api/channels', `/api/channels/${id}`, '/api/events', '/api/admin/users']) {
      assert.equal((await open(client, url, { Accept: page })).status, 401, url);
    }
    assert.equal((await open(client, urls[0], { Accept: page }, 'HEAD')).status, 401);
  }

  // ログイン中は、Acceptによって何も変わらない
  for (const [client, status] of [[hanako, 200], [outsider, 404]]) {
    for (const url of urls.slice(0, 2)) {
      for (const headers of [{}, { Range: 'bytes=10-19' }, { Range: 'bytes=200-' }, { 'If-None-Match': `"${file.id}"` }]) {
        const usual = await whole(await open(client, url, { ...headers, Accept: '*/*' }));
        assert.deepEqual(await whole(await open(client, url, { ...headers, Accept: page })), usual);
        if (!Object.keys(headers).length) assert.equal(usual.status, status);
        if (headers.Range === 'bytes=10-19' && status === 200) {
          assert.equal(usual.status, 206);
          assert.equal(usual.body, data.subarray(10, 20).toString('hex'));
        }
      }
    }
  }
  // 別の人に替わっていたときは、これまでどおり
  const changed = await open(hanako, urls[0], { Accept: page, 'X-User-Id': '999' });
  assert.equal((await changed.json()).error.code, 'session_changed');
});

test('AT-45 送信の途中で切れたら、一時ファイルもメッセージも残らない', async (t) => {
  const { app, hanako, id } = await setup(t);
  const before = count(app, 'messages');
  const request = http.request(
    `${app.base}/api/channels/${id}/files?name=a&type=&clientKey=${newKey()}`,
    { method: 'POST', headers: { Cookie: hanako.cookie, 'X-Requested-With': 'innai-chat', 'Content-Length': 1_000_000 } },
  );
  request.on('error', () => {});
  request.write(Buffer.alloc(300_000));
  await waitFor(() => filesIn(app, 'tmp').length === 1, '受信が始まらない');
  request.destroy();
  await waitFor(() => filesIn(app, 'tmp').length === 0, '一時ファイルが残った');
  assert.equal(count(app, 'messages'), before);
  assert.deepEqual(filesIn(app, 'files'), []);
  assert.ok(!app.logs.some((e) => e.level === 'error'));
});

test('AT-45 受信中に停止された人のファイルは登録されない', async (t) => {
  const { app, admin, hanako, id } = await setup(t);
  const before = count(app, 'messages');
  const request = http.request(
    `${app.base}/api/channels/${id}/files?name=a&type=&clientKey=${newKey()}`,
    { method: 'POST', headers: { Cookie: hanako.cookie, 'X-Requested-With': 'innai-chat', 'Content-Length': 10 } },
  );
  const response = new Promise((resolve) => { request.on('response', resolve); });
  request.write('12345');
  await waitFor(() => filesIn(app, 'tmp').length === 1);
  await admin.post(`/api/admin/users/${hanako.id}/disable`);
  request.end('67890');
  assert.equal((await response).statusCode, 401);
  assert.equal(count(app, 'messages'), before);
  assert.deepEqual([filesIn(app, 'files'), filesIn(app, 'tmp')], [[], []]);
});

test('AT-45 起動時に孤立したファイルだけが消える', async (t) => {
  const { app, hanako, id } = await setup(t);
  const { file } = (await hanako.upload(id, 'keep me')).body.message;
  const { cookie } = hanako;
  await app.close();
  const orphan = 'a'.repeat(32);
  fs.writeFileSync(path.join(app.dir, 'files', orphan), 'orphan');
  fs.writeFileSync(path.join(app.dir, 'tmp', `${orphan}.part`), 'half');

  const again = await startApp(t, { dir: app.dir });
  assert.deepEqual(filesIn(again, 'files'), [file.id]);
  assert.deepEqual(filesIn(again, 'tmp'), []);
  const client = again.client();
  client.cookie = cookie;
  assert.equal((await client.get(`/api/files/${file.id}`)).text, 'keep me');
});

test('AT-45 本体がディスクにないファイルは404になり、ログに残る', async (t) => {
  const { app, hanako, id } = await setup(t);
  const { file } = (await hanako.upload(id, 'x')).body.message;
  fs.rmSync(path.join(app.dir, 'files', file.id));
  expectError(await hanako.get(`/api/files/${file.id}`), 404, 'not_found');
  assert.ok(app.logs.some((e) => e.event === 'file_missing' && e.fileId === file.id));
});
