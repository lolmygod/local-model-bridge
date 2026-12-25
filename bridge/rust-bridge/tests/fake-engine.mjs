import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const port = Number(process.argv[2]);
const workDir = process.argv[3];
const modeFile = path.join(workDir, 'mode.txt');
const mode = fs.readFileSync(modeFile, 'utf8').trim();

if (mode === 'crash') {
  process.stdout.write('CRASHING_EARLY\n');
  setTimeout(() => process.exit(7), 300);
  setInterval(() => {}, 1000);
} else if (mode === 'late') {
  // 模拟进程存活但迟迟不绑定端口（真实触发 owned_spawn 超时清理路径）
  setTimeout(() => process.exit(0), 30000);
  setInterval(() => {}, 1000);
} else {
  // 起一个孙进程（模拟 basalt 多层子树里的下游进程），把它的 PID 落盘供验收核查是否被 /T 清掉
  const gc = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { windowsHide: true, stdio: 'ignore' });
  fs.writeFileSync(path.join(workDir, `gc-${process.pid}.pid`), String(gc.pid));

  const born = Date.now();
  const loadMs = mode === 'slow' ? 60000 : 1200;
  const recvFile = path.join(workDir, 'received.jsonl');

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const send = (code, obj) => {
      const b = JSON.stringify(obj);
      res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b), 'Connection': 'close' });
      res.end(b);
    };

    if (req.method === 'GET' && u.pathname === '/health') {
      const loaded = Date.now() - born >= loadMs;
      send(200, { status: loaded ? 'ok' : 'loading', max_context: 131072, model: 'qwen4-35b-a3b', loaded, loading: !loaded });
      return;
    }
    if (req.method === 'GET' && u.pathname === '/metrics') {
      send(200, {
        engine: { context: 131072, max_context: 131072, expert_slots: 2400, expert_total: 7863 },
        live: { state: 'idle', tok_s: 42 }, history: { tok_s: [41, 42] }, requests: [],
        hardware: { gpus: [{ mem_used: 6000000000, mem_total: 8151000000, util: 20, temp: 50, power: 100 }], ram_used: 10 * 1073741824, ram_total: 16 * 1073741824 },
      });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/v1/chat/completions') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = JSON.parse(raw); } catch {}

      if (body?.auditMid === true) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Transfer-Encoding': 'chunked', 'Connection': 'close' });
        res.write('data: {"n":1}\n\n');
        setTimeout(() => { try { res.socket.resetAndDestroy(); } catch { res.socket.destroy(); } }, 60);
        return;
      }

      const delay = Number(body?.auditDelayMs || 0);
      if (delay > 0) await new Promise(r => setTimeout(r, delay));

      const tools = Array.isArray(body?.tools) ? body.tools.map(t => t?.function?.name || t?.name || null) : null;
      const rec = { url: req.url, raw, tools, content: body?.messages?.[0]?.content, expect: req.headers.expect || null };
      fs.appendFileSync(recvFile, JSON.stringify(rec) + '\n');
      send(200, { ok: true, tools, echo: rec.content });
      return;
    }
    send(404, { error: 'not found' });
  });

  server.listen(port, '127.0.0.1');
}
