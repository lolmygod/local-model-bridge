/**
 * 从 DeepSeek Harness 的会话记录里提取**真实负载**，作为端到端实测的夹具。
 *
 *   node scripts/fixtures/extract.mjs
 *
 * 产物：`scripts/fixtures/tools.json`（客户端发来的完整工具表）
 *       `scripts/fixtures/system.txt`（客户端发来的 system prompt）
 *
 * ⚠ 为什么要从会话记录里抄，而不是自己写一份近似的：
 *   本机踩过 —— 8 个自制小工具全过、同一个用例换成 37 个真实工具就全败。
 *   近似表得到的结论可能完全不适用。Harness 升级后重跑这个脚本即可更新夹具。
 *
 * ⚠ 会话文件是**多帧 zstd**（每个记录一帧），`zstdDecompressSync` 只解第一帧。
 *   只解第一帧的结果是一条 session 头就结束 —— 看起来像「这个会话是空的」。
 *   所以要按魔数 `28 B5 2F FD` 切帧，逐帧解。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { ROOT } from '../../src/config.mjs';

const SESSIONS = path.join(os.homedir(), '.dsh', 'sessions');
if (!fs.existsSync(SESSIONS)) throw new Error(`找不到会话目录：${SESSIONS}`);

/** 最近被改动过的会话记录。 */
function latestSession() {
  const found = [];
  for (const workspace of fs.readdirSync(SESSIONS)) {
    const dir = path.join(SESSIONS, workspace);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const session of fs.readdirSync(dir)) {
      const file = path.join(dir, session, 'session.v4.jsonl.zstd');
      if (fs.existsSync(file)) found.push({ file, mtime: fs.statSync(file).mtimeMs });
    }
  }
  if (!found.length) throw new Error('没有找到任何 session.v4.jsonl.zstd');
  found.sort((a, b) => b.mtime - a.mtime);
  return found[0].file;
}

/** 多帧 zstd 逐帧解压成记录数组。 */
function readRecords(file) {
  const buffer = fs.readFileSync(file);
  const magic = [0x28, 0xb5, 0x2f, 0xfd];
  const starts = [];
  for (let i = 0; i < buffer.length - 4; i += 1) {
    if (magic.every((byte, offset) => buffer[i + offset] === byte)) starts.push(i);
  }
  const records = [];
  for (let i = 0; i < starts.length; i += 1) {
    const end = i + 1 < starts.length ? starts[i + 1] : buffer.length;
    try {
      const text = zlib.zstdDecompressSync(buffer.subarray(starts[i], end)).toString('utf8');
      for (const line of text.split('\n')) {
        if (line.trim()) records.push(JSON.parse(line));
      }
    } catch { /* 尾帧可能不完整，跳过 */ }
  }
  return records;
}

const sessionFile = latestSession();
console.log(`会话记录：${sessionFile}`);
const records = readRecords(sessionFile);

// 工具表在 request/header 里
const header = records.find((record) => record.type === 'request/header')?.data?.header;
if (!header?.tools?.length) throw new Error('这条会话里没有 request/header —— 先在 Harness 里发一句话，再重跑');

// system prompt 是若干条消息的拼接
//
// ⚠ 三类内容都不是 role=system，但都属于「模型看到的环境」，漏掉会让 e2e 的负载
//   比真实情况更轻、结论偏乐观：
//     · 环境快照：`source.kind` 是 runtime-context / time-context（文件策略、时间、时区）；
//     · 技能目录：`<system-reminder>` 开头的整块，它的 `source.kind` 就是普通的 `user`
//       —— 和真人输入同形，只能按内容特征认出来。
//   漏掉的后果实测过：夹具从 10944 掉到 7946 字符，「时区」这类约束整段消失。
const systemParts = [];
for (const record of records) {
  if (record.type !== 'system/message' && record.type !== 'user/message') continue;
  const message = record.data?.message ?? record.data;
  const text = (message?.content ?? []).map((part) => part.text ?? '').join('');
  if (!text) continue;
  const kind = message?.source?.kind;
  const isSystem = message?.role === 'system';
  const isContextSnapshot = kind === 'runtime-context' || kind === 'time-context';
  const isSkillCatalog = text.trimStart().startsWith('<system-reminder>');
  if (!isSystem && !isContextSnapshot && !isSkillCatalog) continue;
  systemParts.push(text);
}
const system = systemParts.join('\n\n');

const outDir = path.join(ROOT, 'scripts', 'fixtures');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'tools.json'), `${JSON.stringify(header.tools, null, 2)}\n`);
fs.writeFileSync(path.join(outDir, 'system.txt'), system);

console.log(`工具表 ${header.tools.length} 个（${JSON.stringify(header.tools).length} 字符）→ scripts/fixtures/tools.json`);
console.log(`system ${system.length} 字符 → scripts/fixtures/system.txt`);
