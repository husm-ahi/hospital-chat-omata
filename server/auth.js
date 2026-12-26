import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { HttpError } from './errors.js';

const scrypt = promisify(crypto.scrypt);

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

// ---- パスワード ----

const COST = { N: 32768, r: 8, p: 1 };
const KEY_LENGTH = 64;

const derive = (password, salt, cost, length) =>
  scrypt(password.normalize('NFC'), salt, length, { ...cost, maxmem: 64 * 1024 * 1024 });

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await derive(password, salt, COST, KEY_LENGTH);
  const { N, r, p } = COST;
  return ['scrypt', N, r, p, salt.toString('base64'), key.toString('base64')].join('$');
}

// 存在しないIDでも同じ計算をして、応答時間からIDの有無を推測しにくくするための値
const DUMMY_HASH = [
  'scrypt', COST.N, COST.r, COST.p,
  crypto.randomBytes(16).toString('base64'),
  crypto.randomBytes(KEY_LENGTH).toString('base64'),
].join('$');

export async function verifyPassword(password, stored) {
  const [, N, r, p, salt, key] = (stored ?? DUMMY_HASH).split('$');
  const expected = Buffer.from(key, 'base64');
  const cost = { N: Number(N), r: Number(r), p: Number(p) };
  const actual = await derive(password, Buffer.from(salt, 'base64'), cost, expected.length);
  return crypto.timingSafeEqual(actual, expected) && stored != null;
}

// ---- セッション ----

const SESSION_MAX_AGE = 7 * 24 * HOUR;
const SESSION_IDLE = 12 * HOUR;
const TOUCH_INTERVAL = 5 * MINUTE;

export const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

export const sessionCookie = (token) =>
  `sid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MAX_AGE / 1000}`;
export const clearedCookie = 'sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0';

export function readCookie(req, wanted) {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [name, value] = part.trim().split('=');
    if (name === wanted && value) return value;
  }
  return null;
}

export const readToken = (req) => readCookie(req, 'sid');

export class Sessions {
  // guardは、失敗しても記録だけして続ける関数(report.js)
  constructor(db, now, guard) {
    this.db = db;
    this.now = now;
    this.guard = guard;
  }

  // 新しいセッションを作る。previousHashを渡すと、そのセッションを同時に終わらせる。
  create(userId, previousHash = null) {
    const token = crypto.randomBytes(32).toString('base64url');
    const now = this.now();
    this.db.tx(() => {
      if (previousHash !== null) this.remove(previousHash);
      this.db.run(
        'INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at) VALUES (?, ?, ?, ?)',
        hashToken(token), userId, now, now,
      );
    });
    return token;
  }

  fromRequest(req) {
    const token = readToken(req);
    return token ? this.check(hashToken(token)) : null;
  }

  // 有効なら { tokenHash, user } を返し、利用中として記録する。無効ならnull。
  check(tokenHash) {
    const row = this.db.get(
      `SELECT s.created_at, s.last_seen_at, u.id, u.login_id, u.display_name, u.role, u.status
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ?`,
      tokenHash,
    );
    const now = this.now();
    if (
      !row || row.status !== 'approved' ||
      now - row.created_at >= SESSION_MAX_AGE || now - row.last_seen_at >= SESSION_IDLE
    ) {
      return null;
    }
    if (now - row.last_seen_at >= TOUCH_INTERVAL) {
      // 記録できなくても(ディスクが満杯など)、ログインは有効なままにする
      this.guard('session_touch_failed', () => {
        this.db.run('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?', now, tokenHash);
      });
    }
    return {
      tokenHash,
      user: {
        id: row.id, loginId: row.login_id, displayName: row.display_name, role: row.role,
      },
    };
  }

  remove(tokenHash) {
    this.db.run('DELETE FROM sessions WHERE token_hash = ?', tokenHash);
  }

  // keepを渡すと、そのセッションだけ残す
  removeAll(userId, keep = '') {
    this.db.run('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?', userId, keep);
  }

  removeExpired() {
    const now = this.now();
    this.db.run(
      'DELETE FROM sessions WHERE created_at <= ? OR last_seen_at <= ?',
      now - SESSION_MAX_AGE, now - SESSION_IDLE,
    );
  }
}

// ---- ログイン制限 ----

const MAX_FAILURES = 10;
const LOCK_TIME = MINUTE;
const FORGET_AFTER = 10 * MINUTE;

// 数える枠。互いに影響しないので、他人が失敗を重ねても、いつもの端末と本人の操作は止まらない。
export const byLoginId = (loginId) => ({
  key: `id:${loginId}`,
  message: (n) => `失敗が続いたため、このIDのログインを一時的に止めています。${n}秒ほど待つか、いつも使っている端末からお試しください。`,
});
const ownMessage = (n) => `失敗が続いたため、一時的に止めています。${n}秒ほど待ってからもう一度お試しください。`;
export const byDevice = (userId, nonce) => ({ key: `device:${userId}:${nonce}`, message: ownMessage });
export const bySelf = (userId) => ({ key: `self:${userId}`, message: ownMessage });

const tooMany = (bucket, seconds) => new HttpError(
  429, 'too_many_attempts', bucket.message(seconds), { 'Retry-After': String(seconds) },
);

// 枠ごとに連続した失敗を数える。確認中の試行も数に入れ、
// 同時に大量に送って制限をすり抜けることを防ぐ。
export class LoginLimiter {
  #entries = new Map();

  constructor(now) {
    this.now = now;
  }

  // verifyを実行して結果(true/false)を返す。制限中は429を投げる。
  // verifyが例外で終わったとき(混雑や切断)は、失敗に数えない。
  async attempt(bucket, verify) {
    const { key } = bucket;
    const now = this.now();
    let entry = this.#entries.get(key);
    if (!entry || (!entry.checking && this.#isStale(entry, now))) {
      entry = { failures: 0, checking: 0, lockedUntil: 0, lastFailure: now };
      this.#entries.set(key, entry);
    }
    if (entry.lockedUntil > now) throw tooMany(bucket, Math.ceil((entry.lockedUntil - now) / 1000));
    if (entry.failures + entry.checking >= MAX_FAILURES) throw tooMany(bucket, 1);

    entry.checking++;
    try {
      const ok = await verify();
      if (ok) {
        entry.failures = 0;
      } else {
        entry.failures++;
        entry.lastFailure = this.now();
        if (entry.failures >= MAX_FAILURES) entry.lockedUntil = entry.lastFailure + LOCK_TIME;
      }
      return ok;
    } finally {
      entry.checking--;
      if (!entry.checking && !entry.failures) this.#entries.delete(key);
    }
  }

  cleanup() {
    const now = this.now();
    for (const [key, entry] of this.#entries) {
      if (!entry.checking && this.#isStale(entry, now)) this.#entries.delete(key);
    }
  }

  #isStale(entry, now) {
    return (entry.lockedUntil && entry.lockedUntil <= now) || now - entry.lastFailure >= FORGET_AFTER;
  }
}
