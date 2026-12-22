/**
 * 装机检查（`control.mjs doctor`）：**只报告，不改任何配置与绑定**。
 *
 * 从 control.mjs 拆出来，因为它是唯一「不产生副作用」的动作：启动/停止/绑定都要动
 * 进程与文件，而 doctor 只是把现状算给人看。混在一个模块里的后果是改诊断逻辑时
 * 要冒着改坏启动逻辑的风险，而这两者的变更频率完全不同（换模型前才跑一次 doctor）。
 *
 * 输出口径（每条回答一个具体问题）：
 *   · 文件在不在      —— 模型件 / 引擎 exe / 工作目录
 *   · 参数是什么      —— argv / 环境变量 / 工具模式
 *   · 额度怎么来的    —— 池、题面、思考上限（`--kv-capacity auto` 下没有声明值，不编数）
 *   · 接入通不通      —— WorkBuddy（持久登记）/ Harness（patch 绑定）
 */
import fs from 'node:fs';
import { ROOT } from './config.mjs';
import { workbuddyLinkOf } from './workbuddy.mjs';
import { linkFromConfig } from './harness.mjs';
import { probe } from './status.mjs';
import {
  planOutput, OUTPUT_SINK_TOKENS, OUTPUT_FLOOR_TOKENS,
  THINKING_DEMAND_FLOOR_TOKENS, ENGINE_THINKING_CONTROL,
} from './quota.mjs';
import { vram } from './vram.mjs';
import { argOf } from './argv.mjs';

const noop = () => {};

export async function doctor(ctx, emit = noop) {
  const { config } = ctx;
  emit(`项目根   ${ROOT}`);
  emit(`配置文件 ${ctx.file}`);
  emit(`剖面     ${config.activeProfile ?? 'base'}（model.kind=${config.model.kind}）`);
  emit(`模型     ${config.model.path} ${fs.existsSync(config.model.path) ? '✓' : '✗ 不存在'}`);

  /**
   * 引擎检查项。现在只有一种引擎（外部进程），所以只有一套输出 ——
   * 「读 GGUF 元数据 / node-llama-cpp 版本」那套随内置引擎一起删掉了。
   */
  const serve = config.model.serve;
  emit(`引擎     ${serve.exe} ${fs.existsSync(serve.exe) ? '✓' : '✗ 不存在'}`);
  emit(`工作目录 ${serve.cwd} ${fs.existsSync(serve.cwd) ? '✓' : '✗ 不存在'}`);
  emit(`引擎地址 127.0.0.1:${serve.port}｜argv ${serve.argv.length} 项｜就绪超时 ${serve.readyMs} ms`);
  const env = Object.entries(serve.env ?? {}).map(([k, v]) => `${k}=${v}`).join(' ');
  emit(`引擎环境 ${env || '（无）'}`);

  /**
   * 输出额度必须**当场算给用户看**：它由池、地址空间、客户端前缀三者共同决定，
   * 光看配置永远推不出「我能写多长」。
   * ⚠ `--kv-capacity auto` 下没有声明值 —— 池由引擎按「窗口 + 本机可用显存」自定，
   *   所以这里只报窗口与「去哪看真值」，不编一个数出来。
   */
  const capRaw = argOf(serve.argv, '--kv-capacity');
  const cap = Number(capRaw);
  /**
   * ⚠ 只有**大于 0** 才算声明。`argOf` 找不到这个 flag 时返回空串，`Number('') === 0`
   *   —— 于是旧写法会对外打印「池 0（声明）」，而真相是「这个引擎压根没有池这个概念」。
   *   PolyStrata 就是这种情况，它看到的是三条全是错的结论（池 0 / 装不下 / 走检索）。
   */
  if (Number.isFinite(cap) && cap > 0) {
    const quota = planOutput({ residentTokens: cap, contextTokens: config.model.context });
    emit(`输出额度 池 ${cap}（声明）｜sampling.maxTokens ${config.sampling.maxTokens}`);
    emit(`         ${quota?.feasible
      ? `按真实前缀（约 ${OUTPUT_SINK_TOKENS}）估算 ≈ ${quota.output} token`
        + `（池 − 前缀 ${quota.sink} − 检索 ${quota.retrieval}）`
      : `池装不下「前缀 + ${OUTPUT_FLOOR_TOKENS} 输出」；超池题面会走检索，能答但更慢`}`);
  } else if (serve.argv.includes('--kv-capacity')) {
    emit(`输出额度 池 ${capRaw ?? '（未声明）'}（引擎按 NINFER_KV_WINDOW=${serve.env?.NINFER_KV_WINDOW ?? '默认'} 与本机可用显存自定）`);
    emit('         真值看启动日志那一行「输出额度 ≈ …」，或 /health 的 model.quota');
  } else {
    emit(`输出额度 sampling.maxTokens ${config.sampling.maxTokens}｜本引擎不自报池`
      + '（历史在系统内存、显存只放当前请求）');
    emit(`         地址空间就是 --context ${config.model.context}；超长题面由引擎自己的容量检查负责`);
  }
  /**
   * 思考上限该取多少，**不由池决定** —— 引擎把它钳成 `min(我们设的, 客户端预算 − 64)`。
   * ⚠ 还要报**引擎到顶时会注入什么**：那句话会出现在用户看到的答案里，
   *   不写明出处，下一次又会被当成「模型在瞎说」或「有什么限时」。
   */
  const thinkCap = Number(argOf(serve.argv, '--default-thinking-budget'));
  const thinkingMode = argOf(serve.argv, '--thinking-mode');
  if (Number.isFinite(thinkCap) && thinkCap > 0) {
    emit(`思考上限 ${thinkCap}（我们设的；引擎实际给的是 min(它, 客户端预算 − 64)）`);
    emit(`         模型至少想要 ${THINKING_DEMAND_FLOOR_TOKENS}（实测顶格点）→ 上限建议 ≥ 它的 4/3`);
    emit(`         ⚠ 一旦顶到上限，引擎会往输出里注入「${ENGINE_THINKING_CONTROL}…」`
      + '—— 看到这句话就说明是思考被截断，不是模型在说时间不够');
  } else if (thinkingMode === 'off') {
    // PolyStrata 剖面走这条：它没有「思考上限」这个旋钮，只有一个总开关。
    emit('思考     关（--thinking-mode off）⇒ 输出预算全部给正文');
    emit('         ⚠ 想开思考必须同时把 sampling.maxTokens 抬到 ≥4096，'
      + '否则 512 的预算会被思考吃光、正文 0 字（本机实测）');
  } else if (thinkingMode) {
    const budget = Number(argOf(serve.argv, '--thinking-budget'));
    emit(`思考     --thinking-mode ${thinkingMode}`
      + (Number.isFinite(budget) && budget > 0 ? `｜上限 ${budget} token（引擎侧钳制）` : '（不设独立上限）'));
    emit('         流式响应里以 `reasoning_content` 逐帧外发（与 ninfer 剖面同一形态）');
  }
  emit(`工具模式 ${config.tools.mode}｜keep ${config.tools.keep || '（空）'}｜deny ${config.tools.deny || '（空）'}`);

  /**
   * 两个接入目标（只报告）。WorkBuddy 是**持久登记**，与服务状态无关 ——
   * 服务停着时它照样读文件、照样报告（换过模型名/端口后这里会提示"内容过期"）。
   */
  const wb = workbuddyLinkOf(ctx).status();
  emit(`WorkBuddy ${wb.available
    ? `✓ ${wb.present.length}/${wb.total} 条已写入${wb.stale ? '（⚠ 内容与当前配置不一致，重跑一次 bind-workbuddy）' : ''}`
    : `✗ ${wb.reason}`}`);
  const hb = linkFromConfig(config).status(config.harness.routeId);
  emit(`Harness  ${hb.available === false ? '✗ patch 文件不可读'
    : hb.active ? `✓ 生效中（${hb.routeDisplayName ?? ''}）`
      : hb.registered ? '已注册、未切换默认' : '未绑定'}`);

  const state = await probe(config);
  emit(`服务     ${state.state}${state.health ? `｜实测上下文 ${state.health.model.contextSize}（声明 ${config.model.context}）` : ''}`);
  emit(`显存     ${JSON.stringify(await vram())}`);
  return { ok: true };
}
