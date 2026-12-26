import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureAdmin } from './admin-setup.js';
import { HOUR, LoginLimiter, MINUTE, Sessions } from './auth.js';
import { Chat } from './chat.js';
import { openDb } from './db.js';
import { Events } from './events.js';
import { createHandler, Router } from './http.js';
import adminRoutes from './routes/admin.js';
import authRoutes from './routes/auth.js';
import channelRoutes from './routes/channels.js';
import fileRoutes from './routes/files.js';
import userRoutes from './routes/users.js';
import { Storage } from './storage.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));

// configはloadConfig()の戻り値。optionsはテストで時計や記録先を差し替えるためのもの。
export async function createApp(config, options = {}) {
  const {
    now = Date.now,
    log = (entry) => console.log(JSON.stringify(entry)),
    notice = (text) => console.log(text),
    pingInterval = 25_000,
    shutdownWait = 5000,
  } = options;

  fs.mkdirSync(config.dataDir, { recursive: true });
  const storage = new Storage(config.dataDir, config.maxUploadBytes, log);
  const db = openDb(path.join(config.dataDir, 'app.db'));
  try {
    await ensureAdmin({ db, config, now, notice });
  } catch (err) {
    db.close();
    throw err;
  }
  storage.cleanup((id) => db.get('SELECT 1 FROM files WHERE id = ?', id) !== undefined);

  const sessions = new Sessions(db, now);
  const limiter = new LoginLimiter(now);
  const events = new Events(sessions);
  sessions.removeExpired();

  const router = new Router();
  const chat = new Chat({ db, now, events });
  const deps = { config, db, now, sessions, limiter, events, storage, chat };
  for (const register of [authRoutes, userRoutes, adminRoutes, channelRoutes, fileRoutes]) {
    register(router, deps);
  }
  router.add('GET', '/healthz', 'none', () => {
    db.get('SELECT 1');
    return { status: 200, body: { ok: true } };
  });

  let closing = null;
  const running = new Set();
  const handle = createHandler({
    router, sessions, log, publicDir: PUBLIC_DIR, isClosing: () => closing !== null,
  });
  // requestTimeout: 遅い無線でも大きなファイルを送り切れる長さにする
  const server = http.createServer({ requestTimeout: 15 * MINUTE }, (req, res) => {
    const task = handle(req, res).finally(() => running.delete(task));
    running.add(task);
  });

  const timers = [
    setInterval(() => events.ping(), pingInterval),
    setInterval(() => sessions.removeExpired(), HOUR),
    setInterval(() => limiter.cleanup(), MINUTE),
  ];
  for (const timer of timers) timer.unref();

  async function shutdown() {
    timers.forEach(clearInterval);
    const closed = new Promise((resolve) => {
      if (server.listening) server.close(resolve);
      else resolve();
    });
    events.closeAll();
    server.closeIdleConnections();
    const force = setTimeout(() => server.closeAllConnections(), shutdownWait);
    await closed;
    clearTimeout(force);
    // 接続が切れても続いている処理が、閉じたDBに触れないように待つ
    await Promise.race([
      Promise.allSettled(running),
      new Promise((resolve) => setTimeout(resolve, 1000).unref()),
    ]);
    db.close();
  }

  return { server, db, events, close: () => (closing ??= shutdown()) };
}
