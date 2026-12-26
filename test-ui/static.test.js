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

// ---- UI設計書の値の検査

const block = (text, from) => {
  const start = text.indexOf('{', text.indexOf(from)) + 1;
  let depth = 1;
  let end = start;
  while (depth > 0) {
    if (text[end] === '{') depth++;
    if (text[end] === '}') depth--;
    end++;
  }
  return text.slice(start, end - 1);
};
const plainCss = css.replace(/\/\*[\s\S]*?\*\//g, '');
const tokens = (text) => Object.fromEntries([...text.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})/g)].map((m) => [m[1], m[2]]));
const light = tokens(block(plainCss, ':root'));
const dark = { ...light, ...tokens(block(plainCss, '@media (prefers-color-scheme: dark)')) };

function contrast(a, b) {
  const [bright, dim] = [a, b].map((color) => {
    const [r, g, blue] = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16) / 255)
      .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * blue;
  }).sort((x, y) => y - x);
  return (bright + 0.05) / (dim + 0.05);
}

test('UT-03 文字と線の濃さが、明暗どちらの配色でも基準を満たす', () => {
  const lines = [0, 1, 2, 3, 4, 5];
  const grounds = ['floor', 'log', 'raised'];
  const pairs = [
    ...['ink', 'ink-2'].flatMap((text) => [...grounds, ...lines.map((n) => `t${n}`)].map((ground) => [text, ground, 4.5])),
    ...lines.flatMap((n) => grounds.map((ground) => [`l${n}`, ground, 4.5])),
    ...lines.map((n) => ['white', `f${n}`, 4.5]),
    ['on-act', 'act', 4.5], ['danger', 'floor', 4.5], ['danger', 'danger-tint', 4.5], ['ink', 'ok-tint', 4.5],
    ...grounds.map((ground) => ['edge', ground, 3]),
    ...lines.map((n) => [`l${n}`, `t${n}`, 3]),
    ['ok', 'ok-tint', 3],
  ];
  for (const [name, colors] of [['明', light], ['暗', dark]]) {
    const table = { ...colors, white: '#ffffff' };
    for (const [a, b, minimum] of pairs) {
      assert.ok(table[a] && table[b], `${a}か${b}の色がない`);
      const value = contrast(table[a], table[b]);
      assert.ok(value >= minimum, `${name}: ${a} と ${b} が ${value.toFixed(2)}`);
    }
  }
  assert.equal(light.l0, '#1d5fd1');
  assert.equal(dark.t5, '#0f424d');
});

test('UT-04 使わないと決めた機能と書き方がない', () => {
  for (const [name, text] of Object.entries({ html, css, js, icon: read('icon.svg') })) {
    for (const word of ['vibrate', 'startViewTransition', 'showModal', 'popover', 'data:', 'blob:', 'url(',
      '@import', '<style', "setAttribute('style'", 'window.confirm', 'confirm(']) {
      assert.ok(!text.includes(word), `${name}: ${word}`);
    }
  }
  assert.ok(html.includes('<div id="overlay"></div>'));
  assert.match(html, /name="theme-color" content="#ffffff" media="\(prefers-color-scheme: light\)"/);
  assert.match(html, /name="theme-color" content="#14171b" media="\(prefers-color-scheme: dark\)"/);
});

test('UT-05 動かしている属性が、決めた範囲だけ', () => {
  const allowed = ['transform', 'opacity', 'stroke-dashoffset', 'background-color', 'color', 'border-color'];
  const frames = [...plainCss.matchAll(/@keyframes [\w-]+/g)].map((m) => block(plainCss.slice(m.index), m[0]));
  assert.ok(frames.length > 10);
  for (const frame of frames) {
    for (const [, property] of frame.matchAll(/([\w-]+)\s*:/g)) assert.ok(allowed.includes(property), property);
  }
  let count = 0;
  for (const [, selector, body] of plainCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    for (const [, value] of body.matchAll(/transition:\s*([^;]+)/g)) {
      for (const part of value.replace(/\([^)]*\)/g, '').split(',')) {
        const property = part.trim().split(/\s+/)[0];
        const isFocusRing = property === 'box-shadow' && selector.trim() === 'input, textarea';
        assert.ok(allowed.includes(property) || isFocusRing, `${selector.trim()}: ${property}`);
        count++;
      }
    }
  }
  assert.ok(count > 10);
  // スクリプトから動かすのはtransformだけ
  assert.equal([...js.matchAll(/\.animate\(/g)].length, 1);
  assert.match(js, /\.animate\(\s*\[\{ transform: `translate\(.*\)` \}, \{ transform: 'none' \}\],/);
});

test('UT-06 動きの指定は、動きを減らさない設定の中だけにある', () => {
  assert.ok(plainCss.includes('@media (prefers-reduced-motion: reduce)'));
  const reduce = block(plainCss, '@media (prefers-reduced-motion: reduce)');
  assert.match(reduce, /animation-duration: 1ms !important/);
  assert.match(reduce, /\.loading \{ animation-delay: 200ms !important; \}/); // 短い読み込みでちらつかせない
  assert.match(reduce, /\.busy::after, \.composer\.sending::before, \.loading i::after \{[^}]*animation: none/);
  const outside = plainCss
    .replace(block(plainCss, '@media (prefers-reduced-motion: no-preference)'), '')
    .replace(reduce, '');
  const animated = [...outside.matchAll(/([^{}]+)\{([^{}]*\banimation(?:-name)?:[^{}]*)\}/g)].map((m) => m[1].trim());
  assert.deepEqual(animated.sort(), ['.busy::after', '.composer.sending::before', '.lit', '.loading', '.loading i::after']);
  assert.doesNotMatch(js, /animationend|transitionend|\.finished/); // 動きの終わりを処理のきっかけにしない
});

test('UT-27 押す部品と入力欄の大きさ', () => {
  const rule = (selector) => {
    const found = [...plainCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find((m) => m[1].trim() === selector);
    assert.ok(found, `${selector}の指定がない`);
    return found[2];
  };
  const size = (selector, property) => Number(new RegExp(`(?:^|[\\s;])${property}:\\s*([\\d.]+)px`).exec(rule(selector))?.[1]);
  for (const [selector, width, height] of [
    ['button, .button', 'min-width', 'min-height'], ['.bar a', 'min-width', 'min-height'],
    ['.round', 'width', 'height'], ['.attach', 'width', 'height'], ['.send', 'width', 'height'],
    ['.player .round', 'width', 'height'], ['.with-toggle button', 'min-width', 'min-height'],
  ]) {
    assert.ok(size(selector, width) >= 44, `${selector}の幅`);
    assert.ok(size(selector, height) >= 44, `${selector}の高さ`);
  }
  for (const [selector, property] of [
    ['.channel', 'min-height'], ['.person', 'min-height'], ['.route button, .route span.me', 'min-height'],
    ['.text-link', 'min-height'], ['summary', 'min-height'], ['input, textarea', 'min-height'],
    ['input[type="range"]', 'height'], ['.image img', 'height'],
  ]) assert.ok(size(selector, property) >= 44, selector);
});

test('UT-39 会話の履歴の焦点の枠は、隠れないよう内側に描く', () => {
  assert.match(plainCss, /\.log:focus-visible \{ outline-offset: -\d+px; box-shadow: none; \}/);
});
