'use strict';

// 院内チャットの画面。ビルドなしの通常スクリプト。
// 利用者の入力は必ずtextContentで表示する(HTMLとして解釈させない)。
// 見た目と動きの決まりは docs/UI設計書.md。
(() => {
  const PAGE_SIZE = 50;
  const POLL_INTERVAL = 30_000;
  const RECONNECT_DELAY = 5000;
  const NEAR_BOTTOM = 100;
  const SAME_WITHIN = 5 * 60_000; // これより短い間隔の同じ人の投稿は、ひと続きに見せる
  const LIVELY_MAX = 3; // 一度に届いたのがこの件数までなら、動きを付ける
  const GLIDE_TIME = 650; // 滑らかなスクロールが終わったとみなすまでの時間
  const SETTLE_TIME = 150; // 指を離した後、勢いで流れるのが終わったとみなすまでの時間
  const UNREAD_PAGES = 20; // 「未読N件へ」で、一度にさかのぼる回数の上限
  const CLICK_WAIT = 350; // 指を離してから、遅れて届くclickを待つ時間
  const HOLD_MAX = 3000; // 一覧の並びを保留する時間の上限
  const SEEK_STEP = 5; // 音声の位置を、矢印で動かす秒数

  const root = document.getElementById('app');
  const overlay = document.getElementById('overlay');

  let me = null; // ログイン中の自分。未ログインならnull
  let maxUploadBytes = 0;
  let notice = ''; // ログイン画面に一度だけ出す文
  let view = null; // 表示中の画面 { alive, refresh, onMessage, onChannels, onDestroy }

  // ---------------------------------------------------------------- 部品

  function build(element, attrs, children) {
    for (const [name, value] of Object.entries(attrs)) {
      if (value === undefined || value === null || value === false) continue;
      if (name.startsWith('on')) element.addEventListener(name.slice(2).toLowerCase(), value);
      else element.setAttribute(name, value === true ? '' : String(value));
    }
    element.append(...children.flat().filter((child) => child !== null && child !== undefined));
    return element;
  }
  // 要素を作る。文字列の子はテキストになる。onXxxはイベント、それ以外は属性。
  const h = (tag, attrs = {}, ...children) => build(document.createElement(tag), attrs, children);
  const svg = (tag, attrs, ...children) =>
    build(document.createElementNS('http://www.w3.org/2000/svg', tag), attrs, children);
  const classes = (...names) => names.filter(Boolean).join(' ');

  const ICONS = {
    back: ['M15 5l-7 7 7 7'],
    plus: ['M12 5v14', 'M5 12h14'],
    send: ['M12 20V5', 'M5.5 11.5L12 5l6.5 6.5'],
    people: ['M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z', 'M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6',
      'M16 4.4a3.5 3.5 0 0 1 0 6.3', 'M18.5 14.6c1.9.9 3 2.8 3 5.4'],
    tune: ['M4 8h9', 'M19 8h1', 'M4 16h1', 'M11 16h9', 'M16 5.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5z',
      'M8 13.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5z'],
    clip: ['M19.5 11.5l-7.6 7.6a4.8 4.8 0 0 1-6.8-6.8l8-8a3.2 3.2 0 0 1 4.6 4.6l-7.9 7.8a1.6 1.6 0 0 1-2.3-2.3l7-6.9'],
    check: ['M5 12.5l4.5 4.5L19 7.5'],
    cross: ['M6 6l12 12', 'M18 6L6 18'],
    play: ['M8 5.5v13l10.5-6.5z'],
    pause: ['M8 6v12', 'M16 6v12'],
    down: ['M12 5v14', 'M6 13l6 6 6-6'],
  };
  const path = (d) => svg('path', { d });
  const iconBox = (...children) => svg('svg', { class: 'i', viewBox: '0 0 24 24', 'aria-hidden': 'true' }, ...children);
  const icon = (name) => iconBox(...ICONS[name].map(path));
  const downloadIcon = () => iconBox(
    svg('g', { class: 'arrow' }, path('M12 4v11'), path('M7 10.5l5 5 5-5')), path('M5 20h14'),
  );

  const hiddenText = (text) => h('span', { class: 'visually-hidden' }, text);
  const firstChar = (text) => [...text.trim()][0] ?? '?';
  const face = (name) => h('span', { class: 'face', 'aria-hidden': 'true' }, firstChar(name));
  const brokenLine = () => h('span', { class: 'broken', 'aria-hidden': 'true' });
  const doneNote = (text) => h('p', { class: 'note', role: 'status' }, icon('check'), h('span', {}, text));

  // チャンネルの色。idだけで決まるので、誰の画面でも同じになる。
  const lineOf = (channelId) => `line-${(channelId - 1) % 6}`;

  let fieldCount = 0;
  function field(label, attrs, hint) {
    const id = `field-${++fieldCount}`;
    const hintId = hint ? `${id}-hint` : null;
    const input = h('input', { id, 'aria-describedby': hintId, ...attrs });
    const row = h('div', { class: 'field' },
      h('label', { for: id }, label),
      attrs.type === 'password' ? withToggle(label, input) : input,
      hint ? h('p', { class: 'hint', id: hintId }, hint) : null);
    return { row, input };
  }

  // パスワードの表示を切り替えるボタンを付ける
  function withToggle(label, input) {
    const toggle = h('button', {
      type: 'button', 'aria-pressed': 'false', 'aria-label': `${label}を表示`,
      onMousedown: (event) => event.preventDefault(), // 入力欄の焦点を動かさない
      onClick: () => {
        const { selectionStart, selectionEnd } = input;
        const show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        input.setSelectionRange(selectionStart, selectionEnd);
        toggle.textContent = show ? '隠す' : '表示';
        toggle.setAttribute('aria-pressed', String(show));
      },
    }, '表示');
    return h('span', { class: 'with-toggle' }, input, toggle);
  }

  const loginIdAttrs = {
    type: 'text', required: true, autocomplete: 'username', autocapitalize: 'none',
    autocorrect: 'off', spellcheck: 'false', maxlength: 64,
  };

  function setBusy(button, busy) {
    button.disabled = busy;
    button.classList.toggle('busy', busy);
  }

  // 送信中はボタンを止め、失敗したら理由を出すフォーム
  function form(buttonText, fields, onSubmit) {
    const error = h('p', { class: 'error', role: 'alert' });
    const button = h('button', { type: 'submit', class: 'primary wide' }, buttonText);
    return h('form', {
      class: 'form',
      novalidate: true,
      onSubmit: async (event) => {
        event.preventDefault();
        if (button.disabled) return;
        setBusy(button, true);
        error.textContent = '';
        try {
          await onSubmit();
        } catch (err) {
          error.textContent = err.message;
          replay(error, 'shake');
        } finally {
          setBusy(button, false);
        }
      },
    }, ...fields, error, button);
  }

  // ---------------------------------------------------------------- 動き
  //
  // 処理は動きを待たない。先に最終状態のDOMを作り、そこへ動きを重ねる。

  // 動きを減らす設定か。使用中に変わっても従うよう、動かす直前に毎回調べる。
  const calm = () => typeof matchMedia !== 'function' || matchMedia('(prefers-reduced-motion: reduce)').matches;

  // CSSの動きを最初からやり直す
  function replay(element, name) {
    element.classList.remove(name);
    void element.offsetWidth;
    element.classList.add(name);
  }

  // 並びが変わる前後の位置を測り、差の分だけ動かす。
  // 前の動きの途中なら、いま見えている位置から続ける。
  const moving = new WeakMap(); // 要素 → 動いているAnimation
  function moveItems(list, duration, change) {
    const before = new Map([...list.children].map((item) => [item, item.getBoundingClientRect()]));
    for (const item of list.children) {
      moving.get(item)?.cancel?.();
      moving.delete(item);
    }
    change();
    if (calm() || typeof list.animate !== 'function') return;
    for (const item of list.children) {
      const from = before.get(item);
      if (!from) continue;
      const to = item.getBoundingClientRect();
      const [x, y] = [from.left - to.left, from.top - to.top];
      if (!x && !y) continue;
      moving.set(item, item.animate(
        [{ transform: `translate(${x}px, ${y}px)` }, { transform: 'none' }],
        { duration, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' },
      ));
    }
  }

  // 子をitemsの並びにする。焦点のある項目は動かさない(DOMの中で動かすと焦点が外れるため)。
  function arrange(list, items) {
    for (const child of [...list.children]) if (!items.includes(child)) child.remove();
    if (items.every((item, i) => list.children[i] === item)) return;
    const at = items.findIndex((item) => item.parentNode === list && item.contains(document.activeElement));
    if (at < 0) {
      list.append(...items);
      return;
    }
    items[at].before(...items.slice(0, at));
    items[at].after(...items.slice(at + 1));
  }

  // ---------------------------------------------------------------- 画面の枠

  let entering = ''; // 次に出す画面の動きの向き: 'ahead' | 'behind' | ''

  // 見出しと本文からなる画面を表示する。kindは枠に付けるクラス。
  function screen(title, { back, actions = [], kind = '', gate } = {}, ...content) {
    const heading = h('h1', { tabindex: '-1' }, gate ? gate.title : title);
    root.replaceChildren(h('div', { class: classes('screen', kind, entering) },
      gate
        ? h('header', { class: 'gate' }, gate.art, heading)
        : h('header', { class: 'bar' },
          back ? h('a', { href: back, 'aria-label': '戻る' }, icon('back')) : null, heading, ...actions),
      h('p', { class: 'offline', role: 'status', id: 'offline', hidden: true },
        brokenLine(), '通信が途切れています。つながると自動で更新します。'),
      h('main', { class: gate ? 'gate-form' : null }, ...content)));
    entering = '';
    setDocumentTitle(title);
    document.documentElement.scrollTop = 0;
    heading.focus({ preventScroll: true });
    return heading;
  }

  function setDocumentTitle(title) {
    document.title = title === '院内チャット' ? title : `${title} - 院内チャット`;
  }

  const offlineBanner = () => document.getElementById('offline');

  function setOffline(offline) {
    const banner = offlineBanner();
    if (!banner) return;
    const recovered = !banner.hidden && !offline;
    banner.hidden = !offline;
    if (recovered) retryImages();
  }

  // 最初の読み込み。失敗したら理由と再試行のボタンを出す。
  // 画面の中身を置き換えるので、「前と同じなら描かない」ための記憶をctx.forgetで消す。
  async function load(ctx, container, run) {
    ctx.forget?.();
    container.replaceChildren(h('div', { class: 'loading', role: 'status' },
      h('i', { 'aria-hidden': 'true' }), '読み込み中…'));
    try {
      await run();
    } catch (err) {
      if (!ctx.alive) return;
      ctx.forget?.();
      container.replaceChildren(h('div', { class: 'empty' },
        h('p', { class: 'error', role: 'alert' }, err.message),
        h('p', { class: 'center' },
          h('button', { type: 'button', onClick: () => load(ctx, container, run) }, 'もう一度読み込む'))));
    }
  }

  // 同時に2本走らせない。実行中に呼ばれたら、終わってからもう一度だけ実行する。
  function singleFlight(run) {
    let running = null;
    let again = false;
    return () => {
      if (running) {
        again = true;
        return running;
      }
      running = (async () => {
        try {
          do {
            again = false;
            await run();
          } while (again);
        } finally {
          running = null;
        }
      })();
      return running;
    };
  }

  // 裏での更新。失敗しても画面は残し、通信が切れていることだけを知らせる。
  function backgroundRefresh(ctx, run) {
    return singleFlight(async () => {
      if (!ctx.alive) return;
      try {
        await run();
        if (ctx.alive) setOffline(false);
      } catch (err) {
        if (ctx.alive && err.status === 0) setOffline(true);
      }
    });
  }

  const timeZone = 'Asia/Tokyo';
  const formats = {
    time: new Intl.DateTimeFormat('ja-JP', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
    day: new Intl.DateTimeFormat('ja-JP', { timeZone, year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' }),
    short: new Intl.DateTimeFormat('ja-JP', { timeZone, month: 'numeric', day: 'numeric' }),
    full: new Intl.DateTimeFormat('ja-JP', {
      timeZone, year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }),
  };
  const dayOf = (time) => formats.day.format(time);
  const shortTime = (time) => (dayOf(time) === dayOf(Date.now()) ? formats.time : formats.short).format(time);

  function formatSize(bytes) {
    if (bytes < 1024) return `${bytes}バイト`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
  }

  // HTTPではcryptoの一部の機能が使えないため、乱数から組み立てる
  const newKey = () => Array.from(
    crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0'),
  ).join('');

  // ---------------------------------------------------------------- 重ねて出す板

  let closeBoard = null; // 開いている板を、何も実行せずに閉じる関数

  // #overlayに板を出す。戻り値は閉じる関数。triggerは、閉じたときに焦点を戻す要素。
  function openBoard(board, { trigger, focusOn, onEscape, onClose }) {
    closeBoard?.();
    root.setAttribute('inert', '');
    overlay.replaceChildren(board);
    focusOn.focus();
    // 板の文字を押して焦点が外れた後でも効くよう、板の外で受け取る
    const onKeydown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onEscape();
      } else if (event.key === 'Tab') {
        const stops = [...board.querySelectorAll('button, a')];
        const at = stops.indexOf(document.activeElement);
        const next = at < 0 ? stops[0]
          : event.shiftKey && at === 0 ? stops.at(-1)
            : !event.shiftKey && at === stops.length - 1 ? stops[0] : null;
        if (!next) return;
        event.preventDefault();
        next.focus();
      }
    };
    document.addEventListener('keydown', onKeydown);
    const close = () => {
      if (closeBoard !== close) return;
      closeBoard = null;
      document.removeEventListener('keydown', onKeydown);
      overlay.replaceChildren();
      root.removeAttribute('inert');
      (trigger.isConnected ? trigger : root.querySelector('h1'))?.focus({ preventScroll: true });
      onClose();
    };
    closeBoard = close;
    return close;
  }

  // 確認の板。実行を選んだときだけtrueを返す。
  function ask(trigger, { title, detail, yes }) {
    return new Promise((resolve) => {
      let answer = false;
      const no = h('button', { type: 'button', onClick: () => close() }, 'やめる');
      const run = h('button', {
        type: 'button',
        class: 'risk',
        onClick: () => {
          answer = true;
          close();
        },
      }, yes);
      const board = h('div', { class: 'scrim', onClick: (event) => { if (event.target === board) close(); } },
        h('div', {
          class: 'sheet', role: 'alertdialog', 'aria-modal': 'true',
          'aria-labelledby': 'ask-title', 'aria-describedby': 'ask-detail',
        },
        h('h2', { id: 'ask-title' }, title),
        h('p', { class: 'hint', id: 'ask-detail' }, detail),
        h('div', { class: 'buttons' }, no, run)));
      const close = openBoard(board, {
        trigger, focusOn: no, onEscape: () => close(), onClose: () => resolve(answer),
      });
    });
  }

  // 画像を大きく見る板。端末の「戻る」でも閉じられるよう、履歴を1つ足しておく。
  let closeViewer = null;
  function openViewer(trigger, file) {
    let leaving = false;
    const leave = () => {
      if (leaving) return; // 続けて押されても、履歴を2つ戻らない
      leaving = true;
      history.back(); // popstateで板を消す
    };
    const cross = h('button', { type: 'button', class: 'round', 'aria-label': '閉じる', onClick: leave }, icon('cross'));
    const board = h('div', { class: 'viewer', role: 'dialog', 'aria-modal': 'true', 'aria-label': file.name },
      h('header', {}, h('p', {}, file.name), downloadLink(file), cross),
      h('img', { src: inlineUrl(file), alt: file.name }));
    history.pushState({ viewer: true }, '');
    closeViewer = openBoard(board, {
      trigger, focusOn: cross, onEscape: leave, onClose: () => { closeViewer = null; },
    });
  }

  // ---------------------------------------------------------------- 通信

  class ApiError extends Error {
    constructor(status, message) {
      super(message);
      this.status = status; // 0は、応答を受け取れなかったことを表す
    }
  }

  const NOTICES = {
    session_changed: '別の人がログインしたため、この画面を閉じました。もう一度ログインしてください',
  };

  async function request(method, url, options = {}) {
    const user = me;
    let response;
    let data = null;
    try {
      response = await fetch(url, {
        method, credentials: 'same-origin', ...options,
        headers: {
          ...options.headers,
          ...(method === 'GET' ? {} : { 'X-Requested-With': 'innai-chat' }),
          // この画面が誰のものかを伝える。同じブラウザで別の人がログインしていたら、サーバが断る。
          ...(user ? { 'X-User-Id': String(user.id) } : {}),
        },
      });
      if (response.status !== 204) data = await response.json();
    } catch {
      if (!response || response.ok) {
        throw new ApiError(0, '通信できませんでした。電波の状態を確認して、もう一度お試しください。');
      }
    }
    if (response.ok) return data;
    if (response.status === 401 && user && me === user) sessionExpired(data?.error?.code);
    throw new ApiError(response.status, data?.error?.message ?? 'サーバーで問題が起きました。時間をおいてもう一度お試しください。');
  }

  const get = (url) => request('GET', url);
  const post = (url, json) => request('POST', url, json === undefined ? {} : {
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(json),
  });

  function sessionExpired(code) {
    me = null;
    stopEvents();
    closeBoard?.();
    notice = Object.hasOwn(NOTICES, code) ? NOTICES[code] : 'もう一度ログインしてください';
    go('/login', '');
  }

  // ---------------------------------------------------------------- 自動更新

  let source = null;
  let reconnectTimer = null;

  function startEvents() {
    stopEvents();
    if (typeof EventSource !== 'function') return; // 30秒ごとの更新だけで動く
    const current = new EventSource(`/api/events?user=${me.id}`);
    source = current;
    // つながるまでの間に変わった分を取り直す
    current.addEventListener('open', refreshView);
    current.addEventListener('message', (event) => view?.onMessage?.(JSON.parse(event.data).channelId));
    current.addEventListener('channels', () => view?.onChannels?.());
    current.addEventListener('error', async () => {
      // 2 = CLOSED。それ以外はブラウザが自動でつなぎ直す。
      if (current.readyState !== 2 || source !== current) return;
      source = null;
      try {
        await get('/api/me'); // 401ならログイン画面へ移る
      } catch { /* 通信できないだけなら、下でつなぎ直す */ }
      if (me && !source) reconnectTimer = setTimeout(startEvents, RECONNECT_DELAY);
    });
  }

  function stopEvents() {
    clearTimeout(reconnectTimer);
    source?.close();
    source = null;
  }

  // 画面が隠れている間に届いた分には、戻ったときも動きを付けない。
  // 戻ってから始めた取り直しが1回終わるまでを「隠れていた」とみなす。
  let wasHidden = false;
  const isHidden = () => document.visibilityState === 'hidden';

  // 内容を取り直してapplyに渡す。2つ目の引数は、動きを付けてよいか。
  async function fetchThen(fetchData, apply) {
    const hiddenAtStart = isHidden();
    const result = await fetchData();
    apply(result, !hiddenAtStart && !wasHidden && !isHidden());
    if (!hiddenAtStart) wasHidden = false;
  }

  function refreshView() {
    if (me && !isHidden()) view?.refresh?.();
  }

  function onOnline() {
    // 通信切れの帯が出ていれば、取り直しが成功して帯が消えるときに読み直す
    if (offlineBanner()?.hidden) retryImages();
    refreshView();
  }

  // 画面が戻ったときに、まだ自分のセッションかを確かめる。取り直しをしない画面でも、
  // 前の人の表示を残さないようにするため。違えばrequestがログイン画面へ移す。
  let confirming = null;
  function confirmSession() {
    if (!me) return;
    confirming ??= get('/api/me').catch(() => {}).finally(() => { confirming = null; });
  }

  function onVisibilityChange() {
    if (isHidden()) {
      wasHidden = true;
      return;
    }
    confirmSession();
    refreshView();
  }

  function onPageShow(event) {
    if (event.persisted) confirmSession(); // 履歴から、前の表示のまま復元された
  }

  // ---------------------------------------------------------------- 画面の切り替え

  let shownDepth = null; // 表示中の画面の深さ。まだ何も出していなければnull
  let forcedEntering = null; // 深さによらず、次の切り替えに使う向き

  function depthOf(path) {
    if (path === '/login') return 0;
    if (path === '/register' || path === '/channels') return 1;
    return path.endsWith('/members') ? 3 : 2;
  }

  function go(path, direction = null) {
    forcedEntering = direction;
    if (location.hash === `#${path}`) route();
    else location.replace(`#${path}`);
  }

  function route() {
    const path = location.hash.replace(/^#/, '') || '/';
    if (!me && path !== '/login' && path !== '/register') return go('/login', forcedEntering);
    if (me && ['/', '/login', '/register'].includes(path)) return go('/channels', forcedEntering);

    const channel = /^\/channels\/([1-9]\d*)(\/members)?$/.exec(path);
    const views = {
      '/login': loginView,
      '/register': registerView,
      '/channels': channelsView,
      '/new': newChannelView,
      '/settings': settingsView,
      '/admin': me?.role === 'admin' ? adminView : null,
    };
    const named = Object.hasOwn(views, path) ? views[path] : null; // #__proto__ などを引かない
    const build = channel ? (channel[2] ? membersView : channelView) : named;
    if (!build) return go('/channels', forcedEntering);

    const depth = depthOf(path);
    const byDepth = shownDepth === null || depth === shownDepth ? '' : depth > shownDepth ? 'ahead' : 'behind';
    entering = forcedEntering ?? byDepth;
    forcedEntering = null;
    shownDepth = depth;
    show(build, channel ? Number(channel[1]) : undefined);
  }

  function show(build, ...args) {
    closeBoard?.();
    stopAudio();
    failedImages.clear();
    if (view) {
      view.alive = false;
      view.onDestroy?.();
    }
    view = { alive: true };
    build(view, ...args);
  }

  // ---------------------------------------------------------------- ログインと申請

  let greeted = false; // ログインしてから、チャンネル一覧を一度でも出したか

  async function enter() {
    const result = await get('/api/me');
    // 別の人がログインしたら、前の人の書きかけを見せない
    if (draftOwner !== result.user.id) drafts.clear();
    draftOwner = result.user.id;
    me = result.user;
    maxUploadBytes = result.maxUploadBytes;
    greeted = false;
    startEvents();
  }

  // 1つの入口から、6本の線がそれぞれの部屋へ向かう絵
  function gateArt() {
    const ends = [322, 250, 350, 286, 344, 232];
    return svg('svg', { viewBox: '0 0 390 286', 'aria-hidden': 'true' }, ends.map((end, i) => {
      const x = 34 + i * 24;
      const y = 26 + i * 24;
      const r = 26 + (5 - i) * 24;
      return [
        svg('path', {
          class: `line-${i} d${i}`, pathLength: 1, d: `M${x} 286V${y + r}A${r} ${r} 0 0 1 ${x + r} ${y}H${end}`,
        }),
        svg('circle', { class: `line-${i}`, cx: end, cy: y, r: 11.5 }),
      ];
    }).flat());
  }

  function loginView() {
    const id = field('ID', loginIdAttrs);
    const password = field('パスワード', { type: 'password', required: true, autocomplete: 'current-password' });
    screen('院内チャット', { gate: { art: gateArt(), title: [h('span', {}, '院内'), h('span', {}, 'チャット')] } },
      notice ? h('p', { class: 'note info', role: 'status' }, notice) : null,
      form('ログイン', [id.row, password.row], async () => {
        await post('/api/login', { loginId: id.input.value.trim(), password: password.input.value });
        await enter();
        go('/channels');
      }),
      h('p', { class: 'center' }, h('a', { class: 'text-link', href: '#/register' }, '利用を申請する')));
    notice = '';
  }

  function registerView() {
    const id = field('ID', loginIdAttrs, '半角英数字と . _ - の3〜32文字(先頭は英数字)');
    const name = field('表示名', { type: 'text', required: true, autocomplete: 'name' }, '他の人に見える名前です。50文字まで');
    const password = field('パスワード', { type: 'password', required: true, autocomplete: 'new-password' }, '8〜128文字');
    const confirmation = field('パスワード(確認)', { type: 'password', required: true, autocomplete: 'new-password' });
    screen('利用の申請', { back: '#/login' },
      form('申請する', [id.row, name.row, password.row, confirmation.row], async () => {
        requireSame(password.input, confirmation.input);
        await post('/api/register', {
          loginId: id.input.value.trim(), displayName: name.input.value, password: password.input.value,
        });
        screen('利用の申請', {},
          doneNote('申請を受け付けました。管理者の承認後にログインできます'),
          h('p', { class: 'center' }, h('a', { class: 'text-link', href: '#/login' }, 'ログイン画面へ')));
      }));
  }

  function requireSame(password, confirmation) {
    if (password.value !== confirmation.value) throw new Error('確認用のパスワードが一致しません。');
  }

  // ---------------------------------------------------------------- チャンネル一覧

  function channelsView(ctx) {
    const rows = new Map(); // チャンネルid → 行。使い回して、焦点や押している行を失わないようにする
    const rooms = h('ul', { class: 'rooms' });
    const area = h('div');
    screen('チャンネル', {
      kind: 'flush',
      actions: [
        me.role === 'admin' ? h('a', { class: 'stacked', href: '#/admin' }, icon('people'), 'ユーザ管理') : null,
        h('a', { class: 'stacked', href: '#/settings' }, icon('tune'), '設定'),
      ],
    }, area, h('div', { class: 'dock' },
      h('a', { class: 'button primary', href: '#/new' }, icon('plus'), '新しいチャンネル')));

    let shown = '';
    ctx.forget = () => { shown = ''; };
    function render({ channels, lively }) {
      const key = JSON.stringify([channels, dayOf(Date.now())]);
      if (key === shown) return; // 変化がなければ何も起こさない
      shown = key;
      const isFirst = !greeted;
      greeted = true;
      if (!channels.length) {
        area.replaceChildren(noChannels());
        return;
      }
      const redraw = () => arrange(rooms, channels.map((channel) => {
        if (!rows.has(channel.id)) rows.set(channel.id, channelRow());
        const row = rows.get(channel.id);
        row.update(channel, lively);
        return row.item;
      }));
      if (rooms.isConnected) {
        rooms.classList.remove('first');
        if (lively) moveItems(rooms, 300, redraw);
        else redraw();
        return;
      }
      redraw();
      if (isFirst) {
        rooms.classList.add('first');
        [...rooms.children].forEach((item, i) => item.firstChild.classList.add(`d${Math.min(i, 5)}`));
      }
      area.replaceChildren(rooms);
    }

    // 指が触れている間は並びを変えない。押す直前に入れ替わって、違う部屋を開かないようにする。
    let latest = null; // まだ反映していない最新の内容
    let held = false;
    let releaseTimer = null;
    let releaseAt = Infinity;
    function flush() {
      if (!ctx.alive || held || !latest) return;
      const next = latest;
      latest = null;
      render(next);
    }
    function release() {
      clearTimeout(releaseTimer);
      releaseAt = Infinity;
      held = false;
      flush();
    }
    // 保留を解く予定を入れる。先に入っている予定のほうが早ければ、そちらに任せる。
    function releaseIn(delay) {
      const at = performance.now() + delay;
      if (!held || at >= releaseAt) return;
      clearTimeout(releaseTimer);
      releaseAt = at;
      releaseTimer = setTimeout(release, delay);
    }
    const onPointerUp = () => releaseIn(CLICK_WAIT);
    const onHide = () => { if (isHidden()) release(); };
    rooms.addEventListener('pointerdown', (event) => {
      if (!event.isPrimary || event.button !== 0) return;
      held = true;
      releaseAt = Infinity;
      releaseIn(HOLD_MAX); // 離したことが伝わらない端末のため
    });
    rooms.addEventListener('click', () => releaseIn(0)); // このclickの処理が終わってから
    rooms.addEventListener('contextmenu', release);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', release);
    document.addEventListener('visibilitychange', onHide);
    ctx.onDestroy = () => {
      clearTimeout(releaseTimer);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', release);
      document.removeEventListener('visibilitychange', onHide);
    };

    const update = () => fetchThen(() => get('/api/channels'), ({ channels }, lively) => {
      latest = { channels, lively };
      flush();
    });
    load(ctx, area, update);
    ctx.refresh = backgroundRefresh(ctx, update);
    ctx.onMessage = ctx.refresh;
    ctx.onChannels = ctx.refresh;
  }

  const noChannels = () => h('div', { class: 'empty' },
    svg('svg', { class: 'empty-art', viewBox: '0 0 200 96', 'aria-hidden': 'true' },
      path('M0 78H70A30 30 0 0 0 100 48A30 30 0 0 1 130 18H164'), svg('circle', { cx: 178, cy: 18, r: 13 })),
    h('p', {}, 'まだチャンネルがありません。'),
    h('p', {}, '「新しいチャンネル」から相手を選ぶと、やり取りを始められます。'));

  function channelRow() {
    const stop = h('span', { class: 'stop', 'aria-hidden': 'true' });
    const title = h('span', { class: 'channel-title' });
    const last = h('span', { class: 'channel-last' });
    const time = h('span', { class: 'channel-time' });
    const badge = h('span', { class: 'badge' });
    const side = h('span', { class: 'channel-side' }, time);
    const link = h('a', {}, stop, h('span', { class: 'channel-main' }, title, last), side);
    let unread = null; // 表示中の件数。まだ出していなければnull
    return {
      item: h('li', {}, link),
      update(channel, lively) {
        const count = channel.unreadCount;
        link.setAttribute('href', `#/channels/${channel.id}`);
        link.className = classes('channel', lineOf(channel.id), count > 0 && 'unread');
        stop.textContent = firstChar(channel.title);
        title.textContent = channel.title;
        last.textContent = channel.lastMessage ? excerpt(channel.lastMessage) : '';
        time.textContent = shortTime(channel.lastMessage?.createdAt ?? channel.createdAt);
        badge.textContent = count > 99 ? '99+' : String(count);
        badge.setAttribute('aria-label', count >= 100 ? '未読100件以上' : `未読${count}件`); // 一覧の件数は100で止まる
        if (count === 0) badge.remove();
        else if (badge.parentNode !== side) side.append(badge);
        if (lively && unread !== null && count > unread) replay(badge, 'bump');
        else badge.classList.remove('bump');
        unread = count;
      },
    };
  }

  function excerpt(message) {
    if (message.kind === 'system') return message.body;
    const text = message.kind === 'file' ? `ファイル: ${message.file.name}` : message.body.replace(/\s+/g, ' ').trim();
    return `${message.user.displayName}: ${text.slice(0, 100)}`;
  }

  // ---------------------------------------------------------------- 相手の選択

  const searchable = (text) => text.normalize('NFKC').toLowerCase();

  const personName = (user, detail) => h('span', { class: 'person-name' },
    user.displayName, h('span', { class: 'login-id' }, `ID: ${user.loginId}`),
    detail ? h('span', { class: 'login-id' }, detail) : null);

  // 検索しながら複数の人を選ぶ部品。選んだ人は線でつながった札になる。
  // 検索で隠れた人の選択も残る。
  function picker(label, startText, emptyText) {
    let users = [];
    const selected = new Map(); // 選んだ人のid → 札。選んだ順に並ぶ
    const rows = new Map(); // 人のid → { item, checkbox, user }
    const search = field(label, { type: 'search', autocomplete: 'off', autocapitalize: 'none', placeholder: '名前かIDで検索' });
    const chain = h('ul', { class: 'route', 'aria-label': '選んだ人' }, h('li', {}, h('span', { class: 'me' }, startText)));
    const count = h('p', { class: 'hint', role: 'status' });
    const list = h('ul', { class: 'list' });
    const empty = h('p', { class: 'empty' });

    function filter() {
      const query = searchable(search.input.value.trim());
      for (const { item, user } of rows.values()) {
        item.hidden = !searchable(`${user.displayName} ${user.loginId}`).includes(query);
      }
      empty.textContent = users.length ? 'あてはまる人がいません。' : emptyText;
      empty.hidden = users.some((user) => !rows.get(user.id).item.hidden);
    }
    function showCount() {
      count.textContent = selected.size ? `${selected.size}人を選択中` : '相手を選んでください';
    }
    function select(user, on) {
      const row = rows.get(user.id);
      if (row) row.checkbox.checked = on;
      if (on === selected.has(user.id)) return;
      if (on) {
        const chip = h('li', { class: 'new' }, h('button', {
          type: 'button',
          'aria-label': `${user.displayName}を外す`,
          onClick: () => {
            select(user, false);
            search.input.focus({ preventScroll: true });
          },
        }, user.displayName, icon('cross')));
        selected.set(user.id, chip);
        chain.append(chip);
      } else {
        const chip = selected.get(user.id);
        selected.delete(user.id);
        moveItems(chain, 220, () => chip.remove());
      }
      showCount();
    }
    function createRow(user) {
      const checkbox = h('input', { type: 'checkbox', value: user.id, onChange: () => select(user, checkbox.checked) });
      checkbox.checked = selected.has(user.id);
      const item = h('li', {}, h('label', { class: 'person' },
        face(user.displayName), personName(user),
        h('span', { class: 'tick' }, checkbox, h('span', {}, icon('check')))));
      return { item, checkbox, user };
    }
    search.input.addEventListener('input', filter);
    search.input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') event.preventDefault(); // 検索のつもりのEnterで作成・招待しない
    });
    showCount();

    return {
      element: h('div', {}, search.row, chain, count, list, empty),
      selected: () => [...selected.keys()],
      setUsers(next) {
        const present = new Map(next.map((user) => [user.id, user]));
        for (const [id, { user }] of rows) {
          if (present.has(id)) continue;
          select(user, false);
          rows.delete(id);
        }
        users = next;
        for (const user of users) if (!rows.has(user.id)) rows.set(user.id, createRow(user));
        arrange(list, users.map((user) => rows.get(user.id).item));
        filter();
      },
    };
  }

  function newChannelView(ctx) {
    const name = field('チャンネル名(任意)', { type: 'text', autocomplete: 'off' }, '空のままなら、参加者の名前を表示します。50文字まで');
    const people = picker('相手', '自分', 'まだ選べる人がいません。利用の申請が承認されると、ここに出ます。');
    const area = h('div');
    screen('新しいチャンネル', { back: '#/channels' }, area);
    load(ctx, area, async () => {
      const { users } = await get('/api/users');
      if (!ctx.alive) return;
      people.setUsers(users);
      area.replaceChildren(form('作成', [name.row, people.element], async () => {
        const memberIds = people.selected();
        if (!memberIds.length) throw new Error('相手を1人以上選んでください。');
        const { channel } = await post('/api/channels', { name: name.input.value, memberIds });
        if (ctx.alive) go(`/channels/${channel.id}`, 'ahead'); // 作った瞬間に、部屋の色が付く
      }));
    });
  }

  // ---------------------------------------------------------------- メンバーと招待

  function membersView(ctx, channelId) {
    const area = h('div');
    const note = h('div');
    const title = h('p', { class: 'room-name' });
    const heading = h('h2');
    const members = h('ul', { class: 'on-line' });
    const rows = new Map(); // 参加者のid → 行
    const inviteArea = h('div');
    const inviteHeading = h('h2', { class: 'invite-heading', tabindex: '-1' }, '招待');
    // 参加者が多くても、招待にすぐ届くようにする。検索欄に移すとキーボードが一覧を隠すので、見出しに移す。
    const toInvite = h('button', {
      type: 'button',
      onClick: () => {
        inviteHeading.scrollIntoView?.({ block: 'start', behavior: calm() ? 'auto' : 'smooth' });
        inviteHeading.focus({ preventScroll: true });
      },
    }, icon('plus'), '人を招待する');
    const people = picker('招待する人', 'この部屋', '');
    screen('メンバー', { back: `#/channels/${channelId}`, kind: `room ${lineOf(channelId)}` }, area);

    const inviteForm = form('招待する', [people.element], async () => {
      const userIds = people.selected();
      if (!userIds.length) throw new Error('招待する人を1人以上選んでください。');
      note.replaceChildren();
      await post(`/api/channels/${channelId}/members`, { userIds });
      if (!ctx.alive) return;
      note.replaceChildren(doneNote(`${userIds.length}人を招待しました`));
      document.documentElement.scrollTop = 0;
      await ctx.refresh();
      for (const id of userIds) if (rows.has(id)) replay(rows.get(id), 'lit');
    });

    let shown = '';
    ctx.forget = () => { shown = ''; };
    const update = async () => {
      const [{ channel }, { users }] = await Promise.all([get(`/api/channels/${channelId}`), get('/api/users')]);
      const key = JSON.stringify([channel.title, channel.members, users]);
      if (!ctx.alive || key === shown) return;
      shown = key;
      title.textContent = channel.title;
      heading.textContent = `参加者(${channel.members.length}人)`;
      rows.clear();
      for (const member of channel.members) {
        rows.set(member.id, h('li', { class: classes('person', !member.active && 'off') },
          face(member.displayName), personName(member),
          member.active ? null : h('span', { class: 'tag' }, '停止中')));
      }
      members.replaceChildren(...rows.values());
      const candidates = users.filter((user) => !rows.has(user.id));
      people.setUsers(candidates);
      toInvite.hidden = candidates.length === 0;
      const content = candidates.length ? inviteForm : h('p', { class: 'empty' }, '招待できる人はいません。');
      if (inviteArea.firstChild !== content) inviteArea.replaceChildren(content);
    };
    load(ctx, area, async () => {
      await update();
      if (!ctx.alive) return;
      area.replaceChildren(note, title, toInvite, heading, members,
        inviteHeading,
        h('p', { class: 'hint' }, '招待した人は、これまでの履歴とファイルも見られます'),
        inviteArea);
      ctx.refresh = backgroundRefresh(ctx, update);
      ctx.onChannels = ctx.refresh;
    });
  }

  // ---------------------------------------------------------------- 書きかけの投稿

  // 画面を離れても、通信に失敗しても、書いたものを失わないように画面の外に置く。
  const drafts = new Map(); // チャンネルid → 書きかけ
  let draftOwner = null;

  function draftOf(channelId) {
    let draft = drafts.get(channelId);
    if (!draft) {
      draft = {
        channelId, text: '', textKey: null, keyedText: '', file: null, fileKey: null,
        sending: false, error: '', onChange: null, onSent: null,
      };
      drafts.set(channelId, draft);
    }
    return draft;
  }

  // 再送では同じキーを使い、サーバ側で二重投稿を防ぐ。内容を変えたら新しいキーにする。
  async function sendDraft(draft) {
    const hasText = draft.text.trim() !== '';
    if (draft.sending || (!hasText && !draft.file)) return;
    draft.sending = true;
    draft.error = '';
    draft.onChange?.();
    const url = `/api/channels/${draft.channelId}`;
    try {
      if (hasText) {
        if (!draft.textKey || draft.keyedText !== draft.text) {
          draft.textKey = newKey();
          draft.keyedText = draft.text;
        }
        await post(`${url}/messages`, { body: draft.text, clientKey: draft.textKey });
        draft.text = '';
        draft.textKey = null;
      }
      if (draft.file) {
        const query = new URLSearchParams({ name: draft.file.name, type: draft.file.type, clientKey: draft.fileKey });
        await request('POST', `${url}/files?${query}`, {
          headers: { 'Content-Type': 'application/octet-stream' }, body: draft.file,
        });
        draft.file = null;
      }
    } catch (err) {
      draft.error = `送信できませんでした。${err.message}`;
    } finally {
      draft.sending = false;
      draft.onChange?.();
      draft.onSent?.();
    }
  }

  // 拡張子の印。同じ内容がファイル名にあるので、読み上げない。
  const extensionOf = (name) => /\.([a-z0-9]{1,4})$/i.exec(name)?.[1].toUpperCase() ?? 'FILE';

  function composer(channelId) {
    const draft = draftOf(channelId);
    const textarea = h('textarea', {
      id: 'message-text', rows: 1, placeholder: 'メッセージ', enterkeyhint: 'enter',
      onInput: () => {
        draft.text = textarea.value;
        draft.error = ''; // 失敗の表示は、書き直すまで消さない
        fitHeight();
        update();
      },
      onKeydown: (event) => {
        // 日本語変換の確定のEnterでは送らない
        if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return;
        if (event.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        sendDraft(draft);
      },
    });
    const fileInput = h('input', {
      type: 'file', id: 'message-file', class: 'visually-hidden',
      onChange: () => {
        const [file] = fileInput.files;
        if (!file) return;
        if (file.size > maxUploadBytes) {
          draft.error = `ファイルが大きすぎます。送れるのは1個${Math.floor(maxUploadBytes / 1024 / 1024)}MBまでです。`;
        } else {
          draft.file = file;
          draft.fileKey = newKey();
          draft.error = '';
        }
        fileInput.value = ''; // 同じファイルを選び直せるようにする
        update();
        if (draft.error) replay(errorBar, 'shake');
      },
    });
    const attach = h('label', { class: 'attach', for: 'message-file' }, icon('clip'), hiddenText('ファイルを添付'));
    const send = h('button', { type: 'submit', class: 'primary send' }, icon('send'), hiddenText('送信'));
    const fileKind = h('span', { class: 'kind', 'aria-hidden': 'true' });
    const fileName = h('span');
    const removeFile = h('button', {
      type: 'button',
      class: 'round plain',
      'aria-label': '取り消す',
      onClick: () => {
        draft.file = null;
        draft.error = '';
        update();
        textarea.focus();
      },
    }, icon('cross'));
    const fileBar = h('div', { class: 'draft-file' }, fileKind, fileName, removeFile);
    const status = h('p', { role: 'status' });
    const errorText = h('span', { role: 'alert' });
    const retry = h('button', { type: 'button', onClick: () => sendDraft(draft) }, 'もう一度送る');
    const errorBar = h('div', { class: 'draft-error' }, brokenLine(), errorText, retry);

    function fitHeight() {
      textarea.style.height = 'auto';
      textarea.style.height = `${Math.min(textarea.scrollHeight + 3, 140)}px`; // 3は上下の枠の分
    }
    // 隠すだけでなく文字も空にする。読み上げや検索に古い内容が残らないように。
    function update() {
      const { file, sending, error } = draft;
      const hasContent = draft.text.trim() !== '' || file !== null;
      if (textarea.value !== draft.text) {
        textarea.value = draft.text;
        fitHeight();
      }
      textarea.readOnly = sending;
      fileInput.disabled = sending;
      removeFile.disabled = sending;
      send.disabled = sending || !hasContent;
      element.classList.toggle('sending', sending);
      fileBar.hidden = file === null;
      fileKind.textContent = file ? extensionOf(file.name) : '';
      fileName.textContent = file ? `${file.name}(${formatSize(file.size)})` : '';
      status.className = sending && file ? 'hint sending-note' : 'visually-hidden';
      status.textContent = !sending ? ''
        : file ? 'ファイルを送信中です。終わるまで画面を閉じないでください。' : '送信中…';
      errorText.textContent = error;
      errorBar.hidden = error === '';
      retry.hidden = !hasContent;
    }

    const element = h('form', {
      class: 'composer',
      onSubmit: (event) => {
        event.preventDefault();
        sendDraft(draft);
      },
    }, errorBar, fileBar, status,
    h('div', { class: 'composer-row' }, fileInput, attach,
      h('label', { class: 'visually-hidden', for: 'message-text' }, 'メッセージ'), textarea, send));

    draft.onChange = update;
    draft.onSent = settle;
    function settle() {
      if (draft.error) replay(errorBar, 'shake');
      else replay(send, 'sent');
    }
    update();
    return { element, draft, fitHeight, settle };
  }

  // ---------------------------------------------------------------- チャンネル

  function channelView(ctx, channelId) {
    const known = new Set(); // 表示済みのメッセージid
    const entries = []; // 表示中の投稿。古い順の { message, item, separator, fresh }
    const newestId = () => entries.at(-1).message.id;
    let readId = 0; // 既読として送ったid

    const older = h('button', { type: 'button', class: 'older', onClick: () => loadOlder() }, '以前のメッセージを読む');
    const olderError = h('p', { class: 'error', role: 'alert' });
    const items = h('div', { class: 'messages' });
    const log = h('div', { class: 'log', role: 'log', 'aria-label': 'メッセージの履歴', tabindex: '0', onScroll });
    const jump = h('button', { type: 'button', class: 'jump primary', hidden: true, onClick: () => toBottom(true) },
      icon('down'), '新しいメッセージ');
    const unreadLabel = h('span');
    const unreadJump = h('button', { type: 'button', class: 'to-unread', hidden: true, onClick: goToUnread },
      icon('send'), unreadLabel);
    const membersLabel = h('span', {}, 'メンバー');
    const input = composer(channelId);
    const heading = screen('チャンネル', {
      back: '#/channels',
      actions: [h('a', { class: 'stacked', href: `#/channels/${channelId}/members` }, icon('people'), membersLabel)],
      kind: `fixed room ${lineOf(channelId)}`,
    }, h('div', { class: 'log-area' }, unreadJump, log, jump), input.element);
    input.fitHeight();

    const url = `/api/channels/${channelId}`;
    const fetchPage = (query) => get(`${url}/messages?limit=${PAGE_SIZE}${query}`);

    async function updateHeader() {
      const { channel } = await get(url);
      if (!ctx.alive) return null;
      if (heading.textContent !== channel.title) {
        heading.textContent = channel.title;
        setDocumentTitle(channel.title);
      }
      const label = `メンバー ${channel.members.length}`;
      if (membersLabel.textContent !== label) membersLabel.textContent = label;
      return channel;
    }

    // ---- 位置
    //
    // 一番下を見ている人は新着を追いかけ、読んでいる人は動かさない。
    // 利用者が会話を操作している間は、何が届いても位置を動かさず、終わってから判定する。

    const atBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight <= NEAR_BOTTOM;
    let following = true; // 一番下を追いかけている
    let glide = null; // 滑らかに動いている間だけ { up, timer }。upは「未読N件へ」で上へ動いているとき

    let operating = false; // 触れている、勢いで流れている、ホイールやキーで動かしている
    let touching = false; // 指が触れている
    let settleTimer = null;
    let nearBottom = true; // 操作中、最後に利用者が動かした位置が一番下の近くか
    let needsAlign = false; // 操作中に大きさが変わるなどして、終わったら位置を合わせ直す
    let arrived = []; // 操作中に届いた投稿

    function scrollLog(top, smooth, { up = false } = {}) {
      endGlide();
      if (smooth && !calm() && typeof log.scrollTo === 'function') {
        // 終わりを知らせない端末があるので、時間で終わったとみなす
        glide = { up, timer: setTimeout(finishGlide, GLIDE_TIME) };
        log.scrollTo({ top, behavior: 'smooth' });
      } else {
        log.scrollTop = top;
      }
    }
    function endGlide() {
      clearTimeout(glide?.timer);
      glide = null;
    }
    function finishGlide() {
      const { up } = glide;
      endGlide();
      if (up) following = atBottom();
      else if (operating) needsAlign = true;
      else toBottom();
    }

    function toBottom(smooth = false) {
      following = true;
      nearBottom = true;
      arrived = [];
      if (document.activeElement === jump) log.focus({ preventScroll: true });
      jump.hidden = true;
      scrollLog(log.scrollHeight, smooth);
      markRead();
    }

    function onScroll() {
      if (operating) {
        nearBottom = atBottom();
        if (!touching) waitForSettle();
      } else if (!glide) {
        following = atBottom();
        if (following) jump.hidden = true;
      }
      hideUnreadJumpIfSeen();
      markRead();
    }

    function beginOperation() {
      if (glide) {
        endGlide();
        log.scrollTop = log.scrollTop; // 同じ値でも代入すると、動いている途中で止まる
        following = atBottom();
      }
      if (operating) return;
      operating = true;
      nearBottom = atBottom();
      needsAlign = false;
    }
    function waitForSettle() {
      clearTimeout(settleTimer);
      settleTimer = setTimeout(endOperation, SETTLE_TIME);
    }
    function endOperation() {
      operating = false;
      // 今の一番下から測ると、長い投稿が届いただけで「離れている」ことになる。届いた最初の投稿の上端で測る。
      const [first] = arrived;
      const near = first
        ? first.item.getBoundingClientRect().top - log.getBoundingClientRect().bottom <= NEAR_BOTTOM
        : nearBottom || atBottom();
      if (near && (first || needsAlign)) {
        toBottom(arrived.length > 0 && arrived.length <= LIVELY_MAX);
      } else {
        following = near;
        if (near) jump.hidden = true;
        arrived = [];
        markRead();
      }
    }
    // 指を離したことは、触れ始めた要素に届く。その要素が途中で画面から外れても(画像の失敗など)
    // 受け取れるよう、要素のほうで待つ。数えるのは、会話の中で触れ始めた指だけ。
    const touched = new WeakSet(); // 指が触れ始めた要素
    function onTouchEnd(event) {
      if ([...event.touches].some(({ target }) => touched.has(target))) return;
      touching = false;
      waitForSettle();
    }
    // pointercancelは、触れたままでもスクロールが始まると来るので使わない
    const listeners = {
      touchstart: ({ target }) => {
        touching = true;
        clearTimeout(settleTimer);
        beginOperation();
        touched.add(target);
        for (const type of ['touchend', 'touchcancel']) target.addEventListener(type, onTouchEnd);
      },
      wheel: () => {
        beginOperation();
        if (!touching) waitForSettle();
      },
      keydown: (event) => {
        if (event.target !== log) return; // 中のボタンなどの操作は数えない
        beginOperation();
        if (!touching) waitForSettle();
      },
    };
    for (const [type, listener] of Object.entries(listeners)) log.addEventListener(type, listener, { passive: true });

    // 入力欄が伸びたときなどに、一番下を見ていたらそのまま下に保つ
    let observer = null;
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(() => {
        if (!entries.length) return;
        if (operating) needsAlign = true;
        else if (following && !glide) toBottom();
      });
      observer.observe(log);
    }
    ctx.onDestroy = () => {
      endGlide();
      clearTimeout(settleTimer);
      observer?.disconnect();
    };

    function markRead() {
      if (!ctx.alive || !entries.length || newestId() <= readId) return;
      if (document.visibilityState !== 'visible' || !atBottom()) return;
      const id = newestId();
      readId = id;
      post(`${url}/read`, { messageId: id }).catch(() => {
        if (readId === id) readId = 0; // 次の更新で送り直す
      });
    }

    // ---- 表示

    const onNewDay = (previous, message) => !previous || dayOf(previous.createdAt) !== dayOf(message.createdAt);
    const continues = (previous, message) => Boolean(previous) && previous.kind !== 'system' && message.kind !== 'system' &&
      previous.user.id === message.user.id && message.createdAt - previous.createdAt < SAME_WITHIN &&
      !onNewDay(previous, message);

    // まだ出していない投稿を部品にする。previousは、その前に並ぶ投稿。
    function createEntries(messages, previous) {
      const added = [];
      for (const message of messages) {
        if (known.has(message.id)) continue;
        known.add(message.id);
        const item = messageItem(message);
        setGrouped(item, message, continues(previous, message));
        const separator = onNewDay(previous, message) ? h('p', { class: 'day' }, dayOf(message.createdAt)) : null;
        added.push({ message, item, separator, fresh: null });
        previous = message;
      }
      return added;
    }
    const nodesOf = (added) => added.flatMap(({ separator, item }) => (separator ? [separator, item] : [item]));

    function append(messages, { lively = false } = {}) {
      const added = createEntries(messages, entries.at(-1)?.message);
      if (lively) for (const { item } of added) item.classList.add('came');
      items.append(...nodesOf(added));
      entries.push(...added);
      return added;
    }

    function prepend(messages) {
      const added = createEntries(messages, null);
      if (!added.length) return;
      // つなぎ目: 同じ日なら、これまで先頭にあった日付の区切りは要らない。続きかどうかも判定し直す。
      const [joint] = entries;
      const previous = added.at(-1).message;
      if (!onNewDay(previous, joint.message)) joint.separator.remove();
      setGrouped(joint.item, joint.message, !joint.fresh && continues(previous, joint.message));
      items.prepend(...nodesOf(added));
      entries.unshift(...added);
    }

    // ---- ここから未読

    let unread = null; // 開いた時点の { count, lastId }。未読がなければnull
    let hasOlder = false;

    // 未読の始まりの投稿。開いた時点の件数を、新しい側から数えて当てはめる。まだ読み込んでいなければnull。
    function firstUnread() {
      if (!unread || unread.lastId > newestId()) return null; // 件数と履歴の取得の間に届いた分が、まだ来ていない
      const counted = entries.filter(({ message }) =>
        message.id <= unread.lastId && message.kind !== 'system' && message.user.id !== me.id);
      return counted.at(-unread.count) ?? null;
    }
    // 始まりが読み込まれていれば「ここから未読」を置き、その投稿を返す。置くのは一度だけ。
    function placeFresh() {
      const placed = entries.find((entry) => entry.fresh);
      if (placed) return placed;
      const entry = firstUnread();
      if (!entry) return null;
      entry.fresh = h('p', { class: 'fresh' }, 'ここから未読');
      entry.item.before(entry.fresh);
      setGrouped(entry.item, entry.message, false);
      return entry;
    }
    const topInLog = (element) => element.getBoundingClientRect().top - log.getBoundingClientRect().top;
    // 未読の始まりの、見える範囲の上端からの位置。まだ読み込んでいなければnull。
    function unreadTop() {
      const start = entries.find((entry) => entry.fresh) ?? firstUnread();
      return start ? topInLog(start.fresh ?? start.item) : null;
    }

    // 開いたときに、未読の始まりが見える範囲より上なら道しるべを出す
    function offerUnreadJump() {
      if (!unread || unread.lastId > newestId()) return;
      const top = unreadTop();
      if (top === null ? !hasOlder : top >= 0) return;
      unreadLabel.textContent = `未読${unread.count > 99 ? '99+' : unread.count}件へ`;
      unreadJump.hidden = false;
    }
    function hideUnreadJumpIfSeen() {
      if (unreadJump.hidden || unreadJump.disabled) return;
      const top = unreadTop();
      if (top === null || top < 0) return;
      if (document.activeElement === unreadJump) log.focus({ preventScroll: true });
      unreadJump.hidden = true;
    }
    async function goToUnread() {
      if (unreadJump.disabled) return;
      setBusy(unreadJump, true);
      let start = placeFresh();
      for (let i = 0; !start && hasOlder && i < UNREAD_PAGES; i++) {
        if (!await loadOlder() || !ctx.alive) break;
        start = placeFresh();
      }
      if (!ctx.alive) return;
      setBusy(unreadJump, false);
      // 見つからなければ、読めた所の一番上で「以前のメッセージを読む」と理由を見せる。もう一度押せば続きをたどる。
      if (start || !hasOlder) {
        unreadJump.hidden = true;
        log.focus({ preventScroll: true });
      }
      following = false;
      scrollLog(start ? log.scrollTop + topInLog(start.fresh) - 12 : 0, true, { up: true });
    }

    // ---- 読み込み

    async function loadLatest() {
      const [{ messages, hasMore }, channel] = await Promise.all([fetchPage(''), updateHeader()]);
      if (!ctx.alive) return;
      hasOlder = hasMore;
      older.hidden = !hasMore;
      log.replaceChildren(older, olderError, items);
      append(messages);
      if (channel.unreadCount && channel.lastMessage) {
        unread = { count: channel.unreadCount, lastId: channel.lastMessage.id };
        older.classList.add('below-jump'); // 「未読N件へ」と重ならない位置に下げておく
        placeFresh();
      }
      toBottom();
      offerUnreadJump();
    }

    // 1ページさかのぼる。同時に2本走らせない。成功したらtrue。
    let olderRunning = null;
    function loadOlder() {
      olderRunning ??= readOlder().finally(() => { olderRunning = null; });
      return olderRunning;
    }
    async function readOlder() {
      setBusy(older, true);
      olderError.textContent = '';
      try {
        const { messages, hasMore } = await fetchPage(`&before=${entries[0].message.id}`);
        if (!ctx.alive) return false;
        // 上に増えた分だけずらし、見ていた位置を保つ
        const { scrollHeight, scrollTop } = log;
        prepend(messages);
        placeFresh();
        hasOlder = hasMore;
        if (!hasMore && document.activeElement === older) log.focus({ preventScroll: true });
        older.hidden = !hasMore;
        log.scrollTop = scrollTop + (log.scrollHeight - scrollHeight);
        hideUnreadJumpIfSeen();
        return true;
      } catch (err) {
        olderError.textContent = err.message;
        return false;
      } finally {
        setBusy(older, false);
      }
    }

    async function loadNewer() {
      let more = true;
      let total = 0; // この追いつき取得で増えた件数
      while (more && ctx.alive) {
        await fetchThen(() => fetchPage(`&after=${newestId()}`), ({ messages, hasMore }, visible) => {
          more = hasMore;
          if (!ctx.alive) return;
          const count = messages.filter((message) => !known.has(message.id)).length;
          if (!count) return;
          total += count;
          const lively = visible && !hasMore && total <= LIVELY_MAX;
          const follow = glide ? !glide.up : atBottom();
          const added = append(messages, { lively });
          const mine = added.some(({ message }) => message.user.id === me.id && message.kind !== 'system');
          if (mine || (follow && !operating)) {
            toBottom(lively);
            return;
          }
          if (operating) arrived.push(...added);
          jump.hidden = false;
        });
      }
      markRead();
    }

    load(ctx, log, async () => {
      await loadLatest();
      if (!ctx.alive) return;
      const missedSome = unread !== null && unread.lastId > newestId();
      const catchUp = backgroundRefresh(ctx, loadNewer);
      const catchUpAll = backgroundRefresh(ctx, async () => {
        await catchUp();
        await updateHeader();
      });
      ctx.refresh = catchUpAll;
      ctx.onChannels = catchUpAll;
      ctx.onMessage = (id) => { if (id === channelId) catchUp(); };
      input.draft.onSent = () => {
        input.settle();
        if (ctx.alive) catchUp();
      };
      await catchUp(); // 読み込んでいる間に届いた分
      if (ctx.alive && missedSome) offerUnreadJump();
    });
  }

  function messageItem(message) {
    if (message.kind === 'system') return h('p', { class: 'system' }, message.body);
    const mine = message.user.id === me.id;
    return h('article', { class: mine ? 'message mine' : 'message' },
      h('p', { class: 'visually-hidden' }, mine ? '自分' : message.user.displayName),
      h('div', { class: 'said' },
        message.kind === 'file'
          ? fileBubble(message.file)
          : h('div', { class: 'bubble' }, h('p', { class: 'text' }, message.body)),
        h('time', { datetime: new Date(message.createdAt).toISOString() }, formats.time.format(message.createdAt))));
  }

  // 前の投稿の続きなら、丸と名前を省いて詰める。名前は読み上げ用に残す。
  function setGrouped(item, message, grouped) {
    if (message.kind === 'system') return;
    item.classList.toggle('same', grouped);
    if (message.user.id === me.id) return;
    item.querySelector('.face')?.remove();
    item.firstChild.className = grouped ? 'visually-hidden' : 'author';
    if (!grouped) item.prepend(face(message.user.displayName));
  }

  // ---------------------------------------------------------------- ファイル

  const inlineUrl = (file) => `/api/files/${file.id}?inline=1`;

  const downloadLink = (file) => h('a', {
    class: 'button round get', href: `/api/files/${file.id}`, 'aria-label': `${file.name}をダウンロード`,
  }, downloadIcon());

  function fileBubble(file) {
    const row = h('div', { class: 'file-row' },
      file.inline ? null : h('span', { class: 'kind', 'aria-hidden': 'true' }, extensionOf(file.name)),
      h('div', { class: 'file-text' },
        h('p', { class: 'file-name' }, file.name), h('p', { class: 'file-meta' }, formatSize(file.size))),
      downloadLink(file));
    const preview = file.inline === 'image' ? imagePreview(file) : file.inline === 'audio' ? audioPlayer(file) : null;
    return h('div', { class: file.inline === 'image' ? 'bubble media' : 'bubble' }, h('div', { class: 'file' }, preview, row));
  }

  // 表示できていない画像の、読み直す関数。通信が戻ったときに1回ずつ呼ぶ。
  const failedImages = new Set();
  function retryImages() {
    for (const retry of [...failedImages]) retry();
  }

  function imagePreview(file) {
    // 焦点が中にあれば、置き換えた後のボタンに移す
    const swap = (from, to, focusOn) => {
      const focused = from.contains(document.activeElement);
      from.replaceWith(to);
      if (focused) focusOn.focus({ preventScroll: true });
    };
    function showImage() {
      const image = h('img', { src: inlineUrl(file), alt: '', loading: 'lazy', onError: () => showFailure(button) });
      const button = h('button', {
        type: 'button', class: 'image', 'aria-label': `${file.name}を大きく見る`, onClick: () => openViewer(button, file),
      }, image);
      return button;
    }
    function showFailure(button) {
      const again = h('button', { type: 'button', 'aria-label': `${file.name}をもう一度表示`, onClick: retry }, 'もう一度表示');
      const box = h('div', { class: 'image failed' }, h('p', {}, '画像を表示できません'), again);
      function retry() {
        failedImages.delete(retry);
        const next = showImage();
        swap(box, next, next);
      }
      swap(button, box, again);
      if (box.isConnected) failedImages.add(retry);
    }
    return showImage();
  }

  const clock = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

  let playing = null; // 再生したことのある音声のうち、最後のもの
  function stopAudio() {
    playing?.pause();
    playing = null;
  }

  // 音声の再生部品。一度も再生していないaudioには、play・pause・loadを呼ばない。
  function audioPlayer(file) {
    const audio = h('audio', { preload: 'none', src: inlineUrl(file) });
    const time = h('p', { class: 'clock' }, '音声');
    const seek = h('input', {
      type: 'range', min: 0, max: 1000, value: 0, disabled: true, 'aria-label': `${file.name}の再生位置`,
    });
    const button = h('button', { type: 'button', class: 'round', onClick: toggle });
    let active = false; // 再生中か
    let failed = false;

    function setActive(next) {
      active = next;
      button.replaceChildren(icon(active ? 'pause' : 'play'));
      button.setAttribute('aria-label', `${file.name}を${active ? '一時停止' : '再生'}`);
    }
    function showPosition() {
      seek.style.setProperty('--p', `${seek.value / 10}%`);
    }
    const hasLength = () => Number.isFinite(audio.duration) && audio.duration > 0;
    function paint() {
      if (failed) return;
      const { currentTime, duration } = audio;
      if (hasLength()) {
        seek.value = String((currentTime / duration) * 1000);
        time.textContent = `${clock(currentTime)} / ${clock(duration)}`;
      } else if (duration === Infinity) {
        time.textContent = clock(currentTime);
      }
      seek.disabled = !hasLength(); // 長さが分かるまでは、動かしても効かない
      seek.setAttribute('aria-valuetext', clock(currentTime));
      showPosition();
    }
    function follow() {
      paint();
      if (active && !calm() && audio.isConnected) requestAnimationFrame(follow);
    }
    function fail() {
      failed = true;
      time.textContent = '再生できません。ダウンロードして開いてください。';
      seek.disabled = true;
      setActive(false);
    }
    async function toggle() {
      if (active) {
        audio.pause();
        return;
      }
      if (playing !== audio) stopAudio();
      playing = audio;
      if (failed) {
        failed = false;
        time.textContent = '音声';
        audio.load(); // 通信が切れて失敗した後は、読み込みからやり直す
      }
      try {
        await audio.play();
      } catch (err) {
        if (err.name !== 'AbortError') fail(); // 始まる前に止めただけなら失敗ではない
      }
    }

    setActive(false);
    seek.setAttribute('aria-valuetext', clock(0));
    for (const type of ['timeupdate', 'durationchange', 'ended']) audio.addEventListener(type, paint);
    for (const type of ['pause', 'ended']) audio.addEventListener(type, () => setActive(false));
    audio.addEventListener('error', fail);
    audio.addEventListener('play', () => {
      setActive(true);
      follow();
    });
    seek.addEventListener('input', () => {
      if (hasLength()) audio.currentTime = (seek.value / 1000) * audio.duration;
      showPosition();
    });
    // ブラウザの既定では1回に1000分の1しか動かないので、秒で動かす
    seek.addEventListener('keydown', (event) => {
      if (!hasLength() || event.altKey || event.ctrlKey || event.metaKey) return;
      const { currentTime, duration } = audio;
      const target = {
        ArrowLeft: currentTime - SEEK_STEP,
        ArrowDown: currentTime - SEEK_STEP,
        ArrowRight: currentTime + SEEK_STEP,
        ArrowUp: currentTime + SEEK_STEP,
        Home: 0,
        End: duration,
      }[event.key];
      if (target === undefined) return;
      event.preventDefault();
      audio.currentTime = Math.min(Math.max(target, 0), duration);
      paint();
    });
    return h('div', { class: 'player' }, button, seek, h('span'), time, audio);
  }

  // ---------------------------------------------------------------- ユーザ管理

  function adminView(ctx) {
    const area = h('div');
    const note = h('div');
    const heading = screen('ユーザ管理', { back: '#/channels' }, note, area);

    const rows = new Map(); // 利用者のid → 行
    let shown = '';
    ctx.forget = () => { shown = ''; };
    const update = async () => {
      const { users } = await get('/api/admin/users');
      const key = JSON.stringify(users);
      if (!ctx.alive || key === shown) return;
      shown = key;
      render(users);
    };

    // questionがあれば確認の板を出してから実行する
    const actionButton = (user, action, label, done, question) => h('button', {
      type: 'button',
      class: action === 'approve' ? 'primary' : null,
      'aria-label': `${user.displayName}を${label}`,
      onClick: async (event) => {
        const button = event.currentTarget;
        if (question && !await ask(button, question)) return;
        setBusy(button, true);
        note.replaceChildren();
        let succeeded = false;
        try {
          await post(`/api/admin/users/${user.id}/${action}`);
          succeeded = true;
          note.replaceChildren(doneNote(`${user.displayName}さん${done}`));
        } catch (err) {
          const error = h('p', { class: 'error', role: 'alert' }, err.message);
          note.replaceChildren(error);
          replay(error, 'shake');
        } finally {
          setBusy(button, false);
        }
        await ctx.refresh();
        if (!ctx.alive) return;
        if (succeeded && action !== 'reject') replay(rows.get(user.id), 'lit');
        // 押したボタンが行ごと消えたら、焦点を見出しに戻す
        if (!button.isConnected && document.activeElement === document.body) heading.focus({ preventScroll: true });
      },
    }, label);

    function userItem(user, detail, ...buttons) {
      const item = h('li', { class: classes('account', user.status === 'disabled' && 'off') },
        face(user.displayName), personName(user, detail),
        buttons.length ? h('div', { class: 'buttons' }, ...buttons) : null);
      rows.set(user.id, item);
      return item;
    }

    function pendingItem(user) {
      return userItem(user, `申請: ${formats.full.format(user.createdAt)}`,
        actionButton(user, 'reject', '却下', 'の申請を却下しました', {
          title: `${user.displayName}さんの申請を却下しますか?`, detail: `ID: ${user.loginId}`, yes: '却下する',
        }),
        actionButton(user, 'approve', '承認', 'を承認しました'));
    }

    function registeredItem(user) {
      const status = user.status === 'approved' ? '利用中' : '停止中';
      const detail = user.role === 'admin' ? `${status}・管理者` : status;
      if (user.id === me.id) return userItem(user, `${detail}・自分`);
      return userItem(user, detail, user.status === 'approved'
        ? actionButton(user, 'disable', '停止', 'を停止しました', {
          title: `${user.displayName}さんを停止しますか?`, detail: `ID: ${user.loginId}。すぐに使えなくなります。`, yes: '停止する',
        })
        : actionButton(user, 'enable', '再開', 'の利用を再開しました'));
    }

    const section = (users, emptyText, item) => (users.length
      ? h('ul', { class: 'list' }, users.map(item))
      : h('p', { class: 'empty' }, emptyText));

    let rejectedOpen = false;
    function render(users) {
      const by = (...statuses) => users.filter((user) => statuses.includes(user.status));
      const pending = by('pending');
      const rejected = by('rejected');
      rows.clear();
      area.replaceChildren(
        h('h2', {}, `申請(${pending.length}件)`),
        section(pending, '承認待ちの申請はありません。', pendingItem),
        h('h2', {}, '登録済みユーザ'),
        section(by('approved', 'disabled'), '登録済みのユーザはいません。', registeredItem),
        rejected.length
          ? h('details', {
            open: rejectedOpen,
            onToggle: (event) => { rejectedOpen = event.currentTarget.open; },
          }, h('summary', {}, `却下した申請(${rejected.length}件)`),
          h('ul', { class: 'list' }, rejected.map((user) => userItem(
            user, `却下: ${formats.full.format(user.decidedAt)}`))))
          : '');
    }

    load(ctx, area, async () => {
      ctx.refresh = backgroundRefresh(ctx, update);
      await update();
    });
  }

  // ---------------------------------------------------------------- 設定

  function settingsView() {
    const current = field('現在のパスワード', { type: 'password', required: true, autocomplete: 'current-password' });
    const next = field('新しいパスワード', { type: 'password', required: true, autocomplete: 'new-password' }, '8〜128文字');
    const confirmation = field('新しいパスワード(確認)', { type: 'password', required: true, autocomplete: 'new-password' });
    // パスワード管理機能が、どのIDのパスワードかを判別できるようにする
    const username = h('input', { type: 'text', autocomplete: 'username', value: me.loginId, hidden: true, readonly: true });
    const note = h('div');
    const logoutError = h('p', { class: 'error', role: 'alert' });

    screen('設定', { back: '#/channels' },
      h('div', { class: 'profile' }, face(me.displayName), h('dl', {},
        h('dt', {}, '表示名'), h('dd', {}, me.displayName),
        h('dt', {}, 'ID'), h('dd', { class: 'login-id' }, `ID: ${me.loginId}`))),
      h('h2', {}, 'パスワードの変更'),
      note,
      form('変更する', [username, current.row, next.row, confirmation.row], async () => {
        note.replaceChildren();
        requireSame(next.input, confirmation.input);
        await post('/api/me/password', { currentPassword: current.input.value, newPassword: next.input.value });
        for (const { input } of [current, next, confirmation]) input.value = '';
        note.replaceChildren(doneNote('パスワードを変更しました。他の端末ではもう一度ログインが必要です'));
      }),
      h('h2', {}, 'ログアウト'),
      logoutError,
      h('button', {
        type: 'button',
        class: 'wide',
        onClick: async (event) => {
          const button = event.currentTarget;
          setBusy(button, true);
          logoutError.textContent = '';
          try {
            await post('/api/logout');
            me = null;
            drafts.clear();
            stopEvents();
            go('/login');
          } catch (err) {
            logoutError.textContent = err.message;
            replay(logoutError, 'shake');
            setBusy(button, false);
          }
        },
      }, 'ログアウト'));
  }

  // ---------------------------------------------------------------- 起動

  window.addEventListener('hashchange', route);
  window.addEventListener('popstate', () => closeViewer?.());
  window.addEventListener('online', onOnline);
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('pageshow', onPageShow);
  setInterval(refreshView, POLL_INTERVAL);

  show((ctx) => {
    const main = h('div');
    screen('院内チャット', {}, main);
    load(ctx, main, async () => {
      try {
        await enter();
      } catch (err) {
        if (err.status !== 401) throw err;
      }
      route();
    });
  });
})();
