import { notFound } from '../errors.js';
import { parseId } from '../http.js';
import { cleanFileName, cleanMime, FILE_ID_RE } from '../storage.js';
import { parseClientKey } from '../validate.js';

export default function fileRoutes(router, { db, storage, chat, rates, uploads }) {
  router.add('POST', '/api/channels/:id/files', 'user', async (c) => {
    const channelId = parseId(c.params.id);
    chat.requireMember(channelId, c.user.id);
    const name = cleanFileName(c.query.get('name') ?? '');
    const mime = cleanMime(c.query.get('type') ?? '');
    const clientKey = parseClientKey(c.query.get('clientKey'));

    const planned = storage.plannedSize(c.req);
    const free = await uploads.measure();
    // ここから受信を始めるまで待たない。同時に来た要求が、そろって上限をすり抜けるのを防ぐ。
    rates.posts.check(c.user.id);
    const upload = uploads.reserve(c.user.id, planned, free);
    try {
      rates.posts.count(c.user.id);
      return await receive(c, upload, { channelId, name, mime, clientKey });
    } finally {
      uploads.release(upload);
    }
  });

  async function receive(c, upload, { channelId, name, mime, clientKey }) {
    const { id, size } = await storage.receive(c.req, (written) => { upload.written = written; });
    try {
      // 受信は長くかかるので、その間にログアウトや停止がなかったか、はじめから確かめ直す
      c.reauthorize();
      chat.requireMember(channelId, c.user.id);
      const { created, message } = chat.postFile(c.user, channelId, { id, size, name, mime }, clientKey);
      return { status: created ? 201 : 200, body: { message } };
    } finally {
      // 登録されなかった(エラー、または再送だった)本体は残さない
      if (!db.get('SELECT 1 FROM files WHERE id = ?', id)) await storage.remove(id);
    }
  }

  router.add('GET', '/api/files/:fileId', 'user', async (c) => {
    if (!FILE_ID_RE.test(c.params.fileId)) throw notFound();
    const file = chat.getFile(c.params.fileId, c.user.id);
    await storage.send(c.req, c.res, file, c.query.get('inline') === '1');
  }, { isLink: true });
}
