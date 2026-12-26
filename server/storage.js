import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ClientAborted, HttpError, notFound } from './errors.js';
import { matchesEtag } from './http.js';
import { BIDI_RE, CONTROL_RE } from './validate.js';

export const FILE_ID_RE = /^[0-9a-f]{32}$/;

// ---- 名前と種類 ----

const INLINE_TYPES = new Map([
  ...['png', 'jpeg', 'gif', 'webp'].map((t) => [`image/${t}`, 'image']),
  ...['mpeg', 'mp4', 'aac', 'wav', 'ogg', 'webm'].map((t) => [`audio/${t}`, 'audio']),
]);

const TYPE_ALIASES = {
  'audio/x-m4a': 'audio/mp4',
  'audio/m4a': 'audio/mp4',
  'audio/mp3': 'audio/mpeg',
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'image/jpg': 'image/jpeg',
};

export const inlineKind = (mime) => INLINE_TYPES.get(mime) ?? null;

export function cleanMime(declared) {
  const base = declared.split(';')[0].trim().toLowerCase();
  const mime = Object.hasOwn(TYPE_ALIASES, base) ? TYPE_ALIASES[base] : base;
  return INLINE_TYPES.has(mime) ? mime : 'application/octet-stream';
}

export function cleanFileName(given) {
  const name = given
    .toWellFormed()
    .normalize('NFC')
    .split(/[/\\]/)
    .at(-1)
    .replace(CONTROL_RE, '')
    .replace(BIDI_RE, '')
    .trim();
  const cut = [...name].slice(0, 255).join('');
  return cut === '' || cut === '.' || cut === '..' ? 'file' : cut;
}

function contentDisposition(type, name) {
  const ascii = name.replace(/[^\x20-\x7e]|["\\%]/gu, '_');
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

// ---- 保存 ----

export class Storage {
  constructor(dataDir, maxBytes, log, idleTime) {
    this.log = log;
    this.idleTime = idleTime;
    this.filesDir = path.join(dataDir, 'files');
    this.tmpDir = path.join(dataDir, 'tmp');
    this.maxBytes = maxBytes;
    fs.mkdirSync(this.filesDir, { recursive: true });
    fs.mkdirSync(this.tmpDir, { recursive: true });
  }

  tooLarge() {
    const limit = `${Math.floor(this.maxBytes / 1024 / 1024)}MB`;
    return new HttpError(413, 'file_too_large', `ファイルが大きすぎます。送れるのは1個${limit}までです。`);
  }

  // これから届く大きさ。分からなければ上限とみなす。上限を超えていれば413。
  plannedSize(req) {
    const length = req.headers['content-length'];
    if (length === undefined) return this.maxBytes;
    if (Number(length) > this.maxBytes) throw this.tooLarge();
    return Number(length);
  }

  // 本文をファイルに保存し { id, size } を返す。失敗したら何も残さない。
  // 書いた量は、そのつどonWriteに伝える。
  async receive(req, onWrite) {
    const id = crypto.randomBytes(16).toString('hex');
    const tmpPath = path.join(this.tmpDir, `${id}.part`);
    let handle;
    // 次のデータを待つ間だけ計る。電波が切れたまま止まった受信に、枠を使わせ続けない。
    let idleTimer;
    const startWaiting = () => { idleTimer = setTimeout(() => req.destroy(), this.idleTime); };
    try {
      handle = await fsp.open(tmpPath, 'wx', 0o600);
      let size = 0;
      try {
        startWaiting();
        // destroyOnReturn: false … 上限超過で抜けても接続を残し、413を返せるようにする
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          clearTimeout(idleTimer);
          size += chunk.length;
          if (size > this.maxBytes) throw this.tooLarge();
          await handle.appendFile(chunk);
          onWrite(size);
          startWaiting();
        }
      } catch (err) {
        if (!req.complete && req.destroyed) throw new ClientAborted();
        throw err;
      } finally {
        clearTimeout(idleTimer);
      }
      if (!req.complete) throw new ClientAborted();
      await handle.sync();
      await handle.close();
      handle = null;
      await fsp.rename(tmpPath, path.join(this.filesDir, id));
      return { id, size };
    } catch (err) {
      await handle?.close();
      await fsp.rm(tmpPath, { force: true });
      throw err;
    }
  }

  // 手元で作った内容を保存する(テストデータ用)
  add(data) {
    const id = crypto.randomBytes(16).toString('hex');
    fs.writeFileSync(path.join(this.filesDir, id), data, { mode: 0o600, flag: 'wx', flush: true });
    return { id, size: data.length };
  }

  async remove(id) {
    await fsp.rm(path.join(this.filesDir, id), { force: true });
  }

  // 起動時の後片付け。前回の異常終了で残った、どこからも参照されないファイルを消す。
  cleanup(isKnown) {
    for (const name of fs.readdirSync(this.tmpDir)) {
      fs.rmSync(path.join(this.tmpDir, name), { force: true, recursive: true });
    }
    for (const name of fs.readdirSync(this.filesDir)) {
      if (FILE_ID_RE.test(name) && !isKnown(name)) fs.rmSync(path.join(this.filesDir, name));
    }
  }

  // ---- 配信 ----

  // fileは { id, original_name, mime }。権限の確認は呼び出し側で済ませておく。
  async send(req, res, file, wantInline) {
    let handle;
    try {
      handle = await fsp.open(path.join(this.filesDir, file.id), 'r');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      this.log({ time: new Date().toISOString(), level: 'error', event: 'file_missing', fileId: file.id });
      throw notFound();
    }
    try {
      const { size } = await handle.stat();
      const etag = `"${file.id}"`;
      const inline = wantInline && inlineKind(file.mime) !== null;
      const headers = {
        'Content-Type': file.mime,
        'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', file.original_name),
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cache-Control': 'private, no-cache',
        ETag: etag,
        'Accept-Ranges': 'bytes',
      };
      if (matchesEtag(req, etag)) {
        res.writeHead(304, headers);
        res.end();
        return;
      }
      const range = parseRange(req, size, etag);
      if (range === 'unsatisfiable') {
        throw new HttpError(416, 'range_not_satisfiable', '指定された範囲がありません。', {
          'Content-Range': `bytes */${size}`,
        });
      }
      const { start, end } = range ?? { start: 0, end: size - 1 };
      headers['Content-Length'] = end - start + 1;
      if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
      res.writeHead(range ? 206 : 200, headers);
      if (req.method === 'HEAD' || size === 0) {
        res.end();
        return;
      }
      await pipeline(handle.createReadStream({ start, end, autoClose: false }), res);
    } catch (err) {
      if (err.code === 'ERR_STREAM_PREMATURE_CLOSE') throw new ClientAborted();
      throw err;
    } finally {
      await handle.close();
    }
  }
}

// 単一範囲だけに応じる。対象外なら null(全体を返す)。
function parseRange(req, size, etag) {
  if (req.method !== 'GET') return null;
  const ifRange = req.headers['if-range'];
  if (ifRange && ifRange !== etag) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec((req.headers.range ?? '').trim());
  if (!match || (match[1] === '' && match[2] === '')) return null;
  if (match[1] === '') {
    const length = Math.min(Number(match[2]), size);
    return length === 0 ? 'unsatisfiable' : { start: size - length, end: size - 1 };
  }
  const start = Number(match[1]);
  const end = match[2] === '' ? size - 1 : Number(match[2]);
  if (match[2] !== '' && end < start) return null;
  return start >= size ? 'unsatisfiable' : { start, end: Math.min(end, size - 1) };
}
