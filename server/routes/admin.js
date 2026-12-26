import { HttpError, notFound } from '../errors.js';
import { parseId } from '../http.js';
import { invalid } from '../validate.js';

const STATUSES = ['pending', 'approved', 'rejected', 'disabled'];

const COLUMNS = `id, login_id AS loginId, display_name AS displayName, role, status,
                 created_at AS createdAt, decided_at AS decidedAt`;

const TRANSITIONS = {
  approve: { from: 'pending', to: 'approved' },
  reject: { from: 'pending', to: 'rejected' },
  disable: { from: 'approved', to: 'disabled' },
  enable: { from: 'disabled', to: 'approved' },
};

export default function adminRoutes(router, { db, now, sessions, events }) {
  router.add('GET', '/api/admin/users', 'admin', (c) => {
    const status = c.query.get('status');
    if (status !== null && !STATUSES.includes(status)) throw invalid('状態の指定が正しくありません。');
    const users = status === null
      ? db.all(`SELECT ${COLUMNS} FROM users ORDER BY created_at, id`)
      : db.all(`SELECT ${COLUMNS} FROM users WHERE status = ? ORDER BY created_at, id`, status);
    return { status: 200, body: { users } };
  });

  for (const [action, { from, to }] of Object.entries(TRANSITIONS)) {
    router.add('POST', `/api/admin/users/:id/${action}`, 'admin', (c) => {
      const id = parseId(c.params.id);
      const user = db.tx(() => {
        if (!db.get('SELECT 1 FROM users WHERE id = ?', id)) throw notFound();
        if (action === 'disable' && id === c.user.id) {
          throw new HttpError(409, 'cannot_disable_self', '自分自身は停止できません。');
        }
        const { changes } = db.run(
          'UPDATE users SET status = ?, decided_at = ?, decided_by = ? WHERE id = ? AND status = ?',
          to, now(), c.user.id, id, from,
        );
        if (!changes) {
          throw new HttpError(409, 'invalid_state', 'すでに状態が変わっています。最新の一覧を確認してください。');
        }
        if (action === 'disable') sessions.removeAll(id);
        return db.get(`SELECT ${COLUMNS} FROM users WHERE id = ?`, id);
      });
      if (action === 'disable') events.closeUser(id);
      return { status: 200, body: { user } };
    });
  }
}
