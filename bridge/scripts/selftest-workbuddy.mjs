#!/usr/bin/env node
/**
 * WorkBuddy 接入层自检：在**临时 models.json** 上跑真实的 install / uninstall。
 *
 * ⚠ 全程不碰用户真正的那份 `~/.workbuddy/models.json` —— 用临时目录，验完删掉。
 *   这一层的正确性只能靠「真写出去再逐字节读回来」证明，读代码看不出：
 *   · 会不会把别人的条目/未知字段啃掉（WorkBuddy 的用户文件里可能有手写条目）；
 *   · 文件损坏时的行为（"修复"= 覆盖用户的全部条目，是最坏的一种赌）；
 *   · 反复开关会不会把备份目录堆满。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWorkbuddyLink } from '../src/workbuddy.mjs';
import { createReporter } from './lib/assert.mjs';

/** 逐条印出来（项少，全印更有说服力）；计数与退出码在 `lib/assert.mjs`。 */
const { check, finish } = createReporter({ title: 'WorkBuddy 接入层自检', verbose: true });

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-wb-'));
const FILE = path.join(SANDBOX, 'models.json');
const read = () => JSON.parse(fs.readFileSync(FILE, 'utf8'));
const backups = () => fs.readdirSync(SANDBOX).filter((entry) => entry.startsWith('models.json.bak-')).length;

/** 期望条目（与 workbuddyEntryOf 同形状；这里手造，聚焦本层逻辑）。 */
const E4B = {
  id: 'qwen3.5-4b', _bridge: true, name: 'Qwen3.5 4B 本地', vendor: 'Local',
  url: 'http://127.0.0.1:8780/v1/chat/completions', apiKey: 'local-model-bridge',
  supportsToolCall: true, supportsImages: false, maxInputTokens: 20480, maxOutputTokens: 8192,
};
const E27 = { ...E4B, id: 'qwen3.8-27b', name: 'Bonsai2 27B 本地', maxInputTokens: 73728, maxOutputTokens: 45056 };
const EVI = { ...E4B, id: 'qwen3.8-27b-vision', name: 'Bonsai2 27B 视觉', supportsImages: true, maxInputTokens: 16384 };
const ENTRIES = [E4B, E27, EVI];

/** 用户的真实形状：一个云端条目（含未知字段）+ 一个**没有标记的旧手写条目**。 */
const original = () => [
  {
    id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', vendor: 'DeepSeek',
    url: 'https://api.deepseek.com/chat/completions', apiKey: 'sk-x', 自定义字段: { 保留: true },
  },
  {
    id: 'qwen3.5-4b', name: '本地旧名字',
    url: 'http://127.0.0.1:8780/v1/chat/completions', apiKey: 'local-model-bridge',
  },
];

const link = createWorkbuddyLink({ file: FILE, entries: ENTRIES });
const write = (value) => fs.writeFileSync(FILE, `${JSON.stringify(value, null, 2)}\n`);

process.stdout.write('\nWorkBuddy 接入层\n');

{
  // ① 文件不存在：status 照常可用（可创建），install 生成新文件
  const before = link.status();
  check('文件不存在：status 可用、present=0', before.available === true && before.present.length === 0,
    JSON.stringify(before));
  check('文件不存在：install 会创建', link.install().changed === true);
  check('创建后写入了全部 3 条', read().length === 3);
  check('条目带 `_bridge` 标记（跨配置改名也能认出归属）', read().every((entry) => entry._bridge === true));
  check('文件不存在时不产生备份（没有"改动前"可取）', backups() === 0, String(backups()));
}

{
  // ② 幂等：重复接入一个字节都不写、不堆备份
  const again = link.install();
  check('⚠ 重复 install 幂等（changed=false、零新备份）', again.changed === false && backups() === 0,
    JSON.stringify(again));
}

{
  // ③ 保留别人的条目与未知字段（含中文键 —— JSON 必须逐字段保留）
  fs.rmSync(FILE, { force: true });
  write(original());
  const result = link.install();
  const data = read();
  const flash = data.find((entry) => entry.id === 'deepseek-flash');
  check('install 报告：1 更新（旧手写条目被规范化）+ 2 新增', result.updated === 1 && result.added === 2,
    JSON.stringify(result));
  check('⚠ 别人的条目原样保留（含未知字段）',
    flash && flash.name === 'DeepSeek-V4.1-Flash' && flash.自定义字段?.保留 === true);
  check('旧手写条目被规范化：原名被覆盖、补上标记',
    data.find((entry) => entry.id === 'qwen3.5-4b')?.name === 'Qwen3.5 4B 本地');
  check('条目位置：存在的原位、新的追加在后', data[1].id === 'qwen3.5-4b' && data[3].id === 'qwen3.8-27b-vision');
  check('产生了 1 份备份', backups() === 1, String(backups()));
}

{
  // ④ stale：条目在但内容与配置不一致（换过端口/名字）⇒ 要能被发现、能被修复
  const data = read();
  data.find((entry) => entry.id === 'qwen3.8-27b').url = 'http://127.0.0.1:9999/v1/chat/completions';
  write(data);
  check('⚠ 条目内容过期 ⇒ status.stale=true', link.status().stale === true);
  const fixed = link.install();
  check('install 修复过期条目（updated=1）', fixed.updated === 1 && link.status().stale === false);
}

{
  // ⑤ uninstall：只删我们的（标记 ∪ 当前 id），别人的原样
  const result = link.uninstall();
  const data = read();
  check('uninstall 删掉 3 条', result.changed === true && result.removed === 3, JSON.stringify(result));
  check('⚠ 别人的条目仍在', data.length === 1 && data[0].id === 'deepseek-flash');
  check('文件里再无带标记的条目', data.every((entry) => entry._bridge !== true));
  check('重复 uninstall：changed=false（不写文件）', link.uninstall().changed === false);
}

{
  // ⑥ 归属判据：带标记但**不在当前名册**的旧条目（换过模型 id）也要能被清掉
  write([...original(), { id: 'local-old-model', _bridge: true, url: 'http://127.0.0.1:8780/x' }]);
  const link2 = createWorkbuddyLink({ file: FILE, entries: ENTRIES });
  const result = link2.uninstall();
  // 删两条：旧手写（id 在名册）+ 旧模型（带标记）；deepseek-flash 留着。
  check('⚠ 带标记的旧模型条目（不在名册里）也被清掉', result.removed === 2
    && !read().some((entry) => entry._bridge === true), JSON.stringify(result));
}

{
  // ⑦ 损坏文件：拒绝写入（覆盖 = 拿用户的全部条目去赌），且**字节不动**
  const broken = '{ "models": [ 这不是 JSON';
  fs.writeFileSync(FILE, broken);
  const status = link.status();
  check('损坏时 status 如实报不可用 + 原因', status.available === false && Boolean(status.reason));
  let threw = false;
  try { link.install(); } catch { threw = true; }
  check('⚠⚠ 损坏时 install 拒绝写入（抛错）', threw === true);
  check('⚠⚠ 损坏时文件一个字节都没动', fs.readFileSync(FILE, 'utf8') === broken);
  let threwUn = false;
  try { link.uninstall(); } catch { threwUn = true; }
  check('损坏时 uninstall 同样拒绝', threwUn === true && fs.readFileSync(FILE, 'utf8') === broken);
}

{
  // ⑧ 对象格式（`{models: [...], availableModels: [...]}`——CustomModelsProvider 两种都认）
  fs.rmSync(FILE, { force: true });
  write({ models: [original()[0]], availableModels: ['deepseek-flash'], 备注: '保留我' });
  const result = link.install();
  const data = read();
  check('对象格式：条目写进 models 数组', result.added === 3
    && data.models.some((entry) => entry.id === 'qwen3.8-27b'));
  check('⚠ 对象格式：其它字段（availableModels / 备注）原样保留',
    data.availableModels?.[0] === 'deepseek-flash' && data.备注 === '保留我');
  link.uninstall();
  const after = read();
  check('对象格式：uninstall 后 models 只剩别人的', after.models.length === 1
    && after.models[0].id === 'deepseek-flash');
}

fs.rmSync(SANDBOX, { recursive: true, force: true });

process.exit(finish());
