import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hashPassword } from './auth.js';
import { ConfigError } from './config.js';

const passwordFile = (dataDir) => path.join(dataDir, 'initial-admin-password.txt');

export const removeInitialPassword = (dataDir) => fs.rmSync(passwordFile(dataDir), { force: true });

// 使える管理者が1人もいなければ、初期管理者を作る
export async function ensureAdmin({ db, config, now, notice }) {
  if (db.get("SELECT 1 FROM users WHERE role = 'admin' AND status = 'approved'")) return;
  if (db.get('SELECT 1 FROM users WHERE login_id = ?', config.adminLoginId)) {
    throw new ConfigError(
      `設定エラー: ADMIN_LOGIN_ID の ${config.adminLoginId} は別の利用者が使っています。別のIDを指定してください。`,
    );
  }

  removeInitialPassword(config.dataDir);
  let password = config.adminPassword;
  if (password === null) {
    password = crypto.randomBytes(15).toString('base64url'); // 20文字
    // 利用者を作る前に書く。逆の順だと、間で止まったときに誰もログインできなくなる。
    const file = passwordFile(config.dataDir);
    fs.writeFileSync(file, `${password}\n`, { mode: 0o600, flag: 'wx', flush: true });
    fs.chmodSync(file, 0o600);
  }
  const time = now();
  db.run(
    `INSERT INTO users (login_id, display_name, password_hash, role, status, created_at, decided_at)
     VALUES (?, '管理者', ?, 'admin', 'approved', ?, ?)`,
    config.adminLoginId, await hashPassword(password), time, time,
  );

  notice(`初期管理者を作成しました。ID: ${config.adminLoginId}`);
  if (config.adminPassword === null) {
    notice('初期パスワードは次のコマンドで確認してください。');
    notice('  docker compose exec app cat /data/initial-admin-password.txt');
    notice('  (podmanの場合: podman exec hospital-chat cat /data/initial-admin-password.txt)');
    notice(`  (Dockerを使わない場合: cat ${passwordFile(config.dataDir)})`);
  }
}
