export default function userRoutes(router, { db }) {
  // チャンネルの相手を選ぶための一覧
  router.add('GET', '/api/users', 'user', (c) => ({
    status: 200,
    body: {
      users: db.all(
        `SELECT id, login_id AS loginId, display_name AS displayName
           FROM users WHERE status = 'approved' AND id <> ?
          ORDER BY display_name, login_id`,
        c.user.id,
      ),
    },
  }));
}
