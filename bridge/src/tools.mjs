/**
 * 工具表策略：**唯一**改动客户端工具表的地方。
 *
 * 为什么必须只有一处：external 引擎走原字节转发，生成路径根本不经过本层。
 * 曾经的实现把过滤写在内置生成路径里，配置、日志、/health 三样都显示「已生效」，
 * 而模型面前一张没少（判据是 `scripts/web-tools.mjs` 真跑）。
 * 所以收窄只发生在分派点上，而算法本身只有这一个模块。
 *
 * 三个动作，顺序固定：
 *   ① `mode=off`  —— 整张表丢掉（纯聊天剖面；留着「声明了但没人执行」的工具比没有更糟）；
 *   ② `keep`      —— 白名单，只留这些；
 *   ③ `deny`      —— 黑名单，再删这些。
 * 空名单时**返回原对象**：老配置的路径与开销一个字节都不变。
 */

/** 配置里的「逗号分隔工具名」→ 数组。全项目唯一的拆分点。 */
export const splitToolNames = (raw) => String(raw ?? '')
  .split(',').map((name) => name.trim()).filter(Boolean);

/** 取工具名（Harness 发来的是 `{type,function:{name}}`）。 */
const nameOf = (tool) => tool?.function?.name ?? tool?.name ?? null;

/**
 * @param {object} body   客户端请求体
 * @param {{mode: string, keep: string[], deny: string[], log: Function}} policy
 * @returns {object} 可能是原对象（无改动时），否则是新对象
 */
export function applyToolPolicy(body, { mode = 'passthrough', keep = [], deny = [], log } = {}) {
  if (mode === 'off') {
    if (!Array.isArray(body?.tools) || !body.tools.length) return body;
    log?.(`tools.mode=off：丢弃客户端工具表（${body.tools.length} 个）`);
    const { tools, ...rest } = body;
    return rest;
  }
  const tools = body?.tools;
  if (!Array.isArray(tools) || !tools.length) return body;

  let next = tools;
  if (keep.length) {
    const allowed = new Set(keep);
    const kept = [];
    const gone = [];
    for (const tool of tools) {
      const name = nameOf(tool);
      if (name && allowed.has(name)) kept.push(tool);
      else gone.push(name ?? '(无名)');
    }
    if (gone.length) {
      log?.warn(`已按 tools.keep 收窄工具表：保留 ${kept.length}/${tools.length}（删掉 ${gone.join(', ')}）`
        + '—— 前缀变小，输出额度随之变大');
    }
    if (!kept.length) log?.warn('⚠ tools.keep 把工具表清空了：模型将看不到任何工具（名单是不是写错了？）');
    next = kept;
  }
  if (deny.length) {
    const dropped = deny.filter((name) => next.some((tool) => nameOf(tool) === name));
    if (dropped.length) {
      log?.warn(`已按 tools.deny 从工具表里删掉：${dropped.join(', ')}`);
      const drop = new Set(deny);
      next = next.filter((tool) => !drop.has(nameOf(tool)));
    }
  }
  return next === tools ? body : { ...body, tools: next };
}
