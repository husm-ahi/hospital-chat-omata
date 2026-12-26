import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addChannel, addUser, ADMIN_PASSWORD, count, loginAdmin, PASSWORD, startApp,
} from '../test/helpers.js';
import { openBrowser } from './browser.js';
import { openScene, pause } from './scene.js';

const CHANGED = '別の人がログインしたため、この画面を閉じました。もう一度ログインしてください';

// 共用の端末で、花子の画面を開いたまま、別の画面で太郎がログインした状態にする
async function takeOver(t, openAs) {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const hanako = await addUser(app, admin, 'hanako', '花子');
  const taro = await addUser(app, admin, 'taro', '太郎');
  const { id } = await addChannel(hanako, [taro], '申し送り');
  await hanako.sendText(id, '花子の投稿');

  const later = await openBrowser(t, app.base);
  await later.heading('院内チャット');
  await later.input('ID');
  const first = await openBrowser(t, app.base, { sharing: later });
  await first.login('hanako', PASSWORD);
  await openAs(first, id);
  const messages = count(app, 'messages');

  await later.login('taro', PASSWORD);
  return { app, first, later, id, messages };
}

const inRoom = async (browser, id) => {
  browser.window.location.hash = `#/channels/${id}`;
  await browser.heading('申し送り');
  await browser.see('花子の投稿');
  await browser.fill('メッセージ', '花子の書きかけ');
};
const inSettings = async (browser) => {
  browser.window.location.hash = '#/settings';
  await browser.heading('設定');
};
const fire = (target, event) => target.dispatchEvent(event);
const comeBack = ({ document, window }) => fire(document, new window.Event('visibilitychange'));

for (const [name, openAs, notice] of [
  ['次の操作', inRoom, (browser) => browser.click('送信')],
  ['SSEの切断', inRoom, (browser) => browser.sources.at(-1).fail()],
  ['画面の復帰', inRoom, comeBack],
  ['履歴からの復元', inRoom, ({ window }) => fire(window, Object.assign(new window.Event('pageshow'), { persisted: true }))],
  ['設定画面での復帰', inSettings, comeBack],
  ['設定画面でのSSEの切断', inSettings, (browser) => browser.sources.at(-1).fail()],
  ['ログアウトのボタン', inSettings, (browser) => browser.click('ログアウト')],
]) {
  test(`AT-85 別の人がログインすると、前の人の画面はログイン画面へ移る: ${name}`, async (t) => {
    const { app, first, later, id, messages } = await takeOver(t, openAs);
    await notice(first);
    await first.see(CHANGED);
    await first.heading('院内チャット');
    for (const text of ['花子', '太郎', '申し送り']) assert.ok(!first.text().includes(text), text);
    assert.equal(first.document.querySelector('textarea'), null);
    assert.equal(first.sources.at(-1).readyState, 2); // 合図の受け取りも止める
    assert.equal(count(app, 'messages'), messages); // 次の人の名義で投稿されない

    // 後からログインした人の画面は、そのまま使える
    comeBack(later);
    await pause();
    await later.heading('チャンネル');
    // 前の人の画面から次の人がログインしても、書きかけは見えない
    await first.login('taro', PASSWORD);
    first.window.location.hash = `#/channels/${id}`;
    await first.heading('申し送り');
    await first.see('花子の投稿');
    assert.equal(first.document.querySelector('textarea').value, '');
    assert.deepEqual([...first.errors, ...later.errors], []);
  });
}

test('AT-83 ログイン後の要求には、必ず自分のidを付ける', async (t) => {
  const s = await openScene(t);
  await s.enter();
  const { browser } = s;
  const from = browser.requests.findIndex(({ url }) => url === '/api/login') + 2; // ログインと、その直後の/api/me
  await s.openChannel();
  await browser.fill('メッセージ', 'x');
  await browser.attach('data', 'a.txt', 'text/plain');
  await browser.click('送信');
  await browser.until(() => browser.bubbles().length === 2, '投稿');
  s.move('#/admin');
  await browser.heading('ユーザ管理');
  s.move('#/new');
  await browser.heading('新しいチャンネル');
  s.move('#/settings');
  await browser.click('ログアウト');
  await browser.heading('院内チャット');
  const requests = browser.requests.slice(from);
  assert.ok(requests.length > 10);
  assert.ok(requests.some(({ url }) => url.includes('/files?')));
  for (const { url, headers } of requests) assert.equal(headers['X-User-Id'], String(s.admin.id), url);
  assert.equal(browser.sources.at(-1).url, `/api/events?user=${s.admin.id}`);
});

test('AT-85 画面が戻るたびに1回だけ確かめ、通信できないだけなら何も起きない', async (t) => {
  const s = await openScene(t);
  await s.enter();
  const { browser } = s;
  const { window } = browser;
  s.move('#/settings');
  await browser.heading('設定');
  const checks = () => browser.requests.filter(({ url }) => url === '/api/me').length;
  const before = checks();
  comeBack(browser);
  fire(window, Object.assign(new window.Event('pageshow'), { persisted: true })); // 続けて起きても1回
  await pause();
  assert.equal(checks(), before + 1);
  fire(window, new window.Event('pageshow')); // ふつうに開いただけ
  await pause();
  assert.equal(checks(), before + 1);
  browser.offline = true;
  comeBack(browser);
  await pause();
  await browser.heading('設定');
  assert.deepEqual(browser.errors, []);
});

test('AT-85 セッションが切れただけなら、これまでどおりの文を出す', async (t) => {
  const s = await openScene(t);
  await s.enter();
  s.app.db.run('DELETE FROM sessions');
  comeBack(s.browser);
  await s.browser.see('もう一度ログインしてください');
  assert.ok(!s.browser.text().includes('別の人'));
});

test('AT-86 組み込みの名前と同じハッシュを開いても、知らない画面として扱う', async (t) => {
  const s = await openScene(t);
  const { browser } = s;
  const names = ['__proto__', 'constructor', 'toString', 'hasOwnProperty'];
  const lands = async (name, path) => {
    s.move(`#${name}`);
    await browser.until(() => browser.window.location.hash === path, `${name}から${path}への移動`);
  };
  await browser.heading('院内チャット');
  await browser.input('ID');
  for (const name of names) await lands(name, '#/login');
  await browser.login('admin', ADMIN_PASSWORD);
  for (const name of names) {
    s.move('#/settings');
    await browser.heading('設定');
    await lands(name, '#/channels');
    await browser.heading('チャンネル');
  }
  assert.deepEqual(browser.errors, []);
});

test('AT-78 一覧の未読が100件以上なら、読み上げでもそう伝える', async (t) => {
  const s = await openScene(t, { channels: 2 });
  for (const [room, n] of [[s.rooms[0], 99], [s.rooms[1], 130]]) {
    for (let i = 0; i < n; i++) s.insert(s.user, Date.now(), 'x', 'text', room.id);
  }
  await s.enter();
  await s.browser.until(() => s.browser.all('.badge').length === 2, '未読件数');
  assert.deepEqual(
    s.browser.all('.badge').map((el) => [el.textContent, el.getAttribute('aria-label')]).sort(),
    [['99+', '未読100件以上'], ['99', '未読99件']],
  );
  // 会話の「未読N件へ」は、正確な件数をもとにする
  await s.openChannel(s.rooms[1].id);
  await s.browser.until(() => s.browser.all('.fresh, .to-unread').length > 0, '未読の始まり');
});

test('429では、入力が残り、理由がその場に出る', async (t) => {
  const s = await openScene(t, { options: { limits: { posts: [{ max: 1, span: 60_000 }] } } });
  await s.enter();
  await s.openChannel();
  const { browser } = s;
  await browser.fill('メッセージ', '1回目');
  await browser.click('送信');
  await browser.until(() => browser.bubbles().length === 1, '投稿');
  await browser.fill('メッセージ', '2回目');
  await browser.click('送信');
  await browser.see('短い時間に投稿が続いたため、少し止めています。');
  assert.equal(browser.document.querySelector('textarea').value, '2回目');
  s.app.advance(60_000);
  await browser.click('もう一度送る');
  await browser.until(() => browser.bubbles().length === 2, '再送');
});
