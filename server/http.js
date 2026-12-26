import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ClientAborted, HttpError, isDiskFull, notFound, storageFull, unauthorized } from './errors.js';

const JSON_LIMIT = 64 * 1024;
const DRAIN_TIME = 5000;
const LOGGED_PATH = 200; // ログに残すパスの文字数

const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self'; media-src 'self'; object-src 'none'; " +
    "base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
};

// ---- 要求の読み取り ----

export function readBody(req, limit) {
  const tooLarge = () => new HttpError(413, 'body_too_large', '送信内容が大きすぎます。');
  if (Number(req.headers['content-length']) > limit) return Promise.reject(tooLarge());
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const done = (settle, value) => {
      req.off('data', onData).off('end', onEnd).off('close', onClose).off('error', onClose);
      settle(value);
    };
    const onData = (chunk) => {
      size += chunk.length;
      if (size > limit) done(reject, tooLarge());
      else chunks.push(chunk);
    };
    const onEnd = () => done(resolve, Buffer.concat(chunks));
    const onClose = () => done(reject, new ClientAborted());
    req.on('data', onData).on('end', onEnd).on('close', onClose).on('error', onClose);
  });
}

async function readJson(req) {
  const raw = await readBody(req, JSON_LIMIT);
  let value;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    value = null;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'invalid_json', '送信内容の形式が正しくありません。');
  }
  return value;
}

export function parseId(text) {
  if (!/^[1-9]\d{0,14}$/.test(text)) throw notFound();
  return Number(text);
}

// ---- 応答 ----

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, {
    ...headers,
    'Cache-Control': 'no-store',
    ...(body === undefined ? {} : { 'Content-Type': 'application/json; charset=utf-8' }),
  });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

const errorBody = (code, message) => ({ error: { code, message } });

export function matchesEtag(req, etag) {
  const header = req.headers['if-none-match'];
  if (!header) return false;
  return header.split(',').some((v) => v.trim() === '*' || v.trim().replace(/^W\//, '') === etag);
}

// ---- 静的ファイル ----

const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

// 起動時に読み込んだものだけを返す。要求のパスをファイルの場所に使わないので、
// public/ の外には決して届かない。
function loadStatic(dir) {
  const files = new Map();
  for (const name of fs.readdirSync(dir)) {
    const type = STATIC_TYPES[path.extname(name)];
    if (!type) continue;
    const content = fs.readFileSync(path.join(dir, name));
    const etag = `"${crypto.createHash('sha256').update(content).digest('hex').slice(0, 32)}"`;
    files.set(`/${name}`, { content, type, etag });
  }
  files.set('/', files.get('/index.html'));
  return files;
}

function sendText(res, status, text, headers = {}) {
  res.writeHead(status, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

function serveStatic(files, req, res, pathname) {
  const file = files.get(pathname);
  if (!file) return sendText(res, 404, '見つかりませんでした。');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendText(res, 405, '使えない操作です。', { Allow: 'GET, HEAD' });
  }
  const headers = { 'Cache-Control': 'no-cache', ETag: file.etag };
  if (matchesEtag(req, file.etag)) {
    res.writeHead(304, headers);
    return res.end();
  }
  res.writeHead(200, {
    ...headers, 'Content-Type': file.type, 'Content-Length': file.content.length,
  });
  res.end(file.content);
}

// ---- ルータ ----

export class Router {
  #routes = [];

  // pathは '/api/channels/:id' の形。authは 'none' | 'user' | 'admin'。
  // isLinkは、画面のリンクから直接開くもの。ログインが切れていたら、ログイン画面へ移す。
  add(method, routePath, auth, handler, { isLink = false } = {}) {
    this.#routes.push({ method, segments: routePath.split('/'), auth, handler, isLink });
  }

  // GETの経路はHEADにも応答する
  find(method, pathname) {
    const segments = pathname.split('/');
    const matches = this.#routes.filter(
      (r) => r.segments.length === segments.length &&
        r.segments.every((s, i) => s.startsWith(':') || s === segments[i]),
    );
    if (!matches.length) throw notFound();
    const wanted = method === 'HEAD' ? 'GET' : method;
    const route = matches.find((r) => r.method === wanted);
    if (!route) {
      throw new HttpError(405, 'method_not_allowed', '使えない操作です。', {
        Allow: [...new Set(matches.map((r) => r.method))].join(', '),
      });
    }
    const params = {};
    route.segments.forEach((s, i) => {
      if (s.startsWith(':')) params[s.slice(1)] = segments[i];
    });
    return { ...route, params };
  }
}

// ---- 要求の処理 ----

// リンクから開いたときだけ、ブラウザはtext/htmlを求める。画像、音声、fetchでは付かない。
const openedAsPage = (req) =>
  req.method === 'GET' && (req.headers.accept ?? '').toLowerCase().includes('text/html');

// 画面が「自分は誰のつもりか」を送ってきたとき、セッションの持ち主と違えば何もさせない。
// 共用の端末で、前の人の画面から次の人の名義で操作されるのを防ぐ。権限の確認ではない。
export function requireSameUser(claimed, user) {
  if (claimed === undefined || claimed === null || claimed === String(user.id)) return;
  throw new HttpError(
    401, 'session_changed', '別の人がログインしたため、この画面を閉じました。もう一度ログインしてください。',
  );
}

export function createHandler({ router, sessions, publicDir, log, isClosing }) {
  const staticFiles = loadStatic(publicDir);

  async function handleApi(req, res, pathname, query, entry) {
    // 判定の順序は設計書5.7: CSRF → ログインと利用者の照合 → 管理者 → (以降は各処理)
    const isUpdate = req.method !== 'GET' && req.method !== 'HEAD';
    if (isUpdate && req.headers['x-requested-with'] !== 'innai-chat') {
      throw new HttpError(403, 'csrf', '画面を読み込み直してから、もう一度お試しください。');
    }
    const route = router.find(req.method, pathname);

    const authorize = () => {
      const session = sessions.fromRequest(req);
      if (!session) throw unauthorized();
      requireSameUser(req.headers['x-user-id'], session.user);
      if (route.auth === 'admin' && session.user.role !== 'admin') {
        throw new HttpError(403, 'forbidden', '管理者だけが使える機能です。');
      }
      return session;
    };
    const context = { req, res, query, params: route.params, session: null, user: null };
    if (route.auth !== 'none') {
      try {
        context.session = authorize();
      } catch (err) {
        if (err.code !== 'unauthorized' || !route.isLink || !openedAsPage(req)) throw err;
        sendJson(res, 303, undefined, { Location: '/#/login' });
        return;
      }
      context.user = context.session.user;
      entry.userId = context.user.id;
    }
    // 本文を待つ間に停止やログアウトがあり得るので、読み終えたら確認し直す
    context.json = async () => {
      const body = await readJson(req);
      if (route.auth !== 'none') authorize();
      return body;
    };
    context.reauthorize = authorize;

    const result = await route.handler(context);
    if (result) sendJson(res, result.status, result.body, result.headers);
  }

  function handleError(err, req, res, entry) {
    if (err instanceof ClientAborted || (req.destroyed && !req.complete)) {
      res.destroy();
      return;
    }
    let error = err;
    if (!(err instanceof HttpError)) {
      if (isDiskFull(err)) {
        error = storageFull();
      } else {
        error = new HttpError(500, 'internal', 'サーバーで問題が起きました。時間をおいてもう一度お試しください。');
      }
      log({ time: new Date().toISOString(), level: 'error', path: entry.path, stack: err?.stack ?? String(err) });
    }
    if (res.headersSent) res.destroy();
    else sendJson(res, error.status, errorBody(error.code, error.message), error.headers);
  }

  return async function handle(req, res) {
    const started = performance.now();
    const [pathname, ...rest] = req.url.split('?');
    const entry = {
      path: pathname.length > LOGGED_PATH ? `${pathname.slice(0, LOGGED_PATH)}…` : pathname,
      userId: null,
    };

    for (const [name, value] of Object.entries(BASE_HEADERS)) res.setHeader(name, value);
    if (isClosing()) res.setHeader('Connection', 'close');
    res.on('close', () => {
      log({
        time: new Date().toISOString(),
        method: req.method,
        path: entry.path,
        // 499: 応答を返す前に相手が切断した
        status: res.headersSent ? res.statusCode : 499,
        ms: Math.round(performance.now() - started),
        userId: entry.userId,
      });
    });
    // 本文を読み切らずに応答したときは、残りを読み捨てて相手が応答を受け取れるようにする。
    // 送り続ける相手はしばらくして切る。
    res.on('finish', () => {
      if (req.complete || req.destroyed) return;
      req.resume();
      const timer = setTimeout(() => req.destroy(), DRAIN_TIME);
      req.once('close', () => clearTimeout(timer)).once('end', () => clearTimeout(timer));
    });

    try {
      if (pathname.startsWith('/api/')) {
        await handleApi(req, res, pathname, new URLSearchParams(rest.join('?')), entry);
      } else if (pathname === '/healthz') {
        const result = await router.find(req.method, pathname).handler();
        sendJson(res, result.status, result.body);
      } else {
        serveStatic(staticFiles, req, res, pathname);
      }
    } catch (err) {
      handleError(err, req, res, entry);
    }
  };
}

