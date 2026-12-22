#!/usr/bin/env node
/**
 * 构建 Electron 应用：直接用 `node_modules/electron/dist/electron.exe`，不重打包。
 *
 * 形态：启动器负责 `spawn electron.exe [desktop 目录]`。
 * ⚠ 好处是改界面或主进程代码**不需要重新构建** —— 加载的是目录，不是打进 asar 的快照。
 *   （但启动器自己改了要重建，SEA 是构建期快照。）
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DESKTOP = path.join(ROOT, 'desktop');
const ELECTRON_EXE = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const REQUIRED = ['main.cjs', 'preload.cjs', 'index.html'];

/**
 * ⚠ 不能直接 spawn('npm')：Node 派生的子进程在 Windows 上不继承父进程的 PATH 补全，
 *   `npm` 这种 .cmd 包装器经常直接 ENOENT。npm 总是躺在 node 自己的
 *   `node_modules/npm/bin/` 下 —— 按 process.execPath 反推比猜 PATH 可靠。
 */
const findNpmCli = () => [
  path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  path.join(ROOT, 'runtime', 'node', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
].find((candidate) => fs.existsSync(candidate)) ?? null;

async function installDeps() {
  const npmCli = findNpmCli();
  if (!npmCli) {
    throw new Error('找不到 npm-cli.js。桌面应用构建是可选步骤 —— 不构建也能用 bridge.cmd 启动全部功能。');
  }
  process.stdout.write('安装构建期依赖（electron / postject / resedit）…\n');
  // ⚠⚠ 必须同时给两个源：npm 镜像只代理 registry，而 **electron 的二进制不走 registry** ——
  //   它的 postinstall 从 GitHub Releases 拉 100+ MB 的 zip，境内不通，
  //   表现为安装最后报 TCPConnectWrap 错误。所以二进制源也要指到镜像。
  await execFileAsync(process.execPath, [npmCli, 'install', '--no-audit', '--no-fund'], {
    cwd: ROOT,
    maxBuffer: 1024 * 1024 * 32,
    timeout: 15 * 60 * 1000,
    env: { ...process.env, ELECTRON_MIRROR: process.env.ELECTRON_MIRROR ?? 'https://npmmirror.com/mirrors/electron/' },
  });
}

async function build() {
  for (const file of REQUIRED) {
    if (!fs.existsSync(path.join(DESKTOP, file))) throw new Error(`缺少应用文件: desktop/${file}`);
  }
  if (!fs.existsSync(ELECTRON_EXE)) await installDeps();
  if (!fs.existsSync(ELECTRON_EXE)) {
    throw new Error(`electron.exe 仍不存在: ${ELECTRON_EXE}\n  这一步是可选的：不构建桌面产物也能用 bridge.cmd 启动全部功能。`);
  }

  // Electron 要求入口目录里有 package.json，且 main 指向入口。
  const pkgPath = path.join(DESKTOP, 'package.json');
  const pkg = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : { name: 'local-model-bridge-desktop', version: '1.0.0', private: true };
  pkg.main = 'main.cjs';
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

  process.stdout.write('桌面应用就绪\n');
  process.stdout.write(`  运行时 ${path.relative(ROOT, ELECTRON_EXE)}（${(fs.statSync(ELECTRON_EXE).size / 1048576).toFixed(0)} MB）\n`);
  process.stdout.write(`  应用   ${path.relative(ROOT, DESKTOP)}/\n`);
  process.stdout.write('  改界面或主进程代码无需重新构建 —— 加载的是目录，不是 asar 快照。\n');
}

build().catch((error) => { process.stdout.write(`构建失败: ${error.message}\n`); process.exitCode = 1; });
