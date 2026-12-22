#!/usr/bin/env node
/**
 * 工具能力探针：量「本模型 + 这张工具表」到底能不能产出可用的工具调用。
 *
 * ⚠ 它是**换模型/换工具表后的标准动作**，不是一次性脚手架。
 *   本机实测过两次方向相反的教训：
 *     · 旧模型 + 窄工具表：工具轮输出封顶 1024 是对的（更大只会更慢且更常不产出）；
 *     · 本模型 + Harness 的 37 个工具：1024 会在 JSON 中途截断 ⇒ 表现成「不会用工具」。
 *   结论不能继承，只能重测。
 *
 * 两种模式：
 *   默认      —— 同一任务 × 若干种工具表形态，各跑 N 轮，看「参数合法」的命中率。
 *   --loop    —— 模拟 agent 多步环路（喂回工具结果继续），量**多步是否还在推进**。
 *
 * 用法:
 *   node scripts/capacity.mjs [--port 8780] [--trials 3]
 *   node scripts/capacity.mjs --tools <tools.json>     # 用真实工具表（来自 BRIDGE_DUMP_TOOLS）
 *   node scripts/capacity.mjs --loop --tools <tools.json>
 */
import fs from 'node:fs';
import http from 'node:http';
import { requireExternal } from './lib/profile-guard.mjs';

const argv = process.argv.slice(2);
const valueOf = (name, fallback) => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : fallback;
};
const PORT = Number(valueOf('--port', 8780));
await requireExternal('scripts/capacity.mjs', { base: `http://127.0.0.1:${PORT}`, what: '工具调用能力（换模型/换工具表后的标准动作）' });
const TRIALS = Number(valueOf('--trials', 3));
const TOOLS_FILE = valueOf('--tools', null);
const BASE = `http://127.0.0.1:${PORT}`;

const S = (description) => ({ type: 'string', description });
const A = (description, items) => ({ type: 'array', description, items });

/** 内置近似表：名字与 Harness 的 dsh-tool-* 对齐。⚠ 只是近似 —— 有真实表就一定要用真实的。 */
const APPROX = [
  ['bash', 'Run a shell command with the given arguments in the workspace. Returns stdout, stderr and the exit code.', { command: S('The command line to execute.'), cwd: S('Working directory.'), timeout_ms: S('Timeout in milliseconds.') }, ['command']],
  ['bash_persistent', 'Run a command inside the long lived shell session, keeping environment and working directory between calls.', { command: S('The command to execute.'), session: S('Named session to reuse.') }, ['command']],
  ['pwsh', 'Run a PowerShell command. Use this on Windows when the script depends on PowerShell semantics.', { command: S('The PowerShell command to execute.'), cwd: S('Working directory.') }, ['command']],
  ['pwsh_persistent', 'Run a command inside a long lived PowerShell session that preserves variables and the working directory.', { command: S('The PowerShell command to execute.'), session: S('Named session.') }, ['command']],
  ['read', 'Read a file from the workspace and return its content with line numbers.', { path: S('Path of the file to read.'), offset: S('First line.'), limit: S('Maximum lines.') }, ['path']],
  ['write', 'Write content to a file in the workspace, creating parent directories when needed.', { path: S('Path of the file.'), content: S('Full content.') }, ['path', 'content']],
  ['str_replace_editor', 'View, create, replace text inside and insert text into files in the workspace.', { command: S('view, create, str_replace, insert or undo_edit.'), path: S('Target file.'), file_text: S('Content for create.'), old_str: S('Exact text to replace.'), new_str: S('Replacement.') }, ['command', 'path']],
  ['glob', 'Find files by glob pattern such as **/*.ts anywhere in the workspace.', { pattern: S('Glob pattern.'), path: S('Directory to search.') }, ['pattern']],
  ['grep', 'Search file contents with a regular expression across the workspace.', { pattern: S('Regular expression.'), path: S('Directory or file.'), glob: S('File filter.') }, ['pattern']],
  ['ask_user', 'Ask the user a question and wait for the answer before continuing.', { question: S('The question.'), options: A('Suggested answers.', { type: 'object' }) }, ['question']],
  ['todo_write', 'Create and update the todo list that tracks the steps of the current task.', { todos: A('The full todo list.', { type: 'object' }) }, ['todos']],
  ['web_search', 'Search the web and return ranked results with titles, urls and snippets.', { query: S('Search query.'), max_results: S('Result cap.') }, ['query']],
  ['web_fetch', 'Fetch a web page and return its readable text content.', { url: S('Absolute url.'), prompt: S('What to extract.') }, ['url']],
  ['skill', 'Load a skill by name to obtain task specific instructions and resources.', { name: S('Skill name.'), args: S('Optional arguments.') }, ['name']],
  ['load_workspace_dependencies', 'Resolve the bundled runtimes, interpreters and libraries this workspace provides, and return their absolute paths.', { names: A('Dependency names.', { type: 'string' }) }, []],
  ['present', 'Present deliverable files to the user in the conversation.', { files: A('Files to present.', { type: 'object' }), description: S('Short caption.') }, ['files']],
  ['goal', 'Create, update and complete the goal the session is working towards.', { action: S('create, update or complete.'), title: S('Goal title.'), detail: S('Goal description.') }, ['action']],
  ['job_start', 'Start a background job that keeps running while the conversation continues.', { command: S('Command to run.'), label: S('Label.') }, ['command']],
  ['job_list', 'List the background jobs of this session with their current state.', { limit: S('Maximum jobs.') }, []],
  ['job_output', 'Read the accumulated output of a background job.', { id: S('Job identifier.'), tail: S('Lines from the end.') }, ['id']],
  ['job_kill', 'Terminate a background job by its identifier.', { id: S('Job identifier.') }, ['id']],
  ['ralph', 'Run an autonomous loop that keeps working on the task until the goal is reached.', { task: S('Task description.'), max_iterations: S('Iteration budget.') }, ['task']],
  ['workflow', 'Define and run a multi step workflow that coordinates several agents and tools.', { steps: A('Ordered steps.', { type: 'object' }), name: S('Workflow name.') }, ['steps']],
  ['subagent', 'Delegate a self contained task to a subagent and return its result.', { prompt: S('Instruction.'), agent: S('Agent preset.') }, ['prompt']],
  ['subagent_control', 'Send a message to a running subagent or stop it.', { id: S('Subagent id.'), action: S('message or stop.'), message: S('Message.') }, ['id', 'action']],
  ['cordis_inspect', 'Inspect the cordis composition of the running application, including loaded plugins and their configuration.', { id: S('Entry identifier.'), depth: S('Traversal depth.') }, []],
  ['cordis_patch', 'Apply a patch to the cordis composition of the running application.', { patch: S('Patch document as yaml.'), entry: S('Entry identifier.') }, ['patch']],
  ['cordis_plugin_add', 'Add a plugin to the cordis composition.', { name: S('Package name.'), config: S('Configuration as json.') }, ['name']],
  ['cordis_plugin_remove', 'Remove a plugin from the cordis composition.', { name: S('Package name.') }, ['name']],
  ['read_image', 'Read an image file from the workspace and make it visible to the model.', { path: S('Path of the image.') }, ['path']],
  ['apply_patch', 'Apply a unified diff patch to one or more files in the workspace.', { patch: S('The unified diff.') }, ['patch']],
  ['list_dir', 'List the entries of a directory in the workspace, optionally recursively.', { path: S('Directory to list.'), recursive: S('Descend into subdirectories.') }, ['path']],
  ['delete_file', 'Delete a file or an empty directory from the workspace.', { path: S('Path to delete.'), recursive: S('Delete a tree.') }, ['path']],
  ['move_file', 'Move or rename a file inside the workspace.', { from: S('Source path.'), to: S('Destination path.') }, ['from', 'to']],
  ['edit_file', 'Edit a file by replacing the first occurrence of a string.', { path: S('File to edit.'), old_string: S('Text to find.'), new_string: S('Replacement.') }, ['path', 'old_string', 'new_string']],
  ['code_search', 'Search the workspace for symbols, definitions and references.', { query: S('Symbol or identifier.'), kind: S('Symbol kind.') }, ['query']],
].map(([name, description, properties, required]) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, ...(required.length ? { required } : {}) } },
}));

const loadsTools = () => {
  if (!TOOLS_FILE) return { label: '内置近似表 37 个', tools: APPROX };
  const tools = JSON.parse(fs.readFileSync(TOOLS_FILE, 'utf8'));
  return { label: `真实工具表 ${tools.length} 个（${TOOLS_FILE}）`, tools };
};

const DOCX_TASK = [
  '用 python-docx 创建 Word 文档 E:/probe/report.docx：一级标题「项目报告」，一段正文，一个 2×3 表格。',
  '必须调用 shell 工具把整段 Python 脚本一次写完并执行，不要分多次。',
].join('\n');

function post(body) {
  return new Promise((resolve) => {
    const payload = JSON.stringify({ model: process.env.BRIDGE_MODEL ?? 'qwen4-35b-a3b', stream: false, max_tokens: 8192, ...body });
    const started = Date.now();
    const req = http.request(`${BASE}/v1/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }, timeout: 900_000,
    }, (res) => {
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch { /* 交给判据 */ }
        const message = parsed?.choices?.[0]?.message;
        const call = message?.tool_calls?.[0];
        let argsOk = null;
        if (call) { try { JSON.parse(call.function.arguments); argsOk = true; } catch { argsOk = false; } }
        resolve({
          ms: Date.now() - started,
          finish: parsed?.choices?.[0]?.finish_reason ?? `HTTP ${res.statusCode}`,
          reasoning: (message?.reasoning_content ?? '').length,
          text: (message?.content ?? '').length,
          plain: message?.content ?? '',
          call,
          argsOk,
          argChars: call?.function?.arguments?.length ?? 0,
          error: parsed?.error?.message ?? null,
        });
      });
    });
    req.on('error', (error) => resolve({ ms: 0, error: error.message, call: null, argsOk: null }));
    req.on('timeout', () => { req.destroy(); resolve({ ms: 0, error: 'timeout', call: null, argsOk: null }); });
    req.end(payload);
  });
}

const verdictOf = (probe) => (!probe.error && probe.call && probe.argsOk ? '✓' : '✗');

async function health() {
  return new Promise((resolve) => {
    const req = http.get(`${BASE}/health`, { timeout: 3000 }, (res) => {
      let raw = ''; res.on('data', (c) => { raw += c; }); res.on('end', () => { try { resolve(JSON.parse(raw)); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

const status = await health();
if (!status || status.status !== 'ok') {
  console.log('服务未就绪 —— 先 bridge.cmd start');
  process.exit(2);
}
const { label, tools } = loadsTools();
const tableChars = JSON.stringify(tools).length;
console.log(`服务端：思考(工具轮)=${status.model?.thinking?.tools ? '开' : '关'}｜sampling=${JSON.stringify(status.sampling)}`);
console.log(`工具表：${label}｜${tableChars} 字符（≈${Math.round(tableChars / 3.2)} tok）`);

if (argv.includes('--loop')) {
  /**
   * 多步环路：喂回工具结果让它继续，看**每一步是否都还在推进**。
   * ⚠ 单轮成功不等于能干完活 —— 旧项目当年正是「单轮更快、多步规划变差」翻车的。
   */
  const STEPS = 3;
  /**
   * ⚠ 喂回去的结果必须**要求继续**，否则测的不是「多步推进」而是「模型会不会正确收尾」。
   *   第一版用了「已创建、退出码 0」，模型判断任务完成、不再调用 —— 那是对的行为，
   *   却被我记成了「中途断掉」。第一步给失败、第二步给成功但还欠一次核验。
   */
  const FEEDBACK = [
    'exit code 1\nTraceback (most recent call last):\n  File "make_docx.py", line 1, in <module>\n    from docx import Document\nModuleNotFoundError: No module named \'docx\'',
    'exit code 0\nreport.docx written (21403 bytes)',
    'exit code 0\n{"paragraphs": 3, "tables": 1, "sections": 1}',
  ];
  const messages = [{ role: 'user', content: DOCX_TASK }];
  let ok = 0;
  console.log(`\n多步环路（${STEPS} 步）`);
  for (let step = 1; step <= STEPS; step += 1) {
    const probe = await post({ messages, tools });
    const good = verdictOf(probe) === '✓';
    if (good) ok += 1;
    console.log(`  第 ${step} 步 ${good ? '✓' : '✗'} ${probe.call?.function?.name ?? '（无调用）'}`
      + ` ${(probe.ms / 1000).toFixed(1)}s finish=${probe.finish} 思考 ${probe.reasoning} 字`
      + (good ? ` 参数 ${probe.argChars} 字符` : ''));
    if (!good) {
      if (probe.text) console.log(`        它改成了说话：${JSON.stringify(probe.plain.slice(0, 160))}`);
      break;
    }
    messages.push({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: `call_${step}`, type: 'function', function: probe.call.function }],
    });
    messages.push({ role: 'tool', tool_call_id: `call_${step}`, content: FEEDBACK[step - 1] });
  }
  console.log(`\n结论：${ok}/${STEPS} 步产出合法调用${ok === STEPS ? '（多步推进正常）' : '（⚠ 中途断掉）'}`);
  process.exit(ok === STEPS ? 0 : 1);
}

console.log(`\n同一任务 × ${TRIALS} 轮`);
let passed = 0;
for (let trial = 1; trial <= TRIALS; trial += 1) {
  const probe = await post({ messages: [{ role: 'user', content: DOCX_TASK }], tools });
  const good = verdictOf(probe) === '✓';
  if (good) passed += 1;
  console.log(`  第 ${trial} 轮 ${good ? '✓' : '✗'} ${probe.call?.function?.name ?? '（无调用）'}`
    + ` ${(probe.ms / 1000).toFixed(1)}s finish=${probe.finish} 思考 ${probe.reasoning} 字`
    + (good ? ` 参数 ${probe.argChars} 字符` : ''));
}
console.log(`\n结论：${passed}/${TRIALS} 轮产出合法调用`);
process.exit(passed === TRIALS ? 0 : 1);
