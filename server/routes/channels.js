import { parseId, requireSameUser } from '../http.js';
import {
  invalid, isId, parseChannelName, parseClientKey, parseMessageBody, parseQueryInt, parseUserIds,
} from '../validate.js';

export default function channelRoutes(router, { chat, events }) {
  const memberChannel = (c) => {
    const id = parseId(c.params.id);
    chat.requireMember(id, c.user.id);
    return id;
  };

  router.add('GET', '/api/channels', 'user', (c) => ({
    status: 200, body: { channels: chat.listChannels(c.user.id) },
  }));

  router.add('POST', '/api/channels', 'user', async (c) => {
    const input = await c.json();
    const name = parseChannelName(input.name);
    const memberIds = parseUserIds(input.memberIds, c.user.id);
    return { status: 201, body: { channel: chat.createChannel(c.user, name, memberIds) } };
  });

  router.add('GET', '/api/channels/:id', 'user', (c) => ({
    status: 200, body: { channel: chat.getChannel(memberChannel(c), c.user.id) },
  }));

  router.add('POST', '/api/channels/:id/members', 'user', async (c) => {
    const channelId = memberChannel(c);
    const input = await c.json();
    return {
      status: 200,
      body: { channel: chat.invite(c.user, channelId, parseUserIds(input.userIds)) },
    };
  });

  router.add('POST', '/api/channels/:id/read', 'user', async (c) => {
    const channelId = memberChannel(c);
    const { messageId } = await c.json();
    if (!isId(messageId)) throw invalid('メッセージの指定が正しくありません。');
    chat.markRead(channelId, c.user.id, messageId);
    return { status: 204 };
  });

  router.add('GET', '/api/channels/:id/messages', 'user', (c) => {
    const channelId = memberChannel(c);
    const limit = parseQueryInt(c.query.get('limit'), '件数', 1, 100) ?? 50;
    const before = parseQueryInt(c.query.get('before'), '位置', 0);
    const after = parseQueryInt(c.query.get('after'), '位置', 0);
    if (before !== null && after !== null) throw invalid('beforeとafterは同時に指定できません。');
    return { status: 200, body: chat.listMessages(channelId, { limit, before, after }) };
  });

  router.add('POST', '/api/channels/:id/messages', 'user', async (c) => {
    const channelId = memberChannel(c);
    const input = await c.json();
    const body = parseMessageBody(input.body);
    const clientKey = parseClientKey(input.clientKey);
    const { created, message } = chat.postText(c.user, channelId, body, clientKey);
    return { status: created ? 201 : 200, body: { message } };
  });

  router.add('GET', '/api/events', 'user', (c) => {
    requireSameUser(c.query.get('user'), c.user); // SSEにはヘッダを付けられない
    if (c.req.method === 'HEAD') return { status: 200 };
    events.connect(c.res, c.session);
  });
}
