import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addChannel, addUser, ADMIN_PASSWORD, count, loginAdmin, MANY_POSTS, PASSWORD, startApp, waitFor,
} from '../test/helpers.js';
import { openBrowser } from './browser.js';

test('AT-50 申請からログアウトまでを画面の操作だけで通す', async (t) => {
  const app = await startApp(t);
  const admin = await openBrowser(t, app.base);
  const hanako = await openBrowser(t, app.base);
  const taro = await openBrowser(t, app.base);

  // 申請
  const register = async (browser, loginId, name) => {
    await browser.click('利用を申請する');
    await browser.heading('利用の申請');
    await browser.fill('ID', loginId);
    await browser.fill('表示名', name);
    await browser.fill('パスワード', PASSWORD);
    await browser.fill('パスワード(確認)', 'chigau-password');
    await browser.click('申請する');
    await browser.see('確認用のパスワードが一致しません。');
    await browser.fill('パスワード(確認)', PASSWORD);
    await browser.click('申請する');
    await browser.see('申請を受け付けました。管理者の承認後にログインできます');
    await browser.click('ログイン画面へ');
  };
  await register(hanako, 'Hanako', '山田花子');
  await register(taro, 'taro', '鈴木太郎');

  // 承認前はログインできない
  await hanako.fill('ID', 'hanako');
  await hanako.fill('パスワード', PASSWORD);
  await hanako.click('ログイン');
  await hanako.see('管理者の承認待ちです');

  // 管理者が承認
  await admin.login('admin', ADMIN_PASSWORD);
  await admin.click('ユーザ管理');
  await admin.see('申請(2件)');
  await admin.click('山田花子を承認');
  await admin.see('申請(1件)');
  await admin.see('山田花子さんを承認しました');
  await admin.click('鈴木太郎を承認');
  await admin.see('承認待ちの申請はありません。');

  // 一般ユーザに管理の入口が出ない
  await hanako.click('ログイン');
  await hanako.heading('チャンネル');
  assert.ok(!hanako.text().includes('ユーザ管理'));
  hanako.window.location.hash = '#/admin';
  await hanako.until(() => hanako.window.location.hash === '#/channels', 'チャンネル一覧への移動');
  await hanako.see('まだチャンネルがありません');

  // 作成
  await hanako.click('新しいチャンネル');
  await hanako.heading('新しいチャンネル');
  await hanako.click('作成');
  await hanako.see('相手を1人以上選んでください。');
  await hanako.fill('チャンネル名(任意)', '3階の申し送り');
  await hanako.fill('相手', 'kanri');
  await hanako.see('あてはまる人がいません。');
  await hanako.fill('相手', '管理');
  await hanako.pick('管理者');
  await hanako.see('1人を選択中');
  await hanako.click('作成');
  await hanako.heading('3階の申し送り');
  await hanako.see('山田花子さんがチャンネルを作成しました');

  // 投稿と履歴
  await hanako.fill('メッセージ', '1行目\n2行目 <b>そのまま</b>');
  await hanako.click('送信');
  await hanako.until(() => hanako.bubbles().length === 1, '投稿');
  assert.deepEqual(hanako.bubbles(), ['1行目\n2行目 <b>そのまま</b>']);
  assert.equal((await hanako.input('メッセージ')).value, '');

  // 相手側の一覧に未読が出て、開くと消える
  await admin.click('戻る');
  await admin.heading('チャンネル');
  await admin.until(() => admin.all('.badge').some((el) => el.textContent === '1'), '未読件数');
  await admin.see('山田花子: 1行目 2行目');
  await admin.click(/3階の申し送り/);
  await admin.heading('3階の申し送り');
  await admin.until(() => admin.bubbles().length === 1, '履歴');
  await waitFor(() => app.db.get('SELECT max(last_read_message_id) AS n FROM channel_members WHERE user_id = 1').n >= 2);

  // 招待
  await hanako.click(/^メンバー/);
  await hanako.heading('メンバー');
  await hanako.see('参加者(2人)');
  await hanako.see('招待した人は、これまでの履歴とファイルも見られます');
  await hanako.pick('鈴木太郎');
  await hanako.click('招待する');
  await hanako.see('1人を招待しました');
  await hanako.see('参加者(3人)');
  await hanako.see('招待できる人はいません。');
  await hanako.click('戻る');
  await hanako.heading('3階の申し送り');
  await hanako.see('山田花子さんが鈴木太郎さんを招待しました');

  // 添付
  await hanako.attach('photo-bytes', '写真 1.png', 'image/png');
  await hanako.see('写真 1.png(11バイト)');
  await hanako.click('送信');
  await hanako.until(() => hanako.document.querySelector('.bubble img'), '画像の表示');
  await hanako.attach('memo', 'メモ.txt', 'text/plain');
  await hanako.click('送信');
  await hanako.until(() => hanako.bubbles().length === 3, '添付の投稿');
  await hanako.attach('sound', '録音.m4a', 'audio/x-m4a');
  await hanako.click('送信');
  await hanako.until(() => hanako.document.querySelector('audio[preload=none]'), '音声の表示');
  assert.ok(hanako.all('button').some((el) => el.getAttribute('aria-label') === '録音.m4aを再生'));

  // 招待された人が、過去の履歴とファイルを見る
  await taro.login('taro', PASSWORD);
  await taro.click(/3階の申し送り/);
  await taro.until(() => taro.bubbles().length === 4, '過去の履歴');
  const link = taro.all('a').find((el) => el.getAttribute('aria-label') === 'メモ.txtをダウンロード');
  const downloaded = await fetch(new URL(link.getAttribute('href'), app.base), { headers: { Cookie: taro.cookie } });
  assert.equal(await downloaded.text(), 'memo');
  assert.ok(taro.all('a').some((el) => el.getAttribute('aria-label') === '写真 1.pngをダウンロード'));
  assert.ok(taro.all('a').some((el) => el.getAttribute('aria-label') === '録音.m4aをダウンロード'));

  // ログアウト
  await taro.click('戻る');
  await taro.click('設定');
  await taro.see('鈴木太郎');
  await taro.click('ログアウト');
  await taro.heading('院内チャット');
  assert.ok(!taro.text().includes('もう一度ログインしてください'));
  taro.window.location.hash = '#/channels';
  await taro.until(() => taro.window.location.hash === '#/login', 'ログイン画面への移動');

  for (const browser of [admin, hanako, taro]) {
    // 画像の取得はjsdomの範囲外(canvasなし)なので、画面の処理のエラーだけを見る
    assert.deepEqual(browser.errors, []);
  }
});

test('AT-50 却下・停止は確認してから実行し、再開もできる', async (t) => {
  const app = await startApp(t);
  const api = await loginAdmin(app);
  const user = await addUser(app, api, 'hanako', '花子');
  await app.client().post('/api/register', { loginId: 'machi', displayName: '待子', password: PASSWORD });
  const browser = await openBrowser(t, app.base);
  await browser.login('admin', ADMIN_PASSWORD);
  await browser.click('ユーザ管理');
  await browser.see('申請(1件)');

  await browser.click('待子を却下');
  await browser.click('やめる');
  await browser.click('花子を停止');
  await browser.click('やめる');
  assert.equal(app.db.get("SELECT status FROM users WHERE login_id = 'machi'").status, 'pending');
  assert.equal(app.db.get('SELECT status FROM users WHERE id = ?', user.id).status, 'approved');
  assert.ok(!browser.all('button').some((el) => el.getAttribute('aria-label') === '管理者を停止'));

  await browser.click('待子を却下');
  await browser.click('却下する');
  await browser.see('却下した申請(1件)');
  await browser.click('花子を停止');
  await browser.click('停止する');
  await browser.see('停止中');
  await browser.click('花子を再開');
  await browser.gone('停止中');
  assert.equal((await app.client().login('hanako')).status, 200);
  assert.deepEqual(browser.errors, []);
});

test('AT-50 パスワードを画面から変更できる', async (t) => {
  const app = await startApp(t);
  const browser = await openBrowser(t, app.base);
  await browser.login('admin', ADMIN_PASSWORD);
  await browser.click('設定');
  await browser.fill('現在のパスワード', 'chigau-password');
  await browser.fill('新しいパスワード', 'brand-new-pass');
  await browser.fill('新しいパスワード(確認)', 'brand-new-pass');
  await browser.click('変更する');
  await browser.see('現在のパスワードが違います。');
  await browser.fill('現在のパスワード', ADMIN_PASSWORD);
  await browser.click('変更する');
  await browser.see('パスワードを変更しました');
  assert.equal((await app.client().login('admin', 'brand-new-pass')).status, 200);
});

test('AT-52 表示名・本文・チャンネル名・ファイル名のHTMLが要素にならない', async (t) => {
  const evil = '<img src=x onerror="window.hacked=1">';
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const user = await addUser(app, admin, 'warui', evil);
  const channel = await addChannel(user, [admin], evil);
  await user.sendText(channel.id, `${evil}<script>window.hacked=1</script>`);
  await user.upload(channel.id, 'x', { name: `${evil}.txt`, type: 'text/plain' });
  await user.upload(channel.id, 'x', { name: `${evil}.png`, type: 'image/png' });
  await addChannel(user, [admin]);
  await app.client().post('/api/register', { loginId: 'warui2', displayName: evil, password: PASSWORD });

  const browser = await openBrowser(t, app.base);
  const check = () => {
    assert.equal(browser.document.querySelectorAll('[onerror], #app script, img[src="x"]').length, 0);
    assert.equal(browser.window.hacked, undefined);
  };
  await browser.login('admin', ADMIN_PASSWORD);
  await browser.see(evil);
  check();
  browser.window.location.hash = `#/channels/${channel.id}`;
  await browser.heading(evil);
  await browser.until(() => browser.bubbles().length === 3, '投稿');
  assert.ok(browser.bubbles()[0].includes('<script>'));
  check();
  for (const [hash, text] of [[`#/channels/${channel.id}/members`, '参加者(2人)'], ['#/new', evil], ['#/admin', evil]]) {
    browser.window.location.hash = hash;
    await browser.see(text);
    await browser.see(evil);
    check();
  }
});

test('AT-54 送信に失敗すると入力が残り、再送しても1件だけになる', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const user = await addUser(app, admin, 'hanako');
  const { id } = await addChannel(admin, [user]);
  const posts = () => app.db.get("SELECT count(*) AS n FROM messages WHERE kind <> 'system'").n;

  const browser = await openBrowser(t, app.base);
  await browser.login('admin', ADMIN_PASSWORD);
  browser.window.location.hash = `#/channels/${id}`;
  await browser.see('チャンネルを作成しました');

  // サーバに届かなかった場合
  await browser.fill('メッセージ', '大事な連絡');
  browser.offline = true;
  await browser.click('送信');
  await browser.see('送信できませんでした。通信できませんでした。');
  assert.equal((await browser.input('メッセージ')).value, '大事な連絡');
  assert.equal(posts(), 0);
  browser.offline = false;

  // サーバには届いたが、応答が戻らなかった場合
  browser.dropResponse = true;
  await browser.click('もう一度送る');
  await waitFor(() => posts() === 1);
  await browser.until(() => browser.all('button').some((b) => b.textContent === 'もう一度送る' && !b.disabled), '再送のボタン');
  assert.equal((await browser.input('メッセージ')).value, '大事な連絡');
  browser.dropResponse = false;

  // 画面を離れて戻っても、書きかけが残っている
  await browser.click('戻る');
  await browser.heading('チャンネル');
  browser.window.location.hash = `#/channels/${id}`;
  await browser.see('送信できませんでした。');
  await browser.click('もう一度送る');
  await browser.until(() => browser.document.querySelector('textarea').value === '', '送信の完了');
  await browser.gone('送信できませんでした。');
  assert.equal(posts(), 1);
  await browser.until(() => browser.bubbles().length === 1, '投稿');

  // ファイルも同じ
  browser.dropResponse = true;
  await browser.attach('data', 'a.txt', 'text/plain');
  await browser.click('送信');
  await browser.see('送信できませんでした。');
  await browser.see('a.txt(4バイト)');
  browser.dropResponse = false;
  await browser.click('もう一度送る');
  await browser.gone('a.txt(4バイト)');
  await browser.until(() => browser.bubbles().length === 2, 'ファイルの投稿');
  assert.equal(posts(), 2);
  assert.equal(count(app, 'files'), 1);
});

test('AT-54 失敗した後に内容を変えたら、別の投稿として送る', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const user = await addUser(app, admin, 'hanako');
  const { id } = await addChannel(admin, [user]);
  const browser = await openBrowser(t, app.base);
  await browser.login('admin', ADMIN_PASSWORD);
  browser.window.location.hash = `#/channels/${id}`;
  await browser.fill('メッセージ', '最初の内容');
  browser.offline = true;
  await browser.click('送信');
  await browser.see('送信できませんでした。');
  browser.offline = false;
  await browser.fill('メッセージ', '直した内容');
  await browser.click('送信');
  await browser.until(() => browser.bubbles().length === 1, '投稿');
  assert.deepEqual(browser.bubbles(), ['直した内容']);
});

test('AT-54 送信中はボタンが止まり、二度押ししても1件だけになる', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const user = await addUser(app, admin, 'hanako');
  const { id } = await addChannel(admin, [user]);
  const browser = await openBrowser(t, app.base);
  await browser.login('admin', ADMIN_PASSWORD);
  browser.window.location.hash = `#/channels/${id}`;
  await browser.see('チャンネルを作成しました');
  await browser.fill('メッセージ', '一度だけ');
  const button = browser.all('button').find((el) => el.textContent === '送信');
  button.click();
  assert.equal(button.disabled, true);
  button.click();
  button.form.dispatchEvent(new browser.window.Event('submit', { cancelable: true }));
  await browser.until(() => browser.bubbles().length === 1, '投稿');
  assert.equal(count(app, 'messages'), 2);

  // Ctrl+Enterで送る。Enterだけや、日本語変換の確定では送らない。
  await browser.fill('メッセージ', 'キーボードから');
  const press = (init) => browser.document.querySelector('textarea').dispatchEvent(
    new browser.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init }),
  );
  press({});
  press({ ctrlKey: true, isComposing: true });
  assert.equal(browser.document.querySelector('textarea').readOnly, false);
  press({ ctrlKey: true });
  await browser.until(() => browser.bubbles().length === 2, '投稿');
  assert.equal(count(app, 'messages'), 3);
});

test('AT-54 セッションが切れるとログイン画面に移る', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const user = await addUser(app, admin, 'hanako');
  const { id } = await addChannel(admin, [user]);
  const browser = await openBrowser(t, app.base);
  assert.ok(!browser.text().includes('もう一度ログインしてください')); // 起動直後の401では出さない
  await browser.login('hanako', PASSWORD);
  browser.window.location.hash = `#/channels/${id}`;
  await browser.fill('メッセージ', '書きかけ');
  app.db.run('DELETE FROM sessions WHERE user_id = ?', user.id);
  await browser.click('送信');
  await browser.heading('院内チャット');
  await browser.see('もう一度ログインしてください');
  assert.equal(browser.window.location.hash, '#/login');

  // ログインし直すと書きかけが残っている
  await browser.login('hanako', PASSWORD);
  browser.window.location.hash = `#/channels/${id}`;
  await browser.until(() => browser.document.querySelector('textarea')?.value === '書きかけ', '書きかけ');

  // SSEが閉じたときも、セッションを確かめて移る
  await admin.post(`/api/admin/users/${user.id}/disable`);
  browser.sources.at(-1).fail();
  await browser.see('もう一度ログインしてください');
});

test('AT-54 別の人がログインしたら、前の人の書きかけは見えない', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const user = await addUser(app, admin, 'hanako');
  const { id } = await addChannel(admin, [user]);
  const browser = await openBrowser(t, app.base);
  await browser.login('hanako', PASSWORD);
  browser.window.location.hash = `#/channels/${id}`;
  await browser.fill('メッセージ', '花子の書きかけ');
  app.db.run('DELETE FROM sessions WHERE user_id = ?', user.id);
  browser.sources.at(-1).fail();
  await browser.see('もう一度ログインしてください');
  await browser.login('admin', ADMIN_PASSWORD);
  browser.window.location.hash = `#/channels/${id}`;
  assert.equal((await browser.input('メッセージ')).value, '');
});

test('AT-31 合図を受けると開いている画面が追いつき、重複しない', async (t) => {
  const app = await startApp(t, { options: MANY_POSTS });
  const admin = await loginAdmin(app);
  const user = await addUser(app, admin, 'hanako', '花子');
  const channel = await addChannel(admin, [user], '連絡');
  const { id } = channel;
  const browser = await openBrowser(t, app.base);
  await browser.login('admin', ADMIN_PASSWORD);
  const source = browser.sources.at(-1);
  await browser.see('連絡');

  await user.sendText(id, '一覧で受け取る');
  source.emit('message', { channelId: id });
  await browser.see('花子: 一覧で受け取る');
  await browser.click(/連絡/);
  await browser.until(() => browser.bubbles().length === 1, '投稿');

  // 1回の取得に収まらない件数でも、合図が重なっても、欠けず重複しない
  for (let i = 0; i < 120; i++) await user.sendText(id, `投稿${i}`);
  for (let i = 0; i < 5; i++) source.emit('message', { channelId: id });
  await browser.until(() => browser.bubbles().length === 121, '全件');
  assert.deepEqual(browser.bubbles(), ['一覧で受け取る', ...Array.from({ length: 120 }, (_, i) => `投稿${i}`)]);

  // 合図を取りこぼしても、画面に戻ったときに追いつく
  await user.sendText(id, '取りこぼした投稿');
  browser.document.dispatchEvent(new browser.window.Event('visibilitychange'));
  await browser.see('取りこぼした投稿');
  await user.sendText(id, '電波が戻った後');
  browser.window.dispatchEvent(new browser.window.Event('online'));
  await browser.see('電波が戻った後');
  assert.equal(browser.bubbles().length, 123);
});

test('AT-28 「以前のメッセージを読む」で最初までさかのぼれる', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const user = await addUser(app, admin, 'hanako', '花子');
  const { id } = await addChannel(admin, [user]);
  for (let i = 0; i < 60; i++) await user.sendText(id, `古い${i}`);
  app.advance(24 * 60 * 60_000 - 1000);
  await user.login('hanako');
  for (let i = 0; i < 60; i++) await user.sendText(id, `新しい${i}`);

  const browser = await openBrowser(t, app.base);
  await browser.login('admin', ADMIN_PASSWORD);
  browser.window.location.hash = `#/channels/${id}`;
  await browser.until(() => browser.bubbles().length === 50, '最新50件');
  assert.equal(browser.all('.day').length, 1);
  await browser.click('以前のメッセージを読む');
  await browser.until(() => browser.bubbles().length === 100, '100件');
  assert.equal(browser.all('.day').length, 2);
  await browser.click('以前のメッセージを読む');
  await browser.until(() => browser.bubbles().length === 120, '120件');
  assert.deepEqual(browser.bubbles().slice(0, 2), ['古い0', '古い1']);
  assert.equal(browser.all('.day').length, 2);
  assert.ok(browser.document.querySelector('.messages').firstElementChild.className === 'day');
  assert.ok(!browser.all('button').some((b) => b.textContent === '以前のメッセージを読む'));
});

test('AT-41 大きすぎるファイルは送る前に知らせる', async (t) => {
  const app = await startApp(t, { env: { MAX_UPLOAD_MB: '1' } });
  const admin = await loginAdmin(app);
  const user = await addUser(app, admin, 'hanako');
  const { id } = await addChannel(admin, [user]);
  const browser = await openBrowser(t, app.base);
  await browser.login('admin', ADMIN_PASSWORD);
  browser.window.location.hash = `#/channels/${id}`;
  await browser.see('チャンネルを作成しました');
  await browser.attach('x'.repeat(1024 * 1024 + 1), 'big.bin', '');
  await browser.see('ファイルが大きすぎます。送れるのは1個1MBまでです。');
  assert.ok(!browser.requests.some((r) => r.url.includes('/files')));
});

test('AT-30 参加していないチャンネルを開くと、見つからないと出る', async (t) => {
  const app = await startApp(t);
  const browser = await openBrowser(t, app.base);
  await browser.login('admin', ADMIN_PASSWORD);
  browser.window.location.hash = '#/channels/999';
  await browser.see('見つかりませんでした。');
  await browser.see('もう一度読み込む');
});
