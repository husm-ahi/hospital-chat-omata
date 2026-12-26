import assert from 'node:assert/strict';
import { JSDOM, VirtualConsole } from 'jsdom';
import { keepCookies } from '../test/helpers.js';

// jsdomで画面を開く。実際のサーバにHTTPで接続し、fetchとCookieだけを橋渡しする。
// sharingを渡すと、その画面と同じブラウザの別の画面として開く(Cookieを共有する)。
export async function openBrowser(t, base, { sharing } = {}) {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (err) => errors.push(err.message));
  virtualConsole.on('error', (...args) => errors.push(args.join(' ')));

  const jar = sharing?.jar ?? { cookie: '', device: '' };
  const browser = {
    jar, get cookie() { return jar.cookie; }, offline: false, dropResponse: false, requests: [], sources: [],
  };

  async function bridgedFetch(url, init = {}) {
    if (browser.offline) throw new TypeError('Failed to fetch');
    const headers = { ...init.headers };
    const cookies = [jar.cookie, jar.device].filter(Boolean);
    if (cookies.length) headers.Cookie = cookies.join('; ');
    let { body } = init;
    if (body instanceof browser.window.Blob) body = await readBlob(browser.window, body);
    browser.requests.push({ method: init.method ?? 'GET', url, body, headers });
    const res = await fetch(new URL(url, base), { method: init.method, headers, body });
    keepCookies(jar, res);
    if (browser.dropResponse && init.method === 'POST') {
      await res.arrayBuffer();
      throw new TypeError('Failed to fetch'); // サーバには届いたが、応答が戻らなかった
    }
    return res;
  }

  // 接続の状態を手で動かせるEventSource
  class FakeEventSource extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 1;
      browser.sources.push(this);
    }
    emit(type, data) {
      this.dispatchEvent(Object.assign(new Event(type), { data: JSON.stringify(data) }));
    }
    fail() {
      this.readyState = 2;
      this.dispatchEvent(new Event('error'));
    }
    close() { this.readyState = 2; }
  }

  const dom = await JSDOM.fromURL(`${base}/`, {
    runScripts: 'dangerously',
    resources: 'usable',
    pretendToBeVisual: true,
    virtualConsole,
    beforeParse(window) {
      browser.window = window;
      window.fetch = bridgedFetch;
      window.EventSource = FakeEventSource;
      // 確認は画面の中の板で行う。ブラウザの確認は使わない。
      window.confirm = (text) => {
        errors.push(`confirmが呼ばれた: ${text}`);
        return false;
      };
    },
  });
  const { document } = dom.window;
  t.after(() => dom.window.close());

  const visible = (element) => !element.closest('[hidden]');
  const all = (selector) => [...document.querySelectorAll(selector)].filter(visible);

  async function until(check, what) {
    for (let i = 0; i < 300; i++) {
      const value = check();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return assert.fail(`${what} が見つからない\n画面: ${document.getElementById('app').textContent}`);
  }

  const textOf = (element) => element.getAttribute('aria-label') ?? element.textContent.trim();
  const same = (wanted) => (element) => (wanted instanceof RegExp ? wanted.test(textOf(element)) : textOf(element) === wanted);

  return Object.assign(browser, {
    dom, document, errors, all, until,
    text: () => document.getElementById('app').textContent,
    heading: (text) => until(() => document.querySelector('h1')?.textContent === text, `見出し「${text}」`),
    see: (text) => until(() => browser.text().includes(text), `「${text}」`),
    gone: (text) => until(() => !browser.text().includes(text), `「${text}」が消えた状態`),
    // ボタンかリンクを、見えている文字で探して押す
    async click(text) {
      const element = await until(
        () => all('button, a, summary').find((el) => same(text)(el) && !el.disabled), `押せる「${text}」`,
      );
      element.click();
    },
    // 入力欄を、ラベルの文字で探す
    input: (label) => until(() => {
      const found = all('label').find(same(label));
      return found && (found.control ?? document.getElementById(found.getAttribute('for')));
    }, `入力欄「${label}」`),
    async fill(label, value) {
      const input = await browser.input(label);
      input.value = value;
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    },
    // 一覧から人を選ぶ
    async pick(name) {
      const label = await until(() => all('label.person').find((el) => el.textContent.includes(name)), `選択肢「${name}」`);
      label.click();
    },
    async attach(content, name, type) {
      const input = await until(() => document.querySelector('input[type=file]:not(:disabled)'), 'ファイルの入力欄');
      const file = new dom.window.File([content], name, { type });
      Object.defineProperty(input, 'files', { configurable: true, value: [file] });
      input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    },
    async login(loginId, password) {
      await browser.heading('院内チャット');
      await browser.fill('ID', loginId);
      await browser.fill('パスワード', password);
      await browser.click('ログイン');
      await browser.heading('チャンネル');
    },
    bubbles: () => all('.bubble').map((el) => el.textContent),
  });
}

const readBlob = (window, blob) => new Promise((resolve, reject) => {
  const reader = new window.FileReader();
  reader.onload = () => resolve(Buffer.from(reader.result));
  reader.onerror = () => reject(reader.error);
  reader.readAsArrayBuffer(blob);
});
