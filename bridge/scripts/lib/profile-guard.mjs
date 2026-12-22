/**
 * 剖面守卫：这批脚本测的是**外部引擎**（ninfer-serve / llama-server）的语义 ——
 * 协议、工具透传、上下文、SSE 时序。2026-10-22 之后本项目只有这一种引擎。
 *
 * 为什么还要守卫：服务可以用 `--activeProfile` 覆盖启动，而配置文件里写的可能是另一个剖面。
 * 判据必须取**在跑的那个进程自报的身份**（`/health.model.kind`），不是配置文件；
 * 探不到服务时才回落到配置（那时它是唯一的信息源）。
 *
 * ⚠ 退出码 2 = 不适用，**不是通过**。把「不适用」算成通过是本项目反复栽过的假绿。
 */
const HINT = '   先启动服务：  node bin/control.mjs start';

/**
 * @param {{base?: string|null, config?: object|null}} sources
 * @returns {Promise<{kind: string|null, profile: string|null, modelId: string|null, from: 'service'|'config'|null}>}
 */
export async function identityOf({ base = null, config = null } = {}) {
  if (base) {
    try {
      const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(3000) });
      const body = await res.json();
      if (body?.model?.kind) {
        return {
          kind: body.model.kind,
          profile: body.profile ?? null,
          modelId: body.model.id ?? null,
          from: 'service',
        };
      }
    } catch {
      // 服务不在、或 /health 不通 —— 交给各脚本自己的「连不上」处理（提示更贴切）。
    }
  }
  const kind = config?.model?.kind ?? null;
  return {
    kind,
    profile: config?.activeProfile ?? null,
    modelId: config?.model?.id ?? null,
    from: kind ? 'config' : null,
  };
}

/**
 * @param {string} scriptName 只用于打印
 * @param {{config?: object|null, base?: string|null, what?: string}} options
 * @returns {Promise<true>} 恒为 true；不适用时直接 exit(2)
 */
export async function requireExternal(scriptName, { config = null, base = null, what = null } = {}) {
  const { kind, profile, from } = await identityOf({ base, config });
  if (kind === 'external') return true;
  process.stderr.write(
    `\n[不适用] ${scriptName}\n`
    + `  当前${from === 'service' ? '服务' : '配置'}自报的引擎是 ${kind ?? '(未知)'}（剖面 ${profile ?? '?'}）。\n`
    + `  本脚本测的是外部引擎的语义${what ? `：${what}` : ''}。\n`
    + `${HINT}\n  退出码 2 = 不适用（**不是通过**）。\n\n`,
  );
  process.exit(2);
}
