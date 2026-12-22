/**
 * argv 读写：`--flag 值` 这一对数出现在三个地方（启动参数渲染、装机检查、界面契约），
 * 此前各写一遍（`upstream.mjs` 的 argValue/withArgValue、`doctor.mjs` 的 argOf）。
 *
 * 为什么单独一个叶子模块：`inspect.mjs`（只读事实）需要读 `--default-thinking-budget`，
 * 而它不该为此依赖 `doctor.mjs`（装机检查）—— 那是把「诊断」变成「事实层」的上游，
 * 分层就反了。
 */

/** argv 里 `--flag` 后面的值；缺失返回 null。 */
export function argOf(argv, flag) {
  const at = Array.isArray(argv) ? argv.indexOf(flag) : -1;
  return at >= 0 && at + 1 < argv.length ? argv[at + 1] : null;
}

/** 返回一份**新的** argv，把 `--flag` 的值改掉；flag 不存在时返回 null（不擅自追加）。 */
export function withArgValue(argv, flag, value) {
  const at = Array.isArray(argv) ? argv.indexOf(flag) : -1;
  if (at < 0 || at + 1 >= argv.length) return null;
  const next = [...argv];
  next[at + 1] = String(value);
  return next;
}
