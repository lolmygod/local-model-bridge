/**
 * 只读地解析 Electron 的 app.asar：按包名定位、抽取文件到磁盘。
 *
 * 为什么自己解析而不是装 asar 包：asar 的容器格式就是
 * 「16 字节定长前缀 + 一段 JSON 目录 + 原样拼接的文件体」，
 * 目录里每个文件只记 offset/size。读它不到 30 行，比引一个依赖更可控，
 * 也让本脚本能在没有 node_modules 的目录里跑。
 *
 * 实测布局（对 DeepSeek Harness 的 app.asar 验证过）：
 *   [0,4)   = 4
 *   [4,8)   = 头部 pickle 长度
 *   [8,12)  = 头部字符串长度 + 4
 *   [12,16) = 头部字符串长度 headerSize
 *   [16, 16+headerSize) = JSON 目录
 *   内容起点 base = 16 + align4(headerSize)；目录里的 offset 是相对 base 的偏移。
 *
 * ⚠⚠ 2026-12-12 实测（Harness 11-18 升级后的 app.asar）：头部字符串长度 5,671,389
 *   **不是 4 的倍数**，而 Electron 会把头部补齐到 4 字节边界再放内容。
 *   旧写法 `base = 16 + headerSize` 于是把文件起点算早 3 字节 ⇒ 抽出来的每个文件
 *   都带着上一份文件尾巴的残渣（`package.json` 开头是 `}\n}{` ⇒ `JSON.parse` 报
 *   `Unexpected token '}'`）。lib 里的 ast `base` 必须**向上取整**。
 */
import fs from 'node:fs';
import path from 'node:path';

const PREFIX_BYTES = 16;
/** 头部按 4 字节对齐（Electron 的写入侧就这么做；不对齐时读侧会整体错位）。 */
const align4 = (value) => Math.ceil(value / 4) * 4;

/** 打开一个 asar，返回文件缓冲、内容起点与 JSON 目录。 */
function openArchive(asarPath) {
  const buf = fs.readFileSync(asarPath);
  if (buf.length < PREFIX_BYTES + 8) throw new Error(`${asarPath} 太小，不是合法的 asar`);
  const headerSize = buf.readUInt32LE(12);
  const base = PREFIX_BYTES + align4(headerSize);
  if (base > buf.length) throw new Error(`${asarPath} 头部长度 ${headerSize} 越界`);
  let header;
  try {
    header = JSON.parse(buf.subarray(PREFIX_BYTES, PREFIX_BYTES + headerSize).toString('utf8'));
  } catch (error) {
    throw new Error(`${asarPath} 的头部不是合法 JSON：${error.message}`);
  }
  return { buf, base, header };
}

/** 深度优先遍历目录树，产出 `{ path, offset, size }` 列表（path 以 / 开头）。 */
function walkArchive(header) {
  const out = [];
  const visit = (node, prefix) => {
    if (node.files) {
      for (const [name, child] of Object.entries(node.files)) visit(child, `${prefix}/${name}`);
    } else {
      out.push({ path: prefix, offset: Number(node.offset), size: node.size });
    }
  };
  visit({ files: header.files }, '');
  return out;
}

/**
 * 抽出某个 node_modules 包下的全部文件。
 *
 * 匹配 `/node_modules/<pkgName>/`，所以嵌套的 node_modules 副本也会被一并带出——
 * 这是刻意的：解析时优先命中最靠近的那份，与实际安装布局一致。
 *
 * @returns 写出的文件数；为 0 表示包里一个文件都没有。
 */
export function extractPackage(asarPath, pkgName, outDir) {
  const { buf, base, header } = openArchive(asarPath);
  const needle = `/node_modules/${pkgName}/`;
  const hits = walkArchive(header).filter((file) => file.path.includes(needle));
  for (const file of hits) {
    const rel = file.path.slice(file.path.indexOf(needle) + needle.length);
    const target = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, buf.subarray(base + file.offset, base + file.offset + file.size));
  }
  return hits.length;
}
