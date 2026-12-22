#!/usr/bin/env node
/**
 * 给 KVMem 的 PolyStrata 前端打「不弹黑框」补丁（幂等，可重复执行）。
 *
 * 为什么必须改它：`strata-poly.exe` 是 **CONSOLE 子系统**程序，而它是被
 * `backends/polystrata/serve/server.py` 的 `popen()` 用 `subprocess.Popen` 拉起来的 ——
 * Windows 上这会给它**新建一个控制台窗口**。用户看到的就是「打开弹好几次黑框」，
 * 更糟的是：关掉那个黑框 = 杀掉 worker = 服务静默失效（桥的 /health 还写着上下文 262144）。
 *
 * 补的地方：
 *   ① `server.py` 的 `popen()` —— 一处覆盖 engine 与 vision encoder 两条路径；
 *   ② `images.py` 的 sd-cli 启动 —— 本机不用文生图，但同一类问题不留半截。
 *
 * 判据（改完怎么验）：
 *   · `python -m py_compile` 两个文件都能过；
 *   · 重启服务后 `Get-Process strata-poly | MainWindowHandle` 为 0，且 conhost 计数不增。
 *
 * ⚠ **升级 kvmem 包会把补丁冲掉**：解压新包后重跑一次本脚本即可（它自己会判断有没有打过）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MARK = 'KVMem no-window patch';

const { config } = loadConfig(['--config', path.join(ROOT, 'bridge.config.json')]);
const pkg = config.model?.serve?.cwd;
if (!pkg) {
  console.error('当前剖面的 model.serve.cwd 为空 —— 这条补丁只对 PolyStrata 剖面有意义。');
  process.exit(2);
}

const targets = [
  {
    file: path.join(pkg, 'backends', 'polystrata', 'serve', 'server.py'),
    anchor: `def popen(what: str, args: list, **kw):`,
    insert: (indent) => [
      `${indent}# ${MARK}: strata-poly.exe 是 CONSOLE 子系统，不加这个标志就会弹黑框；`,
      `${indent}# 而关掉那个窗口等于杀掉 worker（服务静默失效，/health 还在报旧的上下文）。`,
      `${indent}if os.name == "nt":`,
      `${indent}    kw.setdefault("creationflags", subprocess.CREATE_NO_WINDOW)`,
    ].join('\n'),
  },
  {
    file: path.join(pkg, 'backends', 'polystrata', 'serve', 'images.py'),
    anchor: `proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,`,
    insert: null,
    replace: (line) => line.replace(
      'subprocess.Popen(cmd, ',
      `subprocess.Popen(cmd, creationflags=(subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0),  # ${MARK}\n${' '.repeat(28)}`,
    ),
  },
];

let changed = 0;
for (const target of targets) {
  if (!fs.existsSync(target.file)) {
    console.log(`跳过（不存在）${target.file}`);
    continue;
  }
  let text = fs.readFileSync(target.file, 'utf8');
  if (text.includes(MARK)) {
    console.log(`已打过 ${path.basename(target.file)}`);
    continue;
  }
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((line) => line.includes(target.anchor));
  if (at < 0) {
    console.error(`✗ 找不到锚点：${path.basename(target.file)} :: ${target.anchor.slice(0, 50)}`);
    process.exitCode = 3;
    continue;
  }
  if (target.replace) {
    lines[at] = target.replace(lines[at]);
  } else {
    const indent = /^(\s*)/.exec(lines[at + 1] ?? '')?.[1] ?? '    ';
    /**
     * ⚠ 必须插在 **docstring 之后**，不能插在它之前：
     *   插到前面虽然 py_compile 也过（那个字符串变成一条无副作用的表达式语句），
     *   但函数的 `__doc__` 就丢了，而且下一次看代码的人会以为原作者把说明写在了语句后面。
     */
    let insertAt = at + 1;
    if ((lines[insertAt] ?? '').trimStart().startsWith('"""')) {
      const opening = lines[insertAt];
      // 单行 docstring（`"""…"""` 收在同一行）就紧接下一行；多行的找到收尾那行。
      const closedOnSameLine = opening.trim().length > 3 && opening.trim().endsWith('"""');
      insertAt += 1;
      if (!closedOnSameLine) {
        while (insertAt < lines.length && !lines[insertAt].includes('"""')) insertAt += 1;
        insertAt += 1;
      }
    }
    while (insertAt < lines.length && !/^\s*(try:|return )/.test(lines[insertAt])) insertAt += 1;
    lines.splice(insertAt, 0, ...target.insert(indent).split('\n'));
  }
  text = lines.join('\n');
  fs.writeFileSync(target.file, text, 'utf8');
  changed += 1;
  console.log(`✓ 已打 ${path.basename(target.file)}`);
}

if (!changed) {
  console.log('没有文件被改动。');
  process.exit(0);
}

// 语法自检：用包内嵌入式 Python 编译这两个文件，避免把前端改成起不来。
const py = path.join(pkg, 'runtime', 'python', 'python.exe');
const files = targets.map((t) => t.file).filter((f) => fs.existsSync(f));
const child = spawn(py, ['-m', 'py_compile', ...files], { windowsHide: true, stdio: 'inherit' });
child.on('exit', (code) => {
  console.log(code === 0 ? '✓ py_compile 通过' : `✗ py_compile 失败（exit ${code}）`);
  process.exit(code ?? 1);
});
