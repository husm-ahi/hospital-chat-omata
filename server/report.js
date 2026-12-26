import { MINUTE } from './auth.js';

// 裏で起きた失敗の記録。同じ種類は1分に1回までにして、ログが増え続けるのを防ぐ。
export function createReporter(log, now) {
  const lastTimes = new Map(); // 種類 → 最後に記録した時刻

  function report(event, detail = {}) {
    const time = now();
    if (time - (lastTimes.get(event) ?? -Infinity) < MINUTE) return;
    lastTimes.set(event, time);
    log({ time: new Date().toISOString(), level: 'error', event, ...detail });
  }

  // 失敗しても記録だけして続ける。定期処理など、1つの失敗で全体を止めたくない所で使う。
  function guard(event, run) {
    try {
      run();
    } catch (err) {
      report(event, { stack: err?.stack ?? String(err) });
    }
  }

  return { report, guard };
}
