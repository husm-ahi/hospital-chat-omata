import path from 'node:path';
import { LOGIN_ID_RE, isValidPassword } from './validate.js';

// 起動を止めるべき設定の誤り。messageをそのまま利用者に見せる。
export class ConfigError extends Error {}

function intSetting(env, name, fallback, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = /^\d{1,9}$/.test(raw) ? Number(raw) : NaN;
  if (!(value >= min && value <= max)) {
    throw new ConfigError(`設定エラー: ${name} は ${min}〜${max} の整数で指定してください。`);
  }
  return value;
}

export function loadConfig(env) {
  const adminLoginId = env.ADMIN_LOGIN_ID || 'admin';
  if (!LOGIN_ID_RE.test(adminLoginId)) {
    throw new ConfigError(
      '設定エラー: ADMIN_LOGIN_ID は半角英数字と . _ - の3〜32文字(先頭は英数字)で指定してください。',
    );
  }
  const adminPassword = env.ADMIN_PASSWORD || null;
  if (adminPassword !== null && !isValidPassword(adminPassword)) {
    throw new ConfigError('設定エラー: ADMIN_PASSWORD は8〜128文字で指定してください。');
  }
  return {
    port: intSetting(env, 'PORT', 8080, 0, 65535),
    dataDir: path.resolve(env.DATA_DIR || './data'),
    adminLoginId: adminLoginId.toLowerCase(),
    adminPassword,
    maxUploadBytes: intSetting(env, 'MAX_UPLOAD_MB', 100, 1, 2048) * 1024 * 1024,
  };
}
