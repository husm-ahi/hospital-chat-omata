import assert from 'node:assert/strict';

// SSEに接続し、届いたイベントを events に溜める
export async function openEvents(t, client, query = '') {
  const abort = new AbortController();
  t.after(() => abort.abort());
  const res = await fetch(`${client.base}/api/events${query}`, {
    headers: { Cookie: client.cookie }, signal: abort.signal,
  });
  const stream = { status: res.status, headers: res.headers, events: [], raw: '' };
  if (res.status !== 200) {
    stream.body = await res.json();
    return stream;
  }

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let notifyFirst;
  const first = new Promise((resolve) => { notifyFirst = resolve; });
  stream.closed = (async () => {
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      stream.raw += value;
      buffer += value;
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop();
      for (const block of blocks) {
        const event = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (event) stream.events.push({ event, data: JSON.parse(data) });
      }
      notifyFirst();
    }
  })();
  stream.closed.catch(() => {});
  stream.abort = () => abort.abort();
  await first; // retryの行が届いたら接続済み
  assert.match(stream.raw, /^retry: 3000\n\n/);
  return stream;
}
