// node:sqliteを使うのはこのファイルだけにする
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_VERSION = 1;
const DEMO_MARK = 1212367921; // テストデータを入れたDBだけに付ける印(application_id)。ふだんは0

const SCHEMA = `
CREATE TABLE users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  login_id      TEXT NOT NULL UNIQUE,
  display_name  TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('user', 'admin')),
  status        TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'disabled')),
  created_at    INTEGER NOT NULL,
  decided_at    INTEGER,
  decided_by    INTEGER REFERENCES users(id)
) STRICT;

CREATE TABLE sessions (
  token_hash   TEXT PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id),
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
) STRICT;
CREATE INDEX sessions_user ON sessions(user_id);

CREATE TABLE channels (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE channel_members (
  channel_id           INTEGER NOT NULL REFERENCES channels(id),
  user_id              INTEGER NOT NULL REFERENCES users(id),
  joined_at            INTEGER NOT NULL,
  invited_by           INTEGER REFERENCES users(id),
  last_read_message_id INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (channel_id, user_id)
) STRICT;
CREATE INDEX channel_members_user ON channel_members(user_id);

CREATE TABLE messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id INTEGER NOT NULL REFERENCES channels(id),
  user_id    INTEGER NOT NULL REFERENCES users(id),
  kind       TEXT NOT NULL CHECK (kind IN ('text', 'file', 'system')),
  body       TEXT NOT NULL,
  client_key TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (channel_id, user_id, client_key)
) STRICT;
CREATE INDEX messages_channel ON messages(channel_id, id);

CREATE TABLE files (
  id            TEXT PRIMARY KEY,
  message_id    INTEGER NOT NULL UNIQUE REFERENCES messages(id),
  original_name TEXT NOT NULL,
  mime          TEXT NOT NULL,
  size          INTEGER NOT NULL,
  created_at    INTEGER NOT NULL
) STRICT;
`;

// 1.0のDBにも足す索引。版は上げないので、前の版のアプリでも同じDBを開ける。
const ADDED_INDEX = 'CREATE INDEX IF NOT EXISTS files_created ON files(created_at)';

// guardは、失敗しても記録だけして続ける関数(report.js)
export function openDb(file, guard = (event, run) => run()) {
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA busy_timeout = 5000');
  raw.exec('PRAGMA journal_mode = WAL');
  raw.exec('PRAGMA synchronous = FULL');
  raw.exec('PRAGMA foreign_keys = ON');

  const statements = new Map();
  const prepare = (sql) => {
    let statement = statements.get(sql);
    if (!statement) statements.set(sql, (statement = raw.prepare(sql)));
    return statement;
  };

  // 容量不足などでは、SQLiteが先に自分で取り消していて「取り消す対象がない」と
  // 失敗することがある。元のエラーを伝えるほうが大事なので、ここでの失敗は無視する。
  const rollback = () => {
    try {
      raw.exec('ROLLBACK');
    } catch { /* 取り消し済み */ }
  };

  const db = {
    get: (sql, ...args) => prepare(sql).get(...args),
    all: (sql, ...args) => prepare(sql).all(...args),
    // 戻り値: { changes, lastInsertRowid }
    run: (sql, ...args) => prepare(sql).run(...args),
    // fnは同期関数に限る。途中でawaitすると他のリクエストの更新が混ざる。
    tx(fn) {
      raw.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        if (result instanceof Promise) throw new Error('トランザクション内で非同期処理は使えません');
        raw.exec('COMMIT');
        return result;
      } catch (err) {
        rollback();
        throw err;
      }
    },
    // テストデータ用の印。トランザクションの中で付け、取り消されれば元に戻る。
    isDemo: () => raw.prepare('PRAGMA application_id').get().application_id === DEMO_MARK,
    markDemo: () => raw.exec(`PRAGMA application_id = ${DEMO_MARK}`),
    close: () => raw.close(),
  };

  const { user_version: version } = db.get('PRAGMA user_version');
  if (version === 0) {
    db.tx(() => {
      raw.exec(SCHEMA);
      raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
  } else if (version !== SCHEMA_VERSION) {
    raw.close();
    throw new Error(`データベースの版(${version})に対応していません。`);
  }
  // 作れなくても遅くなるだけなので、起動は続ける
  guard('index_failed', () => raw.exec(ADDED_INDEX));
  return db;
}
