import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const html = fs.readFileSync(fileURLToPath(new URL('../desktop/index.html', import.meta.url)), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1]
  .replace(/\ntick\(\);\nsetInterval\(tick, 2000\);\s*$/, '\n');

function makeEnv(nativePanel) {
  const ids = [
    'btnMin', 'btnClose', 'stateBox', 'stateText', 'stateHint', 'titleModel', 'reqBadge',
    'vramFree', 'ramFree', 'stage', 'offlineTitle', 'offlineSub', 'btnBindHarness',
    'btnWorkbuddy', 'btnStart', 'btnStop', 'footHint', 'official',
  ];
  const elements = {};
  for (const id of ids) {
    const cls = new Set();
    const el = {
      id, dataset: {}, textContent: '', innerHTML: '', className: '', disabled: false,
      onclick: null,
      classList: {
        toggle(c, on) { if (on === undefined ? !cls.has(c) : on) cls.add(c); else cls.delete(c); },
        add(c) { cls.add(c); }, remove(c) { cls.delete(c); }, contains(c) { return cls.has(c); },
      },
      _cls: cls,
    };
    if (id === 'official') {
      let _src = '';
      el._srcWrites = [];
      Object.defineProperty(el, 'src', { get() { return _src; }, set(v) { _src = v; el._srcWrites.push(v); } });
    }
    elements[id] = el;
  }
  const bodyCls = new Set();
  let fakeNow = 1_000_000;
  let statusProvider = () => ({ state: 'stopped', starting: false, model: {}, requests: {}, harness: {}, workbuddy: {} });
  let bindResolve = null;
  const nativeCalls = [];

  const ctx = {
    console,
    AbortController,
    Date: class extends Date { static now() { return fakeNow; } },
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
    location: { origin: 'http://127.0.0.1:8780' },
    document: {
      getElementById: (id) => elements[id],
      body: { classList: { add(c) { bodyCls.add(c); }, toggle(c, on) { if (on) bodyCls.add(c); else bodyCls.delete(c); } } },
    },
    window: nativePanel ? {
      bridge: {
        nativeHttpPanel: true,
        panelControlBase: 'http://127.0.0.1:8798/secret-token',
        controlPort: () => Promise.resolve(8780),
      },
    } : {},
    fetch: async (url, init = {}) => {
      const u = String(url);
      if (u.includes('8798')) { nativeCalls.push({ url: u, method: init.method, mode: init.mode }); return { ok: true, json: async () => ({ ok: true }) }; }
      if (u.endsWith('/api/bind-workbuddy')) {
        return new Promise((resolve) => { bindResolve = () => resolve({ ok: true, json: async () => ({ ok: true, lines: ['接入成功'] }) }); });
      }
      if (u.includes('/api/status')) {
        const r = statusProvider();
        if (r instanceof Error) throw r;
        return { ok: true, json: async () => r };
      }
      return { ok: true, json: async () => ({ ok: true, lines: ['ok'] }) };
    },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(script + `
    globalThis.__api = {
      render, tick, action,
      busySize: () => busy.size,
      advance: (ms) => { fakeNow += ms; },
      els: ${JSON.stringify({})},
    };
  `, ctx);
  return { ctx, api: ctx.__api, elements, bodyCls, nativeCalls, setStatus: (fn) => { statusProvider = fn; }, releaseBind: () => bindResolve && bindResolve() };
}

const results = [];
const check = (name, ok, detail) => { results.push({ name, pass: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${JSON.stringify(detail)}`); };

(async () => {
  // 1. 浏览器打开桥页面：隐藏本地窗口按钮，不报 window.bridge 错误
  const e1 = makeEnv(false);
  await e1.api.tick();
  check('P1 浏览器同源模式隐藏本地窗口按钮且正常渲染', e1.bodyCls.has('browser-mode') && e1.elements.stateText.textContent === '已停止', { bodyClass: [...e1.bodyCls], state: e1.elements.stateText.textContent });

  // 2. 原生面板 token 端点调用
  const e2 = makeEnv(true);
  await e2.elements.btnMin.onclick();
  await e2.elements.btnClose.onclick();
  check('P2 原生面板最小化/关闭走带 token 的 POST 端点',
    e2.nativeCalls.some(c => c.url.endsWith('/secret-token/minimize') && c.method === 'POST')
    && e2.nativeCalls.some(c => c.url.endsWith('/secret-token/close') && c.method === 'POST'),
    e2.nativeCalls.map(c => c.url));

  // 3. 运行 62 秒 iframe 只加载一次
  const runningStatus = {
    state: 'running', starting: false, pid: 1234, uptimeSec: 60,
    model: { id: 'qwen4-35b-a3b', context: 131072 }, endpoints: { engine: 'http://127.0.0.1:18095/' },
    vram: { freeMb: 600 }, ram: { freeMb: 3000 }, requests: { total: 1, ageSec: 3 },
    harness: { available: true, active: true }, workbuddy: { available: true, present: ['x'], total: 1 },
  };
  e2.api.render(runningStatus);
  for (let i = 0; i < 31; i++) e2.api.render(runningStatus); // 模拟 62 秒轮询（fakeNow 不变也应恒等于 1）
  const httpWrites = e2.elements.official._srcWrites.filter(u => u && u.startsWith('http'));
  check('P3 运行期间 iframe 只加载一次、URL 来自桥 endpoints.engine',
    httpWrites.length === 1 && httpWrites[0] === 'http://127.0.0.1:18095/' && !e2.elements.stateBox.dataset.s.includes('loading'),
    { httpIframeLoads: httpWrites, btnStartDisabled: e2.elements.btnStart.disabled, btnStopDisabled: e2.elements.btnStop.disabled });

  // 4. 启动失败：按钮立刻恢复可点、错误明确展示、无 120s 死锁
  e2.api.render({ ...runningStatus, state: 'stopped', starting: false, lastError: '引擎进程提前退出（code 7）' });
  check('P4 服务端启动失败时启动立即可点、显示具体失败原因、不再出现假取消提示',
    e2.elements.btnStart.disabled === false && e2.elements.btnStop.disabled === true
    && e2.elements.stateText.textContent === '已停止'
    && e2.elements.footHint.textContent.includes('引擎进程提前退出') && e2.elements.footHint._cls.has('err'),
    { btnStartDisabled: e2.elements.btnStart.disabled, btnStopDisabled: e2.elements.btnStop.disabled, hint: e2.elements.footHint.textContent });

  // 5. starting=true 但端口尚未监听（state=stopped）：显示加载中且停止可点取消
  e2.api.render({ ...runningStatus, state: 'stopped', starting: true, lastError: null });
  check('P5 进程已拉起尚未监听时启动禁用、停止保持可点取消',
    e2.elements.btnStart.disabled === true && e2.elements.btnStop.disabled === false
    && e2.elements.stateText.textContent === '正在加载' && e2.elements.stateBox.dataset.s === 'loading',
    { btnStartDisabled: e2.elements.btnStart.disabled, btnStopDisabled: e2.elements.btnStop.disabled, stateText: e2.elements.stateText.textContent });

  // 6. 轮询瞬时失败不清掉正在执行绑定动作的 busy 锁
  e2.setStatus(() => new Error('Failed to fetch'));
  const p = e2.api.action('bind-workbuddy');
  await new Promise(r => setTimeout(r, 30));
  await e2.api.tick();
  const duringFailBusy = e2.api.busySize();
  const wbDisabledDuringFail = e2.elements.btnWorkbuddy.disabled;
  // 恢复桥 + 让绑定完成
  e2.setStatus(() => ({ ...runningStatus, state: 'stopped' }));
  e2.releaseBind();
  await p;
  const afterBusy = e2.api.busySize();
  check('P6 状态轮询瞬时断连不误清正在执行的绑定锁，绑定完成后正常释放',
    duringFailBusy === 1 && wbDisabledDuringFail === true && afterBusy === 0,
    { duringFailBusy, wbDisabledDuringFail, afterBusy });

  // 7. 桥不可达时启动按钮禁用（不给人必失败的点击），桥恢复后自动恢复可点；原生提示看门狗自愈
  const e3 = makeEnv(true);
  e3.setStatus(() => new Error('Failed to fetch'));
  await e3.api.tick();
  const disabledOnOutage = e3.elements.btnStart.disabled === true;
  const outageHint = e3.elements.offlineSub.textContent;
  e3.setStatus(() => ({ ...runningStatus, state: 'stopped', starting: false }));
  await e3.api.tick();
  check('P7 桥不可达时启动按钮禁用且看门狗提示，桥恢复后自动恢复可点',
    disabledOnOutage && outageHint.includes('看门狗') && e3.elements.btnStart.disabled === false,
    { disabledOnOutage, outageHint, recoveredBtnStart: e3.elements.btnStart.disabled });

  // 8. 顶部提示展示真实引擎 PID（enginePid），而非桥进程 PID
  const e4 = makeEnv(true);
  e4.api.render({ ...runningStatus, state: 'running', starting: false, pid: 1111, enginePid: 4242 });
  const runningHint = e4.elements.stateHint.textContent;
  e4.api.render({ ...runningStatus, state: 'stopped', starting: false, pid: 1111, enginePid: null, enginePort: 8095 });
  const stoppedHint = e4.elements.stateHint.textContent;
  check('P8 状态栏展示真实引擎 PID，未运行时展示引擎端口号而非桥 PID',
    runningHint.includes('引擎 pid 4242') && !runningHint.includes('1111') && stoppedHint.includes('引擎 :8095'),
    { runningHint, stoppedHint });

  const failed = results.filter(r => !r.pass);
  console.log(`\nPANEL SUMMARY: ${results.length - failed.length}/${results.length} PASS`);
  if (failed.length) process.exit(1);
})().catch(e => { console.error(e); process.exit(2); });
