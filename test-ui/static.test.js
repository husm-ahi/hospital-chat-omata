import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

const read = (name) => fs.readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');
const html = read('index.html');
const css = read('style.css');
const js = read('app.js');

test('AT-51 スマートフォン向けの指定がある', () => {
  assert.match(html, /<html lang="ja">/);
  assert.ok(html.includes('<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">'));
  assert.doesNotMatch(html, /user-scalable|maximum-scale/);
  assert.match(css, /overflow-wrap: anywhere/);
  assert.match(css, /height: 100vh;\s*height: 100dvh;/);
  assert.match(css, /env\(safe-area-inset-bottom\)/);
  assert.match(css, /input, textarea \{[^}]*font-size: 16px/);
  assert.match(css, /button, \.button \{[^}]*min-width: 44px;[^}]*min-height: 44px/);
  // 入力欄の文字を16pxより小さくする指定が、後から加わっていないこと
  for (const [, selector, body] of css.matchAll(/([^{}]*(?:input|textarea)[^{}]*)\{([^}]*)\}/g)) {
    const size = /font-size:\s*([\d.]+)px/.exec(body);
    if (size) assert.ok(Number(size[1]) >= 16, selector);
  }
});

test('AT-52 HTTPで動かない機能と、危険な書き方を使っていない', () => {
  for (const name of [
    'randomUUID', 'crypto.subtle', 'navigator.clipboard', 'serviceWorker', 'Notification', 'getUserMedia',
    'innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function',
  ]) {
    assert.ok(!js.includes(name) && !html.includes(name), name);
  }
  assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)/);
  assert.doesNotMatch(html, /\s(on\w+|style)=/);
  assert.doesNotMatch(html, /type="module"/);
  assert.doesNotMatch(js, /['"]?style['"]?\s*:/);
  // 外部のCDN、フォント、画像を読まない
  for (const text of [html, css, js]) {
    assert.doesNotMatch(text.replaceAll('http://www.w3.org/', ''), /https?:\/\/|url\(|@import/);
  }
});
