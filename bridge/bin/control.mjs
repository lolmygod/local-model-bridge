#!/usr/bin/env node
/**
 * 控制面命令行。逻辑一行都不在这里 —— 全在 src/control.mjs，
 * 桌面窗口与浏览器兜底调的是同一批函数。
 */
import { loadAllProfiles, USAGE } from '../src/config.mjs';
import { runCli, COMMAND_NAMES } from '../src/control.mjs';

let [command = 'status', ...rest] = process.argv.slice(2);
const out = (line = '') => process.stdout.write(`${line}\n`);

if (command === 'help' || rest.includes('--help') || rest.includes('-h')) {
  process.stdout.write(USAGE);
  process.exit(0);
}

/**
 * `switch` 的目标剖面。两种写法都收：
 *   node bin/control.mjs switch bonsai2-27b
 *   node bin/control.mjs switch --activeProfile bonsai2-27b
 * 只认位置参数会逼用户记住「这个命令是位置参数、别的命令是 --键」，那是最没价值的记忆负担。
 */
let target = null;
if (command === 'switch' && rest.length && !rest[0].startsWith('--')) {
  target = rest[0];
  rest = rest.slice(1);
}

try {
  const argv = target ? [...rest, '--activeProfile', target] : rest;
  const { config, help, file, allProfiles } = loadAllProfiles(argv);
  if (help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  if (!COMMAND_NAMES.includes(command)) {
    out(`未知命令: ${command}`);
    out(`可用: ${COMMAND_NAMES.join(' | ')}`);
    process.exitCode = 1;
  } else {
    // ⚠ switch 需要**每一个**剖面的端口与引擎路径（「停干净」靠它），
    //   否则它只能停自己记得的那一个，剩下的照样占着显存。
    const result = await runCli({ config, file, allProfiles }, command, out);
    if (!result.ok) process.exitCode = 1;
  }
} catch (error) {
  out(error.message);
  process.exitCode = 1;
}
