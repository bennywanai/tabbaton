import { EventEmitter } from 'node:events';
import { existsSync, renameSync, rmSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { Cdp } from './cdp.ts';
import { config } from './config.ts';
import { pageLib } from './page-lib.ts';
import type { Store } from './store.ts';

export type Mode = 'phone' | 'desktop';
export type Dialog = { type: string; message: string; defaultPrompt: string };
export type Captured = { origin: string; username: string; password: string };
/** 一次网络请求。用户自己操作时发出的，内容不给 AI 看。 */
export type Net = { id: string; key: string; method: string; url: string; type: string; status: number; mime: string; error: string; start: number; ms: number; human: boolean; body: string; headers: Record<string, string> };
export type Download = { id: string; name: string; path: string; url: string; tab: string; state: 'running' | 'done' | 'failed'; received: number; total: number; at: number };
export type Emulate = { dark?: boolean; offline?: boolean; slow?: boolean; latitude?: number; longitude?: number; width?: number; height?: number };
type Frame = { id: string; session: string; root: boolean };

const WORLD = 'tabbaton';
const DESKTOP = { width: 1280, height: 800, dpr: 1.5 };
const QUALITY = [{ quality: 75, scale: 1 }, { quality: 55, scale: 0.75 }, { quality: 40, scale: 0.5 }];
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class UserError extends Error {}
export const PAUSED = '用户在手机上暂停了所有 AI。先停下来，等用户在对话里让你继续。';

/** 只允许普通网页，避免借浏览器读本机文件或改浏览器设置。 */
export function normalizeUrl(input: string): string {
  const s = input.trim();
  if (s === '' || s === 'about:blank') return 'about:blank';
  const host = /^(localhost|\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:]+\])(:\d+)?([/?#]|$)/i.test(s);
  const full = host ? `http://${s}` : /^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[^/:]+:\d+([/?#]|$)/.test(s) ? s : `https://${s}`;
  let u: URL;
  try { u = new URL(full); } catch { throw new UserError(`网址不对：${s}`); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new UserError('只能打开 http 或 https 网页');
  return u.href;
}

export class Tab extends EventEmitter {
  readonly id: string;
  readonly targetId: string;
  readonly session: string;
  title = '';
  url = 'about:blank';
  loading = false;
  mode: Mode = 'phone';
  /** human：用户正在操作，AI 的动作会被拒绝。 */
  control: 'agent' | 'human' = 'agent';
  lastAgent: { name: string; at: number; doing: string } | null = null;
  dialog: Dialog | null = null;
  console: string[] = [];
  /** 本标签页里出现过的用户密码，给 AI 的文字里一律抹掉。 */
  secrets = new Set<string>();
  captured: Captured | null = null;
  /** 打开它的 AI；用户自己打开的为空。 */
  owner = '';
  /** 隐私标签页：不带已有的登录状态，关掉后什么都不留。 */
  context = '';
  net: Net[] = [];
  /** 网页正在等用户选文件。 */
  chooser: { node: number; session: string; multiple: boolean } | null = null;
  #size: { width: number; height: number } | null = null;
  #netSeq = 0;
  #lastUser: { origin: string; username: string } | null = null;
  #browser: Browser;
  #children = new Map<string, string>(); // iframe 会话 → 父会话
  #frameIndex: string[] = [];
  #casting = false;
  #quality = 0;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(browser: Browser, id: string, targetId: string, session: string) {
    super();
    this.#browser = browser;
    this.id = id;
    this.targetId = targetId;
    this.session = session;
  }

  get #cdp() { return this.#browser.cdp; }
  send<T = any>(method: string, params: object = {}, timeout?: number) { return this.#cdp.send<T>(method, params, this.session, timeout); }
  #changed() { this.emit('change'); }

  async init(waiting: boolean) {
    const on = (m: string, f: (p: any) => void) => this.#cdp.on(`${this.session}:${m}`, f);
    on('Page.screencastFrame', (f) => {
      this.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
      this.emit('frame', Buffer.from(f.data, 'base64'), f.metadata);
    });
    on('Page.frameNavigated', ({ frame }) => {
      if (frame.parentId) return;
      this.url = frame.url;
      this.console = [];
      this.#changed();
      if (this.captured) this.emit('captured', this.captured);
    });
    on('Page.navigatedWithinDocument', ({ frameId, url }) => {
      if (frameId !== this.targetId) return;
      this.url = url;
      this.#changed();
      if (this.captured) this.emit('captured', this.captured);
    });
    on('Page.frameStartedLoading', ({ frameId }) => { if (frameId === this.targetId) { this.loading = true; this.#changed(); } });
    on('Page.frameStoppedLoading', ({ frameId }) => { if (frameId === this.targetId) { this.loading = false; this.#changed(); this.refreshTitle(); } });
    on('Page.javascriptDialogOpening', (d) => {
      if (d.type === 'beforeunload') { this.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {}); return; }
      this.dialog = { type: d.type, message: d.message, defaultPrompt: d.defaultPrompt ?? '' };
      this.emit('dialog');
      this.#changed();
    });
    on('Page.javascriptDialogClosed', () => { this.dialog = null; this.#changed(); });
    this.#watchChooser(this.session);
    this.#watchNetwork();
    on('Runtime.consoleAPICalled', (e) => this.#log(e.type, e.args.map((a: any) => a.value ?? a.description ?? a.type).join(' ')));
    on('Runtime.exceptionThrown', (e) => this.#log('exception', e.exceptionDetails.exception?.description ?? e.exceptionDetails.text));
    on('Runtime.bindingCalled', (e) => this.#report(e));
    on('Target.attachedToTarget', (e) => this.#child(e, this.session));
    on('Target.detachedFromTarget', (e) => this.#children.delete(e.sessionId));

    // 新窗口在恢复运行之前不会回应命令，所以先全部排好队，再放行，最后一起等结果。
    const ready = [this.#prepare(this.session), this.applyMode(), this.send('Network.enable', { maxTotalBufferSize: 20_000_000, maxResourceBufferSize: 5_000_000, maxPostDataSize: 20_000 })];
    if (waiting) ready.push(this.send('Runtime.runIfWaitingForDebugger').catch(() => {}));
    await Promise.all(ready);
  }

  async #prepare(session: string) {
    const s = (m: string, p: object = {}) => this.#cdp.send(m, p, session);
    await Promise.all([
      s('Page.enable'),
      s('Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => {}),
      s('Runtime.enable'),
      s('Runtime.addBinding', { name: '__thReport', executionContextName: WORLD }),
      s('Page.addScriptToEvaluateOnNewDocument', { source: `(${pageLib})()`, worldName: WORLD, runImmediately: true }),
      s('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: 'iframe', exclude: false }, { exclude: true }] }),
    ]);
  }

  /** 跨站 iframe（例如支付、第三方登录）在单独的进程里，要单独接管。 */
  async #child(e: any, parent: string) {
    const session: string = e.sessionId;
    this.#children.set(session, parent);
    this.#watchChooser(session);
    this.#cdp.on(`${session}:Runtime.bindingCalled`, (b) => this.#report(b));
    this.#cdp.on(`${session}:Target.attachedToTarget`, (c) => this.#child(c, session));
    this.#cdp.on(`${session}:Target.detachedFromTarget`, (c) => this.#children.delete(c.sessionId));
    // iframe 可能随时消失，出错就算了。
    await Promise.allSettled([this.#prepare(session), this.#emulateSession(session), this.#cdp.send('Runtime.runIfWaitingForDebugger', {}, session)]);
  }

  #watchChooser(session: string) {
    this.#cdp.on(`${session}:Page.fileChooserOpened`, (e) => {
      this.chooser = { node: e.backendNodeId, session, multiple: e.mode === 'selectMultiple' };
      this.emit('chooser', this.chooser);
    });
  }
  /** 把文件交给网页：指定的文件框，或刚才点开的那个。 */
  async setFiles(files: string[], ref?: string) {
    if (ref) {
      const { frame, id } = await this.#resolve(ref);
      await this.lib(frame, 'label', id); // 确保页面里的代码已经在
      const { executionContextId: contextId } = await this.#cdp.send('Page.createIsolatedWorld', { frameId: frame.id, worldName: WORLD }, frame.session);
      const { result } = await this.#cdp.send('Runtime.evaluate', { expression: `__th.element(${id})`, contextId }, frame.session);
      if (!result.objectId) throw new UserError('这个元素已经不在页面上了，请重新 browser_snapshot');
      await this.#cdp.send('DOM.setFileInputFiles', { files, objectId: result.objectId }, frame.session).catch(() => { throw new UserError('这不是选文件的输入框。先点上传按钮，再调用一次 browser_upload，不带 ref'); });
    } else {
      const c = this.chooser;
      if (!c) throw new UserError('页面没有在等文件。先点上传按钮，或用 ref 指定文件输入框');
      if (files.length > 1 && !c.multiple) throw new UserError('这里只能选一个文件');
      await this.#cdp.send('DOM.setFileInputFiles', { files, backendNodeId: c.node }, c.session);
    }
    this.chooser = null;
  }

  #watchNetwork() {
    const on = (m: string, f: (p: any) => void) => this.#cdp.on(`${this.session}:Network.${m}`, f);
    const find = (id: string) => this.net.findLast((n) => n.id === id);
    on('requestWillBeSent', (e) => {
      if (/^(data|blob):/.test(e.request.url)) return;
      this.net.push({
        id: e.requestId, key: `r${++this.#netSeq}`, method: e.request.method, url: e.request.url, type: (e.type ?? '').toLowerCase(), status: 0, mime: '', error: '',
        start: e.timestamp, ms: 0, human: this.control === 'human', body: e.request.postData ?? '', headers: {},
      });
      if (this.net.length > 300) this.net.shift();
    });
    on('responseReceived', (e) => { const n = find(e.requestId); if (n) { n.status = e.response.status; n.mime = e.response.mimeType; n.headers = e.response.headers; } });
    on('loadingFinished', (e) => { const n = find(e.requestId); if (n) n.ms = Math.round((e.timestamp - n.start) * 1000); });
    on('loadingFailed', (e) => { const n = find(e.requestId); if (n) { n.error = e.errorText || '失败'; n.ms = Math.round((e.timestamp - n.start) * 1000); } });
  }
  async network(key: string): Promise<string> {
    const n = this.net.find((x) => x.key === key);
    if (!n) throw new UserError('没有这个请求，重新调用 browser_network 查看列表');
    if (n.human) throw new UserError('这是用户自己操作时的请求，内容不提供');
    const hide = /cookie|authorization|token|secret|api-?key/i;
    const headers = Object.entries(n.headers).map(([k, v]) => `${k}: ${hide.test(k) ? '(hidden)' : v}`).join('\n');
    const text = /json|text|javascript|xml|html/.test(n.mime);
    const body = text ? await this.send('Network.getResponseBody', { requestId: n.id }).then((r: any) => (r.base64Encoded ? Buffer.from(r.body, 'base64').toString() : r.body), () => '（内容已经不在了）') : `（${n.mime || '没有'}内容）`;
    return this.redact(`${n.method} ${n.url}\n状态 ${n.error || n.status}，${n.ms} 毫秒\n\n${headers}${n.body ? `\n\n发送的内容：\n${n.body.slice(0, 5000)}` : ''}\n\n返回的内容：\n${body.slice(0, 20_000)}`);
  }

  async refreshTitle() {
    const r = await this.#cdp.send('Target.getTargetInfo', { targetId: this.targetId }).catch(() => null);
    if (r && r.targetInfo.title !== this.title) { this.title = r.targetInfo.title; this.#changed(); }
  }

  #log(type: string, text: string) {
    this.console.push(`[${type}] ${text.slice(0, 1000)}`);
    if (this.console.length > 200) this.console.shift();
  }

  /** 用户自己在输入账号密码：记在内存里，登录后询问是否保存；同时对 AI 保密。 */
  #report(e: any) {
    if (e.name !== '__thReport' || this.control !== 'human') return;
    let r: any;
    try { r = JSON.parse(e.payload); } catch { return; }
    if (r.password === undefined) { this.#lastUser = r; return; }
    if (!r.password) { this.captured = null; return; }
    const username = r.username || (this.#lastUser?.origin === r.origin ? this.#lastUser!.username : '');
    // 有多个密码框（注册、改密码）时不知道哪个是最终的，只保密，不提示保存。
    this.captured = r.count > 1 ? null : { origin: r.origin, username, password: r.password };
    this.#pendingSecret = r.password;
    this.lib(this.frameFor(this.session), 'markSecrets').catch(() => {});
    for (const c of this.#children.keys()) this.lib(this.frameFor(c), 'markSecrets').catch(() => {});
  }
  #pendingSecret = '';
  keepSecret(s: string) { if (s.length >= 4) this.secrets.add(s); }

  redact(text: string): string {
    if (this.#pendingSecret) { this.keepSecret(this.#pendingSecret); this.#pendingSecret = ''; }
    for (const s of this.secrets) for (const v of new Set([s, encodeURIComponent(s), new URLSearchParams({ s }).toString().slice(2), JSON.stringify(s).slice(1, -1)])) text = text.replaceAll(v, '(hidden)');
    return text;
  }

  // ---------- 显示方式 ----------
  metrics() { return this.mode === 'phone' ? this.#browser.phone : { ...DESKTOP, ...this.#size }; }

  async applyMode() {
    const m = this.metrics();
    const phone = this.mode === 'phone';
    const jobs: Promise<unknown>[] = [this.send('Emulation.setDeviceMetricsOverride', {
      width: m.width, height: m.height, deviceScaleFactor: m.dpr, mobile: phone,
      screenWidth: m.width, screenHeight: m.height,
      screenOrientation: m.width > m.height ? { type: 'landscapePrimary', angle: 90 } : { type: 'portraitPrimary', angle: 0 },
    }), this.send('Emulation.setFocusEmulationEnabled', { enabled: true }), this.#emulateSession(this.session)];
    for (const c of this.#children.keys()) jobs.push(this.#emulateSession(c).catch(() => {}));
    await Promise.all(jobs);
    if (this.#casting) await this.#startCast();
  }

  async #emulateSession(session: string) {
    const phone = this.mode === 'phone';
    await Promise.all([
      this.#cdp.send('Emulation.setUserAgentOverride', this.#browser.userAgent(this.mode), session),
      this.#cdp.send('Emulation.setTouchEmulationEnabled', { enabled: phone, maxTouchPoints: phone ? 5 : 1 }, session),
    ]);
  }

  async setMode(mode: Mode) {
    if (mode === this.mode) return;
    this.mode = mode;
    await this.applyMode();
    await this.send('Page.reload').catch(() => {});
    this.#browser.saveTabs();
    this.#changed();
  }

  /** 测试网页用：深色、断网、慢网、定位、窗口大小。 */
  async emulate(e: Emulate) {
    if (e.width || e.height) {
      this.#size = { width: e.width ?? DESKTOP.width, height: e.height ?? DESKTOP.height };
      this.mode = 'desktop';
      await this.applyMode();
      this.#changed();
    }
    if (e.dark !== undefined) await this.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: e.dark ? 'dark' : 'light' }] });
    if (e.offline !== undefined || e.slow !== undefined) await this.send('Network.emulateNetworkConditions', { offline: !!e.offline, latency: e.slow ? 400 : 0, downloadThroughput: e.slow ? 50_000 : -1, uploadThroughput: e.slow ? 25_000 : -1 });
    if (e.latitude !== undefined && e.longitude !== undefined) {
      await this.send('Emulation.setGeolocationOverride', { latitude: e.latitude, longitude: e.longitude, accuracy: 20 });
      await this.#cdp.send('Browser.grantPermissions', { permissions: ['geolocation'], origin: new URL(this.url).origin, ...(this.context && { browserContextId: this.context }) });
    }
  }
  async pdf(): Promise<Buffer> { return Buffer.from((await this.send('Page.printToPDF', { printBackground: true }, 60_000)).data, 'base64'); }

  // ---------- 画面 ----------
  async startCast() {
    if (this.#casting) return;
    this.#casting = true;
    await this.#cdp.send('Target.activateTarget', { targetId: this.targetId }).catch(() => {});
    await this.#startCast();
  }
  async #startCast() {
    const m = this.metrics();
    const q = QUALITY[this.#quality]!;
    await this.send('Page.stopScreencast').catch(() => {});
    await this.send('Page.startScreencast', {
      format: 'jpeg', quality: q.quality,
      maxWidth: Math.round(m.width * m.dpr * q.scale), maxHeight: Math.round(m.height * m.dpr * q.scale),
    });
  }
  async stopCast() {
    this.#casting = false;
    await this.send('Page.stopScreencast').catch(() => {});
  }
  /** 网络慢时降低清晰度，0 最清晰。 */
  async setQuality(level: number) {
    const next = Math.max(0, Math.min(QUALITY.length - 1, level));
    if (next === this.#quality) return;
    this.#quality = next;
    if (this.#casting) await this.#startCast();
  }
  get quality() { return this.#quality; }

  async screenshot(quality: number, scale: number): Promise<Buffer> {
    const m = this.metrics();
    const { data } = await this.send('Page.captureScreenshot', {
      format: 'jpeg', quality, optimizeForSpeed: true,
      ...(scale !== 1 ? { clip: { ...(await this.#scroll()), width: m.width, height: m.height, scale } } : {}),
    });
    return Buffer.from(data, 'base64');
  }
  async #scroll() {
    const { cssVisualViewport: v } = await this.send('Page.getLayoutMetrics');
    return { x: v.pageX, y: v.pageY };
  }

  // ---------- 网页内执行 ----------
  frameFor(session: string): Frame { return { id: '', session, root: true }; }

  async frames(): Promise<Frame[]> {
    const out: Frame[] = [];
    for (const session of [this.session, ...this.#children.keys()]) {
      try {
        const { frameTree } = await this.#cdp.send('Page.getFrameTree', {}, session, 3000);
        const walk = (t: any, root: boolean) => {
          out.push({ id: t.frame.id, session, root });
          for (const c of t.childFrames ?? []) walk(c, false);
        };
        walk(frameTree, true);
      } catch { /* 刚被移除 */ }
    }
    return out;
  }

  /** 在隔离环境里调用 pageLib 的函数。 */
  async lib<T = any>(frame: Frame, fn: string, ...args: unknown[]): Promise<T> {
    if (this.dialog) throw new UserError('页面上有弹窗，先处理弹窗');
    if (!frame.id) frame.id = (await this.#cdp.send('Page.getFrameTree', {}, frame.session)).frameTree.frame.id;
    const { executionContextId } = await this.#cdp.send('Page.createIsolatedWorld', { frameId: frame.id, worldName: WORLD }, frame.session);
    const r = await this.#cdp.send('Runtime.evaluate', {
      expression: `(${pageLib})();__th.${fn}(${args.map((a) => JSON.stringify(a)).join(',')})`,
      contextId: executionContextId, returnByValue: true, awaitPromise: true,
    }, frame.session);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }

  async snapshot(max = 24_000): Promise<string> {
    await this.refreshTitle();
    const head = `${this.title || '(无标题)'}\n${this.url}${this.loading ? '（加载中）' : ''}\n`;
    if (this.dialog) return this.redact(`${head}\n弹窗（${this.dialog.type}）：${this.dialog.message}\n用 browser_dialog 处理。`);
    const parts: string[] = [];
    let left = max;
    for (const f of await this.frames()) {
      const main = f.root && f.session === this.session;
      let index = this.#frameIndex.indexOf(f.id);
      if (index < 0) index = this.#frameIndex.push(f.id) - 1;
      try {
        const text = await this.lib<string>(f, 'snapshot', main ? 'e' : `f${index}e`, left);
        if (!text) continue;
        parts.push(main ? text : `--- iframe f${index} ---\n${text}`);
        left -= text.length;
        if (left < 200) break;
      } catch { /* 该 frame 正在跳转 */ }
    }
    return this.redact(`${head}\n${parts.join('\n')}`);
  }

  async #resolve(ref: string): Promise<{ frame: Frame; id: number }> {
    const m = /^(?:f(\d+))?e(\d+)$/.exec(ref.trim());
    if (!m) throw new UserError(`ref 格式不对：${ref}`);
    const frames = await this.frames();
    const frame = m[1] === undefined ? frames.find((f) => f.root && f.session === this.session) : frames.find((f) => f.id === this.#frameIndex[+m[1]!]);
    if (!frame) throw new UserError('元素所在的页面已经变了，请重新 browser_snapshot');
    return { frame, id: +m[2]! };
  }

  /** iframe 在整个页面里的位置。 */
  async #offset(frame: Frame): Promise<{ x: number; y: number }> {
    if (frame.root && frame.session === this.session) return { x: 0, y: 0 };
    const owner = frame.root ? this.#children.get(frame.session)! : frame.session;
    const { backendNodeId } = await this.#cdp.send('DOM.getFrameOwner', { frameId: frame.id }, owner);
    const { model } = await this.#cdp.send('DOM.getBoxModel', { backendNodeId }, owner);
    const at = { x: model.content[0] as number, y: model.content[1] as number };
    // getBoxModel 的坐标以该会话的顶层 frame 为准；会话本身若也是 iframe，再往上加。
    if (owner === this.session) return at;
    const up = await this.#offset({ id: (await this.#cdp.send('Page.getFrameTree', {}, owner)).frameTree.frame.id, session: owner, root: true });
    return { x: at.x + up.x, y: at.y + up.y };
  }

  // ---------- AI 的动作 ----------
  /** 同一标签页的动作排队执行；用户接管时拒绝。 */
  agent<T>(name: string, doing: string, work: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(async () => {
      this.guard();
      this.lastAgent = { name, at: Date.now(), doing };
      this.#changed();
      try {
        const result = await work();
        this.emit('step', { agent: name, doing });
        return result;
      } catch (e: any) {
        this.emit('step', { agent: name, doing, error: e instanceof UserError ? this.redact(e.message) : '出错了' });
        throw e;
      } finally { this.lastAgent = { name, at: Date.now(), doing }; }
    });
    this.#queue = run.catch(() => {});
    return run;
  }
  guard() {
    if (this.#browser.paused) throw new UserError(PAUSED);
    if (this.control === 'human') throw new UserError('用户正在手机上操作这个标签页，AI 已暂停。用 browser_wait_for_user 等用户交还。');
  }

  async settle() {
    await sleep(250);
    for (let i = 0; i < 80 && this.loading && !this.dialog; i++) await sleep(100);
    await sleep(100);
  }

  async navigate(url: string) {
    const target = normalizeUrl(url);
    const r = await this.send('Page.navigate', { url: target }, 30_000);
    if (r.errorText && r.errorText !== 'net::ERR_ABORTED') throw new UserError(`打不开 ${target}：${r.errorText}`);
    await this.settle();
  }
  async history(delta: -1 | 1) {
    const h = await this.send('Page.getNavigationHistory');
    const e = h.entries[h.currentIndex + delta];
    if (e) await this.send('Page.navigateToHistoryEntry', { entryId: e.id });
    return !!e;
  }

  /** 动作可能弹出 alert，那时浏览器要等弹窗关闭才回应，所以不能一直等。 */
  async #orDialog(p: Promise<unknown>) {
    let done!: () => void;
    const dialog = new Promise<void>((r) => { done = r; this.once('dialog', done); });
    p.catch(() => {});
    try { await Promise.race([p, dialog]); } finally { this.off('dialog', done); }
  }

  /** 这个位置是不是跨站 iframe。Chrome 不会把送进那里的触摸变成点击和滚动，要换一种方式。 */
  async #inChild(x: number, y: number): Promise<boolean> {
    for (const session of this.#children.keys()) {
      try {
        const { frameTree } = await this.#cdp.send('Page.getFrameTree', {}, session, 2000);
        const owner = this.#children.get(session)!;
        if (owner !== this.session) continue; // 更里层的都包含在最外层的 iframe 里
        const { backendNodeId } = await this.#cdp.send('DOM.getFrameOwner', { frameId: frameTree.frame.id }, owner);
        const [x1, y1, , , x2, y2] = (await this.#cdp.send('DOM.getBoxModel', { backendNodeId }, owner)).model.content;
        if (x >= x1 && x <= x2 && y >= y1 && y <= y2) return true;
      } catch { /* 看不见的 iframe 没有位置 */ }
    }
    return false;
  }

  #childTouch: { x: number; y: number; lastX: number; lastY: number; moved: boolean } | null = null;
  /** 用户手指的原始触摸。 */
  async touch(type: string, points: { x: number; y: number; id: number }[]) {
    const p = points[0];
    if (type === 'touchStart' && points.length === 1 && p) this.#childTouch = (await this.#inChild(p.x, p.y)) ? { x: p.x, y: p.y, lastX: p.x, lastY: p.y, moved: false } : null;
    const c = this.#childTouch;
    if (!c) return this.#orDialog(this.send('Input.dispatchTouchEvent', { type, touchPoints: points }));
    if (type === 'touchMove' && p) {
      if (!c.moved && Math.hypot(p.x - c.x, p.y - c.y) < 10) return;
      c.moved = true;
      await this.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: c.x, y: c.y, deltaX: c.lastX - p.x, deltaY: c.lastY - p.y });
      c.lastX = p.x; c.lastY = p.y;
    } else if (!points.length) {
      this.#childTouch = null;
      if (type === 'touchEnd' && !c.moved) await this.#orDialog(this.send('Input.synthesizeTapGesture', { x: c.x, y: c.y }));
    }
  }

  async tapAt(x: number, y: number) {
    if (this.mode === 'phone' && (await this.#inChild(x, y))) {
      await this.#orDialog(this.send('Input.synthesizeTapGesture', { x, y }));
    } else if (this.mode === 'phone') {
      await this.#orDialog(this.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
        .then(() => this.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })));
    } else {
      const e = { x, y, button: 'left', clickCount: 1 };
      await this.#orDialog(this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
        .then(() => this.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...e }))
        .then(() => this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...e })));
    }
  }

  /** 元素的名字；不给 ref 时，是按回车会触发的提交按钮。 */
  async label(ref?: string, submit = false): Promise<string> {
    if (!ref) {
      for (const f of await this.frames()) { const s = await this.lib<string>(f, 'label').catch(() => ''); if (s) return this.redact(s); }
      return '';
    }
    const { frame, id } = await this.#resolve(ref);
    return this.redact(await this.lib<string>(frame, 'label', id, submit));
  }

  async labelAt(x: number, y: number): Promise<string> {
    return this.redact(await this.lib<string>(this.frameFor(this.session), 'labelAt', x, y).catch(() => ''));
  }
  async isSelect(ref: string): Promise<boolean> {
    const { frame, id } = await this.#resolve(ref);
    return this.lib(frame, 'isSelect', id);
  }

  async #spot(ref: string, scroll = true): Promise<{ x: number; y: number }> {
    const { frame, id } = await this.#resolve(ref);
    const spot = await this.lib(frame, 'locate', id, scroll);
    if (spot.error === 'stale') throw new UserError('这个元素已经不在页面上了，请重新 browser_snapshot');
    if (spot.error === 'hidden') throw new UserError('这个元素现在不可见');
    if (spot.error) throw new UserError(`元素被 ${this.redact(spot.by)} 挡住了，先关掉它`);
    const o = await this.#offset(frame);
    return { x: spot.x + o.x, y: spot.y + o.y };
  }
  async click(at: string | { x: number; y: number }, double = false) {
    const p = typeof at === 'string' ? await this.#spot(at) : at;
    this.guard();
    this.chooser = null;
    if (double) {
      await this.#mouse('mouseMoved', p);
      await this.#orDialog((async () => { for (const clickCount of [1, 2]) for (const t of ['mousePressed', 'mouseReleased']) await this.#mouse(t, p, { button: 'left', clickCount }); })());
    } else await this.tapAt(p.x, p.y);
    this.emit('pointer', p.x, p.y);
    await this.settle();
  }
  #mouse(type: string, p: { x: number; y: number }, more: object = {}) { return this.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, ...more }); }

  async hover(ref: string) {
    const p = await this.#spot(ref);
    this.guard();
    await this.#mouse('mouseMoved', p);
    this.emit('pointer', p.x, p.y);
    await this.settle();
  }

  /** 先按鼠标方式拖；网页用的是浏览器自带拖放时，改用对应的事件。 */
  async drag(from: string, to: string) {
    await this.#spot(to);
    const a = await this.#spot(from);
    const b = await this.#spot(to, false);
    const m = this.metrics();
    if (b.x < 0 || b.y < 0 || b.x > m.width || b.y > m.height) throw new UserError('两个元素离得太远，不能同时显示在屏幕上。用 browser_emulate 把窗口调大再试');
    this.guard();
    let data: any = null;
    const caught = (e: any) => { data = e.data; };
    const event = `${this.session}:Input.dragIntercepted`;
    this.#cdp.on(event, caught);
    await this.send('Input.setInterceptDrags', { enabled: true });
    try {
      await this.#mouse('mouseMoved', a);
      await this.#mouse('mousePressed', a, { button: 'left', buttons: 1, clickCount: 1 });
      for (let i = 1; i <= 8 && !data; i++) {
        await this.#mouse('mouseMoved', { x: a.x + ((b.x - a.x) * i) / 8, y: a.y + ((b.y - a.y) * i) / 8 }, { button: 'left', buttons: 1 });
        await sleep(20);
      }
      if (data) for (const type of ['dragEnter', 'dragOver', 'drop']) await this.send('Input.dispatchDragEvent', { type, x: b.x, y: b.y, data });
      await this.#mouse('mouseReleased', b, { button: 'left', clickCount: 1 });
    } finally {
      this.#cdp.off(event, caught);
      await this.send('Input.setInterceptDrags', { enabled: false }).catch(() => {});
    }
    await this.settle();
  }

  async type(ref: string, text: string, clear: boolean, submit: boolean) {
    const { frame, id } = await this.#resolve(ref);
    const r = await this.lib(frame, 'focusForTyping', id, clear);
    if (r === 'stale') throw new UserError('这个元素已经不在页面上了，请重新 browser_snapshot');
    if (r !== 'ok') throw new UserError('这个元素不能输入文字');
    this.guard();
    if (text) await this.insertText(text);
    else if (clear) await this.key('Backspace');
    if (submit) await this.key('Enter');
    await this.settle();
  }
  async choose(ref: string, value: string) {
    const { frame, id } = await this.#resolve(ref);
    const r = await this.lib(frame, 'choose', id, value);
    if (r !== 'ok') throw new UserError(({ stale: '元素已经不在页面上', 'not-select': '这不是下拉框', 'no-option': '没有这个选项' } as any)[r]);
    await this.settle();
  }

  insertText(text: string) { return this.#orDialog(this.send('Input.insertText', { text })); }

  async key(combo: string) {
    const parts = combo.split('+');
    const name = parts.pop() || '+';
    const mods = parts.map((p) => p.toLowerCase());
    const modifiers = (mods.includes('alt') ? 1 : 0) | (mods.includes('control') || mods.includes('ctrl') ? 2 : 0) | (mods.includes('meta') || mods.includes('cmd') ? 4 : 0) | (mods.includes('shift') ? 8 : 0);
    const special: Record<string, [number, string?]> = {
      Enter: [13, '\r'], Tab: [9], Backspace: [8], Delete: [46], Escape: [27], ArrowLeft: [37], ArrowUp: [38], ArrowRight: [39], ArrowDown: [40],
      Home: [36], End: [35], PageUp: [33], PageDown: [34], Space: [32, ' '],
    };
    const s = special[name];
    if (!s && [...name].length !== 1) throw new UserError(`不认识的按键：${name}`);
    const code = s ? name : /[a-z]/i.test(name) ? `Key${name.toUpperCase()}` : /\d/.test(name) ? `Digit${name}` : '';
    const text = modifiers & 7 ? undefined : s ? s[1] : name;
    const e = { key: name === 'Space' ? ' ' : name, code, windowsVirtualKeyCode: s ? s[0] : name.toUpperCase().charCodeAt(0), modifiers };
    const commands = modifiers & 4 && /^[acvxz]$/i.test(name) ? [{ a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo' }[name.toLowerCase()]!] : undefined;
    await this.#orDialog(this.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...e, text, commands })
      .then(() => this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...e })));
  }

  async scroll(dy: number, dx = 0) {
    const m = this.metrics();
    await this.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: m.width / 2, y: m.height / 2, deltaX: dx, deltaY: dy });
    await sleep(300);
  }

  async handleDialog(accept: boolean, text?: string) {
    if (!this.dialog) throw new UserError('现在没有弹窗');
    await this.send('Page.handleJavaScriptDialog', { accept, promptText: text });
    this.dialog = null;
    this.#changed();
  }

  /** 用户的密码还在页面上时，AI 不能执行脚本；密码以明文显示时，也不能截图。 */
  async secretState() {
    const all = { present: false, exposed: false };
    for (const f of await this.frames()) {
      // 读不到就按"有密码"处理。
      const s = await this.lib(f, 'secretState').catch(() => (f.root ? { present: true, exposed: true } : { present: false, exposed: false }));
      all.present ||= s.present;
      all.exposed ||= s.exposed;
    }
    return all;
  }

  async evaluate(expression: string): Promise<string> {
    if (this.dialog) throw new UserError('页面上有弹窗，先用 browser_dialog 处理');
    if ((await this.secretState()).present) throw new UserError('页面上有用户的密码，暂时不能执行脚本。先提交登录或离开这个页面。');
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true, replMode: true }, 20_000);
    if (r.exceptionDetails) throw new UserError(this.redact(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text));
    return this.redact(r.result.type === 'undefined' ? 'undefined' : JSON.stringify(r.result.value ?? r.result.description ?? null, null, 1)).slice(0, 20_000);
  }

  // ---------- 填密码 ----------
  async fill(origins: string[], username: string, password: string): Promise<{ username: boolean; password: boolean }> {
    let reason = 'none';
    for (const f of await this.frames()) {
      const r = await this.lib(f, 'fill', origins, username, password).catch(() => ({ error: 'none' }));
      if (!r.error) {
        if (r.password) this.keepSecret(password);
        return r;
      }
      if (r.error === 'many') reason = 'many';
    }
    throw new UserError(reason === 'many' ? '页面上有多个密码框（像是注册或改密码），不自动填写' : '没有在页面上找到属于这个网站的登录框');
  }

  /** 填动态验证码。返回 false 表示页面上没有验证码框。 */
  async fillCode(origins: string[], code: string): Promise<boolean> {
    for (const f of await this.frames()) if ((await this.lib(f, 'fillCode', origins, code).catch(() => 'none')) === 'ok') { this.keepSecret(code); return true; }
    return false;
  }

  setControl(control: 'agent' | 'human') {
    if (control === this.control) return;
    this.control = control;
    if (control === 'agent') { this.redact(''); this.#lastUser = null; }
    this.#changed();
  }

  async close() { await this.#cdp.send('Target.closeTarget', { targetId: this.targetId }); }
}

export class Browser extends EventEmitter {
  cdp!: Cdp;
  tabs = new Map<string, Tab>();
  downloads: Download[] = [];
  #store: Store;
  #version = '';
  #seq = 0;
  #closing = false;
  #restoring = false;
  #waiters = new Map<string, (t: Tab) => void>();

  constructor(store: Store) { super(); this.setMaxListeners(0); this.#store = store; }

  get paused() { return this.#store.data.paused; }
  get phone() { return this.#store.data.phone; }

  async start() {
    if (!existsSync(config.chrome)) throw new Error(`找不到 Chrome：${config.chrome}`);
    this.cdp = Cdp.launch(config.chrome, [
      '--headless=new', `--user-data-dir=${config.profile}`, '--no-first-run', '--no-default-browser-check',
      '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
      '--hide-crash-restore-bubble',
      // 实时画面按窗口的真实像素输出；不加这个，手机高清屏上的字会发糊。
      '--force-device-scale-factor=2', ...(config.mockKeychain ? ['--use-mock-keychain'] : []), 'about:blank',
    ]);
    this.cdp.once('close', () => { this.tabs.clear(); if (!this.#closing) this.emit('crash'); });
    this.#version = (await this.cdp.send('Browser.getVersion')).product.split('/')[1];
    await this.#allowDownloads();
    this.#watchDownloads();

    this.cdp.on(':Target.attachedToTarget', (e) => this.#attached(e));
    this.cdp.on(':Target.targetInfoChanged', ({ targetInfo }) => {
      const t = this.tabs.get(targetInfo.targetId);
      if (t && t.title !== targetInfo.title) { t.title = targetInfo.title; this.emit('tabs'); }
    });
    this.cdp.on(':Target.targetDestroyed', ({ targetId }) => {
      const t = this.tabs.get(targetId);
      if (!t) return;
      this.tabs.delete(targetId);
      if (t.context && !this.list().some((x) => x.context === t.context)) this.cdp.send('Target.disposeBrowserContext', { browserContextId: t.context }).catch(() => {});
      t.emit('closed');
      this.emit('closed', t);
      this.saveTabs();
      this.emit('tabs');
    });
    await this.cdp.send('Target.setDiscoverTargets', { discover: true });
    // 最初的空白窗口留着不关，否则没有标签页时 Chrome 会退出；它不出现在列表里。
    const initial = (await this.cdp.send('Target.getTargets')).targetInfos.filter((t: any) => t.type === 'page');
    for (const t of initial) this.#hidden.add(t.targetId);
    await this.cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: 'page', exclude: false }, { exclude: true }] });

    this.#restoring = true;
    for (const s of this.#store.data.tabs.slice(0, 20)) await this.open(s.url, s.mode, false).catch(() => {});
    this.#restoring = false;
    this.saveTabs();
    this.emit('tabs');
  }
  #hidden = new Set<string>();

  async #attached(e: any) {
    const { sessionId, targetInfo, waitingForDebugger } = e;
    if (targetInfo.type !== 'page') return;
    if (this.#hidden.has(targetInfo.targetId)) { this.cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {}); return; }
    const tab = new Tab(this, `t${++this.#seq}`, targetInfo.targetId, sessionId);
    const opener = targetInfo.openerId && this.tabs.get(targetInfo.openerId);
    if (opener) { tab.mode = opener.mode; tab.control = opener.control; tab.lastAgent = opener.lastAgent; tab.owner = opener.owner; tab.context = opener.context; }
    tab.url = targetInfo.url || 'about:blank';
    tab.on('change', () => { this.saveTabs(); this.emit('tabs'); });
    this.tabs.set(targetInfo.targetId, tab);
    try { await tab.init(waitingForDebugger); } catch { return; }
    this.#ready.add(tab);
    this.#waiters.get(targetInfo.targetId)?.(tab);
    this.emit('opened', tab, opener || null);
    this.emit('tabs');
  }

  #allowDownloads(browserContextId?: string) {
    return this.cdp.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: config.downloads, eventsEnabled: true, ...(browserContextId && { browserContextId }) });
  }
  #watchDownloads() {
    this.cdp.on(':Browser.downloadWillBegin', (e) => {
      const tab = this.list().find((t) => t.targetId === e.frameId);
      this.downloads.push({ id: e.guid, name: safeName(e.suggestedFilename), path: join(config.downloads, e.guid), url: /^https?:/.test(e.url) ? e.url : '', tab: tab?.id ?? '', state: 'running', received: 0, total: 0, at: Date.now() });
      if (this.downloads.length > 100) this.downloads.shift();
      tab?.emit('notice', `正在下载 ${safeName(e.suggestedFilename)}`);
      this.emit('tabs');
    });
    this.cdp.on(':Browser.downloadProgress', (e) => {
      const d = this.downloads.find((x) => x.id === e.guid);
      if (!d || d.state !== 'running') return;
      d.received = e.receivedBytes;
      d.total = e.totalBytes;
      if (e.state === 'inProgress') return;
      if (e.state === 'completed') {
        try { const to = freePath(d.name); renameSync(d.path, to); d.path = to; d.name = basename(to); d.state = 'done'; } catch { d.state = 'failed'; }
      } else { d.state = 'failed'; rmSync(d.path, { force: true }); }
      this.emit('tabs');
    });
  }
  /** 把服务自己生成的文件（例如 PDF）也放进下载列表。 */
  addDownload(name: string, tab: Tab, save: (path: string) => number): Download {
    const path = freePath(safeName(name));
    const size = save(path);
    const d: Download = { id: crypto.randomUUID(), name: basename(path), path, url: '', tab: tab.id, state: 'done', received: size, total: size, at: Date.now() };
    this.downloads.push(d);
    this.emit('tabs');
    return d;
  }

  async open(url: string, mode: Mode = 'phone', wait = true, opts: { private?: boolean; owner?: string } = {}): Promise<Tab> {
    const target = normalizeUrl(url);
    let context = '';
    if (opts.private) {
      context = (await this.cdp.send('Target.createBrowserContext', { disposeOnDetach: true })).browserContextId;
      await this.#allowDownloads(context);
    }
    // 每个标签页用自己的窗口，这样同时开多个也都会持续更新画面。
    const { targetId } = await this.cdp.send('Target.createTarget', { url: 'about:blank', newWindow: true, ...(context && { browserContextId: context }) });
    const tab = await new Promise<Tab>((resolve, reject) => {
      const timer = setTimeout(() => { this.#waiters.delete(targetId); reject(new Error('打开标签页超时')); }, 10_000);
      const done = (t: Tab) => { clearTimeout(timer); this.#waiters.delete(targetId); resolve(t); };
      this.#waiters.set(targetId, done);
      const early = this.tabs.get(targetId);
      if (early && this.#ready.has(early)) done(early);
    });
    tab.context = context;
    tab.owner = opts.owner ?? '';
    if (mode !== 'phone') { tab.mode = mode; await tab.applyMode(); }
    if (target !== 'about:blank') {
      if (wait) await tab.navigate(target);
      else tab.send('Page.navigate', { url: target }).catch(() => {});
    }
    return tab;
  }
  #ready = new WeakSet<Tab>();

  get(id: string): Tab {
    const t = [...this.tabs.values()].find((x) => x.id === id);
    if (!t) throw new UserError(`没有标签页 ${id}，用 browser_tabs 查看现有的`);
    return t;
  }
  list() { return [...this.tabs.values()]; }

  async setPhone(width: number, height: number, dpr: number, current?: Tab) {
    const next = { width: clamp(width, 280, 1400), height: clamp(height, 280, 1600), dpr: Math.min(2, Math.max(1, dpr)) };
    const cur = this.phone;
    if (next.width === cur.width && next.height === cur.height && next.dpr === cur.dpr) return;
    this.#store.data.phone = next;
    this.#store.save();
    // 正在看的标签页要等它生效；其他的在后台更新，不拖慢这一次。
    for (const t of this.list()) if (t.mode === 'phone') { const p = t.applyMode().catch(() => {}); if (t === current) await p; }
  }

  userAgent(mode: Mode) {
    const major = this.#version.split('.')[0]!;
    const brands = [{ brand: 'Chromium', version: major }, { brand: 'Google Chrome', version: major }, { brand: 'Not?A_Brand', version: '99' }];
    const phone = mode === 'phone';
    return {
      userAgent: phone
        ? `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Mobile Safari/537.36`
        : `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
      platform: phone ? 'Linux armv8l' : 'MacIntel',
      userAgentMetadata: {
        brands, fullVersionList: brands, platform: phone ? 'Android' : 'macOS', platformVersion: phone ? '15.0.0' : '15.0.0',
        architecture: phone ? '' : 'arm', model: phone ? 'K' : '', mobile: phone,
      },
    };
  }

  #saveTimer: NodeJS.Timeout | null = null;
  saveTabs() {
    if (this.#restoring || this.#closing || this.#saveTimer) return;
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = null;
      if (this.#closing || this.cdp.closed) return;
      const tabs = this.list().filter((t) => !t.context && /^https?:/.test(t.url)).map((t) => ({ url: t.url, mode: t.mode }));
      if (JSON.stringify(tabs) === JSON.stringify(this.#store.data.tabs)) return;
      this.#store.data.tabs = tabs;
      this.#store.save();
    }, 1000);
  }

  async stop() {
    this.#closing = true;
    if (this.#saveTimer) clearTimeout(this.#saveTimer);
    if (this.cdp.closed) return;
    const gone = new Promise<void>((r) => this.cdp.child.once('exit', () => r()));
    this.cdp.send('Browser.close').catch(() => {});
    await Promise.race([gone, sleep(5000)]);
    if (this.cdp.child.exitCode === null) this.cdp.child.kill();
  }
}

const clamp = (n: number, lo: number, hi: number) => Math.round(Math.min(hi, Math.max(lo, n)));

/** 网页给的文件名不可信：只留最后一段，去掉特殊字符。 */
export const safeName = (s: string) => basename(s.replaceAll('\\', '/')).replace(/[\x00-\x1f/:]/g, '_').replace(/^\.+/, '').slice(-120) || 'download';
function freePath(name: string) {
  const ext = extname(name), stem = name.slice(0, name.length - ext.length);
  for (let i = 0; ; i++) { const p = join(config.downloads, i ? `${stem} (${i})${ext}` : name); if (!existsSync(p)) return p; }
}
