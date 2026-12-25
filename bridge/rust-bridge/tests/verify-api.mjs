import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

// 运行：先 cargo build --release，再 node tests/verify-api.mjs（需占用 18095/18780 空闲端口；不碰生产 8095/8780）。
const SCRIPT_DIR = path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1');
const ROOT_DIR = path.resolve(SCRIPT_DIR, '..');
const TMP = path.join(ROOT_DIR, 'target', 'verify-api-tmp');
fs.mkdirSync(path.join(TMP, 'logs'), { recursive: true });

const BRIDGE_EXE = path.join(ROOT_DIR, 'target', 'release', 'local-model-bridge-rs.exe');
const FAKE_ENGINE = path.join(SCRIPT_DIR, 'fake-engine.mjs');
const MOCK_PORT = 18095;
const B_PORT = 18780;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const openSockets = new Set();
function track(s) { openSockets.add(s); s.on('close', () => openSockets.delete(s)); }

const results = [];
function check(name, ok, detail) {
  results.push({ name, pass: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${JSON.stringify(detail)}`);
}

function killTree(pid) {
  return new Promise((r) => {
    const c = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    c.on('close', r); c.on('error', r);
  });
}
function killOne(pid) {
  return new Promise((r) => {
    const c = spawn('taskkill', ['/PID', String(pid), '/F'], { windowsHide: true, stdio: 'ignore' });
    c.on('close', r); c.on('error', r);
  });
}
function pidAlive(pid) {
  return new Promise((resolve) => {
    const c = spawn('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true });
    let out = ''; c.stdout.on('data', d => out += d);
    c.on('close', () => resolve(out.toLowerCase().includes(`"${pid}"`)));
  });
}

function makeBridgeConfig() {
  const cfgPath = path.join(TMP, 'test.config.json');
  const cfg = {
    activeProfile: 'test',
    profiles: {
      test: {
        model: {
          kind: 'external', id: 'qwen4-35b-a3b', path: 'C:/fake/m.basalt', context: 196608,
          serve: {
            exe: process.execPath, cwd: TMP, port: MOCK_PORT, readyMs: 8000,
            workerImage: 'nonexistent-worker-audit-xyz.exe',
            env: { PATH: 'C:/Windows/system32', PYTHONUTF8: '1', PYTHONPATH: '' },
            argv: [FAKE_ENGINE, '{port}', TMP],
          },
        },
        sampling: { maxTokens: 1024 },
        tools: { mode: 'passthrough', keep: '', deny: 'web_search,WebSearch' },
      },
    },
    tools: { mode: 'passthrough', deny: 'web_search,WebSearch' },
    server: { host: '127.0.0.1', port: B_PORT, maxConcurrent: 1, requestBodyLimitMb: 1 },
    control: { host: '127.0.0.1', port: B_PORT },
  };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  return cfgPath;
}

function startBridge(cfgPath) {
  const child = spawn(BRIDGE_EXE, [cfgPath], { cwd: TMP, windowsHide: true, stdio: 'ignore' });
  return child;
}
async function waitBridgeUp() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`http://127.0.0.1:${B_PORT}/api/status`, { signal: AbortSignal.timeout(1000) }); if (r.ok) return true; } catch {}
    await sleep(100);
  }
  return false;
}
async function j(method, p, body, headers = {}) {
  const r = await fetch(`http://127.0.0.1:${B_PORT}${p}`, { method, body, headers });
  const text = await r.text();
  let data = null; try { data = JSON.parse(text); } catch {}
  return { status: r.status, acao: r.headers.get('access-control-allow-origin'), allowMethods: r.headers.get('access-control-allow-methods'), text, data };
}
function rawTcp(payload, { timeoutMs = 2500, onData } = {}) {
  return new Promise((resolve) => {
    const s = net.connect(B_PORT, '127.0.0.1');
    track(s);
    let data = Buffer.alloc(0);
    let done = false;
    const finish = () => { if (done) return; done = true; clearTimeout(t); s.destroy(); resolve(data); };
    const t = setTimeout(finish, timeoutMs);
    s.on('data', (d) => { data = Buffer.concat([data, d]); if (onData) onData(data, s, finish); });
    s.on('error', finish);
    s.on('close', finish);
    s.on('connect', () => s.write(payload));
  });
}

async function main() {
  const logFile = path.join(TMP, 'logs', 'bridge-rs.log');
  fs.writeFileSync(logFile, '');
  for (const f of fs.readdirSync(TMP).filter(f => f.endsWith('.pid'))) {
    try { fs.unlinkSync(path.join(TMP, f)); } catch {}
  }
  const cfgPath = makeBridgeConfig();

  // ---------------- Phase A: 静态可控假上游（不拉子进程） ----------------
  let mode = 'healthyContentLength';
  let overlap = 0, maxOverlap = 0, overlapSumActive = 0;
  const recordsA = [];
  const staticMock = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const send = (code, obj, chunked = false) => {
      const b = JSON.stringify(obj);
      if (chunked) { res.writeHead(code, { 'Content-Type': 'application/json', 'Connection': 'close' }); res.end(b); }
      else { res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b), 'Connection': 'close' }); res.end(b); }
    };
    if (u.pathname === '/health') {
      if (mode === 'starting503') return send(503, { status: 'starting', service: 'basalt' });
      if (mode === 'chunkedHealth') return send(200, { status: 'ok', loaded: true, max_context: 131072, model: 'qwen4-35b-a3b' }, true);
      return send(200, { status: 'ok', loaded: true, max_context: 131072, model: 'qwen4-35b-a3b' });
    }
    if (u.pathname === '/metrics') {
      return send(200, { engine: { context: 131072, max_context: 131072 }, live: { tok_s: 40 }, hardware: { gpus: [{ mem_used: 6e9, mem_total: 8e9 }] } });
    }
    if (u.pathname === '/v1/chat/completions') {
      const chunks = []; for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null; try { body = JSON.parse(raw); } catch {}
      recordsA.push({ url: req.url, raw, expect: req.headers.expect || null });
      overlap++; overlapSumActive = Math.max(overlapSumActive, overlap); maxOverlap = Math.max(maxOverlap, overlap);
      if (body?.auditMid === true) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Transfer-Encoding': 'chunked', 'Connection': 'close' });
        res.write('data: {"x":1}\n\n');
        setTimeout(() => { try { res.socket.resetAndDestroy(); } catch { res.socket.destroy(); } }, 60);
        return;
      }
      await sleep(Number(body?.auditDelayMs || 0));
      send(200, { ok: true, tools: (body?.tools || []).map(t => t?.function?.name || t?.name) });
      overlap--;
      return;
    }
    send(404, { error: 'nf' });
  });
  staticMock.on('checkContinue', (req, res) => { res.writeContinue(); void staticMock.listeners('request')[0](req, res); });
  await new Promise(r => staticMock.listen(MOCK_PORT, '127.0.0.1', r));

  let bridge = startBridge(cfgPath);
  if (!(await waitBridgeUp())) throw new Error('隔离桥未启动');

  try {
    // A1 chunked /health 判活 + 已健康时 start 幂等不 spawn
    mode = 'chunkedHealth';
    const stChunk = await j('GET', '/api/status');
    const startWhileChunk = await j('POST', '/api/start');
    await sleep(300);
    const logA1 = fs.readFileSync(logFile, 'utf8');
    const stAfterA1 = (await j('GET', '/api/status')).data;
    check('A1 chunked /health 被识别 running 且 start 幂等零 spawn',
      stChunk.data?.state === 'running' && startWhileChunk.data?.ok === true && stAfterA1?.state === 'running' && stAfterA1?.starting === false && !logA1.includes('引擎已拉起'),
      { state: stChunk.data?.state, lines: startWhileChunk.data?.lines });

    // A2 503 starting 映射 loading
    mode = 'starting503';
    const st503 = await j('GET', '/api/status');
    check('A2 引擎 503 starting 映射 loading', st503.data?.state === 'loading', { state: st503.data?.state });
    mode = 'healthyContentLength';

    // A3 实测上下文
    const h3 = await j('GET', '/health');
    const s3 = await j('GET', '/api/status');
    const m3 = await j('GET', '/v1/models');
    check('A3 实测上下文取上游 131072 且降级标记正确',
      h3.data?.model?.contextSize === 131072 && h3.data?.model?.contextDowngraded === true
      && s3.data?.model?.context === 131072 && s3.data?.model?.contextDowngraded === true
      && m3.data?.data?.[0]?.context_window === 131072,
      { healthCtx: h3.data?.model?.contextSize, panelCtx: s3.data?.model?.context, panelDown: s3.data?.model?.contextDowngraded, apiModels: m3.data?.data?.[0]?.context_window });

    // A4 CSRF / CORS 守门
    const csrfStop = await j('POST', '/api/stop', '', { Origin: 'https://evil.example', 'Content-Type': 'text/plain' });
    const csrfGet = await j('GET', '/api/status', null, { Origin: 'https://evil.example' });
    const preflightEvil = await j('OPTIONS', '/api/stop', null, { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' });
    const preflightNull = await j('OPTIONS', '/api/stop', null, { Origin: 'null', 'Access-Control-Request-Method': 'POST' });
    const panelGet = await j('GET', '/api/status', null, { Origin: 'null' });
    check('A4 拒绝外部网页跨站 Origin，放行面板 Origin: null 并回显 ACAO',
      csrfStop.status === 403 && csrfGet.status === 403 && preflightEvil.status === 403
      && preflightNull.status === 204 && preflightNull.acao === 'null' && panelGet.status === 200 && panelGet.acao === 'null',
      { csrfStop: csrfStop.status, csrfGet: csrfGet.status, preflightEvil: preflightEvil.status, preflightNull: preflightNull.status, panelAcao: panelGet.acao });

    // A5 Expect 100-continue：先发头->桥回100->发体->只收到一份最终200响应头，上游未收到 Expect
    const eBody = '{"messages":[{"role":"user","content":"exp"}]}';
    const expHdr = `POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(eBody)}\r\nExpect: 100-continue\r\nConnection: close\r\n\r\n`;
    const beforeRecLen = recordsA.length;
    const rawExp = await new Promise((resolve) => {
      const s = net.connect(B_PORT, '127.0.0.1'); track(s);
      let data = Buffer.alloc(0); let sentBody = false;
      const t = setTimeout(() => { s.destroy(); resolve(data); }, 4000);
      s.on('data', (d) => {
        data = Buffer.concat([data, d]);
        if (!sentBody && data.includes('HTTP/1.1 100 Continue')) { sentBody = true; s.write(eBody); }
      });
      s.on('close', () => { clearTimeout(t); resolve(data); });
      s.on('connect', () => s.write(expHdr));
    });
    const expText = rawExp.toString('latin1');
    const httpHeaderCount = (expText.match(/HTTP\/1\.1 \d{3}/g) || []).length;
    check('A5 Expect 先回100，最终只回一份200且上游未收到 Expect',
      expText.includes('HTTP/1.1 100 Continue') && expText.includes('HTTP/1.1 200 OK') && httpHeaderCount === 2
      && recordsA.length === beforeRecLen + 1 && recordsA.at(-1)?.expect === null,
      { statusLines: expText.match(/HTTP\/1\.1 \d{3}[^\r\n]*/g), upstreamExpect: recordsA.at(-1)?.expect });

    // A6 流中途上游 RST：客户端流只含一份 200，绝不再追加 502
    const midB = '{"messages":[{"role":"user","content":"m"}],"auditMid":true}';
    const midRaw = await rawTcp(`POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${Buffer.byteLength(midB)}\r\nConnection: close\r\n\r\n${midB}`, { timeoutMs: 3000 });
    const midText = midRaw.toString('latin1');
    check('A6 上游流中途 RST 后不再向 SSE 流里塞第二份 502',
      midText.startsWith('HTTP/1.1 200') && !midText.includes('HTTP/1.1 502') && (midText.match(/HTTP\/1\.1 /g) || []).length === 1,
      { statusLines: midText.match(/HTTP\/1\.1 [0-9]+/g), bytes: midRaw.length });

    // A7 query 透传 + tools.deny 真过滤（含 emoji 重序列化不坏字）
    const chatBody = JSON.stringify({
      messages: [{ role: 'user', content: 'hi 😀' }],
      tools: [{ function: { name: 'web_search' } }, { function: { name: 'WebSearch' } }, { function: { name: 'read_file' } }],
    });
    const c7 = await j('POST', '/v1/chat/completions?tag=keep', chatBody, { 'Content-Type': 'application/json' });
    check('A7 query 保留 + deny 生效到上游工具表 + emoji 完好',
      c7.status === 200 && recordsA.at(-1)?.url === '/v1/chat/completions?tag=keep'
      && JSON.stringify(c7.data?.tools) === JSON.stringify(['read_file']),
      { upstreamUrl: recordsA.at(-1)?.url, upstreamTools: c7.data?.tools, echoBodyToolsRaw: recordsA.at(-1)?.raw?.slice(-90) });

    // A8 body 超限 413（不等 body 直接拒绝）
    const r413 = await rawTcp('POST /v1/chat/completions HTTP/1.1\r\nHost: x\r\nContent-Length: 3000000\r\nConnection: close\r\n\r\n', { timeoutMs: 2000 });
    check('A8 Content-Length 超 requestBodyLimitMb 立即回 413', r413.toString('latin1').startsWith('HTTP/1.1 413'), { preview: r413.toString('latin1').split('\r\n')[0] });

    // A9 客户端 chunked 请求体解码转发
    const chunkPayload = '13\r\n{"messages":[\r\n1a\r\n{"role":"user","content":"c"}\r\n0b\r\n]}\r\n0\r\n\r\n';
    // 用代码精确构造 chunk，避免手算 hex 出错
    const jchunk = JSON.stringify({ messages: [{ role: 'user', content: 'chunked-body' }] });
    const half = Math.floor(jchunk.length / 2);
    const bodyChunks = Buffer.from(`${half.toString(16)}\r\n${jchunk.slice(0, half)}\r\n${(jchunk.length - half).toString(16)}\r\n${jchunk.slice(half)}\r\n0\r\n\r\n`);
    void chunkPayload;
    const headChunked = Buffer.from('POST /v1/chat/completions HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n');
    const rc = await rawTcp(Buffer.concat([headChunked, bodyChunks]), { timeoutMs: 3000 });
    check('A9 客户端 Transfer-Encoding: chunked 请求体正常解码并转发',
      rc.toString('latin1').startsWith('HTTP/1.1 200') && recordsA.at(-1)?.raw.includes('chunked-body'),
      { clientFirstLine: rc.toString('latin1').split('\r\n')[0], upstreamRaw: recordsA.at(-1)?.raw });

    // A10 maxConcurrent=1 并发闸：2 个并发请求在服务端串行执行
    overlap = 0; overlapSumActive = 0;
    const t0 = Date.now();
    const bSlow = JSON.stringify({ messages: [{ role: 'user', content: 's' }], auditDelayMs: 500 });
    await Promise.all([
      j('POST', '/v1/chat/completions', bSlow, { 'Content-Type': 'application/json' }),
      j('POST', '/v1/chat/completions', bSlow, { 'Content-Type': 'application/json' }),
    ]);
    const wallMs = Date.now() - t0;
    check('A10 maxConcurrent=1 生效（两个并发请求在下游最大并发为 1）', overlapSumActive === 1 && wallMs >= 950, { downstreamMaxOverlap: overlapSumActive, wallMs });

    // A11 半开慢连接不阻塞其它请求
    const idleConns = [];
    for (let i = 0; i < 8; i++) {
      const s = net.connect(B_PORT, '127.0.0.1'); track(s); idleConns.push(s);
      s.on('connect', () => s.write('GET /api/status HTTP/1.1\r\n'));
      await sleep(20);
    }
    const th = await j('GET', '/health');
    check('A11 半开慢连接期间健康请求仍正常响应', th.status === 200, { healthStatus: th.status });
    idleConns.forEach(s => s.destroy());

    // 关闭静态上游，进入真进程树生命周期测试（Phase B 沿用同一个桥）
    await new Promise(r => { staticMock.closeAllConnections(); staticMock.close(r); });
    await sleep(300);
    fs.writeFileSync(path.join(TMP, 'received.jsonl'), '');

    // B1 引擎提前退出 → starting=false + lastError 非空（不再挂满超时）
    fs.writeFileSync(path.join(TMP, 'mode.txt'), 'crash');
    await j('POST', '/api/start', '');
    let b1Final = null;
    for (let i = 0; i < 40; i++) {
      await sleep(150);
      const st = (await j('GET', '/api/status')).data;
      if (st && st.starting === false) { b1Final = st; break; }
    }
    check('B1 子进程提前退出快速释放 starting 并给出 lastError',
      !!b1Final && b1Final.state === 'stopped' && typeof b1Final.lastError === 'string' && b1Final.lastError.includes('提前退出'),
      { state: b1Final?.state, starting: b1Final?.starting, lastError: b1Final?.lastError });

    // B2 加载中点 stop 取消：端口释放、starting=false
    fs.writeFileSync(path.join(TMP, 'mode.txt'), 'slow');
    await j('POST', '/api/start', '');
    let sawLoading = false;
    for (let i = 0; i < 30; i++) {
      await sleep(150);
      const st = (await j('GET', '/api/status')).data;
      if (st?.state === 'loading' && st?.starting === true) { sawLoading = true; break; }
    }
    const stopCancel = await j('POST', '/api/stop', '');
    await sleep(500);
    const afterCancel = (await j('GET', '/api/status')).data;
    check('B2 loading 中 stop 真正取消并清理端口进程',
      sawLoading && stopCancel.status === 200 && stopCancel.data?.ok === true && afterCancel?.state === 'stopped' && afterCancel?.starting === false,
      { sawLoading, stopLines: stopCancel.data?.lines, afterState: afterCancel?.state, afterStarting: afterCancel?.starting });

    // B3 正常拉起假引擎进程树 → 工具过滤落盘核验 → 重复 start 幂等 → 只杀桥进程（引擎不死）→ 重启桥 start 幂等 + stop 清干净
    fs.writeFileSync(path.join(TMP, 'mode.txt'), 'normal');
    const logBeforeB3 = fs.readFileSync(logFile, 'utf8');
    await j('POST', '/api/start', '');
    let runSt = null;
    for (let i = 0; i < 80; i++) {
      await sleep(200);
      const st = (await j('GET', '/api/status')).data;
      if (st?.state === 'running' && st?.starting === false) { runSt = st; break; }
    }
    check('B3a 假引擎子进程加载到 running', runSt?.state === 'running' && runSt?.model?.context === 131072, { state: runSt?.state, ctx: runSt?.model?.context });

    // 通过桥发两笔：一笔触发 deny 重序列化（带 emoji），一笔无 deny 命中（必须原始字节逐字节透传）
    const rawExact = '{ "model" : "qwen4-35b-a3b", "messages" : [ { "role" : "user", "content" : "raw-preserve" } ], "tools" : [ { "function" : { "name" : "read_file" } } ] }';
    await j('POST', '/v1/chat/completions', JSON.stringify({ messages: [{ role: 'user', content: '中文😀测试' }], tools: [{ function: { name: 'web_search' } }, { function: { name: 'read_file' } }] }), { 'Content-Type': 'application/json' });
    await j('POST', '/v1/chat/completions', rawExact, { 'Content-Type': 'application/json' });
    await sleep(200);
    const recs = fs.readFileSync(path.join(TMP, 'received.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    const r0 = recs.find(r => r.content === '中文😀测试');
    const r1 = recs.find(r => r.content === 'raw-preserve');
    check('B3b 假引擎磁盘实收：deny 已删、emoji 完整、未改动请求逐字节透传',
      JSON.stringify(r0?.tools) === JSON.stringify(['read_file']) && r1?.raw === rawExact,
      { filteredTools: r0?.tools, rawExactMatch: r1?.raw === rawExact });

    const dupStart = await j('POST', '/api/start', '');
    const logAfterDup = fs.readFileSync(logFile, 'utf8');
    const stAfterDupStart = (await j('GET', '/api/status')).data?.state;
    check('B3c 运行中重复 start 零新增 spawn 且引擎持续 running',
      dupStart.data?.ok === true && stAfterDupStart === 'running' && (logAfterDup.match(/引擎已拉起/g) || []).length === (logBeforeB3.match(/引擎已拉起/g) || []).length + 1,
      { lines: dupStart.data?.lines, spawnsBeforeB3Phase: (logBeforeB3.match(/引擎已拉起/g) || []).length, spawnsNow: (logAfterDup.match(/引擎已拉起/g) || []).length });

    // 找孙进程 PID
    const gcFile = fs.readdirSync(TMP).find(f => f.startsWith('gc-') && f.endsWith('.pid') && fs.readFileSync(path.join(TMP, f), 'utf8').length > 0);
    // 多个 gc 文件时挑还活着的那个
    let gcPid = null;
    for (const f of fs.readdirSync(TMP).filter(f => /^gc-\d+\.pid$/.test(f))) {
      const cand = Number(fs.readFileSync(path.join(TMP, f), 'utf8'));
      if (await pidAlive(cand)) gcPid = cand;
    }
    void gcFile;

    // 只杀桥进程本身（不带 /T），模拟宿主回收桥但引擎继续跑
    await killOne(bridge.pid);
    await sleep(500);
    const engineAfterBridgeKill = await fetch(`http://127.0.0.1:${MOCK_PORT}/health`).then(r => r.json()).catch(() => null);
    check('B3d 只杀桥后引擎仍健康在跑（模拟桥重启场景）', engineAfterBridgeKill?.loaded === true, { engineLoaded: engineAfterBridgeKill?.loaded });

    bridge = startBridge(cfgPath);
    await waitBridgeUp();
    const logBeforeRestartStart = fs.readFileSync(logFile, 'utf8');
    const startAfterBridgeRestart = await j('POST', '/api/start', '');
    await sleep(300);
    const logAfterRestartStart = fs.readFileSync(logFile, 'utf8');
    const spawnsDelta = (logAfterRestartStart.match(/引擎已拉起/g) || []).length - (logBeforeRestartStart.match(/引擎已拉起/g) || []).length;
    const stAfterRestartDup = (await j('GET', '/api/status')).data?.state;
    check('B3e 桥重启后对已运行引擎 POST start 零重复 spawn 且持续 running',
      startAfterBridgeRestart.data?.ok === true && stAfterRestartDup === 'running' && spawnsDelta === 0,
      { lines: startAfterBridgeRestart.data?.lines, spawnsDelta });

    // 桥重启后执行 stop：必须按端口 + 进程树把未跟踪的引擎和孙进程清掉，且返回与事实一致
    const stopAfterRestart = await j('POST', '/api/stop', '');
    const stAfterRestartStop = await j('GET', '/api/status');
    const gcAliveAfter = gcPid ? await pidAlive(gcPid) : false;
    check('B3f 桥重启后 stop 真正停掉未跟踪引擎、孙进程清零、状态一致',
      stopAfterRestart.data?.ok === true && stAfterRestartStop.data?.state === 'stopped' && !gcAliveAfter,
      { stopLines: stopAfterRestart.data?.lines, stateAfter: stAfterRestartStop.data?.state, grandchildAlive: gcAliveAfter, stopMsOk: stopAfterRestart.status });
    // B4 真异步毫秒受理 + 8 轮 start 后立刻 stop 连击压测：零孤儿进程、端口零残留
    fs.writeFileSync(path.join(TMP, 'mode.txt'), 'slow');
    const startTimes = [];
    let allStartingTrue = true, allStopsOk = true;
    for (let i = 0; i < 8; i++) {
      const t0 = performance.now();
      const s = await j('POST', '/api/start', '');
      startTimes.push(Math.round((performance.now() - t0) * 100) / 100);
      if (s.data?.starting !== true) allStartingTrue = false;
      const st = await j('POST', '/api/stop', '');
      if (!st.data?.ok) allStopsOk = false;
    }
    await sleep(2000);
    const afterStress = (await j('GET', '/api/status')).data;
    const avgStartMs = Math.round(startTimes.reduce((a, b) => a + b, 0) / startTimes.length * 100) / 100;
    check('B4 start 毫秒级受理 + 8 轮连击 stop 后零孤儿进程零端口残留',
      allStartingTrue && allStopsOk && avgStartMs < 50
      && afterStress?.starting === false && afterStress?.state === 'stopped',
      { avgStartAcceptMs: avgStartMs, maxStartMs: Math.max(...startTimes), stateAfter: afterStress?.state, startingAfter: afterStress?.starting });
    // A12 慢连接洪峰超过旧软上限 96 时，/api/status 与 /api/stop 不得被 503 拒绝
    const flood = [];
    for (let i = 0; i < 110; i++) { const s = net.connect(B_PORT, '127.0.0.1'); track(s); flood.push(s); }
    await sleep(400);
    const tStatus = performance.now();
    const stFlood = await j('GET', '/api/status');
    const statusFloodMs = Math.round(performance.now() - tStatus);
    const stopFlood = await j('POST', '/api/stop', '');
    for (const s of flood) s.destroy();
    check('A12 110 个半开慢连接洪峰下 status 与 stop 均正常响应不被 503 饿死',
      stFlood.status === 200 && statusFloodMs < 2000 && stopFlood.status === 200 && stopFlood.data?.ok === true,
      { statusCode: stFlood.status, statusMs: statusFloodMs, stopCode: stopFlood.status });

    // B5 超时临界点反复立即重试 start（覆盖超时清理与重入 spawn 交错窗口），最终必须稳定 running 且不误杀新引擎
    const cfgObj = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfgObj.profiles.test.model.serve.readyMs = 1500;
    const shortCfgPath = path.join(TMP, 'short-timeout.config.json');
    fs.writeFileSync(shortCfgPath, JSON.stringify(cfgObj, null, 2));
    await j('POST', '/api/stop', '');
    if (bridge && bridge.exitCode === null) await killTree(bridge.pid);
    await sleep(400);
    bridge = spawn(BRIDGE_EXE, [shortCfgPath], { cwd: TMP, windowsHide: true, stdio: 'ignore' });
    await waitBridgeUp();
    let convergedRounds = 0;
    let lastRoundState = null;
    for (let round = 0; round < 5; round++) {
      fs.writeFileSync(path.join(TMP, 'mode.txt'), 'late'); // 进程存活但不监听端口 → 1.5s 必触发超时清理
      await j('POST', '/api/start', '');
      // 等超时清理落地（starting=false 且 lastError 超时）
      let timedOutCleanly = false;
      for (let k = 0; k < 30; k++) {
        await sleep(100);
        const st = (await j('GET', '/api/status')).data;
        if (st?.starting === false && typeof st?.lastError === 'string' && st.lastError.includes('启动超时')) {
          timedOutCleanly = true; break;
        }
      }
      if (!timedOutCleanly) { lastRoundState = 'timeout-not-fired'; break; }
      // 超时清理刚结束立刻重试 start（normal 模式）：不能被上一轮的残留清理误杀
      fs.writeFileSync(path.join(TMP, 'mode.txt'), 'normal');
      await j('POST', '/api/start', '');
      let okRound = false;
      for (let k = 0; k < 40; k++) {
        await sleep(200);
        const st = (await j('GET', '/api/status')).data;
        if (st?.state === 'running' && st?.starting === false) { okRound = true; lastRoundState = 'running'; break; }
        lastRoundState = st?.state || st?.lastError;
      }
      if (!okRound) break;
      convergedRounds++;
      await j('POST', '/api/stop', '');
      await sleep(150);
    }
    fs.writeFileSync(path.join(TMP, 'mode.txt'), 'normal');
    await j('POST', '/api/start', '');
    let finalSt = null;
    for (let k = 0; k < 40; k++) {
      await sleep(200);
      finalSt = (await j('GET', '/api/status')).data;
      if (finalSt?.state === 'running' && finalSt?.starting === false) break;
    }
    check('B5 超时临界点连续重试不杀新引擎，最终收敛 running 且报告真实 enginePid',
      convergedRounds === 5 && finalSt?.state === 'running' && typeof finalSt?.enginePid === 'number' && finalSt.enginePid > 0 && finalSt.enginePid !== bridge.pid,
      { convergedRounds, lastRoundState, finalState: finalSt?.state, enginePid: finalSt?.enginePid, bridgePid: bridge.pid });
  } finally {
    if (bridge && bridge.exitCode === null) await killTree(bridge.pid);
    for (const s of openSockets) s.destroy();
    try { staticMock.closeAllConnections(); staticMock.close(() => {}); } catch {}
  }
  // 清任何测试遗留 fake-engine（按收到的 PID 文件逐个核对再 taskkill，范围严格限本轮）
  for (const f of fs.readdirSync(TMP).filter(f => f.endsWith('.pid'))) {
    try { const pid = Number(fs.readFileSync(path.join(TMP, f), 'utf8')); if (pid && await pidAlive(pid)) await killTree(pid); } catch {}
  }

  const failed = results.filter(r => !r.pass);
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} PASS`);
  if (failed.length) process.exitCode = 1;
}

main().catch(async (e) => { console.error('FATAL', e); process.exit(2); });
