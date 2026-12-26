import { ConfigError, loadConfig } from './config.js';
import { isDiskFull } from './errors.js';

const STARTUP_ERRORS = {
  EADDRINUSE: (err) => `起動エラー: ポート ${err.port} は別のプログラムが使っています。PORT を変えてください。`,
  EACCES: (err) => `起動エラー: ${err.path ?? `ポート ${err.port}`} を使う権限がありません。`,
};

const DISK_FULL = '起動エラー: ディスクの空き容量が足りないため、データベースを開けません。' +
  '空きを作ってから起動し直してください。';

// コンテナの中からは公開された番号が分からないので、版ごとの既定の番号を案内する
function startedText(config, port) {
  if (process.env.IN_CONTAINER !== '1') return `起動しました。http://localhost:${port}`;
  return `起動しました。http://localhost:${config.demoData ? 8081 : 8080} で開けます` +
    '(公開するポートを変えたときは、その番号)。';
}

function fail(err) {
  if (err instanceof ConfigError) console.error(err.message);
  else if (isDiskFull(err)) console.error(DISK_FULL);
  else console.error(STARTUP_ERRORS[err.code]?.(err) ?? err);
  process.exit(1);
}

try {
  const config = loadConfig(process.env);
  // 設定の誤りだけを1行で出せるよう、SQLiteの警告が出る読み込みは設定の確認の後にする
  const { createApp } = await import('./app.js');
  const app = await createApp(config);
  app.server.on('error', fail);
  // アドレスは指定しない。IPv6とIPv4の両方で待ち、IPv6がない環境ではIPv4だけになる(設計書D50)
  app.server.listen(config.port, () => {
    console.log(startedText(config, app.server.address().port));
  });

  const stop = () => {
    app.close().then(() => process.exit(0), (err) => {
      console.error(err);
      process.exit(1);
    });
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
} catch (err) {
  fail(err);
}
