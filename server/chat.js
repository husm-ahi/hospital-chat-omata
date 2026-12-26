// チャンネルとメッセージの読み書き。権限の確認はrequireMemberに集める。
import { HttpError, notFound } from './errors.js';
import { inlineKind } from './storage.js';

const MESSAGE_SELECT = `
  SELECT m.id, m.channel_id, m.kind, m.body, m.created_at, m.user_id, u.display_name,
         f.id AS file_id, f.original_name, f.mime, f.size
    FROM messages m
    JOIN users u ON u.id = m.user_id
    LEFT JOIN files f ON f.message_id = m.id`;

const toMessage = (row) => ({
  id: row.id,
  channelId: row.channel_id,
  kind: row.kind,
  body: row.body,
  createdAt: row.created_at,
  user: { id: row.user_id, displayName: row.display_name },
  file: row.file_id === null ? null : {
    id: row.file_id,
    name: row.original_name,
    mime: row.mime,
    size: row.size,
    inline: inlineKind(row.mime),
  },
});

function titleOf(name, others) {
  if (name !== '') return name;
  const names = others.map((m) => m.displayName);
  if (names.length <= 3) return names.join('、');
  return `${names.slice(0, 3).join('、')} ほか${names.length - 3}人`;
}

export class Chat {
  constructor({ db, now, events }) {
    this.db = db;
    this.now = now;
    this.events = events;
  }

  // 参加していなければ、チャンネルが存在しない場合と同じ404にする
  requireMember(channelId, userId) {
    const member = this.db.get(
      'SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?', channelId, userId,
    );
    if (!member) throw notFound();
  }

  memberIds(channelId) {
    return this.db
      .all('SELECT user_id AS id FROM channel_members WHERE channel_id = ? ORDER BY joined_at, rowid', channelId)
      .map((row) => row.id);
  }

  // ---- チャンネル ----

  listChannels(userId) {
    const time = (c) => c.lastMessage?.createdAt ?? c.createdAt;
    return this.db
      .all('SELECT channel_id AS id FROM channel_members WHERE user_id = ?', userId)
      .map((row) => this.getChannel(row.id, userId))
      .sort((a, b) => time(b) - time(a) || (b.lastMessage?.id ?? 0) - (a.lastMessage?.id ?? 0));
  }

  getChannel(channelId, userId) {
    const channel = this.db.get('SELECT id, name, created_at FROM channels WHERE id = ?', channelId);
    const members = this.db.all(
      `SELECT u.id, u.login_id AS loginId, u.display_name AS displayName, u.status
         FROM channel_members cm JOIN users u ON u.id = cm.user_id
        WHERE cm.channel_id = ? ORDER BY cm.joined_at, cm.rowid`,
      channelId,
    ).map(({ status, ...member }) => ({ ...member, active: status === 'approved' }));
    const { n: unreadCount } = this.db.get(
      `SELECT count(*) AS n FROM messages
        WHERE channel_id = ? AND user_id <> ? AND kind <> 'system'
          AND id > (SELECT last_read_message_id FROM channel_members
                     WHERE channel_id = ? AND user_id = ?)`,
      channelId, userId, channelId, userId,
    );
    const last = this.db.get(
      `${MESSAGE_SELECT} WHERE m.channel_id = ? ORDER BY m.id DESC LIMIT 1`, channelId,
    );
    return {
      id: channel.id,
      name: channel.name,
      title: titleOf(channel.name, members.filter((m) => m.id !== userId)),
      members,
      unreadCount,
      lastMessage: last ? toMessage(last) : null,
      createdAt: channel.created_at,
    };
  }

  createChannel(user, name, memberIds) {
    const channelId = this.db.tx(() => {
      const names = this.#requireApproved(memberIds);
      const time = this.now();
      const { lastInsertRowid } = this.db.run(
        'INSERT INTO channels (name, created_by, created_at) VALUES (?, ?, ?)', name, user.id, time,
      );
      const id = Number(lastInsertRowid);
      this.#addMember(id, user.id, null, 0, time);
      for (const memberId of names.keys()) this.#addMember(id, memberId, user.id, 0, time);
      this.#insertMessage(id, user.id, 'system', `${user.displayName}さんがチャンネルを作成しました`, null);
      return id;
    });
    this.events.notify(this.memberIds(channelId), 'channels', {});
    return this.getChannel(channelId, user.id);
  }

  invite(user, channelId, userIds) {
    const added = this.db.tx(() => {
      const current = new Set(this.memberIds(channelId));
      const names = this.#requireApproved(userIds.filter((id) => !current.has(id)));
      if (!names.size) return false;
      // 参加前の投稿をすべて未読にしないよう、直前まで読んだことにする
      const lastId = this.#lastMessageId(channelId);
      const time = this.now();
      for (const id of names.keys()) this.#addMember(channelId, id, user.id, lastId, time);
      const invited = [...names.values()].map((name) => `${name}さん`).join('、');
      this.#insertMessage(channelId, user.id, 'system', `${user.displayName}さんが${invited}を招待しました`, null);
      return true;
    });
    if (added) this.events.notify(this.memberIds(channelId), 'channels', {});
    return this.getChannel(channelId, user.id);
  }

  markRead(channelId, userId, messageId) {
    this.#advanceRead(channelId, userId, Math.min(messageId, this.#lastMessageId(channelId)));
  }

  // ---- メッセージ ----

  listMessages(channelId, { limit, before, after }) {
    const rows = before !== null
      ? this.db.all(
        `${MESSAGE_SELECT} WHERE m.channel_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?`,
        channelId, before, limit + 1,
      )
      : after !== null
        ? this.db.all(
          `${MESSAGE_SELECT} WHERE m.channel_id = ? AND m.id > ? ORDER BY m.id LIMIT ?`,
          channelId, after, limit + 1,
        )
        : this.db.all(
          `${MESSAGE_SELECT} WHERE m.channel_id = ? ORDER BY m.id DESC LIMIT ?`, channelId, limit + 1,
        );
    const hasMore = rows.length > limit;
    const messages = rows.slice(0, limit).map(toMessage);
    if (after === null) messages.reverse();
    return { messages, hasMore };
  }

  postText(user, channelId, body, clientKey) {
    return this.#post(user, channelId, 'text', body, clientKey);
  }

  postFile(user, channelId, file, clientKey) {
    return this.#post(user, channelId, 'file', '', clientKey, (messageId) => {
      this.db.run(
        `INSERT INTO files (id, message_id, original_name, mime, size, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        file.id, messageId, file.name, file.mime, file.size, this.now(),
      );
    });
  }

  // 戻り値: { created, message }。同じclientKeyの再送なら既存のものを返す。
  #post(user, channelId, kind, body, clientKey, afterInsert) {
    const { created, id } = this.db.tx(() => {
      const existing = this.db.get(
        'SELECT id FROM messages WHERE channel_id = ? AND user_id = ? AND client_key = ?',
        channelId, user.id, clientKey,
      );
      if (existing) return { created: false, id: existing.id };
      const messageId = this.#insertMessage(channelId, user.id, kind, body, clientKey);
      afterInsert?.(messageId);
      this.#advanceRead(channelId, user.id, messageId);
      return { created: true, id: messageId };
    });
    if (created) this.events.notify(this.memberIds(channelId), 'message', { channelId });
    return { created, message: toMessage(this.db.get(`${MESSAGE_SELECT} WHERE m.id = ?`, id)) };
  }

  // 参加者が見られるファイルを返す。それ以外は存在しない場合と同じ404。
  getFile(fileId, userId) {
    const file = this.db.get(
      `SELECT f.id, f.original_name, f.mime
         FROM files f
         JOIN messages m ON m.id = f.message_id
         JOIN channel_members cm ON cm.channel_id = m.channel_id AND cm.user_id = ?
        WHERE f.id = ?`,
      userId, fileId,
    );
    if (!file) throw notFound();
    return file;
  }

  // ---- 内部 ----

  // 全員が承認済みなら id → 表示名 のMapを、指定された順で返す
  #requireApproved(ids) {
    const names = new Map();
    for (const id of ids) {
      const user = this.db.get("SELECT display_name FROM users WHERE id = ? AND status = 'approved'", id);
      if (!user) throw new HttpError(400, 'invalid_member', '選べない人が含まれています。相手を選び直してください。');
      names.set(id, user.display_name);
    }
    return names;
  }

  #addMember(channelId, userId, invitedBy, lastRead, time) {
    this.db.run(
      `INSERT INTO channel_members (channel_id, user_id, joined_at, invited_by, last_read_message_id)
       VALUES (?, ?, ?, ?, ?)`,
      channelId, userId, time, invitedBy, lastRead,
    );
  }

  #insertMessage(channelId, userId, kind, body, clientKey) {
    const { lastInsertRowid } = this.db.run(
      `INSERT INTO messages (channel_id, user_id, kind, body, client_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      channelId, userId, kind, body, clientKey, this.now(),
    );
    return Number(lastInsertRowid);
  }

  #lastMessageId(channelId) {
    return this.db.get(
      'SELECT coalesce(max(id), 0) AS id FROM messages WHERE channel_id = ?', channelId,
    ).id;
  }

  #advanceRead(channelId, userId, messageId) {
    this.db.run(
      `UPDATE channel_members SET last_read_message_id = max(last_read_message_id, ?)
        WHERE channel_id = ? AND user_id = ?`,
      messageId, channelId, userId,
    );
  }
}
