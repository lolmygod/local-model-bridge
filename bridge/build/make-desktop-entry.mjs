/** 可选：把 dist 启动器同步到用户桌面；只有显式调用才写 C 盘。 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DESKTOP_DIR = path.join(process.env.USERPROFILE ?? '', 'Desktop');
const SRC = path.join(ROOT, 'dist', 'LocalModelBridge.exe');
const DST = path.join(DESKTOP_DIR, 'LocalModelBridge.exe');
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function isUpToDate() {
  try {
    return fs.statSync(SRC).size === fs.statSync(DST).size && sha256(SRC) === sha256(DST);
  } catch {
    return false;
  }
}

/** @returns {boolean} true = 实际同步了新副本；false = 内容已经一致。 */
export function syncToDesktop() {
  if (!fs.existsSync(SRC)) throw new Error(`启动器不存在：${SRC}，先运行 build-launcher.mjs`);
  if (isUpToDate()) return false;
  fs.mkdirSync(DESKTOP_DIR, { recursive: true });
  try {
    fs.copyFileSync(SRC, DST);
  } catch (error) {
    throw new Error(`桌面副本同步失败：${error.message}。若文件正在运行，请等启动器退出后重试。`);
  }
  if (!isUpToDate()) throw new Error('桌面副本同步后哈希仍不一致');
  return true;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(`注意：这会往 C 盘的用户桌面写一份副本：\n  ${DST}\n`);
    process.stdout.write(syncToDesktop() ? '已同步并校验 SHA-256。\n' : '已是最新，无需同步。\n');
  } catch (error) {
    process.stdout.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
