import { HttpError } from './errors.js';

const MAX_PER_USER = 10;
const MAX_BUFFERED = 256 * 1024;

// SSEの接続管理。送るのは「変わった」という合図だけで、内容は通常のAPIで取り直してもらう。
export class Events {
  #byUser = new Map(); // userId → Set<{ res, userId, tokenHash }>

  // guardは、失敗しても記録だけして続ける関数(report.js)
  constructor(sessions, guard) {
    this.sessions = sessions;
    this.guard = guard;
  }

  connect(res, session) {
    const userId = session.user.id;
    const connections = this.#byUser.get(userId) ?? new Set();
    if (connections.size >= MAX_PER_USER) {
      throw new HttpError(429, 'too_many_connections', '同時に開いている画面が多すぎます。');
    }
    const connection = { res, userId, tokenHash: session.tokenHash };
    connections.add(connection);
    this.#byUser.set(userId, connections);
    res.on('close', () => this.#remove(connection));

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
  }

  notify(userIds, event, data) {
    const text = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const userId of userIds) {
      for (const connection of this.#byUser.get(userId) ?? []) this.#write(connection, text);
    }
  }

  // セッションが無効になった接続を切り、残りに生存確認を送る。
  // 確認できなかった接続は、切らずに次の回に任せる。
  ping() {
    for (const connection of this.#all()) {
      this.guard('ping_failed', () => {
        if (this.sessions.check(connection.tokenHash)) this.#write(connection, ': ping\n\n');
        else this.#end(connection);
      });
    }
  }

  closeSession(tokenHash) {
    this.#endWhere((c) => c.tokenHash === tokenHash);
  }

  closeUser(userId, keepTokenHash) {
    this.#endWhere((c) => c.userId === userId && c.tokenHash !== keepTokenHash);
  }

  closeAll() {
    this.#endWhere(() => true);
  }

  get size() {
    return this.#all().length;
  }

  #all() {
    return [...this.#byUser.values()].flatMap((set) => [...set]);
  }

  #endWhere(matches) {
    for (const connection of this.#all()) if (matches(connection)) this.#end(connection);
  }

  #end(connection) {
    this.#remove(connection);
    connection.res.end();
  }

  #remove(connection) {
    const connections = this.#byUser.get(connection.userId);
    connections?.delete(connection);
    if (connections?.size === 0) this.#byUser.delete(connection.userId);
  }

  #write(connection, text) {
    // 電波が切れたまま残っている相手のために、いつまでも溜め込まない
    if (connection.res.writableLength > MAX_BUFFERED) connection.res.destroy();
    else connection.res.write(text);
  }
}
