import { removeInitialPassword } from '../admin-setup.js';
import {
  byDevice, byLoginId, bySelf, clearedCookie, hashToken, readToken, sessionCookie,
} from '../auth.js';
import { deviceCookie, findMark } from '../device.js';
import { HttpError, unauthorized } from '../errors.js';
import { requireSameUser } from '../http.js';
import {
  isTooLongPassword, LOGIN_ID_RE, parseDisplayName, parseLoginId, parseNewPassword, requireString,
} from '../validate.js';

const MAX_PENDING = 500;

const STATUS_ERRORS = {
  pending: ['account_pending', '管理者の承認待ちです。承認されるとログインできます。'],
  rejected: ['account_rejected', '申請は却下されました。内容を直して、もう一度申請できます。'],
  disabled: ['account_disabled', 'このアカウントは停止されています。管理者に連絡してください。'],
};

const invalidCredentials = () =>
  new HttpError(401, 'invalid_credentials', 'IDまたはパスワードが違います。');
const wrongPassword = () => new HttpError(403, 'wrong_password', '現在のパスワードが違います。');

export default function authRoutes(router, {
  config, db, now, sessions, limiter, events, turns, passwords,
}) {
  // パスワードの計算は重いので、必ず順番待ちを通す。待つ間に切れた相手の分は計算しない。
  const hash = (c, password, first = false) =>
    turns.run(() => passwords.hash(password), { first, isGone: () => c.res.destroyed });
  const verify = (c, password, stored, first) =>
    turns.run(() => passwords.verify(password, stored), { first, isGone: () => c.res.destroyed });

  const findByLoginId = (loginId) =>
    db.get('SELECT id, status, password_hash FROM users WHERE login_id = ?', loginId);

  // 申請できる状態かを確かめ、却下済みの同じIDの利用者がいればその行を返す
  function checkRegistrable(loginId) {
    const existing = findByLoginId(loginId);
    if (existing && existing.status !== 'rejected') {
      throw new HttpError(409, 'login_id_taken', 'このIDはすでに使われています。別のIDにしてください。');
    }
    const { n } = db.get("SELECT count(*) AS n FROM users WHERE status = 'pending'");
    if (n >= MAX_PENDING) {
      throw new HttpError(429, 'too_many_pending', '承認待ちの申請が多いため、受け付けを止めています。管理者に連絡してください。');
    }
    return existing;
  }

  router.add('POST', '/api/register', 'none', async (c) => {
    const input = await c.json();
    const loginId = parseLoginId(input.loginId);
    const displayName = parseDisplayName(input.displayName);
    const password = parseNewPassword(input.password);

    checkRegistrable(loginId);
    const passwordHash = await hash(c, password);
    db.tx(() => {
      // ハッシュを計算している間に、同じIDの申請が入ったかもしれない
      const rejected = checkRegistrable(loginId);
      if (rejected) {
        db.run(
          `UPDATE users SET display_name = ?, password_hash = ?, status = 'pending',
                  created_at = ?, decided_at = NULL, decided_by = NULL
            WHERE id = ? AND status = 'rejected'`,
          displayName, passwordHash, now(), rejected.id,
        );
      } else {
        db.run(
          `INSERT INTO users (login_id, display_name, password_hash, role, status, created_at)
           VALUES (?, ?, ?, 'user', 'pending', ?)`,
          loginId, displayName, passwordHash, now(),
        );
      }
    });
    return { status: 201, body: { status: 'pending' } };
  });

  router.add('POST', '/api/login', 'none', async (c) => {
    const input = await c.json();
    const givenId = requireString(input.loginId, 'ID');
    const password = requireString(input.password, 'パスワード');
    // 登録できない形のIDとパスワードは、計算するまでもなく違う
    if (!LOGIN_ID_RE.test(givenId) || isTooLongPassword(password)) throw invalidCredentials();
    const loginId = givenId.toLowerCase();

    const found = findByLoginId(loginId);
    const mark = found ? findMark(c.req, found) : null;
    const bucket = mark === null ? byLoginId(loginId) : byDevice(found.id, mark);
    const ok = await limiter.attempt(
      bucket, () => verify(c, password, found?.password_hash, mark !== null),
    );
    // 照合している間に停止やパスワード変更があったかもしれないので、読み直した値で決める
    const user = ok
      ? db.get(
        `SELECT id, login_id AS loginId, display_name AS displayName, role, status
           FROM users WHERE id = ? AND password_hash = ?`,
        found.id, found.password_hash,
      )
      : undefined;
    if (!user) throw invalidCredentials();

    const { status, ...me } = user;
    if (status !== 'approved') throw new HttpError(403, ...STATUS_ERRORS[status]);
    // 同じブラウザに残っていた前のセッションを終わらせ、その画面にも気付かせる
    const previous = readToken(c.req);
    const previousHash = previous && hashToken(previous);
    const token = sessions.create(me.id, previousHash);
    if (previousHash) events.closeSession(previousHash);
    return {
      status: 200,
      body: { user: me },
      headers: { 'Set-Cookie': [sessionCookie(token), deviceCookie(c.req, found, mark)] },
    };
  });

  router.add('POST', '/api/logout', 'none', (c) => {
    const session = readToken(c.req) ? sessions.fromRequest(c.req) : null;
    if (session) {
      requireSameUser(c.req.headers['x-user-id'], session.user);
      sessions.remove(session.tokenHash);
      events.closeSession(session.tokenHash);
    }
    return { status: 204, headers: { 'Set-Cookie': clearedCookie } };
  });

  router.add('GET', '/api/me', 'user', (c) => {
    // 1.0のときからログインしている人にも、ログインし直さずに印を渡す
    const user = db.get('SELECT id, password_hash FROM users WHERE id = ?', c.user.id);
    return {
      status: 200,
      body: { user: c.user, maxUploadBytes: config.maxUploadBytes },
      headers: findMark(c.req, user) === null ? { 'Set-Cookie': deviceCookie(c.req, user) } : {},
    };
  });

  router.add('POST', '/api/me/password', 'user', async (c) => {
    const input = await c.json();
    const current = requireString(input.currentPassword, '現在のパスワード');
    const next = parseNewPassword(input.newPassword);
    if (isTooLongPassword(current)) throw wrongPassword();

    const { password_hash: stored } = db.get('SELECT password_hash FROM users WHERE id = ?', c.user.id);
    if (!(await limiter.attempt(bySelf(c.user.id), () => verify(c, current, stored, true)))) {
      throw wrongPassword();
    }
    const passwordHash = await hash(c, next, true);
    c.reauthorize();
    db.tx(() => {
      const { changes } = db.run(
        'UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?',
        passwordHash, c.user.id, stored,
      );
      if (!changes) throw unauthorized(); // 同時に別の端末でも変更された
      sessions.removeAll(c.user.id, c.session.tokenHash);
    });
    events.closeUser(c.user.id, c.session.tokenHash);
    if (c.user.role === 'admin') removeInitialPassword(config.dataDir);
    // 前の印はもう使えないので、この端末に新しい印を渡す
    const user = { id: c.user.id, password_hash: passwordHash };
    return { status: 204, headers: { 'Set-Cookie': deviceCookie(c.req, user) } };
  });
}
