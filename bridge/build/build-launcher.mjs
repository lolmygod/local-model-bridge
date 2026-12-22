#!/usr/bin/env node
/**
 * 构建桌面启动器 exe（Node SEA）。
 *
 * ⚠⚠ 同步派生进程在本环境会被 EBUSY 拒（连 `tasklist`、`node -v` 都一样；**异步 spawn 正常**，
 *   开不开沙箱都一样 —— 别往沙箱上找原因）。所以「生成 SEA blob」那一步由**外层 shell
 *   单独跑**（`--emit-blob`），主流程用 `--blob=<产物>` 复用已生成好的 blob。
 *
 * ⚠⚠ 验证「注入是否成功」不能只看文件大小 —— 没注入的 exe 就是一份解释器拷贝，
 *   大小几乎一样。三条才算数：① 二进制里能找到内嵌脚本的字符串；
 *   ② PE 子系统字段确实是目标值；③ 实跑一次并看它自己的日志（logs/launcher.log）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUILD_DIR = path.join(ROOT, 'build', '.sea');
const BLOB = path.join(BUILD_DIR, 'sea-prep.blob');
const BASE_EXE = path.join(BUILD_DIR, 'base.exe');
// ⚠ 文件名用纯 ASCII：桌面入口要引用它，而 C 盘对非 ASCII 文件名的处理在不同会话下不一致。
const OUT_EXE = path.join(ROOT, 'dist', 'LocalModelBridge.exe');

/**
 * ⚠⚠⚠ sentinel 是这里唯一能真正卡死构建的东西，而**找错了根本猜不到**：
 *   node.exe 内置的占位符是 **postject 的默认 fuse**
 *   `NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2`（实测在文件偏移约 40 MB 处，不是文件尾）。
 *   而 Node 官方文档给的是 `NODE_SEA_FUSE_00000000000000000000` ——
 *   **那个在 node.exe 里 indexOf 返回 -1**，用它就报
 *   「Could not find the sentinel …」，可 node.exe 明明摆着一个 fuse，只是名字不同。
 * ⚠ 也**不要预埋**：node.exe 自带一处，追加第二个会变成两处 →「Multiple occurences」。
 */
const SEA_FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

/** 注入的脚本里必定出现的两个字符串 —— 用来证明 blob 真的进去了。 */
const MARKERS = ['local-model-bridge', 'electron spawned pid='];

/** 当作底座的 node.exe：优先项目自带那份（版本可控），退到当前运行时。 */
const baseNode = () => {
  const local = path.join(ROOT, 'runtime', 'node', 'node.exe');
  return fs.existsSync(local) ? local : process.execPath;
};

/** 从模板生成 SEA 主脚本：只把项目根换成字面量。 */
function renderLauncher() {
  const template = fs.readFileSync(path.join(ROOT, 'build', 'launcher.cjs'), 'utf8');
  return template.replace('__ROOT__', JSON.stringify(ROOT));
}

/** 生成 SEA blob（需外层 shell 单独执行，见文件头）。 */
async function emitBlob() {
  fs.mkdirSync(BUILD_DIR, { recursive: true });
  const mainPath = path.join(BUILD_DIR, 'launcher.cjs');
  fs.writeFileSync(mainPath, renderLauncher());
  const configPath = path.join(BUILD_DIR, 'sea-config.json');
  fs.writeFileSync(configPath, `${JSON.stringify({
    main: mainPath,
    output: BLOB,
    disableExperimentalSEAWarning: true,
    // ⚠ 必须关掉快照与代码缓存：SEA 的 V8 快照会与注入的 blob 冲突，
    //   而本项目量级完全不需要那点启动加速。
    useSnapshot: false,
    useCodeCache: false,
  }, null, 2)}\n`);
  await execFileAsync(process.execPath, ['--experimental-sea-config', configPath], { cwd: BUILD_DIR });
  return BLOB;
}

/** 校验源 exe 里的 sentinel 恰好一处。只读，绝不写入。 */
function checkSentinel(exe) {
  const buf = fs.readFileSync(exe);
  const first = buf.indexOf(SEA_FUSE);
  if (first === -1) {
    throw new Error(`源 exe 里没有 SEA sentinel（${SEA_FUSE}）。多半是裁剪过的 node.exe —— 换一份完整的官方 node.exe。`);
  }
  if (first !== buf.lastIndexOf(SEA_FUSE)) {
    throw new Error('源 exe 里有重复的 sentinel，postject 会拒绝注入。用一份干净的 node.exe 重新开始。');
  }
  return first;
}

/**
 * 注入 SEA blob —— 走 **API**，不走 postject CLI。
 *
 * ⚠⚠ CLI 注入后会打印「warning: The signature seems corrupted!」并以**非 0 退出**。
 *   那条 warning 指的是 node.exe 原有的 Authenticode 签名因节表被改写而失效 ——
 *   它说的是**签名**不是 PE 结构，产物照常能跑。但非 0 退出码会让任何
 *   「看退出码就报错」的封装直接判定构建失败。别因此去调 postject 本身：它没 bug。
 * ⚠ API 的 resourceData 要的是 **buffer** 不是路径（CLI 才收路径）。
 *   传错类型的报错是「resourceData must be a buffer」，跟「文件不存在」毫无关联，极易查偏。
 */
async function inject(exe, blob) {
  const before = fs.statSync(exe).size;
  const at = checkSentinel(exe);
  const api = await import(pathToFileURL(path.join(ROOT, 'node_modules', 'postject', 'dist', 'api.js')).href);
  await api.inject(exe, 'NODE_SEA_BLOB', fs.readFileSync(blob), {
    sentinelFuse: SEA_FUSE,
    machoSegmentName: 'NODE_SEA',
    overwrite: true,
  });
  const after = fs.statSync(exe).size;
  // ⚠ 注入成功后 sentinel 被改写掉，事后 indexOf 返回 -1 是**正常**的，别当失败判据。
  if (after <= before) throw new Error(`注入未生效：文件大小没变（${before} → ${after} 字节，sentinel @${at}）。`);
  return { before, after };
}

/**
 * 发布到最终位置并按产物内容验收。
 *
 * ⚠ 覆盖一个**正在运行**的 exe 会 EBUSY —— 上次双击的启动器还在跑时一定会遇到。
 *   先直接覆盖（快路径）；EBUSY 时把旧文件**改名**再写：Windows 允许对运行中的 exe
 *   做 rename（进程持有旧句柄，但挡不住我们写一个新名字）。
 * ⚠ 不用 rmSync 清旧文件：部分环境对它有删除保护，会在收尾阶段抛
 *   SAFE_DELETE_BULK_CONFIRM_REQUIRED，整条链白跑，而它拦的只是一个即将被覆盖的文件。
 */
function publish(from, to) {
  try {
    fs.copyFileSync(from, to);
    return;
  } catch (error) {
    if (error.code !== 'EBUSY' && error.code !== 'EPERM') throw error;
  }
  const retired = `${to}.old-${Date.now()}`;
  process.stdout.write(`  ${path.basename(to)} 正被占用（上次启动器还在跑？）→ 改名为 ${path.basename(retired)}\n`);
  try {
    fs.renameSync(to, retired);
  } catch (error) {
    throw new Error(`旧产物既覆盖不了也改名不了：${error.message}\n  关掉正在运行的启动器窗口后重试。`);
  }
  fs.copyFileSync(from, to);
}

/**
 * ⚠ GUI 子系统：双击不要黑窗口，把 PE 头的 Subsystem 从 3(CONSOLE) 改成 2(GUI)。
 *   位置：e_lfanew(0x3C) → PE 签名(4) + COFF 头(20) → 可选头偏移 68（PE32/PE32+ 相同）。
 * ⚠ 顺序不能改：先注 blob（会改写文件尾部并调整节表）→ **最后**才改这个字段。
 */
function setGuiSubsystem(exe) {
  const buf = fs.readFileSync(exe);
  const peOffset = buf.readUInt32LE(0x3c);
  if (buf.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0') throw new Error('不是有效的 PE 文件');
  const field = peOffset + 4 + 20 + 68;
  buf.writeUInt16LE(2, field);
  fs.writeFileSync(exe, buf);
}

const subsystemOf = (buf) => buf.readUInt16LE(buf.readUInt32LE(0x3c) + 4 + 20 + 68);

async function build() {
  const blobArg = process.argv.find((arg) => arg.startsWith('--blob='));
  const blob = blobArg ? blobArg.slice('--blob='.length) : await emitBlob();
  if (!fs.existsSync(blob)) {
    throw new Error(`blob 不存在: ${blob}\n  先单独跑：node build/build-launcher.mjs --emit-blob`);
  }

  fs.mkdirSync(path.dirname(OUT_EXE), { recursive: true });
  // ⚠ 每次都从干净的 node.exe 重来 —— 上一次失败留下的半成品会让这一轮报出与真实原因无关的错误。
  fs.writeFileSync(BASE_EXE, fs.readFileSync(baseNode()));

  const injected = await inject(BASE_EXE, blob);
  process.stdout.write(`  blob 已注入：${(injected.before / 1048576).toFixed(1)} → ${(injected.after / 1048576).toFixed(1)} MB\n`);

  setGuiSubsystem(BASE_EXE);
  publish(BASE_EXE, OUT_EXE);

  const buf = fs.readFileSync(OUT_EXE);
  const subsystem = subsystemOf(buf);
  const missing = MARKERS.filter((marker) => !buf.includes(Buffer.from(marker, 'utf8')));
  process.stdout.write(`启动器已产出: ${OUT_EXE}\n`);
  process.stdout.write(`  体积 ${(buf.length / 1048576).toFixed(1)} MB｜PE 子系统 ${subsystem}（2=GUI）`
    + `｜内嵌标记 ${missing.length ? `缺 ${missing.join(',')}` : '齐全'}\n`);
  if (subsystem !== 2 || missing.length) throw new Error('产物验收未通过（子系统或内嵌标记不对），不要交付。');
  process.stdout.write('  还没验证的：双击它看 logs/launcher.log 有没有 "--- launcher start"。\n');

  // ⚠ 桌面副本**默认不写**：项目遵守「文件不出盘」，桌面在 C 盘上。
  //   想放一份到桌面就显式传 --to-desktop（或单独跑 node build/make-desktop-entry.mjs）。
  if (process.argv.includes('--to-desktop')) {
    const { syncToDesktop } = await import('./make-desktop-entry.mjs');
    process.stdout.write(`  桌面副本: ${syncToDesktop() ? '已同步（写到了 C 盘用户桌面）' : '无变化'}\n`);
  } else {
    process.stdout.write('  桌面副本: 未同步（默认不出盘；要的话加 --to-desktop）\n');
  }
}

if (process.argv.includes('--emit-blob')) {
  emitBlob()
    .then(() => process.stdout.write(`blob 已生成: ${BLOB}\n`))
    .catch((error) => { process.stdout.write(`生成 blob 失败: ${error.message}\n`); process.exitCode = 1; });
} else {
  build().catch((error) => { process.stdout.write(`构建失败: ${error.message}\n`); process.exitCode = 1; });
}
