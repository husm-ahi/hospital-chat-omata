import { HttpError } from './errors.js';

export const LOGIN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{2,31}$/;
const CLIENT_KEY_RE = /^[A-Za-z0-9-]{8,64}$/;
// 文字の並びを入れ替えて別の名前に見せかけられる双方向制御文字
export const BIDI_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F]/gu;
export const CONTROL_RE = /\p{Cc}/gu;

// 空に見える名前を防ぐ: 空白と、幅のない文字など表示されない文字を除いて何か残ること
const VISIBLE_RE = /[^\s\u2800\p{Default_Ignorable_Code_Point}]/u;

const has = (re, text) => text.search(re) !== -1;

export const invalid = (message) => new HttpError(400, 'invalid_input', message);

// 文字数はUnicodeのコードポイントで数える
export const countChars = (text) => {
  let n = 0;
  for (const _ of text) n++;
  return n;
};

export function requireString(value, label) {
  if (typeof value !== 'string' || !value.isWellFormed()) {
    throw invalid(`${label}を正しく入力してください。`);
  }
  return value;
}

export function parseLoginId(value) {
  requireString(value, 'ID');
  if (!LOGIN_ID_RE.test(value)) {
    throw invalid('IDは半角英数字と . _ - の3〜32文字で、先頭は英数字にしてください。');
  }
  return value.toLowerCase();
}

// 正規化は長い文字列ほど重いので、その前に長さで断る。128文字のパスワードは必ず収まる。
const PASSWORD_UNITS = 1024;
export const isTooLongPassword = (value) => value.length > PASSWORD_UNITS;

export function isValidPassword(value) {
  if (isTooLongPassword(value)) return false;
  const n = countChars(value.normalize('NFC'));
  return n >= 8 && n <= 128;
}

export function parseNewPassword(value) {
  requireString(value, 'パスワード');
  if (!isValidPassword(value)) throw invalid('パスワードは8〜128文字にしてください。');
  return value;
}

function parseName(value, label, min) {
  const name = requireString(value, label).trim();
  const n = countChars(name);
  if (n < min || n > 50) throw invalid(`${label}は${min}〜50文字にしてください。`);
  if (has(CONTROL_RE, name) || has(BIDI_RE, name) || (name !== '' && !has(VISIBLE_RE, name))) {
    throw invalid(`${label}に使えない文字が含まれています。`);
  }
  return name;
}

export const parseDisplayName = (value) => parseName(value, '表示名', 1);
export const parseChannelName = (value) =>
  value === undefined ? '' : parseName(value, 'チャンネル名', 0);

export function parseMessageBody(value) {
  const body = requireString(value, 'メッセージ').replace(/\r\n?/g, '\n');
  if (body.trim() === '') throw invalid('メッセージを入力してください。');
  if (countChars(body) > 4000) throw invalid('メッセージは4,000文字までです。');
  if (body.includes('\0')) throw invalid('メッセージに使えない文字が含まれています。');
  return body;
}

export function parseClientKey(value) {
  if (typeof value !== 'string' || !CLIENT_KEY_RE.test(value)) {
    throw invalid('送信用のキー(clientKey)が正しくありません。');
  }
  return value;
}

export const isId = (value) => Number.isSafeInteger(value) && value > 0;

// 利用者idの配列を、重複とexcludeを除いて返す
export function parseUserIds(value, exclude) {
  if (!Array.isArray(value) || !value.every(isId)) throw invalid('相手の指定が正しくありません。');
  const ids = [...new Set(value)].filter((id) => id !== exclude);
  if (ids.length < 1) throw invalid('相手を1人以上選んでください。');
  if (ids.length > 100) throw invalid('一度に選べるのは100人までです。');
  return ids;
}

export function parseQueryInt(value, label, min, max = Number.MAX_SAFE_INTEGER) {
  if (value === null) return null;
  const n = /^\d{1,15}$/.test(value) ? Number(value) : NaN;
  if (!(n >= min && n <= max)) throw invalid(`${label}の指定が正しくありません。`);
  return n;
}
