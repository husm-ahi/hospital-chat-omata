import { addChannel, addUser, ADMIN_PASSWORD, loginAdmin, startApp } from '../test/helpers.js';
import { openBrowser } from './browser.js';

// 管理者でログインした画面と、APIから動かせる相手を用意する
export async function openScene(t, { names = ['花子'], channels = 1, options } = {}) {
  const app = await startApp(t, { options });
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

// 会話の配置を計算する。履歴の見える高さは400px、投稿は1件50px(「長い」で始まる投稿は900px)、
// ほかの行は30px、「以前のメッセージを読む」の場所が100px。
// scrollToの滑らかな移動は記録だけして動かさない。
export function measureLog(window) {
  const log = window.document.querySelector('.log');
  const state = { log, smooth: [], top: 0, viewHeight: 400 };
  const heightOf = (element) => {
    if (!element.classList.contains('message')) return 30;
    return element.querySelector('.bubble').textContent.startsWith('長い') ? 900 : 50;
  };
  const rows = () => [...log.querySelector('.messages').children];
  const total = (elements) => elements.reduce((sum, element) => sum + heightOf(element), 100);
  Object.defineProperties(log, {
    clientHeight: { configurable: true, get: () => state.viewHeight },
    scrollHeight: { configurable: true, get: () => total(rows()) },
    scrollTop: { configurable: true, get: () => state.top, set: (value) => state.scroll(value) },
  });
  window.Element.prototype.getBoundingClientRect = function rect() {
    if (this === log) return { left: 0, top: 0, bottom: state.viewHeight };
    const all = rows();
    const at = all.indexOf(this);
    return { left: 0, top: at < 0 ? 0 : total(all.slice(0, at)) - state.top };
  };
  state.bottom = () => Math.max(0, log.scrollHeight - state.viewHeight);
  state.scroll = (value) => {
    const next = Math.min(Math.max(0, value), state.bottom());
    if (next === state.top) return;
    state.top = next;
    log.dispatchEvent(new window.Event('scroll'));
  };
  log.scrollTo = (options) => state.smooth.push(options);
  // onは指が触れ始めた要素、touchesは画面に残っている指が触れ始めた要素の一覧(数なら、どれも会話の履歴)
  state.touch = (type, touches = 0, on = log) => {
    const targets = Array.isArray(touches) ? touches : Array(touches).fill(log);
    const event = Object.assign(new window.Event(type, { bubbles: true }), {
      touches: targets.map((target) => ({ target })),
    });
    on.dispatchEvent(event);
  };
  return state;
}

// 会話の画面を開く前に仕掛けておき、部品ができた瞬間から配置を計算する
export function measureOnOpen(window) {
  const holder = { state: null };
  const { replaceChildren } = window.Element.prototype;
  window.Element.prototype.replaceChildren = function patched(...nodes) {
    replaceChildren.apply(this, nodes);
    if (this.classList?.contains('log') && this.querySelector('.messages') && holder.state?.log !== this) {
      holder.state = measureLog(window);
    }
  };
  return holder;
}
