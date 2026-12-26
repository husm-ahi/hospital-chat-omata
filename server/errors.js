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

// 通信が途中で切れた。応答する相手がいないので何も返さない。
export class ClientAborted extends Error {}
