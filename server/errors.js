// 利用者に返すエラー。messageは画面にそのまま表示される。
export class HttpError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

export const notFound = () => new HttpError(404, 'not_found', '見つかりませんでした。');
export const unauthorized = () =>
  new HttpError(401, 'unauthorized', 'もう一度ログインしてください。');
export const storageFull = () =>
  new HttpError(507, 'storage_full', 'サーバーの空き容量が足りません。管理者に連絡してください。');

// 通信が途中で切れた。応答する相手がいないので何も返さない。
export class ClientAborted extends Error {}

const DISK_FULL_CODES = ['ENOSPC', 'EDQUOT'];
// 13 = SQLITE_FULL、4874 = SQLITE_IOERR_SHMSIZE(満杯の状態でDBを開くと出る)
const DISK_FULL_SQLITE = [13, 4874];

export const isDiskFull = (err) =>
  DISK_FULL_CODES.includes(err?.code) || DISK_FULL_SQLITE.includes(err?.errcode);
