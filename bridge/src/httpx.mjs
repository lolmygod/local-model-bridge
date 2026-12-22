/**
 * HTTP 小工具：路径解析、JSON 应答、请求体读取。**推理服务与控制面共用这一份。**
 *
 * 为什么单独一个模块：这两个服务原先各自写了一份 `sendJson`（一个设 Content-Type、
 * 一个设 Content-Type + Content-Length），措辞与头字段会随时间漂开 ——
 * 而它们都是「客户端要解析的线格式」，两处不一致等于两个接口。
 * 公共部分只应该是**一处实现**，差异（路径表、动作）留在各自的入口里。
 */

/** 客户端可能发绝对 URL 的请求行（`GET http://host/v1/models`），直接比 req.url 会全部 404。 */
export const pathnameOf = (req) => new URL(req.url, `http://${req.headers.host ?? 'localhost'}`).pathname;

/** JSON 应答。已收流/已断开时静默跳过 —— 调用点常在 catch 分支里，那里不能再抛。 */
export function sendJson(res, status, payload) {
  if (res.destroyed || res.writableEnded || res.headersSent) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

/** 文本应答（控制面发界面 HTML 用）。 */
export function sendText(res, status, contentType, body) {
  if (res.destroyed || res.writableEnded || res.headersSent) return;
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  res.writeHead(status, { 'Content-Type': contentType, 'Content-Length': buf.length });
  res.end(buf);
}

/** CORS 预检。推理服务要给浏览器直连的客户端留一条路（控制面同源，用不到它）。 */
export function sendPreflight(res) {
  res.writeHead(204, {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization,Content-Type',
    'Access-Control-Max-Age': '86400',
  });
  res.end();
}

const fail = (status, message) => Object.assign(new Error(message), { status });

/**
 * 读并解析 JSON 请求体。空体 → `{}`（不少客户端发 /v1/chat/completions 不带体）。
 *
 * ⚠ 超限用 `pause()` 而不是 `destroy()`：destroy 会**在应答之前**把 socket 掐掉，
 *   客户端看到的是 `other side closed`（一个跟「太大」毫无关系的错误），
 *   于是它去查连接问题而不是去改请求体。
 *   pause 停掉读取即可 —— 内核缓冲填满后 TCP 背压自然挡住发送方，
 *   内存不会涨，而调用方还能正常回一条 413。
 */
export function readJson(req, limitBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const parts = [];
    req.on('data', (chunk) => {
      if (size === -1) return;   // 已超限：丢掉后续分片，不再累积
      size += chunk.length;
      if (size > limitBytes) {
        size = -1;
        req.pause();
        reject(fail(413, `请求体超过 ${limitBytes} 字节上限`));
        return;
      }
      parts.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(parts).toString('utf8');
      if (!raw.trim()) { resolve({}); return; }
      try {
        const parsed = JSON.parse(raw);
        // 顶层必须是对象：数组/标量能让后面的 `body.messages` 走到奇怪的路径上。
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
      } catch {
        reject(fail(400, '请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}
