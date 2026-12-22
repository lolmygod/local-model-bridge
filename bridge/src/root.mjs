/**
 * 项目根。
 *
 * 为什么单独一个叶子模块：它被配置层（把相对路径解析成绝对路径）、控制面、脚本三处都要用。
 * 放在 `config.mjs` 里会逼出「schema → config → schema」这种循环引用 ——
 * 能跑，但加载顺序会变成一条看不见的依赖，改配置层时容易踩空。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
