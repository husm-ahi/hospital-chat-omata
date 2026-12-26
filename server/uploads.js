// ファイルを受け取る前の、容量と個数の確認(設計書8.5)
import { DAY } from './limits.js';
import { HttpError, storageFull } from './errors.js';

const MB = 1024 * 1024;
const formatLimit = (bytes) => {
  const mb = Math.floor(bytes / MB);
  return mb >= 1024 && mb % 1024 === 0 ? `${mb / 1024}GB` : `${mb}MB`;
};

export class Uploads {
  #active = new Set(); // 受信中のもの { userId, planned, written }

  // freeSpaceは、空き容量(バイト)を返す非同期関数
  constructor({ db, now, config, atOnce, freeSpace, report }) {
    Object.assign(this, { db, now, config, atOnce, freeSpace, report });
  }

  // 空き容量。調べられなければnull(その確認だけを省く)。
  async measure() {
    try {
      return await this.freeSpace();
    } catch (err) {
      this.report('free_space_unknown', { stack: err?.stack ?? String(err) });
      return null;
    }
  }

  // 確認してから場所を予約する。同時に来た要求がどちらも通らないよう、途中で待たない。
  // 戻り値のwrittenに書いた量を入れ、終わったら必ずreleaseに渡す。
  reserve(userId, planned, free) {
    const mine = [...this.#active].filter((upload) => upload.userId === userId);
    if (mine.length >= this.atOnce) {
      throw new HttpError(
        429, 'too_many_uploads',
        `同時に送れるファイルは${this.atOnce}個までです。ほかの送信が終わってから、もう一度お試しください。`,
        { 'Retry-After': '10' },
      );
    }

    const receiving = mine.reduce((sum, upload) => sum + upload.planned, 0);
    if (this.#sentToday(userId) + receiving + planned > this.config.dailyUploadBytes) {
      throw new HttpError(
        429, 'upload_quota',
        `24時間に送れるファイルの合計(${formatLimit(this.config.dailyUploadBytes)})に達しました。` +
          '時間をおいてから、もう一度お試しください。急ぎのときは管理者に連絡してください。',
        { 'Retry-After': '3600' },
      );
    }

    // 書いた分は空き容量にもう表れているので、まだ書いていない分だけを引く
    const unwritten = [...this.#active].reduce((sum, upload) => sum + upload.planned - upload.written, 0);
    if (free !== null && free - unwritten - planned < this.config.minFreeBytes) {
      this.report('storage_low', { freeBytes: free });
      throw storageFull();
    }

    const upload = { userId, planned, written: 0 };
    this.#active.add(upload);
    return upload;
  }

  release(upload) {
    this.#active.delete(upload);
  }

  #sentToday(userId) {
    return this.db.get(
      `SELECT coalesce(sum(f.size), 0) AS total
         FROM files f JOIN messages m ON m.id = f.message_id
        WHERE f.created_at > ? AND m.user_id = ?`,
      this.now() - DAY, userId,
    ).total;
  }
}
