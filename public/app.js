'use strict';

// 院内チャットの画面。ビルドなしの通常スクリプト。
// 利用者の入力は必ずtextContentで表示する(HTMLとして解釈させない)。
(() => {
  const PAGE_SIZE = 50;
  const POLL_INTERVAL = 30_000;
  const RECONNECT_DELAY = 5000;
  const NEAR_BOTTOM = 100;

  const root = document.getElementById('app');

  let me = null; // ログイン中の自分。未ログインならnull
  let maxUploadBytes = 0;
  let notice = ''; // ログイン画面に一度だけ出す文
  let view = null; // 表示中の画面 { alive, refresh, onMessage, onChannels, onDestroy }

  // ---------------------------------------------------------------- 部品

  // 要素を作る。文字列の子はテキストになる。onXxxはイベント、それ以外は属性。
  function h(tag, attrs = {}, ...children) {
    const element = document.createElement(tag);
    for (const [name, value] of Object.entries(attrs)) {
      if (value === undefined || value === null || value === false) continue;
      if (name.startsWith('on')) element.addEventListener(name.slice(2).toLowerCase(), value);
      else element.setAttribute(name, value === true ? '' : String(value));
    }
    element.append(...children.flat().filter((child) => child !== null && child !== undefined));
    return element;
  }

  let fieldCount = 0;
  function field(label, attrs, hint) {
    const id = `field-${++fieldCount}`;
    const hintId = hint ? `${id}-hint` : null;
    const input = h('input', { id, 'aria-describedby': hintId, ...attrs });
    const row = h('div', { class: 'field' },
      h('label', { for: id }, label),
      input,
      hint ? h('p', { class: 'hint', id: hintId }, hint) : null);
    return { row, input };
  }

  const loginIdAttrs = {
    type: 'text', required: true, autocomplete: 'username', autocapitalize: 'none',
    autocorrect: 'off', spellcheck: 'false', maxlength: 64,
  };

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
        button.disabled = true;
        error.textContent = '';
        try {
          await onSubmit();
        } catch (err) {
          error.textContent = err.message;
        } finally {
          button.disabled = false;
        }
      },
    }, ...fields, error, button);
  }

  // 見出しと本文からなる画面を表示する
  function screen(title, { back, actions = [], fixed = false } = {}, ...content) {
    const heading = h('h1', { tabindex: '-1' }, title);
    root.replaceChildren(h('div', { class: fixed ? 'screen fixed' : 'screen' },
      h('header', { class: 'bar' },
        back ? h('a', { class: 'icon-button', href: back, 'aria-label': '戻る' }, '‹') : null,
        heading,
        ...actions),
      h('p', { class: 'offline', role: 'status', id: 'offline', hidden: true },
        '通信が途切れています。つながると自動で更新します。'),
      h('main', {}, ...content)));
    setTitle(heading, title);
    document.documentElement.scrollTop = 0;
    heading.focus({ preventScroll: true });
    return heading;
  }

  function setTitle(heading, title) {
    heading.textContent = title;
    document.title = `${title} - 院内チャット`;
  }

  function setOffline(offline) {
    const element = document.getElementById('offline');
    if (element) element.hidden = !offline;
  }

  // 最初の読み込み。失敗したら理由と再試行のボタンを出す。
  async function load(ctx, container, run) {
    container.replaceChildren(h('p', { class: 'empty', role: 'status' }, '読み込み中…'));
    try {
      await run();
    } catch (err) {
      if (!ctx.alive) return;
      container.replaceChildren(h('div', { class: 'empty' },
        h('p', { class: 'error', role: 'alert' }, err.message),
        h('button', { type: 'button', onClick: () => load(ctx, container, run) }, 'もう一度読み込む')));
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

  // ---------------------------------------------------------------- 通信

  class ApiError extends Error {
    constructor(status, message) {
      super(message);
      this.status = status; // 0は、応答を受け取れなかったことを表す
    }
  }

  async function request(method, url, options = {}) {
    const user = me;
    let response;
    let data = null;
    try {
      response = await fetch(url, {
        method, credentials: 'same-origin', ...options,
        headers: { ...options.headers, ...(method === 'GET' ? {} : { 'X-Requested-With': 'innai-chat' }) },
      });
      if (response.status !== 204) data = await response.json();
    } catch {
      if (!response || response.ok) {
        throw new ApiError(0, '通信できませんでした。電波の状態を確認して、もう一度お試しください。');
      }
    }
    if (response.ok) return data;
    if (response.status === 401 && user && me === user) sessionExpired();
    throw new ApiError(response.status, data?.error?.message ?? 'サーバーで問題が起きました。時間をおいてもう一度お試しください。');
  }

  const get = (url) => request('GET', url);
  const post = (url, json) => request('POST', url, json === undefined ? {} : {
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(json),
  });

  function sessionExpired() {
    me = null;
    stopEvents();
    notice = 'もう一度ログインしてください';
    go('/login');
  }

  // ---------------------------------------------------------------- 自動更新

  let source = null;
  let reconnectTimer = null;

  function startEvents() {
    stopEvents();
    if (typeof EventSource !== 'function') return; // 30秒ごとの更新だけで動く
    const current = new EventSource('/api/events');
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

  function refreshView() {
    if (me && document.visibilityState !== 'hidden') view?.refresh?.();
  }

  // ---------------------------------------------------------------- 画面の切り替え

  function go(path) {
    if (location.hash === `#${path}`) route();
    else location.replace(`#${path}`);
  }

  function route() {
    const path = location.hash.replace(/^#/, '') || '/';
    if (!me && path !== '/login' && path !== '/register') return go('/login');
    if (me && ['/', '/login', '/register'].includes(path)) return go('/channels');

    const channel = /^\/channels\/(\d+)(\/members)?$/.exec(path);
    if (path === '/login') show(loginView);
    else if (path === '/register') show(registerView);
    else if (path === '/channels') show(channelsView);
    else if (path === '/new') show(newChannelView);
    else if (path === '/settings') show(settingsView);
    else if (path === '/admin' && me.role === 'admin') show(adminView);
    else if (channel) show(channel[2] ? membersView : channelView, Number(channel[1]));
    else go('/channels');
  }

  function show(build, ...args) {
    if (view) {
      view.alive = false;
      view.onDestroy?.();
    }
    view = { alive: true };
    build(view, ...args);
  }

  // ---------------------------------------------------------------- ログインと申請

  async function enter() {
    const result = await get('/api/me');
    // 別の人がログインしたら、前の人の書きかけを見せない
    if (draftOwner !== result.user.id) drafts.clear();
    draftOwner = result.user.id;
    me = result.user;
    maxUploadBytes = result.maxUploadBytes;
    startEvents();
  }

  function loginView() {
    const id = field('ID', loginIdAttrs);
    const password = field('パスワード', { type: 'password', required: true, autocomplete: 'current-password' });
    screen('院内チャット', {},
      notice ? h('p', { class: 'note', role: 'status' }, notice) : null,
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
          h('p', { class: 'note', role: 'status' }, '申請を受け付けました。管理者の承認後にログインできます'),
          h('p', { class: 'center' }, h('a', { class: 'text-link', href: '#/login' }, 'ログイン画面へ')));
      }));
  }

  function requireSame(password, confirmation) {
    if (password.value !== confirmation.value) throw new Error('確認用のパスワードが一致しません。');
  }

  // ---------------------------------------------------------------- チャンネル一覧

  function channelsView(ctx) {
    const list = h('div');
    screen('チャンネル', {
      actions: [
        me.role === 'admin' ? h('a', { class: 'bar-link', href: '#/admin' }, 'ユーザ管理') : null,
        h('a', { class: 'bar-link', href: '#/settings' }, '設定'),
      ],
    }, h('a', { class: 'button primary wide', href: '#/new' }, '新しいチャンネル'), list);

    let shown = '';
    const update = async () => {
      const { channels } = await get('/api/channels');
      const key = JSON.stringify([channels, dayOf(Date.now())]);
      if (!ctx.alive || key === shown) return; // 変化がなければ、操作中の画面を作り直さない
      shown = key;
      list.replaceChildren(channels.length
        ? h('ul', { class: 'list' }, channels.map(channelItem))
        : h('p', { class: 'empty' }, 'まだチャンネルがありません。「新しいチャンネル」から相手を選ぶと、やり取りを始められます。'));
    };
    load(ctx, list, update);
    ctx.refresh = backgroundRefresh(ctx, update);
    ctx.onMessage = ctx.refresh;
    ctx.onChannels = ctx.refresh;
  }

  function channelItem(channel) {
    const last = channel.lastMessage;
    return h('li', {}, h('a', { class: 'channel', href: `#/channels/${channel.id}` },
      h('span', { class: 'channel-title' }, channel.title),
      h('span', { class: 'channel-time' }, shortTime(last ? last.createdAt : channel.createdAt)),
      h('span', { class: 'channel-last' }, last ? excerpt(last) : ''),
      channel.unreadCount
        ? h('span', { class: 'badge', 'aria-label': `未読${channel.unreadCount}件` },
          channel.unreadCount > 99 ? '99+' : String(channel.unreadCount))
        : null));
  }

  function excerpt(message) {
    if (message.kind === 'system') return message.body;
    const text = message.kind === 'file' ? `ファイル: ${message.file.name}` : message.body.replace(/\s+/g, ' ').trim();
    return `${message.user.displayName}: ${text.slice(0, 100)}`;
  }

  // ---------------------------------------------------------------- 相手の選択

  const searchable = (text) => text.normalize('NFKC').toLowerCase();

  // 検索しながら複数の人を選ぶ部品。検索で隠れた人の選択も残る。
  function picker(label, emptyText) {
    const selected = new Set();
    let users = [];
    const search = field(label, { type: 'search', autocomplete: 'off', autocapitalize: 'none', placeholder: '名前かIDで検索' });
    const list = h('ul', { class: 'list picker' });
    const count = h('p', { class: 'hint', role: 'status' });
    const empty = h('p', { class: 'empty' });

    function filter() {
      const query = searchable(search.input.value.trim());
      let visible = 0;
      users.forEach((user, i) => {
        const match = searchable(`${user.displayName} ${user.loginId}`).includes(query);
        list.children[i].hidden = !match;
        if (match) visible++;
      });
      empty.textContent = users.length ? 'あてはまる人がいません。' : emptyText;
      empty.hidden = visible > 0;
    }
    function showCount() {
      count.textContent = selected.size ? `${selected.size}人を選択中` : '相手を選んでください';
    }
    search.input.addEventListener('input', filter);
    search.input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') event.preventDefault(); // 検索のつもりのEnterで作成・招待しない
    });

    return {
      element: h('div', {}, search.row, count, list, empty),
      selected: () => [...selected],
      setUsers(next) {
        users = next;
        for (const id of selected) if (!users.some((user) => user.id === id)) selected.delete(id);
        list.replaceChildren(...users.map((user) => {
          const checkbox = h('input', {
            type: 'checkbox', value: user.id,
            onChange: () => {
              if (checkbox.checked) selected.add(user.id);
              else selected.delete(user.id);
              showCount();
            },
          });
          checkbox.checked = selected.has(user.id);
          return h('li', {}, h('label', { class: 'person' }, checkbox, personName(user)));
        }));
        filter();
        showCount();
      },
    };
  }

  const personName = (user) => h('span', { class: 'person-name' },
    user.displayName, h('span', { class: 'login-id' }, `ID: ${user.loginId}`));

  function newChannelView(ctx) {
    const name = field('チャンネル名(任意)', { type: 'text', autocomplete: 'off' }, '空のままなら、参加者の名前を表示します。50文字まで');
    const people = picker('相手', 'まだ選べる人がいません。利用の申請が承認されると、ここに出ます。');
    const main = h('div');
    screen('新しいチャンネル', { back: '#/channels' }, main);
    load(ctx, main, async () => {
      const { users } = await get('/api/users');
      if (!ctx.alive) return;
      people.setUsers(users);
      main.replaceChildren(form('作成', [name.row, people.element], async () => {
        const memberIds = people.selected();
        if (!memberIds.length) throw new Error('相手を1人以上選んでください。');
        const { channel } = await post('/api/channels', { name: name.input.value, memberIds });
        if (ctx.alive) go(`/channels/${channel.id}`);
      }));
    });
  }

  // ---------------------------------------------------------------- メンバーと招待

  function membersView(ctx, channelId) {
    const main = h('div');
    const members = h('ul', { class: 'list' });
    const heading = h('h2');
    const result = h('p', { class: 'note', role: 'status', hidden: true });
    const people = picker('招待する人', '招待できる人はいません。');
    screen('メンバー', { back: `#/channels/${channelId}` }, main);

    let shown = '';
    const update = async () => {
      const [{ channel }, { users }] = await Promise.all([get(`/api/channels/${channelId}`), get('/api/users')]);
      const key = JSON.stringify([channel.members, users]);
      if (!ctx.alive || key === shown) return;
      shown = key;
      heading.textContent = `参加者(${channel.members.length}人)`;
      members.replaceChildren(...channel.members.map((member) => h('li', { class: 'person' },
        personName(member), member.active ? null : h('span', { class: 'tag' }, '停止中'))));
      const joined = new Set(channel.members.map((member) => member.id));
      people.setUsers(users.filter((user) => !joined.has(user.id)));
    };
    load(ctx, main, async () => {
      await update();
      if (!ctx.alive) return;
      main.replaceChildren(
        result, heading, members,
        h('h2', {}, '招待'),
        h('p', { class: 'hint' }, '招待した人は、これまでの履歴とファイルも見られます'),
        form('招待する', [people.element], async () => {
          const userIds = people.selected();
          if (!userIds.length) throw new Error('招待する人を1人以上選んでください。');
          result.hidden = true;
          await post(`/api/channels/${channelId}/members`, { userIds });
          result.textContent = `${userIds.length}人を招待しました`;
          result.hidden = false;
          await ctx.refresh();
        }));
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

  function composer(channelId) {
    const draft = draftOf(channelId);
    const textarea = h('textarea', {
      id: 'message-text', rows: 1, placeholder: 'メッセージ', enterkeyhint: 'enter',
      onInput: () => {
        draft.text = textarea.value;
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
      },
    });
    const attach = h('label', { class: 'icon-button attach', for: 'message-file' },
      h('span', { 'aria-hidden': 'true' }, '＋'), h('span', { class: 'visually-hidden' }, 'ファイルを添付'));
    const send = h('button', { type: 'submit', class: 'primary' }, '送信');
    const fileName = h('span', { class: 'file-name' });
    const removeFile = h('button', {
      type: 'button',
      onClick: () => {
        draft.file = null;
        draft.error = '';
        update();
      },
    }, '取り消す');
    const fileBar = h('div', { class: 'draft-file' }, fileName, removeFile);
    const sending = h('p', { class: 'hint', role: 'status' });
    const errorText = h('span', { role: 'alert' });
    const retry = h('button', { type: 'button', onClick: () => sendDraft(draft) }, 'もう一度送る');
    const errorBar = h('div', { class: 'draft-error error' }, errorText, retry);

    function fitHeight() {
      textarea.style.height = 'auto';
      textarea.style.height = `${Math.min(textarea.scrollHeight + 2, 140)}px`;
    }
    function update() {
      const hasContent = draft.text.trim() !== '' || draft.file !== null;
      if (textarea.value !== draft.text) {
        textarea.value = draft.text;
        fitHeight();
      }
      textarea.readOnly = draft.sending;
      fileInput.disabled = draft.sending;
      removeFile.disabled = draft.sending;
      send.disabled = draft.sending || !hasContent;
      fileBar.hidden = draft.file === null;
      fileName.textContent = draft.file ? `${draft.file.name}(${formatSize(draft.file.size)})` : '';
      sending.textContent = draft.sending
        ? (draft.file ? 'ファイルを送信中です。終わるまで画面を閉じないでください。' : '送信中…')
        : '';
      errorText.textContent = draft.error;
      errorBar.hidden = draft.error === '';
      retry.hidden = !hasContent;
    }

    const element = h('form', {
      class: 'composer',
      onSubmit: (event) => {
        event.preventDefault();
        sendDraft(draft);
      },
    }, errorBar, fileBar, sending,
    h('div', { class: 'composer-row' }, fileInput, attach,
      h('label', { class: 'visually-hidden', for: 'message-text' }, 'メッセージ'), textarea, send));

    draft.onChange = update;
    update();
    return { element, draft, fitHeight };
  }

  // ---------------------------------------------------------------- チャンネル

  function channelView(ctx, channelId) {
    const known = new Set(); // 表示済みのメッセージid
    let oldest = null; // 表示中で一番古い { message, separator }
    let newest = null; // 表示中で一番新しいメッセージ
    let readId = 0; // 既読として送ったid

    const older = h('button', { type: 'button', class: 'older', onClick: loadOlder }, '以前のメッセージを読む');
    const olderError = h('p', { class: 'error', role: 'alert' });
    const items = h('div', { class: 'messages' });
    const log = h('div', { class: 'log', role: 'log', 'aria-label': 'メッセージの履歴', tabindex: '0', onScroll });
    const jump = h('button', { type: 'button', class: 'jump primary', hidden: true, onClick: () => toBottom() }, '新しいメッセージ');
    const membersLink = h('a', { class: 'bar-link', href: `#/channels/${channelId}/members` }, 'メンバー');
    const input = composer(channelId);
    const heading = screen('チャンネル', { back: '#/channels', actions: [membersLink], fixed: true },
      h('div', { class: 'log-area' }, log, jump), input.element);
    input.fitHeight();

    const url = `/api/channels/${channelId}`;
    const fetchPage = (query) => get(`${url}/messages?limit=${PAGE_SIZE}${query}`);

    async function updateHeader() {
      const { channel } = await get(url);
      if (!ctx.alive) return;
      if (heading.textContent !== channel.title) setTitle(heading, channel.title);
      membersLink.textContent = `メンバー ${channel.members.length}`;
    }

    // ---- 位置と既読

    const atBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight <= NEAR_BOTTOM;
    let following = true; // 一番下を見ている

    function onScroll() {
      following = atBottom();
      if (following) jump.hidden = true;
      markRead();
    }
    function toBottom() {
      log.scrollTop = log.scrollHeight;
      following = true;
      jump.hidden = true;
      markRead();
    }
    function markRead() {
      if (!ctx.alive || !newest || newest.id <= readId) return;
      if (document.visibilityState !== 'visible' || !atBottom()) return;
      const id = newest.id;
      readId = id;
      post(`${url}/read`, { messageId: id }).catch(() => {
        if (readId === id) readId = 0; // 次の更新で送り直す
      });
    }

    // ---- 表示

    const separatorFor = (message) => h('p', { class: 'day' }, dayOf(message.createdAt));

    function append(messages) {
      for (const message of messages) {
        if (known.has(message.id)) continue;
        known.add(message.id);
        const newDay = !newest || dayOf(newest.createdAt) !== dayOf(message.createdAt);
        const separator = newDay ? separatorFor(message) : null;
        if (separator) items.append(separator);
        items.append(messageItem(message));
        oldest ??= { message, separator };
        newest = message;
      }
    }

    function prepend(messages) {
      const fresh = messages.filter((message) => !known.has(message.id));
      if (!fresh.length) return;
      const nodes = [];
      let previous = null;
      let firstSeparator = null;
      for (const message of fresh) {
        known.add(message.id);
        if (!previous || dayOf(previous.createdAt) !== dayOf(message.createdAt)) {
          const separator = separatorFor(message);
          firstSeparator ??= separator;
          nodes.push(separator);
        }
        nodes.push(messageItem(message));
        previous = message;
      }
      // つなぎ目が同じ日なら、これまで先頭にあった日付の区切りは要らない
      if (dayOf(previous.createdAt) === dayOf(oldest.message.createdAt)) oldest.separator.remove();
      items.prepend(...nodes);
      oldest = { message: fresh[0], separator: firstSeparator };
    }

    // ---- 読み込み

    async function loadLatest() {
      const [{ messages, hasMore }] = await Promise.all([fetchPage(''), updateHeader()]);
      if (!ctx.alive) return;
      older.hidden = !hasMore;
      log.replaceChildren(older, olderError, items);
      append(messages);
      toBottom();
    }

    async function loadOlder() {
      older.disabled = true;
      olderError.textContent = '';
      try {
        const { messages, hasMore } = await fetchPage(`&before=${oldest.message.id}`);
        if (!ctx.alive) return;
        // 上に増えた分だけずらし、見ていた位置を保つ
        const { scrollHeight, scrollTop } = log;
        prepend(messages);
        older.hidden = !hasMore;
        log.scrollTop = scrollTop + (log.scrollHeight - scrollHeight);
      } catch (err) {
        olderError.textContent = err.message;
      } finally {
        older.disabled = false;
      }
    }

    async function loadNewer() {
      let more = true;
      while (more && ctx.alive) {
        const page = await fetchPage(`&after=${newest.id}`);
        if (!ctx.alive) return;
        const fresh = page.messages.filter((message) => !known.has(message.id));
        const follow = atBottom() || fresh.some((message) => message.user.id === me.id && message.kind !== 'system');
        append(fresh);
        if (fresh.length) {
          if (follow) toBottom();
          else jump.hidden = false;
        }
        more = page.hasMore;
      }
      markRead();
    }

    // 入力欄が伸びたときなどに、一番下を見ていたらそのまま下に保つ
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(() => { if (following && newest) toBottom(); });
      observer.observe(log);
      ctx.onDestroy = () => observer.disconnect();
    }

    load(ctx, log, async () => {
      await loadLatest();
      if (!ctx.alive) return;
      const catchUp = backgroundRefresh(ctx, loadNewer);
      const catchUpAll = backgroundRefresh(ctx, async () => {
        await catchUp();
        await updateHeader();
      });
      ctx.refresh = catchUpAll;
      ctx.onChannels = catchUpAll;
      ctx.onMessage = (id) => { if (id === channelId) catchUp(); };
      input.draft.onSent = () => { if (ctx.alive) catchUp(); };
      catchUp(); // 読み込んでいる間に届いた分
    });
  }

  function messageItem(message) {
    if (message.kind === 'system') return h('p', { class: 'system' }, message.body);
    const mine = message.user.id === me.id;
    return h('article', { class: mine ? 'message mine' : 'message' },
      h('p', { class: mine ? 'visually-hidden' : 'author' }, mine ? '自分' : message.user.displayName),
      h('div', { class: 'bubble' },
        message.kind === 'file' ? fileContent(message.file) : h('p', { class: 'text' }, message.body)),
      h('time', { datetime: new Date(message.createdAt).toISOString() }, formats.time.format(message.createdAt)));
  }

  function fileContent(file) {
    const url = `/api/files/${file.id}`;
    let preview = null;
    if (file.inline === 'image') {
      preview = h('a', { class: 'image', href: `${url}?inline=1`, target: '_blank', rel: 'noopener' },
        h('img', { src: `${url}?inline=1`, alt: file.name, loading: 'lazy' }));
    } else if (file.inline === 'audio') {
      preview = h('audio', { controls: true, preload: 'none', src: `${url}?inline=1`, 'aria-label': file.name });
    }
    return h('div', { class: 'file' }, preview,
      h('p', { class: 'file-name' }, file.name),
      h('p', { class: 'file-meta' }, formatSize(file.size)),
      h('a', { class: 'button', href: url, 'aria-label': `${file.name}をダウンロード` }, 'ダウンロード'));
  }

  // ---------------------------------------------------------------- ユーザ管理

  function adminView(ctx) {
    const main = h('div');
    const error = h('p', { class: 'error', role: 'alert' });
    const result = h('p', { class: 'hint', role: 'status' });
    screen('ユーザ管理', { back: '#/channels' }, error, result, main);

    let shown = '';
    const update = async () => {
      const { users } = await get('/api/admin/users');
      const key = JSON.stringify(users);
      if (!ctx.alive || key === shown) return;
      shown = key;
      render(users);
    };

    const actionButton = (user, action, label, question, done) => h('button', {
      type: 'button',
      class: action === 'approve' ? 'primary' : null,
      'aria-label': `${user.displayName}を${label}`,
      onClick: async (event) => {
        if (question && !window.confirm(question)) return;
        event.currentTarget.disabled = true;
        const button = event.currentTarget;
        error.textContent = '';
        result.textContent = '';
        try {
          await post(`/api/admin/users/${user.id}/${action}`);
          result.textContent = `${user.displayName}さん${done}`;
        } catch (err) {
          error.textContent = err.message;
        } finally {
          button.disabled = false;
        }
        await ctx.refresh?.();
      },
    }, label);

    const userItem = (user, detail, ...buttons) => h('li', { class: 'account' },
      h('div', {}, personName(user), h('p', { class: 'hint' }, detail)),
      buttons.length ? h('div', { class: 'buttons' }, ...buttons) : null);

    const section = (users, emptyText, item) => (users.length
      ? h('ul', { class: 'list' }, users.map(item))
      : h('p', { class: 'empty' }, emptyText));

    let rejectedOpen = false;
    function render(users) {
      const by = (...statuses) => users.filter((user) => statuses.includes(user.status));
      const pending = by('pending');
      const rejected = by('rejected');
      main.replaceChildren(
        h('h2', {}, `申請(${pending.length}件)`),
        section(pending, '承認待ちの申請はありません。', (user) => userItem(
          user, `申請: ${formats.full.format(user.createdAt)}`,
          actionButton(user, 'approve', '承認', null, 'を承認しました'),
          actionButton(user, 'reject', '却下', `${user.displayName}さん(ID: ${user.loginId})の申請を却下しますか?`, 'の申請を却下しました'))),
        h('h2', {}, '登録済みユーザ'),
        section(by('approved', 'disabled'), '登録済みのユーザはいません。', (user) => {
          const status = user.status === 'approved' ? '利用中' : '停止中';
          const detail = user.role === 'admin' ? `${status}・管理者` : status;
          if (user.id === me.id) return userItem(user, `${detail}・自分`);
          return userItem(user, detail, user.status === 'approved'
            ? actionButton(user, 'disable', '停止', `${user.displayName}さん(ID: ${user.loginId})を停止しますか?すぐに使えなくなります。`, 'を停止しました')
            : actionButton(user, 'enable', '再開', null, 'の利用を再開しました'));
        }),
        rejected.length
          ? h('details', {
            open: rejectedOpen,
            onToggle: (event) => { rejectedOpen = event.currentTarget.open; },
          }, h('summary', {}, `却下した申請(${rejected.length}件)`),
          h('ul', { class: 'list' }, rejected.map((user) => userItem(
            user, `却下: ${formats.full.format(user.decidedAt)}`))))
          : '');
    }

    load(ctx, main, async () => {
      await update();
      ctx.refresh = backgroundRefresh(ctx, update);
    });
  }

  // ---------------------------------------------------------------- 設定

  function settingsView() {
    const current = field('現在のパスワード', { type: 'password', required: true, autocomplete: 'current-password' });
    const next = field('新しいパスワード', { type: 'password', required: true, autocomplete: 'new-password' }, '8〜128文字');
    const confirmation = field('新しいパスワード(確認)', { type: 'password', required: true, autocomplete: 'new-password' });
    // パスワード管理機能が、どのIDのパスワードかを判別できるようにする
    const username = h('input', { type: 'text', autocomplete: 'username', value: me.loginId, hidden: true, readonly: true });
    const done = h('p', { class: 'note', role: 'status', hidden: true });
    const logoutError = h('p', { class: 'error', role: 'alert' });

    screen('設定', { back: '#/channels' },
      h('dl', { class: 'profile' },
        h('dt', {}, '表示名'), h('dd', {}, me.displayName),
        h('dt', {}, 'ID'), h('dd', {}, me.loginId)),
      h('h2', {}, 'パスワードの変更'),
      done,
      form('変更する', [username, current.row, next.row, confirmation.row], async () => {
        done.hidden = true;
        requireSame(next.input, confirmation.input);
        await post('/api/me/password', { currentPassword: current.input.value, newPassword: next.input.value });
        for (const { input } of [current, next, confirmation]) input.value = '';
        done.textContent = 'パスワードを変更しました。他の端末ではもう一度ログインが必要です';
        done.hidden = false;
      }),
      h('h2', {}, 'ログアウト'),
      logoutError,
      h('button', {
        type: 'button',
        class: 'wide',
        onClick: async (event) => {
          const button = event.currentTarget;
          button.disabled = true;
          logoutError.textContent = '';
          try {
            await post('/api/logout');
            me = null;
            drafts.clear();
            stopEvents();
            go('/login');
          } catch (err) {
            logoutError.textContent = err.message;
            button.disabled = false;
          }
        },
      }, 'ログアウト'));
  }

  // ---------------------------------------------------------------- 起動

  window.addEventListener('hashchange', route);
  window.addEventListener('online', refreshView);
  document.addEventListener('visibilitychange', refreshView);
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
