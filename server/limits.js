// 使いすぎを防ぐ上限。ふつうに使う人は当たらない値にしてある(設計書2.3、5.10)。
import { HOUR, MINUTE } from './auth.js';
import { ClientAborted, HttpError } from './errors.js';

export const DAY = 24 * HOUR;

export const DEFAULT_LIMITS = {
  posts: [{ max: 60, span: MINUTE }],
  channels: [{ max: 30, span: HOUR }, { max: 100, span: DAY }],
  invites: [{ max: 60, span: HOUR }],
  uploadsAtOnce: 3, // 1人が同時に送れるファイル
  uploadIdle: MINUTE, // 何も届かない受信を打ち切るまでの時間
  hashesAtOnce: 2, // 同時に動かすパスワード計算。残りの作業用スレッドをファイルの読み書きに残す
  hashesWaiting: 100, // 計算の順番待ち(列ごと)
};

// ---- 1人ごとの頻度 ----

const inSeconds = (ms) => `${Math.max(1, Math.ceil(ms / 1000))}秒`;
const inMinutes = (ms) =>
  (ms >= HOUR ? `${Math.ceil(ms / HOUR)}時間` : `${Math.max(1, Math.ceil(ms / MINUTE))}分`);

const TOO_MANY = {
  posts: ['too_many_posts', (ms) =>
    `短い時間に投稿が続いたため、少し止めています。${inSeconds(ms)}ほど待ってから、もう一度送ってください。`],
  channels: ['too_many_channels', (ms) =>
    `チャンネルの作成が続いたため、一時的に止めています。${inMinutes(ms)}ほど待ってから、もう一度お試しください。`],
  invites: ['too_many_invites', (ms) =>
    `招待が続いたため、一時的に止めています。${inMinutes(ms)}ほど待ってから、もう一度お試しください。`],
};

// 直近の時間幅の中の回数を、1人ごとに数える
export class RateLimit {
  #times = new Map(); // 利用者id → 使った時刻(古い順)

  constructor(kind, rules, now) {
    this.kind = kind;
    this.rules = rules;
    this.now = now;
    this.longest = Math.max(...rules.map((rule) => rule.span));
  }

  // 上限に達していれば429を投げる。数えるのはcountで行う。
  check(userId) {
    const times = this.#recent(userId);
    const now = this.now();
    let wait = 0;
    for (const { max, span } of this.rules) {
      if (times.length >= max) wait = Math.max(wait, times.at(-max) + span - now);
    }
    if (wait <= 0) return;
    const [code, message] = TOO_MANY[this.kind];
    throw new HttpError(429, code, message(wait), { 'Retry-After': String(Math.ceil(wait / 1000)) });
  }

  count(userId) {
    const times = this.#recent(userId);
    times.push(this.now());
    this.#times.set(userId, times);
  }

  cleanup() {
    for (const userId of this.#times.keys()) {
      const times = this.#recent(userId);
      if (times.length) this.#times.set(userId, times);
      else this.#times.delete(userId);
    }
  }

  get size() {
    return this.#times.size;
  }

  #recent(userId) {
    const now = this.now();
    return (this.#times.get(userId) ?? []).filter((time) => now - time < this.longest);
  }
}

// ---- 重い計算の順番待ち ----

const busy = () => new HttpError(
  503, 'busy', 'ただいま混み合っています。少し待ってから、もう一度お試しください。', { 'Retry-After': '3' },
);

// 決まった数だけを同時に動かす。待つ列は2つで、優先の列を先に処理する。
export class Turns {
  #running = 0;
  #first = [];
  #usual = [];

  constructor(atOnce, maxWaiting) {
    this.atOnce = atOnce;
    this.maxWaiting = maxWaiting;
  }

  // jobの結果を返す。順番が来たときにisGone()が真なら、実行せずにやめる。
  run(job, { first = false, isGone = () => false } = {}) {
    const queue = first ? this.#first : this.#usual;
    if (this.#running >= this.atOnce && queue.length >= this.maxWaiting) return Promise.reject(busy());
    return new Promise((resolve, reject) => {
      queue.push({ job, isGone, resolve, reject });
      this.#next();
    });
  }

  #next() {
    while (this.#running < this.atOnce) {
      const turn = this.#first.shift() ?? this.#usual.shift();
      if (!turn) return;
      if (turn.isGone()) {
        turn.reject(new ClientAborted());
        continue;
      }
      this.#running++;
      const work = (async () => turn.job())();
      work.then(turn.resolve, turn.reject).finally(() => {
        this.#running--;
        this.#next();
      });
    }
  }
}
