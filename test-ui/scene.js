import { addChannel, addUser, ADMIN_PASSWORD, loginAdmin, startApp } from '../test/helpers.js';
import { openBrowser } from './browser.js';

// 管理者でログインした画面と、APIから動かせる相手を用意する
export async function openScene(t, { names = ['花子'], channels = 1 } = {}) {
  const app = await startApp(t);
  const admin = await loginAdmin(app);
  const users = [];
  for (const [i, name] of names.entries()) users.push(await addUser(app, admin, `user${i + 1}`, name));
  const rooms = [];
  for (let i = 1; i <= channels; i++) rooms.push(await addChannel(admin, users, `部屋${i}`));
  const browser = await openBrowser(t, app.base);
  const scene = {
    app, admin, users, rooms, browser, user: users[0], id: rooms[0]?.id,
    enter: () => browser.login('admin', ADMIN_PASSWORD),
    move: (hash) => { browser.window.location.hash = hash; },
    async openChannel(id = scene.id) {
      scene.move(`#/channels/${id}`);
      await browser.until(() => browser.document.querySelector('.messages')?.isConnected, '会話');
    },
    // SSEの合図を画面に届ける
    signal: (id = scene.id) => browser.sources.at(-1).emit('message', { channelId: id }),
    // 投稿を、日時を指定してDBに直接入れる
    insert(user, createdAt, body = 'x', kind = 'text', id = scene.id) {
      const { lastInsertRowid } = app.db.run(
        'INSERT INTO messages (channel_id, user_id, kind, body, client_key, created_at) VALUES (?, ?, ?, ?, NULL, ?)',
        id, user.id, kind, body, createdAt,
      );
      return Number(lastInsertRowid);
    },
  };
  return scene;
}

// 少し待って、起きるはずのないことが起きないのを確かめるとき用
export const pause = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

// 動かした記録を残すanimate。finishedは決して終わらない。
export function recordAnimate(window) {
  const calls = [];
  window.Element.prototype.animate = function animate(frames, options) {
    const record = { element: this, frames, options, cancelled: false };
    calls.push(record);
    return { finished: new Promise(() => {}), cancel() { record.cancelled = true; } };
  };
  return calls;
}

export function setReducedMotion(window, reduced) {
  window.matchMedia = (query) => ({ matches: query.includes('reduce') && reduced, media: query });
}

// jsdomは配置を計算しないので、一覧の子を縦に並んでいるとみなして位置を返す
export function stackItems(window, height = 80) {
  window.Element.prototype.getBoundingClientRect = function rect() {
    const i = this.parentNode ? [...this.parentNode.children].indexOf(this) : 0;
    return { left: 0, top: i * height, right: 100, bottom: (i + 1) * height, width: 100, height };
  };
}

// 会話の高さを、投稿1件50pxとして計算する。scrollToの滑らかな移動は、finish()を呼ぶまで着かない。
export function measureLog(window) {
  const log = window.document.querySelector('.log');
  const state = { log, smooth: [], top: 0 };
  Object.defineProperties(log, {
    clientHeight: { configurable: true, get: () => 400 },
    scrollHeight: { configurable: true, get: () => 200 + log.querySelectorAll('.message').length * 50 },
    scrollTop: {
      configurable: true,
      get: () => state.top,
      set: (value) => { state.scroll(value); },
    },
  });
  const bottom = () => Math.max(0, log.scrollHeight - 400);
  state.scroll = (value) => {
    state.top = Math.min(Math.max(0, value), bottom());
    log.dispatchEvent(new window.Event('scroll'));
  };
  state.bottom = bottom;
  log.scrollTo = (options) => state.smooth.push(options);
  return state;
}
