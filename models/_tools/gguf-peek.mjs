/**
 * 解析 GGUF 头部：魔数 / 版本 / 张量数 / 关键元数据。
 * 目的：在下载 5.5 GB 之前判定「这个文件的量化类型，本机推理库认不认」。
 *
 * 为什么吃本地文件而不是自己发 HTTP：本机外网必须过系统代理（HTTPS_PROXY），
 * 而 node 的 http/https/fetch **默认都不读代理环境变量**，直连会 302/超时；
 * curl 走代理是现成可用的，所以「curl 取头 → node 解析」这条分工最省事：
 *   curl -s --ssl-no-revoke -L -r 0-8388607 -o head.bin <gguf url>
 *   node gguf-peek.mjs head.bin
 */
import fs from 'node:fs';

const file = process.argv[2];
if (!file) {
  console.error('用法: node gguf-peek.mjs <本地 gguf 头部文件或完整 gguf>');
  process.exit(2);
}
const buf = fs.readFileSync(file);
let off = 0;
const u32 = () => { const v = buf.readUInt32LE(off); off += 4; return v; };
const u64 = () => { const v = buf.readBigUInt64LE(off); off += 8; return v; };

const magic = buf.toString('latin1', 0, 4);
off = 4;
const version = u32();
const tensorCount = u64();
const kvCount = u64();

const readString = () => { const n = u64(); const s = buf.toString('utf8', off, off + Number(n)); off += Number(n); return s; };
const readValue = (type) => {
  switch (type) {
    case 0: return buf.readUInt8(off++);
    case 1: return buf.readInt8(off++);
    case 2: return buf.readUInt16LE((off += 2) - 2);
    case 3: return buf.readInt16LE((off += 2) - 2);
    case 4: return u32();
    case 5: return buf.readInt32LE((off += 4) - 4);
    case 6: return buf.readFloatLE((off += 4) - 4);
    case 7: return (off += 1, buf[off - 1] !== 0);
    case 8: return readString();
    case 9: { const t = u32(); const n = u64(); const arr = []; for (let i = 0; i < Number(n); i += 1) { const v = readValue(t); if (i < 8) arr.push(v); } return arr; }
    case 10: return u64();
    case 11: return buf.readBigInt64LE((off += 8) - 8);
    case 12: return buf.readDoubleLE((off += 8) - 8);
    default: throw new Error(`未知元数据类型 ${type}（偏移 ${off}）`);
  }
};

const kv = {};
for (let i = 0; i < Number(kvCount); i += 1) {
  if (off > buf.length - 16) { kv['__truncated__'] = `在第 ${i}/${kvCount} 项处超出抓取范围`; break; }
  const key = readString();
  const type = u32();
  kv[key] = readValue(type);
}

const keep = (k) => /^(general\.|tokenizer\.chat_template$|.*\.(architecture|block_count|context_length|embedding_length|file_type|quantization_version|head_count|head_count_kv|attention_type|layer_types))$/.test(k)
  || /linear_attn|recurrent|ssm|conv_kernel|key_length|value_length|rope/.test(k);

console.log(`magic=${magic} version=${version} tensors=${tensorCount} kvPairs=${kvCount}`);
console.log('--- 关键元数据 ---');
for (const [k, v] of Object.entries(kv)) {
  if (!keep(k) && !k.startsWith('__')) continue;
  const shown = Array.isArray(v) ? `[${v.length} 项] ${JSON.stringify(v.slice(0, 8))}…` : v;
  console.log(`${k} = ${String(shown).slice(0, 200)}`);
}
if (kv['__truncated__']) console.log(`⚠ ${kv['__truncated__']}`);

// ---- 张量表：**这是判定「本机推理库认不认这个量化」的唯一硬证据** ----
// 光看 general.file_type 不够 —— 它只描述「主量化」，混合量化（如三元主权重 + Q4 的 MTP 草稿头）
// 只有在逐张量类型直方图里才看得出全貌。
const GGUF_TYPE = {
  0: 'F32', 1: 'F16', 2: 'Q4_0', 3: 'Q4_1', 6: 'Q5_0', 7: 'Q5_1', 8: 'Q8_0', 9: 'Q8_1',
  10: 'Q2_K', 11: 'Q3_K', 12: 'Q4_K', 13: 'Q5_K', 14: 'Q6_K', 15: 'Q8_K',
  16: 'IQ2_XXS', 17: 'IQ2_XS', 18: 'IQ3_XXS', 19: 'IQ1_S', 20: 'IQ4_NL', 21: 'IQ3_S',
  22: 'IQ2_S', 23: 'IQ4_XS', 24: 'I8', 25: 'I16', 26: 'I32', 27: 'I64', 28: 'F64',
  29: 'IQ1_M', 30: 'BF16', 34: 'TQ1_0', 35: 'TQ2_0',
};
const hist = new Map();
try {
  for (let i = 0; i < Number(tensorCount); i += 1) {
    const name = readString();
    const nDims = u32();
    const dims = [];
    for (let d = 0; d < nDims; d += 1) dims.push(Number(u64()));
    const type = u32();
    u64(); // 数据区偏移
    const label = GGUF_TYPE[type] ?? `未知(${type})`;
    const entry = hist.get(label) ?? { count: 0, example: `${name} [${dims.join('x')}]` };
    entry.count += 1;
    hist.set(label, entry);
  }
  console.log('--- 张量类型直方图 ---');
  for (const [label, { count, example }] of [...hist].sort((a, b) => b[1].count - a[1].count)) {
    console.log(`  ${label.padEnd(12)} × ${String(count).padStart(4)}   ${example}`);
  }
} catch (error) {
  console.log(`张量表读取中断（头部抓取不够大？）: ${error.message}`);
}

