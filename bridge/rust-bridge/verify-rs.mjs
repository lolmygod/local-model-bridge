#!/usr/bin/env node
/**
 * Rust 桥验收：同一请求分别打 Node 桥(8780) 与 Rust 桥(8782)，
 * 只认下游实际拿到的东西：HTTP 200 / 非空正文 / finish_reason / SSE [DONE] / 引擎 usage。
 * 不比「配置读出来对不对」，也不比「编译通过」。
 */
import fs from 'node:fs';
import http from 'node:http';

const ROOT = 'E:\\local-model-bridge';
const NODE = 8780, RS = 8782;
const QUESTION = '用一句中文回答：1+1 等于几？';

function call(port, stream) {
  return new Promise((resolve) => {
    const payload = JSON.stringify({
      model: 'qwen4-35b-a3b', stream,
      max_tokens: 512,
      messages: [{ role: 'user', content: QUESTION }],
    });
    const t0 = Date.now();
    const req = http.request(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer local-model-bridge',
        'Content-Length': Buffer.byteLength(payload),
      },
      timeout: 300000,
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch { /* SSE 非 JSON */ }
        const choice = parsed?.choices?.[0];
        // SSE 的正文在 delta.content，非流式在 message.content
        const frames = raw.split('\n').filter((l) => l.startsWith('data:'))
          .map((l) => { try { return JSON.parse(l.slice(5)); } catch { return null; } })
          .filter(Boolean);
        const sseText = frames.map((f) => f.choices?.[0]?.delta?.content ?? '').join('');
        const sseFinish = frames.map((f) => f.choices?.[0]?.finish_reason).find(Boolean) ?? null;
        resolve({
          port, http: res.statusCode, ms: Date.now() - t0,
          contentType: res.headers['content-type'] ?? '',
          finish: choice?.finish_reason ?? sseFinish,
          text: (choice?.message?.content || sseText).slice(0, 160),
          usage: parsed?.usage ?? null,
          frames: raw.split('\n').filter((l) => l.startsWith('data:')).length,
          done: raw.includes('[DONE]'),
          error: parsed?.error?.message ?? null,
        });
      });
    });
    req.on('error', (e) => resolve({ port, error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ port, error: 'timeout' }); });
    req.end(payload);
  });
}

function health(port) {
  return new Promise((resolve) => {
    http.get(`http://127.0.0.1:${port}/health`, { timeout: 3000 }, (res) => {
      let raw = ''; res.on('data', (c) => { raw += c; });
      res.on('end', () => { try { resolve(JSON.parse(raw)); } catch { resolve(null); } });
    }).on('error', () => resolve(null));
  });
}

const results = [];
for (const [label, port] of [['node', NODE], ['rust', RS]]) {
  const h = await health(port);
  console.log(`${label} /health: ${h ? `${h.status} ctx=${h.model?.contextSize} requests=${h.requests?.total}` : '不可达'}`);
  for (const stream of [false, true]) {
    const r = await call(port, stream);
    results.push({ label, stream, ...r });
    console.log(`  ${stream ? 'SSE  ' : 'JSON '} http=${r.http} finish=${r.finish} frames=${r.frames} done=${r.done}`
      + ` text=${JSON.stringify(r.text)} ${r.error ? `ERR=${r.error}` : ''}`);
  }
}

const ok = results.every((r) => r.http === 200 && r.text && r.finish && (!r.stream || r.done));
console.log(ok ? '\nPASS 两个桥的下游结果都可用' : '\nFAIL 至少一个桥的下游结果不可用');
process.exit(ok ? 0 : 1);
