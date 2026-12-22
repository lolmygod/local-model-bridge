/**
 * 验证脚本共用的三件套：**断言 → 汇总 → 退出码**。
 *
 * 为什么它得是一个模块，而不是每个脚本各写一遍：
 *   这段逻辑原先在 **6 个**脚本里各抄了一份（`selftest.mjs`、`selftest-bind.mjs`、
 *   `smoke.mjs`、`web-tools.mjs` 等；另两个随 proxy 模式一起退役），
 *   而它们共享的是一条**契约**：退出码 0 = 全过、非 0 = 有失败。
 *   契约写在六处就是「改一处忘五处」，而文档里那串 `a && b && c` 的命令一旦少跑一段，
 *   表现是「验证通过了」——**这正是本项目最怕的那类假信号**。
 *
 * ⚠ 两个刻意的设计：
 *   · **计数只在模块内部维护**。调用方不再自己留一个 `passed`，
 *     否则「打印出来的项数」与「实际的项数」就是两套账。
 *   · `verbose` 默认**关**：一次 174 项的套件只印失败才翻得动；
 *     而 `selftest-bind` / `selftest-tools` 的项本身就少，全印出来更有说服力。
 *
 * ⚠ 用法（三行）：`const { check, group, finish } = createReporter({ title: '纯逻辑自检' })`
 *   → 组内 `check(label, ok, detail?)`、`group(name)`
 *   → 末尾 `process.exit(finish())`。**别自己写 `process.exit`**：退出码由这里给。
 */

/**
 * @param {{title: string, verbose?: boolean}} options
 *   `title` 会进汇总行（`${title}全部通过：N 项`），也是 `&&` 链里唯一可读的标识。
 * @returns {{check: (label: string, ok: boolean, detail?: string) => void,
 *   group: (name: string) => void, finish: () => number}}
 */
export function createReporter({ title, verbose = false } = {}) {
  if (typeof title !== 'string' || !title) throw new Error('createReporter 需要 title');
  let passed = 0;
  const failures = [];
  const say = (text) => process.stdout.write(text);

  /** ⚠ `detail` 只影响显示，从不参与判定 —— 判据是 `ok`，那是调用方给的布尔。 */
  const check = (label, ok, detail) => {
    const tail = detail === undefined || detail === '' ? '' : ` — ${detail}`;
    if (ok) {
      passed += 1;
      if (verbose) say(`  ok   ${label}\n`);
      return;
    }
    failures.push(`${label}${tail}`);
    say(`  FAIL ${label}${tail}\n`);
  };

  const group = (name) => say(`\n${name}\n`);

  /** 打印汇总，返回**进程退出码**（0 / 1）。 */
  const finish = () => {
    say(`\n${'-'.repeat(56)}\n`);
    if (failures.length) {
      say(`${title}未通过：${passed} 项通过，${failures.length} 项失败\n\n`);
      for (const line of failures) say(`  x ${line}\n`);
      return 1;
    }
    say(`${title}全部通过：${passed} 项\n`);
    return 0;
  };

  return { check, group, finish };
}
