import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addChannel, addUser, ADMIN_PASSWORD, apply, count, PASSWORD, startApp, loginAdmin, waitFor,
} from '../test/helpers.js';
import { openBrowser } from './browser.js';
import { measureLog, openScene, pause, recordAnimate, setReducedMotion, stackItems } from './scene.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const lineClass = (element) => [...element.classList].find((name) => name.startsWith('line-'));
const rowOf = (browser, title) => browser.all('.channel').find((el) => el.querySelector('.channel-title').textContent === title);
const titles = (browser) => browser.all('.channel-title').map((el) => el.textContent);

test('UT-07 チャンネルの色は、idだけで決まり、どの画面でも誰でも同じ', async (t) => {
  const s = await openScene(t, { channels: 7 });
  const other = await openBrowser(t, s.app.base);
  await s.enter();
  await other.login('user1', PASSWORD);
  for (const browser of [s.browser, other]) {
    await browser.see('部屋7');
    for (const [i, room] of s.rooms.entries()) {
      assert.equal(room.id, i + 1);
      assert.equal(lineClass(rowOf(browser, room.name)), `line-${i % 6}`);
    }
  }
  for (const room of [s.rooms[1], s.rooms[6]]) {
    for (const [hash, heading] of [[`#/channels/${room.id}`, room.name], [`#/channels/${room.id}/members`, 'メンバー']]) {
      s.move(hash);
      await s.browser.heading(heading);
      const screen = s.browser.document.querySelector('.screen.room');
      assert.equal(lineClass(screen), `line-${(room.id - 1) % 6}`);
    }
  }
});

test('UT-08 一覧の行は、色のほかに文字と数字でも伝える', async (t) => {
  const s = await openScene(t, { channels: 2 });
  await s.user.sendText(s.rooms[1].id, 'a');
  await s.user.sendText(s.rooms[1].id, 'b');
  await s.enter();
  await s.browser.see('部屋2');
  const unread = rowOf(s.browser, '部屋2');
  assert.equal(unread.querySelector('.stop').textContent, '部');
  assert.equal(unread.querySelector('.stop').getAttribute('aria-hidden'), 'true');
  assert.equal(unread.querySelector('.badge').textContent, '2');
  assert.equal(unread.querySelector('.badge').getAttribute('aria-label'), '未読2件');
  assert.ok(unread.classList.contains('unread'));
  const read = rowOf(s.browser, '部屋1');
  assert.equal(read.querySelector('.badge'), null);
  assert.ok(!read.classList.contains('unread'));
});

test('UT-09 並びが変わっても、行の要素と焦点が保たれる', async (t) => {
  const s = await openScene(t, { channels: 3 });
  await s.enter();
  setReducedMotion(s.browser.window, false);
  stackItems(s.browser.window);
  const animated = recordAnimate(s.browser.window);
  await s.browser.until(() => titles(s.browser).join() === '部屋3,部屋2,部屋1', '最初の並び');
  const rows = Object.fromEntries(titles(s.browser).map((title) => [title, rowOf(s.browser, title)]));
  assert.ok(s.browser.document.querySelector('.rooms').classList.contains('first')); // ログイン後の最初の一覧

  rows['部屋1'].focus();
  await s.user.sendText(s.rooms[0].id, '新着');
  s.signal(s.rooms[0].id);
  await s.browser.until(() => titles(s.browser).join() === '部屋1,部屋3,部屋2', '新しい並び');
  for (const [title, row] of Object.entries(rows)) assert.equal(rowOf(s.browser, title), row, title);
  assert.equal(s.browser.document.activeElement, rows['部屋1']);
  assert.ok(rows['部屋1'].querySelector('.badge').classList.contains('bump'));
  assert.ok(!s.browser.document.querySelector('.rooms').classList.contains('first'));
  // 動いた行だけを、前の位置から動かす
  assert.deepEqual(
    animated.map((call) => [call.element.querySelector('.channel-title').textContent, call.frames[0].transform]),
    [['部屋1', 'translate(0px, 160px)'], ['部屋3', 'translate(0px, -80px)'], ['部屋2', 'translate(0px, -80px)']],
  );

  // 動きの途中で次が届いたら、前の動きを取り消して続ける
  await s.user.sendText(s.rooms[1].id, '次の新着');
  s.signal(s.rooms[1].id);
  await s.browser.until(() => titles(s.browser).join() === '部屋2,部屋1,部屋3', '次の並び');
  assert.ok(animated.slice(0, 3).every((call) => call.cancelled));
  assert.equal(s.browser.document.activeElement, rows['部屋1']);

  // 一覧に戻ったときは、最初の動きを繰り返さない
  s.move('#/settings');
  await s.browser.heading('設定');
  s.move('#/channels');
  await s.browser.see('部屋1');
  assert.ok(!s.browser.document.querySelector('.rooms').classList.contains('first'));
});

test('UT-10 指が触れている間は並びを変えず、離した後に最新の並びにする', async (t) => {
  const s = await openScene(t, { channels: 3 });
  await s.enter();
  await s.browser.until(() => titles(s.browser).join() === '部屋3,部屋2,部屋1', '最初の並び');
  const { window } = s.browser;
  const pressed = rowOf(s.browser, '部屋3');
  const touch = (type, target = pressed) => target.dispatchEvent(new window.Event(type, { bubbles: true }));

  touch('pointerdown');
  for (const room of [s.rooms[0], s.rooms[1]]) {
    const requests = s.browser.requests.length;
    await s.user.sendText(room.id, '新着');
    s.signal(room.id);
    await s.browser.until(() => s.browser.requests.length > requests, '取り直し');
    await pause();
  }
  assert.equal(titles(s.browser).join(), '部屋3,部屋2,部屋1');
  touch('pointerup', window.document.body); // 一覧の外で離しても終わる
  assert.equal(titles(s.browser).join(), '部屋3,部屋2,部屋1'); // clickが先
  await s.browser.until(() => titles(s.browser).join() === '部屋2,部屋1,部屋3', '最新の並び');

  // 押している間に合図が届いても、押した行のチャンネルが開く
  touch('pointerdown', rowOf(s.browser, '部屋3'));
  await s.user.sendText(s.rooms[0].id, 'もう1件');
  s.signal(s.rooms[0].id);
  await pause();
  const third = s.browser.all('.channel')[2];
  touch('pointerup', third);
  third.click();
  await s.browser.heading('部屋3');
});

test('UT-11 その場で届いた3件までに動きが付き、4件以上や過去の分には付かない', async (t) => {
  const s = await openScene(t);
  for (let i = 0; i < 60; i++) await s.user.sendText(s.id, `古い${i}`);
  await s.enter();
  await s.openChannel();
  const { browser } = s;
  const came = () => browser.all('.came').length;
  assert.equal(browser.bubbles().length, 50);
  assert.equal(came(), 0);
  await browser.click('以前のメッセージを読む');
  await browser.until(() => browser.bubbles().length === 60, '60件');
  assert.equal(came(), 0);

  const arrive = async (n) => {
    const before = browser.bubbles().length;
    for (let i = 0; i < n; i++) await s.user.sendText(s.id, `新着${i}`);
    s.signal();
    await browser.until(() => browser.bubbles().length === before + n, `新着${n}件`);
  };
  await arrive(3);
  assert.equal(came(), 3);
  await arrive(4);
  assert.equal(came(), 3);
  await arrive(51); // 1回の取得に収まらず、2回目が1件だけになる場合
  assert.equal(came(), 3);

  // 画面が隠れている間に届いた分には、戻ったときも付けない
  const hide = (state) => {
    Object.defineProperty(browser.document, 'visibilityState', { configurable: true, get: () => state });
    browser.document.dispatchEvent(new browser.window.Event('visibilitychange'));
  };
  hide('hidden');
  await s.user.sendText(s.id, '隠れている間');
  hide('visible');
  await browser.see('隠れている間');
  assert.equal(came(), 3);
  await arrive(1);
  assert.equal(came(), 4);
});

test('UT-12 上を見ているときは動かさず、滑らかな移動の途中は追いかけ、触れたらやめる', async (t) => {
  const s = await openScene(t);
  for (let i = 0; i < 20; i++) await s.user.sendText(s.id, `古い${i}`);
  await s.enter();
  await s.openChannel();
  await s.browser.until(() => s.browser.bubbles().length === 20, '履歴');
  const { browser } = s;
  setReducedMotion(browser.window, false);
  const state = measureLog(browser.window);
  const jump = browser.document.querySelector('.jump');
  const arrive = async (n = 1) => {
    const before = browser.bubbles().length;
    for (let i = 0; i < n; i++) await s.user.sendText(s.id, '新着');
    s.signal();
    await browser.until(() => browser.bubbles().length === before + n, '新着');
  };
  const readId = () => s.app.db.get('SELECT last_read_message_id AS id FROM channel_members WHERE channel_id = ? AND user_id = ?', s.id, s.admin.id).id;
  const newestId = () => s.app.db.get('SELECT max(id) AS id FROM messages').id;

  await waitFor(() => readId() === newestId());
  state.scroll(100);
  const readBefore = readId();
  await arrive();
  assert.equal(state.top, 100);
  assert.equal(jump.hidden, false);
  assert.deepEqual(state.smooth, []);
  await pause();
  assert.equal(readId(), readBefore);

  // ボタンで滑らかに下へ。途中に届いた分も追いかける
  jump.click();
  assert.equal(jump.hidden, true);
  assert.deepEqual(state.smooth.map((o) => o.behavior), ['smooth']);
  state.scroll(300); // まだ途中
  await arrive();
  assert.equal(jump.hidden, true);
  assert.equal(state.smooth.length, 2);
  // 終わりを知らせない端末でも、しばらくすると一番下に合い、既読になる
  await browser.until(() => state.top === state.bottom(), '一番下');
  await waitFor(() => readId() === newestId());

  // 途中で触れたら、その場で止まる
  for (const type of ['touchstart', 'wheel', 'keydown']) {
    await arrive();
    state.scroll(200);
    state.log.dispatchEvent(new browser.window.Event(type));
    await arrive();
    assert.equal(state.top, 200, type);
    assert.equal(jump.hidden, false, type);
    await pause(700);
    assert.equal(state.top, 200, type);
    state.scroll(state.bottom());
    assert.equal(jump.hidden, true, type);
  }

  // 4件以上は、滑らかにせずすぐ下へ
  const smooth = state.smooth.length;
  await arrive(4);
  assert.equal(state.smooth.length, smooth);
  assert.equal(state.top, state.bottom());
});

test('UT-06 動きを減らす設定では、並び替えも滑らかなスクロールもしない', async (t) => {
  const s = await openScene(t, { names: ['花子', '太郎'], channels: 2 });
  await s.enter();
  const { browser } = s;
  setReducedMotion(browser.window, true);
  stackItems(browser.window);
  const animated = recordAnimate(browser.window);
  await browser.see('部屋2');
  await s.user.sendText(s.rooms[0].id, '新着');
  s.signal();
  await browser.until(() => titles(browser).join() === '部屋1,部屋2', '並び替え');
  assert.equal(animated.length, 0);

  s.move('#/new');
  await browser.pick('花子');
  await browser.pick('太郎');
  await browser.click('花子を外す');
  assert.equal(animated.length, 0);

  await s.openChannel();
  await browser.see('新着');
  const state = measureLog(browser.window);
  await s.user.sendText(s.id, '次の新着');
  s.signal();
  await browser.see('次の新着');
  assert.deepEqual(state.smooth, []);
  assert.equal(state.top, state.bottom());

  // 使用中に設定が変わったら、すぐに従う
  setReducedMotion(browser.window, false);
  await s.user.sendText(s.id, 'さらに新着');
  s.signal();
  await browser.see('さらに新着');
  assert.deepEqual(state.smooth.map((o) => o.behavior), ['smooth']);
});

test('UT-13 UT-14 動きの機能がない環境でも、終わらない環境でも、一巡が通る', async (t) => {
  for (const mode of ['なし', '終わらない']) {
    const app = await startApp(t);
    const admin = await openBrowser(t, app.base);
    const hanako = await openBrowser(t, app.base);
    for (const { window } of [admin, hanako]) {
      if (mode === 'なし') {
        for (const [owner, name] of [[window.Element.prototype, 'animate'], [window, 'matchMedia'],
          [window, 'ResizeObserver'], [window.Element.prototype, 'scrollTo']]) {
          delete owner[name];
          assert.equal(typeof owner[name], 'undefined', name);
        }
      } else {
        setReducedMotion(window, false);
        stackItems(window);
        recordAnimate(window);
        window.Element.prototype.scrollTo = () => {};
      }
    }
    await hanako.click('利用を申請する');
    await hanako.heading('利用の申請');
    await hanako.fill('ID', 'hanako');
    await hanako.fill('表示名', '花子');
    await hanako.fill('パスワード', PASSWORD);
    await hanako.fill('パスワード(確認)', PASSWORD);
    await hanako.click('申請する');
    await hanako.click('ログイン画面へ');
    await admin.login('admin', ADMIN_PASSWORD);
    await admin.click('ユーザ管理');
    await admin.click('花子を承認');
    await admin.see('花子さんを承認しました');
    await hanako.login('hanako', PASSWORD);
    await hanako.click('新しいチャンネル');
    await hanako.pick('管理者');
    await hanako.click('管理者を外す');
    await hanako.see('相手を選んでください');
    await hanako.pick('管理者');
    await hanako.click('作成');
    await hanako.heading('管理者');
    for (const body of ['一つ目', '二つ目']) {
      await hanako.fill('メッセージ', body);
      await hanako.click('送信');
      await hanako.until(() => hanako.bubbles().includes(body), body);
    }
    const { id } = await addChannel(await loginAdmin(app), [{ id: 2 }], '後の部屋');
    await admin.click('戻る');
    await admin.until(() => titles(admin).join() === '後の部屋,花子', '一覧');
    await hanako.fill('メッセージ', '三つ目');
    await hanako.click('送信');
    await hanako.until(() => hanako.bubbles().length === 3, '三つ目');
    admin.sources.at(-1).emit('message', { channelId: id });
    await admin.until(() => titles(admin).join() === '花子,後の部屋', '並び替え');
    await hanako.click(/^メンバー/);
    await hanako.see('招待できる人はいません。');
    await admin.click('ユーザ管理');
    await admin.click('花子を停止');
    await admin.click('停止する');
    await admin.see('花子さんを停止しました');
    assert.equal(app.db.get('SELECT status FROM users WHERE id = 2').status, 'disabled');
    for (const browser of [admin, hanako]) assert.deepEqual(browser.errors, [], mode);
  }
});

test('UT-15 続きの投稿だけをまとめ、さかのぼった後のつなぎ目も正しい', async (t) => {
  const s = await openScene(t, { names: ['花子', '太郎'] });
  const [hanako, taro] = s.users;
  const noon = Date.parse('2026-12-20T12:00:00+09:00');
  const midnight = Date.parse('2026-12-21T00:00:00+09:00');
  s.app.db.run('UPDATE messages SET created_at = ?', noon - DAY);
  const cases = [
    [hanako, noon, false], // systemの直後
    [hanako, noon + 5 * MINUTE - 1000, true], // 4分59秒
    [hanako, noon + 10 * MINUTE - 1000, false], // ちょうど5分
    [taro, noon + 10 * MINUTE, false], // 別の人
    [s.admin, noon + 11 * MINUTE, false],
    [s.admin, noon + 12 * MINUTE, true], // 自分
    [hanako, midnight - 1000, false],
    [hanako, midnight + 1000, false], // 日付またぎ
  ];
  for (const [user, at] of cases) s.insert(user, at);
  s.insert(hanako, midnight + 2000, 'お知らせ', 'system');
  s.insert(hanako, midnight + 3000);
  await s.enter();
  await s.openChannel();
  const { browser } = s;
  const articles = () => browser.all('.message');
  await browser.until(() => articles().length === cases.length + 1, '投稿');
  assert.deepEqual(articles().map((el) => el.classList.contains('same')), [...cases.map((c) => c[2]), false]);
  const names = articles().map((el) => el.querySelector('p').textContent);
  assert.deepEqual(names, ['花子', '花子', '花子', '太郎', '自分', '自分', '花子', '花子', '花子']);
  assert.ok(articles().every((el) => Boolean(el.querySelector('.face')) === (!el.classList.contains('same') && !el.classList.contains('mine'))));
  assert.ok(articles().every((el) => el.querySelector('time')));

  // 50件の境目が、続きの途中にある場合とない場合
  for (const [gap, expected] of [[1000, true], [6 * MINUTE, false]]) {
    const room = await addChannel(s.admin, s.users, `境目${gap}`);
    for (let i = 0; i < 60; i++) s.insert(hanako, noon + i * 1000 + (i >= 10 ? gap : 0), `m${i}`, 'text', room.id);
    await s.openChannel(room.id);
    await browser.heading(`境目${gap}`);
    await browser.until(() => articles().length === 50, '50件');
    const joint = articles()[0];
    assert.ok(!joint.classList.contains('same'));
    await browser.click('以前のメッセージを読む');
    await browser.until(() => articles().length === 60, '60件');
    assert.equal(articles()[10], joint);
    assert.equal(joint.classList.contains('same'), expected);
    assert.equal(joint.querySelectorAll('.face').length, expected ? 0 : 1);
  }
});

test('UT-16 「ここから未読」が正しい場所に1つだけ出る', async (t) => {
  const s = await openScene(t);
  const { browser } = s;
  await s.enter();
  const open = async (name, fill) => {
    const room = await addChannel(s.admin, s.users, name);
    await fill(room);
    await s.openChannel(room.id);
    await browser.heading(name);
    const total = Math.min(50, s.app.db.get("SELECT count(*) AS n FROM messages WHERE channel_id = ? AND kind <> 'system'", room.id).n);
    await browser.until(() => browser.bubbles().length >= total - 1, '投稿');
    const marks = browser.all('.fresh');
    assert.ok(marks.length <= 1);
    return marks[0]?.nextElementSibling.querySelector('.bubble')?.textContent ?? null;
  };
  const send = async (user, room, ...bodies) => { for (const body of bodies) await user.sendText(room.id, body); };

  assert.equal(await open('0件', async (room) => { await send(s.user, room, 'a'); await send(s.admin, room, 'b'); }), null);
  assert.equal(await open('3件', async (room) => {
    await send(s.user, room, '読んだ');
    await s.admin.post(`/api/channels/${room.id}/read`, { messageId: 999_999 });
    await send(s.user, room, '未読1', '未読2', '未読3');
  }), '未読1');
  const [fresh] = browser.all('.fresh');
  assert.equal(fresh.textContent, 'ここから未読');
  assert.ok(!fresh.nextElementSibling.classList.contains('same')); // 区切りの後は続きにしない
  // 開いている間は動かず、消えない
  const id = Number(browser.window.location.hash.split('/').at(-1));
  await s.user.sendText(id, '後から');
  s.signal(id);
  await browser.see('後から');
  assert.deepEqual(browser.all('.fresh'), [fresh]);

  // 自分の投稿が混ざるとき(別の端末で投稿し、既読位置だけが前にある場合)
  assert.equal(await open('自分混じり', async (room) => {
    await send(s.user, room, '未読1');
    s.insert(s.admin, Date.now(), '自分', 'text', room.id);
    s.insert(s.user, Date.now(), 'お知らせ', 'system', room.id);
    await send(s.user, room, '未読2');
  }), '未読1');
  assert.equal(await open('ちょうど50件', async (room) => { await send(s.user, room, ...Array.from({ length: 50 }, (_, i) => `m${i}`)); }), 'm0');
  assert.equal(browser.document.querySelector('.messages').firstElementChild.className, 'day'); // 日付が先
  assert.equal(await open('51件', async (room) => { await send(s.user, room, ...Array.from({ length: 51 }, (_, i) => `m${i}`)); }), null);

  // 履歴と未読件数を取る間に1件届き、件数だけが新しいとき
  const original = browser.window.fetch;
  assert.equal(await open('行き違い', async (room) => {
    await send(s.user, room, '読んだ');
    await s.admin.post(`/api/channels/${room.id}/read`, { messageId: 999_999 });
    await send(s.user, room, '未読1', '未読2');
    browser.window.fetch = async (url, init) => {
      if (url !== `/api/channels/${room.id}`) return original(url, init);
      browser.window.fetch = original;
      await pause();
      await send(s.user, room, '行き違いの投稿');
      return original(url, init);
    };
  }), null);
  await browser.see('行き違いの投稿');
  assert.equal(browser.all('.fresh').length, 0);
});

test('UT-17 確認の板: 実行を選んだときだけ1回呼び、焦点が正しく動く', async (t) => {
  const s = await openScene(t);
  await s.enter();
  const { browser } = s;
  const { document, window } = browser;
  s.move('#/admin');
  const calls = () => browser.requests.filter((r) => r.url.endsWith('/disable')).length;
  const button = () => browser.all('button').find((el) => el.getAttribute('aria-label') === '花子を停止');
  const overlay = document.getElementById('overlay');
  const root = document.getElementById('app');
  const open = async () => {
    await browser.until(button, '停止のボタン');
    button().focus();
    button().click();
    await browser.until(() => overlay.querySelector('[role=alertdialog]'), '確認の板');
    assert.equal(document.activeElement.textContent, 'やめる');
    assert.ok(root.hasAttribute('inert'));
  };
  const press = (key, init = {}) => document.activeElement.dispatchEvent(
    new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }),
  );
  const closed = () => {
    assert.equal(overlay.children.length, 0);
    assert.ok(!root.hasAttribute('inert'));
  };

  await open();
  const board = overlay.querySelector('[role=alertdialog]');
  assert.equal(document.getElementById(board.getAttribute('aria-labelledby')).textContent, '花子さんを停止しますか?');
  assert.equal(document.getElementById(board.getAttribute('aria-describedby')).textContent, 'ID: user1。すぐに使えなくなります。');
  press('Tab', { shiftKey: true });
  assert.equal(document.activeElement.textContent, '停止する');
  press('Tab');
  assert.equal(document.activeElement.textContent, 'やめる');

  for (const cancel of [
    () => document.activeElement.click(),
    () => overlay.querySelector('.scrim').click(),
    () => press('Escape'),
  ]) {
    if (!overlay.children.length) await open();
    overlay.querySelector('.sheet').click(); // 板そのものを押しても閉じない
    assert.equal(overlay.children.length, 1);
    cancel();
    closed();
    assert.equal(document.activeElement, button());
    await pause(20);
    assert.ok(!button().disabled);
  }
  await open();
  s.move('#/settings');
  await browser.heading('設定');
  closed();
  await pause(20);
  assert.equal(calls(), 0);

  // 板を開いている間に相手の状態が変わったら、サーバの文を出す
  s.move('#/admin');
  await open();
  await s.admin.post(`/api/admin/users/${s.user.id}/disable`);
  overlay.querySelector('.risk').click();
  await browser.see('すでに状態が変わっています。');
  closed();
  assert.equal(calls(), 1);
  await browser.click('花子を再開');
  await browser.see('花子さんの利用を再開しました');

  await open();
  const run = overlay.querySelector('.risk');
  run.click();
  run.click();
  await browser.see('花子さんを停止しました');
  assert.equal(calls(), 2);
  await browser.until(() => browser.all('.off.lit').length === 1, '照らされた行');
  assert.equal(document.activeElement.tagName, 'H1'); // 押したボタンは行ごと消えた

  // 板を開いたままセッションが切れても、実行されない
  await browser.click('花子を再開');
  await open();
  s.app.db.run('DELETE FROM sessions WHERE user_id = ?', s.admin.id);
  browser.sources.at(-1).fail();
  await browser.see('もう一度ログインしてください');
  closed();
  assert.equal(calls(), 2);
  assert.deepEqual(browser.errors, []);
});

test('UT-18 画像の板: 開いて閉じても会話のまま。読み込みに失敗してもダウンロードは残る', async (t) => {
  const s = await openScene(t);
  await s.user.upload(s.id, 'x', { name: '写真.png', type: 'image/png' });
  await s.enter();
  await s.openChannel();
  const { browser } = s;
  const { document, window } = browser;
  const viewer = () => document.querySelector('.viewer');
  const hash = window.location.hash;
  const thumbnail = await browser.until(() => document.querySelector('button.image'), '画像');
  assert.equal(thumbnail.getAttribute('aria-label'), '写真.pngを大きく見る');
  let backs = 0;
  const back = window.history.back.bind(window.history);
  window.history.back = () => {
    backs++;
    back();
  };

  for (const close of [
    () => viewer().querySelector('[aria-label=閉じる]').click(),
    () => { viewer().querySelector('[aria-label=閉じる]').click(); viewer().querySelector('[aria-label=閉じる]').click(); },
    () => window.history.back(),
    () => document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
  ]) {
    thumbnail.focus();
    thumbnail.click();
    assert.ok(viewer());
    assert.equal(viewer().querySelector('img').getAttribute('src'), document.querySelector('.bubble img').getAttribute('src'));
    assert.equal(viewer().querySelector('a').getAttribute('aria-label'), '写真.pngをダウンロード');
    assert.equal(document.activeElement.getAttribute('aria-label'), '閉じる');
    assert.ok(document.getElementById('app').hasAttribute('inert'));
    close();
    await browser.until(() => !viewer(), '板が閉じた状態');
    await pause(20);
    assert.equal(backs, 1); // 続けて押しても、履歴を2つ戻らない
    backs = 0;
    assert.equal(window.location.hash, hash);
    assert.ok(thumbnail.isConnected); // 会話を作り直していない
    assert.equal(document.activeElement, thumbnail);
  }

  thumbnail.click();
  s.move('#/channels');
  await browser.heading('チャンネル');
  assert.equal(viewer(), null);
  await pause(20);
  assert.equal(backs, 0);
  assert.equal(window.location.hash, '#/channels'); // 切り替えで消すときは履歴を戻らない

  await s.openChannel();
  const image = await browser.until(() => document.querySelector('.bubble img'), '画像');
  image.dispatchEvent(new window.Event('error'));
  await browser.see('画像を表示できません');
  assert.ok(browser.all('a').some((el) => el.getAttribute('aria-label') === '写真.pngをダウンロード'));
});

test('UT-19 音声: 押すまで読み込まず、1つだけ再生し、画面を離れると止まる', async (t) => {
  const s = await openScene(t);
  for (const name of ['一.m4a', '二.webm']) await s.user.upload(s.id, 'x', { name, type: name.endsWith('webm') ? 'audio/webm' : 'audio/mp4' });
  await s.enter();
  const { browser } = s;
  const { document, window } = browser;
  const calls = [];
  let failNext = null;
  const media = window.HTMLMediaElement.prototype;
  const nameOf = (audio) => audio.closest('.file').querySelector('.file-name').textContent;
  media.play = async function play() {
    calls.push(`play ${nameOf(this)}`);
    if (failNext) {
      const err = Object.assign(new Error('x'), { name: failNext });
      failNext = null;
      throw err;
    }
    this.dispatchEvent(new window.Event('play'));
  };
  media.pause = function pauseAudio() {
    calls.push(`pause ${nameOf(this)}`);
    this.dispatchEvent(new window.Event('pause'));
  };
  media.load = function load() { calls.push(`load ${nameOf(this)}`); };
  const setTime = (audio, currentTime, duration) => {
    Object.defineProperties(audio, {
      currentTime: { configurable: true, writable: true, value: currentTime },
      duration: { configurable: true, value: duration },
    });
    audio.dispatchEvent(new window.Event('timeupdate'));
  };

  await s.openChannel();
  await browser.until(() => document.querySelectorAll('audio').length === 2, '音声');
  const [first, second] = document.querySelectorAll('audio');
  for (const audio of [first, second]) {
    assert.equal(audio.getAttribute('preload'), 'none');
    assert.ok(!audio.hasAttribute('controls'));
  }
  assert.deepEqual(calls, []);
  assert.equal(first.closest('.player').querySelector('.clock').textContent, '音声');

  await browser.click('一.m4aを再生');
  await browser.until(() => browser.all('button').some((el) => el.getAttribute('aria-label') === '一.m4aを一時停止'), '一時停止');
  const seek = first.closest('.player').querySelector('input');
  setTime(first, 3, 12);
  assert.equal(first.closest('.player').querySelector('.clock').textContent, '0:03 / 0:12');
  assert.equal(seek.value, '250');
  assert.equal(seek.getAttribute('aria-valuetext'), '0:03');
  assert.equal(seek.getAttribute('aria-label'), '一.m4aの再生位置');
  seek.value = '500';
  seek.dispatchEvent(new window.Event('input'));
  assert.equal(first.currentTime, 6);

  await browser.click('二.webmを再生');
  assert.deepEqual(calls, ['play 一.m4a', 'pause 一.m4a', 'play 二.webm']);
  assert.ok(browser.all('button').some((el) => el.getAttribute('aria-label') === '一.m4aを再生'));
  setTime(second, 65, Infinity); // 長さが分からない形式
  assert.equal(second.closest('.player').querySelector('.clock').textContent, '1:05');
  assert.equal(second.closest('.player').querySelector('input').disabled, true);
  second.dispatchEvent(new window.Event('ended'));
  await browser.click('二.webmを再生');
  await browser.click('二.webmを一時停止');

  failNext = 'AbortError'; // 始まる前に止めただけなら、失敗と言わない
  await browser.click('一.m4aを再生');
  await pause(20);
  assert.ok(!browser.text().includes('再生できません'));
  failNext = 'NotSupportedError';
  await browser.click('一.m4aを再生');
  await browser.see('再生できません。ダウンロードして開いてください。');
  await browser.click('一.m4aを再生');
  assert.deepEqual(calls.slice(-2), ['load 一.m4a', 'play 一.m4a']);

  calls.length = 0;
  s.move('#/channels');
  await browser.heading('チャンネル');
  assert.deepEqual(calls, ['pause 一.m4a']);
  await s.openChannel();
  s.move('#/channels');
  await browser.heading('チャンネル');
  assert.deepEqual(calls, ['pause 一.m4a']); // 再生していなければ何も呼ばない
  assert.deepEqual(browser.errors, []);
});

test('UT-20 パスワードの表示を切り替えても、入力とカーソルが残る', async (t) => {
  const app = await startApp(t);
  const browser = await openBrowser(t, app.base);
  await browser.fill('ID', 'admin');
  await browser.fill('パスワード', ADMIN_PASSWORD);
  const input = await browser.input('パスワード');
  const toggle = browser.all('button').find((el) => el.getAttribute('aria-label') === 'パスワードを表示');
  assert.equal(toggle.getAttribute('type'), 'button');
  assert.deepEqual([input.type, toggle.textContent, toggle.getAttribute('aria-pressed')], ['password', '表示', 'false']);
  input.focus();
  input.setSelectionRange(3, 5);
  toggle.click();
  assert.deepEqual([input.type, toggle.textContent, toggle.getAttribute('aria-pressed')], ['text', '隠す', 'true']);
  assert.equal(toggle.getAttribute('aria-label'), 'パスワードを表示');
  assert.deepEqual([input.value, input.selectionStart, input.selectionEnd], [ADMIN_PASSWORD, 3, 5]);
  assert.equal(browser.document.activeElement, input);

  // 画面を開き直すと隠れている
  await browser.click('利用を申請する');
  await browser.heading('利用の申請');
  await browser.click('戻る');
  await browser.heading('院内チャット');
  assert.equal((await browser.input('パスワード')).type, 'password');

  // Enterで送信されるのは「ログイン」で、切り替えのボタンではない
  await browser.fill('ID', 'admin');
  await browser.fill('パスワード', ADMIN_PASSWORD);
  const { form } = await browser.input('パスワード');
  const submits = [...form.querySelectorAll('button')].filter((el) => el.type === 'submit');
  assert.deepEqual(submits.map((el) => el.textContent), ['ログイン']);
  form.requestSubmit();
  assert.equal((await browser.input('パスワード')).type, 'password');
  await browser.heading('チャンネル');
});

test('UT-21 相手を選ぶ・外すを繰り返しても、チェック・札・件数・送る相手が一致する', async (t) => {
  const s = await openScene(t, { names: ['花子', '太郎', '次郎'], channels: 0 });
  await s.enter();
  const { browser } = s;
  setReducedMotion(browser.window, false);
  stackItems(browser.window);
  recordAnimate(browser.window);
  s.move('#/new');
  await browser.see('花子');
  const names = ['花子', '太郎', '次郎'];
  const label = (name) => [...browser.document.querySelectorAll('label.person')].find((el) => el.textContent.includes(name));
  const chips = () => browser.all('.route button').map((el) => el.textContent);
  const expected = new Set();
  const flip = (name) => (expected.has(name) ? expected.delete(name) : expected.add(name));
  const check = () => {
    assert.deepEqual(chips(), [...expected]); // 選んだ順
    for (const name of names) assert.equal(label(name).querySelector('input').checked, expected.has(name), name);
    assert.ok(browser.text().includes(expected.size ? `${expected.size}人を選択中` : '相手を選んでください'));
  };
  for (let i = 0; i < 20; i++) {
    const name = names[(i * 7) % 3];
    const chip = browser.all('.route button').find((el) => el.getAttribute('aria-label') === `${name}を外す`);
    if (chip && i % 2) {
      chip.click();
      assert.equal(browser.document.activeElement, await browser.input('相手'));
    } else {
      label(name).click();
    }
    flip(name);
    check();
  }
  for (const name of names) if (!expected.has(name)) { label(name).click(); flip(name); }
  check();
  assert.equal(browser.document.querySelector('.route .me').textContent, '自分');

  // 検索で隠れた人の選択が残る
  await browser.fill('相手', '花');
  assert.equal(browser.all('label.person').length, 1);
  assert.equal(chips().length, 3);
  await browser.click('太郎を外す');
  expected.delete('太郎');
  await browser.click('作成');
  await browser.until(() => browser.document.querySelector('.screen.room'), '会話');
  const sent = JSON.parse(browser.requests.find((r) => r.method === 'POST' && r.url === '/api/channels').body);
  const ids = Object.fromEntries(names.map((name, i) => [name, s.users[i].id]));
  assert.deepEqual(sent.memberIds, [...expected].map((name) => ids[name]));
});

test('UT-21 一覧の取り直しで選べなくなった人は、選択からも外れる', async (t) => {
  const s = await openScene(t, { names: ['花子', '太郎', '次郎'], channels: 0 });
  const [hanako, taro] = s.users;
  const room = await addChannel(s.admin, [hanako], '部屋');
  await s.enter();
  const { browser } = s;
  s.move(`#/channels/${room.id}/members`);
  await browser.pick('太郎');
  await browser.pick('次郎');
  await browser.see('2人を選択中');
  const kept = browser.all('label.person').find((el) => el.textContent.includes('次郎'));
  kept.querySelector('input').focus();
  await hanako.post(`/api/channels/${room.id}/members`, { userIds: [taro.id] });
  browser.sources.at(-1).emit('channels', {});
  await browser.see('参加者(3人)');
  await browser.see('1人を選択中');
  assert.deepEqual(browser.all('.route button').map((el) => el.textContent), ['次郎']);
  assert.ok(kept.isConnected && kept.querySelector('input').checked);
  assert.equal(browser.document.activeElement, kept.querySelector('input'));

  await browser.click('招待する');
  await browser.see('1人を招待しました');
  await browser.see('招待できる人はいません。');
  const lit = browser.all('.lit');
  assert.deepEqual(lit.map((el) => el.textContent), ['次次郎ID: user3']);
  assert.equal(browser.document.querySelector('.room-name').textContent, '部屋');
});

test('UT-22 送信に成功するまで吹き出しを出さず、失敗したら入力と理由を残す', async (t) => {
  const s = await openScene(t);
  await s.enter();
  await s.openChannel();
  const { browser } = s;
  const { window } = browser;
  const original = window.fetch;
  let release;
  window.fetch = async (url, init) => {
    if (init?.method === 'POST' && url.endsWith('/messages')) await new Promise((resolve) => { release = resolve; });
    return original(url, init);
  };
  await browser.fill('メッセージ', '連絡');
  browser.offline = true;
  await browser.click('送信');
  await browser.see('送信中…');
  assert.ok(browser.document.querySelector('.composer.sending'));
  assert.deepEqual(browser.bubbles(), []);
  release();
  await browser.see('送信できませんでした。通信できませんでした。');
  assert.deepEqual(browser.bubbles(), []);
  assert.ok(browser.document.querySelector('.draft-error.shake .broken'));
  assert.ok(!browser.document.querySelector('.composer.sending'));
  assert.equal((await browser.input('メッセージ')).value, '連絡');

  browser.offline = false;
  await browser.click('もう一度送る');
  await browser.until(() => release, '送信');
  release();
  await browser.until(() => browser.bubbles().length === 1, '吹き出し');
  assert.ok(browser.document.querySelector('.message.mine.came'));
  assert.ok(browser.document.querySelector('.send').classList.contains('sent'));
  assert.equal(count(s.app, 'messages'), 2);
  await browser.gone('送信できませんでした。');

  // 失敗の表示は、書き直したら消える
  window.fetch = original;
  await browser.fill('メッセージ', '次の連絡');
  browser.offline = true;
  await browser.click('送信');
  await browser.see('送信できませんでした。');
  await browser.fill('メッセージ', '書き直した連絡');
  await browser.gone('送信できませんでした。');
});

test('UT-23 ファイルの送信中は、見える文字で注意を出す', async (t) => {
  const s = await openScene(t);
  await s.enter();
  await s.openChannel();
  const { browser } = s;
  const original = browser.window.fetch;
  let release;
  browser.window.fetch = async (url, init) => {
    if (url.includes('/files?')) await new Promise((resolve) => { release = resolve; });
    return original(url, init);
  };
  await browser.attach('memo', '申し送り.txt', 'text/plain');
  await browser.see('申し送り.txt(4バイト)');
  assert.equal(browser.document.querySelector('.draft-file .kind').textContent, 'TXT');
  await browser.click('送信');
  await browser.see('ファイルを送信中です。終わるまで画面を閉じないでください。');
  const status = browser.all('.composer [role=status]').find((el) => el.textContent);
  assert.ok(!status.classList.contains('visually-hidden'));
  release();
  await browser.gone('ファイルを送信中です。');
  await browser.until(() => browser.bubbles().length === 1, '投稿');
  assert.ok(!browser.document.querySelector('.composer').textContent.includes('申し送り')); // 隠すだけでなく空にする

  await browser.attach('memo', 'やめるファイル.txt', 'text/plain');
  await browser.click('取り消す');
  await browser.gone('やめるファイル.txt');
});

test('UT-24 通信が切れて戻ると、帯が出て消え、変化がなければ何も変えない', async (t) => {
  const s = await openScene(t);
  await s.user.sendText(s.id, '最初');
  await s.enter();
  const { browser } = s;
  const { window, document } = browser;
  const refresh = () => window.dispatchEvent(new window.Event('online'));
  const banner = () => document.getElementById('offline');
  await browser.see('部屋1');
  for (const open of [async () => {}, () => s.openChannel()]) {
    await open();
    await browser.see('最初');
    await pause();
    assert.equal(banner().hidden, true);
    const changes = [];
    const observer = new window.MutationObserver((records) => changes.push(...records));
    observer.observe(document.querySelector('main'), { subtree: true, childList: true, attributes: true, characterData: true });
    browser.offline = true;
    refresh();
    await browser.until(() => !banner().hidden, '通信切れの帯');
    assert.ok(banner().querySelector('.broken'));
    browser.offline = false;
    refresh();
    await browser.until(() => banner().hidden, '帯が消えた状態');
    await pause();
    observer.disconnect();
    assert.deepEqual(changes, []);
  }
  browser.offline = true;
  refresh();
  await browser.until(() => !banner().hidden, '通信切れの帯');
  for (let i = 0; i < 5; i++) await s.user.sendText(s.id, `溜まった${i}`);
  browser.offline = false;
  refresh();
  await browser.until(() => browser.bubbles().length === 6, '溜まった分');
  assert.equal(browser.all('.came').length, 0);
  assert.equal(banner().hidden, true);
});

test('UT-25 画面の切り替えの向き', async (t) => {
  const s = await openScene(t);
  const { browser } = s;
  const direction = () => ['ahead', 'behind'].filter((name) => browser.document.querySelector('.screen').classList.contains(name)).join();
  const step = async (hash, heading, expected) => {
    s.move(hash);
    await browser.heading(heading);
    assert.equal(direction(), expected, hash);
  };
  await browser.input('ID'); // ログイン済みか分かるまでの画面が終わるのを待つ
  assert.equal(direction(), ''); // 起動直後
  await step('#/register', '利用の申請', 'ahead');
  await step('#/login', '院内チャット', 'behind');
  await s.enter();
  assert.equal(direction(), 'ahead');
  await step('#/settings', '設定', 'ahead');
  await step('#/admin', 'ユーザ管理', '');
  await step('#/channels', 'チャンネル', 'behind');
  await step(`#/channels/${s.id}`, '部屋1', 'ahead');
  await step(`#/channels/${s.id}/members`, 'メンバー', 'ahead');
  await step(`#/channels/${s.id}`, '部屋1', 'behind');
  await step('#/new', '新しいチャンネル', '');
  await browser.pick('花子');
  await browser.click('作成');
  await browser.heading('花子');
  assert.equal(direction(), 'ahead'); // 同じ深さでも、作成後は奥へ
  assert.ok(browser.document.querySelector('.screen.room.ahead'));

  s.app.db.run('DELETE FROM sessions WHERE user_id = ?', s.admin.id);
  browser.sources.at(-1).fail();
  await browser.see('もう一度ログインしてください');
  assert.equal(direction(), ''); // セッション切れ
  assert.ok(browser.document.querySelector('.note.info'));
  await s.enter();
  await browser.click('設定');
  await browser.click('ログアウト');
  await browser.heading('院内チャット');
  assert.equal(direction(), 'behind');
});

test('UT-25 作成の途中で別の画面へ移ったら、後から会話を開かない', async (t) => {
  const s = await openScene(t);
  await s.enter();
  const { browser } = s;
  s.move('#/new');
  await browser.pick('花子');
  const original = browser.window.fetch;
  let release;
  browser.window.fetch = async (url, init) => {
    if (init?.method === 'POST') await new Promise((resolve) => { release = resolve; });
    return original(url, init);
  };
  await browser.click('作成');
  await browser.until(() => release, '送信');
  const button = browser.all('button').find((el) => el.textContent === '作成');
  assert.ok(button.disabled && button.classList.contains('busy')); // 文字は変えない
  s.move('#/settings');
  await browser.heading('設定');
  release();
  await waitFor(() => count(s.app, 'channels') === 2);
  await pause();
  assert.equal(browser.window.location.hash, '#/settings');
});

test('UT-26 名前にHTMLを入れても、どこでも要素にならない', async (t) => {
  const evil = '<img src=x onerror="window.hacked=1">';
  const s = await openScene(t, { names: [evil, '普通の人'], channels: 0 });
  const room = await addChannel(s.admin, [s.user], evil);
  for (const [ext, type] of [['png', 'image/png'], ['m4a', 'audio/mp4'], ['txt', 'text/plain']]) {
    await s.user.upload(room.id, 'x', { name: `${evil}.${ext}`, type });
  }
  await s.enter();
  const { browser } = s;
  const { document, window } = browser;
  const check = () => {
    assert.equal(document.querySelectorAll('[onerror], body script, img[src="x"]').length, 0);
    assert.equal(window.hacked, undefined);
  };
  await browser.see(evil);
  assert.equal(document.querySelector('.stop').textContent, '<');
  check();
  s.move('#/new');
  await browser.pick(evil);
  assert.equal(document.querySelector('.route button').getAttribute('aria-label'), `${evil}を外す`);
  assert.equal(document.querySelector('.route button').textContent, evil);
  check();
  await s.openChannel(room.id);
  await browser.until(() => browser.bubbles().length === 3, '投稿');
  assert.ok(browser.all('[aria-label]').some((el) => el.getAttribute('aria-label') === `${evil}.m4aを再生`));
  check();
  await browser.click(`${evil}.pngを大きく見る`);
  assert.equal(document.querySelector('.viewer p').textContent, `${evil}.png`);
  check();
  s.move(`#/channels/${room.id}/members`);
  await browser.see('参加者(2人)');
  assert.equal(document.querySelector('.room-name').textContent, evil);
  check();
  s.move('#/admin');
  await browser.click(`${evil}を停止`);
  assert.equal(document.getElementById('ask-title').textContent, `${evil}さんを停止しますか?`);
  check();
});

test('UT-30 読み込み中、失敗、0件、停止中の表示がある', async (t) => {
  const s = await openScene(t, { names: ['花子', '太郎'], channels: 0 });
  await s.enter();
  const { browser } = s;
  const { document } = browser;
  await browser.see('まだチャンネルがありません。');
  assert.ok(document.querySelector('.empty-art'));

  // 0件から1件目が届くと、一覧に変わる
  const room = await addChannel(s.user, [s.admin, s.users[1]], '最初の部屋');
  browser.sources.at(-1).emit('channels', {});
  await browser.see('最初の部屋');
  assert.ok(!document.querySelector('.empty-art'));

  const original = browser.window.fetch;
  for (const hash of ['#/channels', '#/new', '#/admin', `#/channels/${room.id}`, `#/channels/${room.id}/members`]) {
    s.move('#/settings');
    await browser.heading('設定');
    let release;
    browser.window.fetch = async (...args) => {
      await new Promise((resolve) => { release = resolve; });
      return original(...args);
    };
    s.move(hash);
    await browser.see('読み込み中…');
    assert.ok(document.querySelector('.loading[role=status]'), hash);
    browser.window.fetch = original;
    browser.offline = true;
    release();
    await pause(20);
    browser.offline = false;
  }

  browser.offline = true;
  for (const hash of ['#/channels', '#/new', '#/admin', `#/channels/${room.id}`, `#/channels/${room.id}/members`]) {
    s.move(hash);
    await browser.see('もう一度読み込む');
    assert.equal(document.querySelector('.empty [role=alert]').textContent, '通信できませんでした。電波の状態を確認して、もう一度お試しください。');
  }
  browser.offline = false;
  await browser.click('もう一度読み込む');
  await browser.see('参加者(3人)');

  await s.admin.post(`/api/admin/users/${s.users[1].id}/disable`);
  browser.window.dispatchEvent(new browser.window.Event('online'));
  await browser.see('停止中');
  assert.ok(document.querySelector('.on-line .off .tag'));
  assert.deepEqual(browser.errors, []);
});

test('UT-30 却下した申請の折りたたみは、一覧を作り直しても開いたまま', async (t) => {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const rejected = await apply(app, 'kyakka', '却下子');
  await admin.post(`/api/admin/users/${rejected}/reject`);
  await addUser(app, admin, 'hanako', '花子');
  const browser = await openBrowser(t, app.base);
  await browser.login('admin', ADMIN_PASSWORD);
  await browser.click('ユーザ管理');
  const details = await browser.until(() => browser.document.querySelector('details'), '折りたたみ');
  details.open = true;
  await pause(20);
  await apply(app, 'machi', '待子');
  browser.window.dispatchEvent(new browser.window.Event('online'));
  await browser.gone('申請(0件)');
  assert.notEqual(browser.document.querySelector('details'), details);
  assert.equal(browser.document.querySelector('details').open, true);
});
