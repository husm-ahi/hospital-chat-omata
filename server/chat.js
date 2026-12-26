// チャンネルとメッセージの読み書き。権限の確認はrequireMemberに集める。
import { HttpError, notFound } from './errors.js';
import { inlineKind } from './storage.js';

const messageSelect = (body) => `
  SELECT m.id, m.channel_id, m.kind, ${body} AS body, m.created_at, m.user_id, u.display_name,
         f.id AS file_id, f.original_name, f.mime, f.size
    FROM messages m
    JOIN users u ON u.id = m.user_id
    LEFT JOIN files f ON f.message_id = m.id`;
const MESSAGE_SELECT = messageSelect('m.body');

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

const TITLE_NAMES = 3; // 名前のないチャンネルの題名に並べる人数
const ROW_UNREAD = 100; // 一覧で数える未読の上限。これは「100件以上」を表す
const ROW_BODY = 200; // 一覧に載せる本文の長さ

// namesは自分以外の参加者の名前(先頭のTITLE_NAMES人がいればよい)、countはその全体の人数
function titleOf(name, names, count) {
  if (name !== '') return name;
  const shown = names.slice(0, TITLE_NAMES).join('、');
  return count > TITLE_NAMES ? `${shown} ほか${count - TITLE_NAMES}人` : shown;
}

// 参加や作成を知らせる文(systemの投稿)
export const createdText = (name) => `${name}さんがチャンネルを作成しました`;
export const invitedText = (name, invited) =>
  `${name}さんが${invited.map((each) => `${each}さん`).join('、')}を招待しました`;

export class Chat {
  constructor({ db, now, events, rates }) {
    this.db = db;
    this.now = now;
    this.events = events;
    this.rates = rates;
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

  // 一覧用の軽い形(ChannelRow)。数が多くても遅くならないよう、参加者を含めず、まとめて取り出す。
  listChannels(userId) {
    const others = 'FROM channel_members o WHERE o.channel_id = c.id AND o.user_id <> me.user_id';
    const channels = this.db.all(
      `SELECT c.id, c.name, c.created_at,
              CASE WHEN c.name = '' THEN (SELECT count(*) ${others}) END AS other_count,
              CASE WHEN c.name = '' THEN (
                SELECT json_group_array(display_name) FROM (
                  SELECT (SELECT display_name FROM users WHERE id = o.user_id) AS display_name ${others}
                   ORDER BY o.joined_at, o.rowid LIMIT ${TITLE_NAMES})
              ) END AS other_names,
              (SELECT count(*) FROM (
                SELECT 1 FROM messages m
                 WHERE m.channel_id = c.id AND m.id > me.last_read_message_id
                   AND m.user_id <> me.user_id AND m.kind <> 'system' LIMIT ${ROW_UNREAD})) AS unread
         FROM channel_members me JOIN channels c ON c.id = me.channel_id
        WHERE me.user_id = ?`,
      userId,
    );
    const lastMessages = new Map(this.db.all(
      `${messageSelect(`substr(m.body, 1, ${ROW_BODY})`)}
        WHERE m.id IN (SELECT (SELECT max(id) FROM messages WHERE channel_id = me.channel_id)
                         FROM channel_members me WHERE me.user_id = ?)`,
      userId,
    ).map((row) => [row.channel_id, toMessage(row)]));
    const time = (c) => c.lastMessage?.createdAt ?? c.createdAt;
    return channels
      .map((row) => ({
        id: row.id,
        name: row.name,
        title: titleOf(row.name, JSON.parse(row.other_names ?? '[]'), row.other_count),
        unreadCount: row.unread,
        lastMessage: lastMessages.get(row.id) ?? null,
        createdAt: row.created_at,
      }))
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
    const others = members.filter((m) => m.id !== userId).map((m) => m.displayName);
    return {
      id: channel.id,
      name: channel.name,
      title: titleOf(channel.name, others, others.length),
      members,
      unreadCount,
      lastMessage: last ? toMessage(last) : null,
      createdAt: channel.created_at,
    };
  }

  createChannel(user, name, memberIds) {
    const channelId = this.db.tx(() => {
      const names = this.#requireApproved(memberIds);
      this.rates.channels.check(user.id);
      const time = this.now();
      const { lastInsertRowid } = this.db.run(
        'INSERT INTO channels (name, created_by, created_at) VALUES (?, ?, ?)', name, user.id, time,
      );
      const id = Number(lastInsertRowid);
      this.#addMember(id, user.id, null, 0, time);
      for (const memberId of names.keys()) this.#addMember(id, memberId, user.id, 0, time);
      this.#insertMessage(id, user.id, 'system', createdText(user.displayName), null);
      return id;
    });
    this.rates.channels.count(user.id);
    this.events.notify(this.memberIds(channelId), 'channels', {});
    return this.getChannel(channelId, user.id);
  }

  invite(user, channelId, userIds) {
    const added = this.db.tx(() => {
      const current = new Set(this.memberIds(channelId));
      const names = this.#requireApproved(userIds.filter((id) => !current.has(id)));
      if (!names.size) return false;
      this.rates.invites.check(user.id);
      // 参加前の投稿をすべて未読にしないよう、直前まで読んだことにする
      const lastId = this.#lastMessageId(channelId);
      const time = this.now();
      for (const id of names.keys()) this.#addMember(channelId, id, user.id, lastId, time);
      this.#insertMessage(channelId, user.id, 'system', invitedText(user.displayName, [...names.values()]), null);
      return true;
    });
    if (added) {
      this.rates.invites.count(user.id);
      this.events.notify(this.memberIds(channelId), 'channels', {});
    }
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

  // 電波の悪い人の再送を止めないよう、頻度は新しい投稿だけで確かめて数える
  postText(user, channelId, body, clientKey) {
    const result = this.#post(user, channelId, 'text', body, clientKey, {
      beforeInsert: () => this.rates.posts.check(user.id),
    });
    if (result.created) this.rates.posts.count(user.id);
    return result;
  }

  // 頻度は、受信を始める前に呼び出し側で確かめて数えておく
  postFile(user, channelId, file, clientKey) {
    return this.#post(user, channelId, 'file', '', clientKey, {
      afterInsert: (messageId) => {
        this.db.run(
          `INSERT INTO files (id, message_id, original_name, mime, size, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          file.id, messageId, file.name, file.mime, file.size, this.now(),
        );
      },
    });
  }

  // 戻り値: { created, message }。同じclientKeyの再送なら既存のものを返す。
  #post(user, channelId, kind, body, clientKey, { beforeInsert, afterInsert }) {
    const { created, id } = this.db.tx(() => {
      const existing = this.db.get(
        'SELECT id FROM messages WHERE channel_id = ? AND user_id = ? AND client_key = ?',
        channelId, user.id, clientKey,
      );
      if (existing) return { created: false, id: existing.id };
      beforeInsert?.();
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
