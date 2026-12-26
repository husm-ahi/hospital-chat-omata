// 「使い慣れた端末」の印。ログインに成功した端末に渡すCookieで、これだけではログインできない。
// 印がある端末は、失敗の回数と計算の順番を別の枠で扱う(設計書5.3)。
import crypto from 'node:crypto';
import { readCookie } from './auth.js';

const MAX_ITEMS = 5; // 共用の端末で覚えておく人数
const MAX_AGE = 180 * 24 * 60 * 60;
const ITEM_RE = /^([1-9]\d{0,14})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;

// 鍵にpassword_hashを使うので、パスワードを変えると古い印は自動で無効になる
const sign = (user, nonce) =>
  crypto.createHmac('sha256', user.password_hash).update(`device-v1|${user.id}|${nonce}`).digest('base64url');

function readItems(req) {
  return (readCookie(req, 'device') ?? '').split('~', MAX_ITEMS)
    .map((text) => ITEM_RE.exec(text))
    .filter((match) => match !== null)
    .map(([text, userId, nonce, signature]) => ({ text, userId, nonce, signature }));
}

// userは { id, password_hash }。有効な印があればその乱数を、なければnullを返す。
export function findMark(req, user) {
  const item = readItems(req).find(({ userId, nonce, signature }) =>
    userId === String(user.id) &&
    crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(sign(user, nonce)))); // どちらも43文字
  return item?.nonce ?? null;
}

// この人の印を先頭に置いたCookie。nonceを渡さなければ新しい印を作る。
export function deviceCookie(req, user, nonce = null) {
  const value = nonce ?? crypto.randomBytes(16).toString('base64url');
  const others = readItems(req).filter((item) => item.userId !== String(user.id)).map((item) => item.text);
  const items = [`${user.id}.${value}.${sign(user, value)}`, ...others].slice(0, MAX_ITEMS);
  return `device=${items.join('~')}; HttpOnly; SameSite=Strict; Path=/api/; Max-Age=${MAX_AGE}`;
}
