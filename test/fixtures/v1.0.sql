-- 1.0(05e49aa)のアプリで実際に作ったDBの写し。更新してもそのまま使えることを確かめるためのもの。
-- 中身はテスト用の架空のデータだけ。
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
INSERT INTO users (id, login_id, display_name, password_hash, role, status, created_at, decided_at, decided_by) VALUES (1, 'admin', '管理者', 'scrypt$32768$8$1$kOC6xxLN95+b61vScUkO3Q==$uVwHpNj/Rk6AFfoVNe1tdnAsA9ySGVyNGa2K+D2zta+tHLUv1huBnAEF85VVXRHzKpUqo5J8qBxj2tfm1R1WPg==', 'admin', 'approved', 1796083201000, 1796083201000, NULL);
INSERT INTO users (id, login_id, display_name, password_hash, role, status, created_at, decided_at, decided_by) VALUES (2, 'hanako', '花子', 'scrypt$32768$8$1$XcsK4U+FoEJtHOs22w2BIQ==$TRPXOaB6EXxTaSYvqQ7V/gHnliDheXaZdXuY9GS2jtHOE1ERSpLuGIISjrVoksZVwWnwhKQ2f90ULL+dGhfeSg==', 'user', 'approved', 1796083205000, 1796083208000, 1);
INSERT INTO users (id, login_id, display_name, password_hash, role, status, created_at, decided_at, decided_by) VALUES (3, 'taro', '太郎', 'scrypt$32768$8$1$HH9oAwQIVKQuC05X6uTu0Q==$+Jc11K56ZPAiqGAWjQEM8jvZEfw6c/sBcDxOhMggrPOA6yMj/AQV24KF6/uOjIilQDx5AY742ntFjf0ZeJJYhA==', 'user', 'approved', 1796083206000, 1796083210000, 1);
INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at) VALUES ('02dcd3a4e56089b844121df2c8ace04ba5521699ce5ecae198d3e2c84937f65c', 1, 1796083204000, 1796083204000);
INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at) VALUES ('becb1f8a8af6c747a3070228e5177e16627e9f2d0bc145776c7b984df3c9cb71', 2, 1796083212000, 1796083212000);
INSERT INTO channels (id, name, created_by, created_at) VALUES (1, '', 2, 1796083215000);
INSERT INTO channel_members (channel_id, user_id, joined_at, invited_by, last_read_message_id) VALUES (1, 2, 1796083215000, NULL, 3);
INSERT INTO channel_members (channel_id, user_id, joined_at, invited_by, last_read_message_id) VALUES (1, 3, 1796083215000, 2, 0);
INSERT INTO messages (id, channel_id, user_id, kind, body, client_key, created_at) VALUES (1, 1, 2, 'system', '花子さんがチャンネルを作成しました', NULL, 1796083216000);
INSERT INTO messages (id, channel_id, user_id, kind, body, client_key, created_at) VALUES (2, 1, 2, 'text', '1.0の投稿', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 1796083219000);
INSERT INTO messages (id, channel_id, user_id, kind, body, client_key, created_at) VALUES (3, 1, 2, 'file', '', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 1796083221000);
INSERT INTO files (id, message_id, original_name, mime, size, created_at) VALUES ('107c3fb7dd4dec0a4f4ff98b49dd9303', 3, '申し送り.txt', 'application/octet-stream', 18, 1796083222000);
PRAGMA user_version = 1;
