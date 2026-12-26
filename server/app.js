import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureAdmin } from './admin-setup.js';
import { hashPassword, HOUR, LoginLimiter, MINUTE, Sessions, verifyPassword } from './auth.js';
import { Chat } from './chat.js';
import { openDb } from './db.js';
import { ensureDemoData, refuseDemoData } from './demo-data.js';
import { Events } from './events.js';
import { createHandler, Router } from './http.js';
import { DEFAULT_LIMITS, RateLimit, Turns } from './limits.js';
import { createReporter } from './report.js';
import adminRoutes from './routes/admin.js';
import authRoutes from './routes/auth.js';
import channelRoutes from './routes/channels.js';
import fileRoutes from './routes/files.js';
import userRoutes from './routes/users.js';
import { Storage } from './storage.js';
import { Uploads } from './uploads.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));

// configはloadConfig()の戻り値。optionsはテストで時計や上限を差し替えるためのもの。
export async function createApp(config, options = {}) {
  const {
    now = Date.now,
    log = (entry) => console.log(JSON.stringify(entry)),
    notice = (text) => console.log(text),
    pingInterval = 25_000,
    shutdownWait = 5000,
    passwords = { hash: hashPassword, verify: verifyPassword },
    freeSpace = async () => {
      const { bavail, bsize } = await fs.promises.statfs(config.dataDir);
      return bavail * bsize;
    },
  } = options;
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const { report, guard } = createReporter(log, now);

  fs.mkdirSync(config.dataDir, { recursive: true });
  const storage = new Storage(config.dataDir, config.maxUploadBytes, log, limits.uploadIdle);
  const db = openDb(path.join(config.dataDir, 'app.db'), guard);
  try {
    if (config.demoData) {
      await ensureDemoData({ db, config, now, notice, storage });
    } else {
      refuseDemoData(db);
      await ensureAdmin({ db, config, now, notice });
    }
  } catch (err) {
    db.close();
    throw err;
  }
  storage.cleanup((id) => db.get('SELECT 1 FROM files WHERE id = ?', id) !== undefined);

  const sessions = new Sessions(db, now, guard);
  const limiter = new LoginLimiter(now);
  const events = new Events(sessions, guard);
  const removeExpired = () => guard('session_cleanup_failed', () => sessions.removeExpired());
  removeExpired();

  const rates = {};
  for (const kind of ['posts', 'channels', 'invites']) rates[kind] = new RateLimit(kind, limits[kind], now);
  const turns = new Turns(limits.hashesAtOnce, limits.hashesWaiting);
  const uploads = new Uploads({ db, now, config, atOnce: limits.uploadsAtOnce, freeSpace, report });

  const router = new Router();
  const chat = new Chat({ db, now, events, rates });
  const deps = {
    config, db, now, sessions, limiter, events, storage, chat, rates, turns, passwords, uploads,
  };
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

  // 1つの失敗で、ほかの処理やプロセスを止めない。何かあれば記録して、次の回に任せる。
  const cleanupRates = () => Object.values(rates).forEach((rate) => rate.cleanup());
  const timers = [
    setInterval(() => guard('ping_failed', () => events.ping()), pingInterval),
    setInterval(removeExpired, HOUR),
    setInterval(() => guard('limiter_cleanup_failed', () => limiter.cleanup()), MINUTE),
    setInterval(() => guard('rate_cleanup_failed', cleanupRates), HOUR),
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
