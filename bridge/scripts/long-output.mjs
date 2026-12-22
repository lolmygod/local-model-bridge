#!/usr/bin/env node
/** 真机长输出：顺序数字闭环比“看起来写了很多”更能发现漏段、重段与提前收尾。 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { ROOT } from '../src/config.mjs';

const count = Math.max(100, Number(process.argv[2]) || 2000);
const base = process.env.BRIDGE_URL ?? 'http://127.0.0.1:8780';
const health = await fetch(`${base}/health`).then((res) => res.json());
if (health.status !== 'ok') throw new Error(`服务未就绪：${health.status ?? '无响应'}`);

const payload = JSON.stringify({
  model: health.model.id,
  stream: true,
  stream_options: { include_usage: true },
  max_tokens: Math.max(1000, Number(process.argv[3]) || 16000),
  messages: [{
    role: 'user',
    content: `按顺序输出从 1 到 ${count} 的整数，每行恰好一个数字。`
      + '不要解释、不要代码围栏、不要省略。第一行是 1，最后一行必须是目标数字。',
  }],
});
const started = Date.now();
const result = await new Promise((resolve, reject) => {
  const req = http.request(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    timeout: 0,
  }, (res) => {
    if ((res.statusCode ?? 500) >= 300) {
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => reject(new Error(`HTTP ${res.statusCode}: ${raw.slice(0, 500)}`)));
      return;
    }
    let buffer = '';
    let content = '';
    let reasoning = '';
    let usage = null;
    let finish = null;
    let done = false;
    let error = null;
    let frames = 0;
    const decoder = new TextDecoder();
    res.on('data', (chunk) => {
      buffer += decoder.decode(chunk, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop() ?? '';
      for (const part of parts) {
        const line = part.split('\n').find((item) => item.trimStart().startsWith('data:'));
        if (!line) continue;
        const data = line.trimStart().slice(5).trim();
        if (data === '[DONE]') { done = true; continue; }
        let json;
        try { json = JSON.parse(data); } catch { error ??= `损坏的 SSE JSON：${data.slice(0, 80)}`; continue; }
        frames += 1;
        if (json.error) error ??= json.error.message ?? JSON.stringify(json.error);
        if (json.usage) usage = json.usage;
        const choice = json.choices?.[0];
        if (choice?.finish_reason) finish = choice.finish_reason;
        if (typeof choice?.delta?.content === 'string') content += choice.delta.content;
        if (typeof choice?.delta?.reasoning_content === 'string') reasoning += choice.delta.reasoning_content;
      }
    });
    res.on('end', () => resolve({ content, reasoning, usage, finish, done, error, frames }));
    res.on('error', reject);
  });
  req.on('error', reject);
  req.end(payload);
});

const lines = result.content.trim().split(/\r?\n/);
const values = lines.map((line) => Number(line));
const sequenceOk = values.length === count && values.every((value, index) => value === index + 1);
const checks = {
  sequence: sequenceOk,
  done: result.done,
  finish: Boolean(result.finish),
  noError: !result.error,
  reasoningPresent: result.reasoning.length > 0,
  usagePresent: Number.isFinite(result.usage?.completion_tokens),
};
const evidence = {
  at: new Date().toISOString(),
  model: health.model.id,
  targetLines: count,
  actualLines: values.length,
  firstLines: lines.slice(0, 3),
  lastLines: lines.slice(-5),
  contentChars: result.content.length,
  reasoningChars: result.reasoning.length,
  frames: result.frames,
  finish: result.finish,
  done: result.done,
  error: result.error,
  usage: result.usage,
  elapsedMs: Date.now() - started,
  checks,
};
const file = path.join(ROOT, 'logs', `long-output-${count}.json`);
fs.writeFileSync(file, `${JSON.stringify(evidence, null, 2)}\n`);
process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n证据已存 ${file}\n`);
if (!Object.values(checks).every(Boolean)) process.exitCode = 1;
