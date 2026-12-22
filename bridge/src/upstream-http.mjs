/** 上游 HTTP 传输：无默认五分钟超时，取消信号贯穿响应头与响应体。 */
import http from 'node:http';

export const abortError = () => Object.assign(new Error('客户端已取消本次生成'), { code: 'ABORT_ERR' });
export const isAbortError = (error, signal) => Boolean(signal?.aborted || error?.code === 'ABORT_ERR');

/**
 * 发送一个 JSON POST 并返回原始响应。node:http 不带 undici 的 300 秒头/体超时，
 * 长 prefill 与长生成都由客户端的 AbortSignal 主动控制。
 */
export function openUpstream(url, payload, { signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return; }
    const target = new URL(url);
    const body = Buffer.from(JSON.stringify(payload));
    let response = null;
    let settled = false;

    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    const onAbort = () => {
      const error = abortError();
      response?.destroy(error);
      request.destroy(error);
      if (!settled) { settled = true; cleanup(); reject(error); }
    };
    const request = http.request({
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': body.length },
    }, (incoming) => {
      response = incoming;
      incoming.once('close', cleanup);
      settled = true;
      resolve(incoming);
    });
    request.on('error', (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(signal?.aborted ? abortError() : error);
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    request.end(body);
  });
}

/** 读完响应体；aborted/error/close 都会收尾，避免队列槽位永久悬挂。 */
export function readAll(incoming) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let settled = false;
    const done = (error) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(Buffer.concat(chunks).toString('utf8'));
    };
    incoming.on('data', (chunk) => chunks.push(chunk));
    incoming.once('end', () => done());
    incoming.once('error', done);
    incoming.once('aborted', () => done(new Error('上游响应中途断开')));
    incoming.once('close', () => done(incoming.readableEnded ? null : new Error('上游响应中途关闭')));
  });
}

export async function postJson(url, payload, options = {}) {
  const response = await openUpstream(url, payload, options);
  const text = await readAll(response);
  return { status: response.statusCode ?? 500, text };
}
