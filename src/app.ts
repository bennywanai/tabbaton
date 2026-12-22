import { randomInt, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as webpush from 'web-push';
import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { Activity } from './activity.ts';
import { Browser, UserError, type Captured, type Tab } from './browser.ts';
import { hash, newId, newToken, Store, type Agent, type Device, type Rules } from './store.ts';
import { parseTotp, totp } from './totp.ts';
import { loginOrigin, sameLogin, Vault, type Entry } from './vault.ts';

export type Request = {
  id: string;
  /** handoff：请用户动手；login：想用保存的账号登录；unlock：密码库锁着；ask：问一个问题；site：想用某个网站；confirm：想点重要按钮；upload：想上传电脑里的文件。 */
  kind: 'handoff' | 'login' | 'unlock' | 'ask' | 'site' | 'confirm' | 'upload';
  tab: string;
  agent: string;
  agentId: string;
  reason: string;
  origin: string;
  entryId?: string;
  username?: string;
  /** 同一件事的标识：同意后，AI 用同样的参数再来一次就能通过。 */
  key?: string;
  options?: string[];
  reply?: string;
  read?: boolean;
  status: 'pending' | 'done' | 'declined';
  createdAt: number;
};

const GRANT_MS = 5 * 60_000;
const AGENT_BUSY_MS = 15_000;
const RELEASE_MS = 60_000;
const WAIT_MS = 50_000;
/** 点了可能收不回来的按钮。 */
const RISKY = /付款|支付|购买|下单|结算|转账|汇款|提现|充值|删除|移除|注销|清空|发布|发送|发表|提交订单|確認付款|刪除|發佈|發送|\b(pay|buy|purchase|check\s?out|place order|order now|subscribe|transfer|withdraw|delete|remove|erase|publish|post|send|tweet|donate)\b/i;

/** 把浏览器、密码库、手机和 AI 连在一起的规则都在这里。 */
export class App extends EventEmitter {
  store = new Store();
  browser = new Browser(this.store);
  vault = new Vault(this.store);
  requests = new Map<string, Request>();
  activity = new Activity();
  /** 用户给 AI 的留言，跟着下一次工具结果送到。 */
  #notes = new Map<string, string[]>();
  offers = new Map<string, Captured>(); // 标签页 → 登录后可以保存的账号
  #grants = new Map<string, number>();
  #pair: { code: string; expires: number; tries: number } | null = null;
  #releaseTimers = new Map<string, NodeJS.Timeout>();
  /** 由手机端实现：有没有亮着屏幕的手机，以及某个标签页有没有人在看。 */
  phoneVisible = () => false;
  viewers = (_tab: string) => 0;

  constructor() {
    super();
    this.setMaxListeners(0);
    this.browser.on('tabs', () => this.changed());
    this.browser.on('opened', (tab: Tab) => {
      tab.on('step', (s) => this.#record(tab, s));
      tab.on('captured', (c: Captured) => { tab.captured = null; this.#offer(tab, c); });
    });
    this.browser.on('closed', (tab: Tab) => {
      this.offers.delete(tab.id);
      this.#notes.delete(tab.id);
      for (const r of this.requests.values()) if (r.tab === tab.id && r.status === 'pending') this.#finish(r, 'declined');
    });
  }

  changed() { this.emit('state'); }

  // ---------- 用户定的规则 ----------
  get rules() { return this.store.data.rules; }
  setRules(r: Partial<Rules>) { Object.assign(this.store.data.rules, r); this.store.save(); this.changed(); }
  pause(on: boolean) { this.store.data.paused = on; this.store.save(); this.changed(); }

  /** AI 能不能用这个标签页。 */
  tabFor(agent: Agent, id: string): Tab {
    const t = this.browser.get(id);
    if (this.rules.ownTabs && t.owner !== agent.id) throw new UserError(`没有标签页 ${id}。用户只允许你用自己打开的标签页，请用 browser_open 打开`);
    return t;
  }
  /** 现在能不能用这个网站：ok、禁用、还没问过。 */
  siteState(agent: Agent, url: string): 'ok' | 'blocked' | 'ask' {
    const host = siteOf(url);
    if (!host) return 'ok';
    if (this.rules.blocked.some((b) => host === b || host.endsWith(`.${b}`))) return 'blocked';
    if (!this.rules.askSites || /^(localhost|127\.0\.0\.1|\[::1\]|.*\.(localhost|test))$/.test(host)) return 'ok';
    return agent.sites?.includes(host) ? 'ok' : 'ask';
  }
  async site(agent: Agent, url: string) {
    const s = this.siteState(agent, url);
    if (s === 'blocked') throw new UserError(`用户不允许 AI 使用 ${siteOf(url)}`);
    if (s === 'ask') await this.#approve({ kind: 'site', tab: '', agent: agent.name, agentId: agent.id, reason: '', origin: originOf(url), key: siteOf(url) });
  }
  async risky(tab: Tab, agent: Agent, label: string) {
    if (!this.rules.confirmRisky || !RISKY.test(label)) return;
    tab.guard();
    await this.#approve({ kind: 'confirm', tab: tab.id, agent: agent.name, agentId: agent.id, reason: label.slice(0, 80), origin: originOf(tab.url), key: label });
  }
  async upload(tab: Tab, agent: Agent, paths: string[]) {
    tab.guard();
    for (const p of paths) {
      if (!isAbsolute(p)) throw new UserError(`要用完整路径：${p}`);
      if (!statSync(p, { throwIfNoEntry: false })?.isFile()) throw new UserError(`没有这个文件：${p}`);
    }
    await this.#approve({ kind: 'upload', tab: tab.id, agent: agent.name, agentId: agent.id, reason: paths.join('\n'), origin: originOf(tab.url), key: `${originOf(tab.url)}\n${paths.join('\n')}` });
  }
  /** 等用户在手机上同意。没等到时让 AI 稍后再试；用户后来同意了，下一次直接通过。 */
  async #approve(r: Omit<Request, 'id' | 'status' | 'createdAt'>) {
    const key = [r.kind, r.tab, r.agentId, r.key].join('|');
    if ((this.#grants.get(key) ?? 0) < Date.now()) {
      const done = await this.wait(this.#ask(r), WAIT_MS);
      if (done.status === 'declined') throw new UserError('用户拒绝了。不要换别的方式去做这件事，在对话里问用户接下来怎么办。');
      if (done.status === 'pending') throw new UserError('还在等用户在手机上同意。稍后用同样的参数再调用一次。');
    }
    this.#grants.delete(key); // 只管这一次
  }

  // ---------- 留言与操作记录 ----------
  note(tab: Tab, text: string) {
    const list = this.#notes.get(tab.id) ?? [];
    list.push(text);
    this.#notes.set(tab.id, list.slice(-20));
    this.changed();
  }
  notes(tabId: string) { return this.#notes.get(tabId)?.length ?? 0; }
  takeNotes(tabId: string): string[] {
    const list = this.#notes.get(tabId) ?? [];
    if (this.#notes.delete(tabId)) this.changed();
    return list;
  }
  #record(tab: Tab, s: { agent: string; doing: string; error?: string }) {
    // 隐私标签页只记有过操作，不记网站、内容和截图
    if (tab.context) return void this.activity.add({ agent: s.agent, doing: '操作网页', tab: tab.id, site: '隐私标签页' });
    const step = this.activity.add({ ...s, tab: tab.id, site: siteOf(tab.url) });
    if (s.doing.startsWith('查看') || s.doing === '等待' || tab.dialog) return;
    (async () => {
      if ((await tab.secretState()).exposed) return;
      const jpeg = await tab.screenshot(50, tab.mode === 'phone' ? 0.6 : 0.4);
      if (tab.control === 'agent') this.activity.attach(step, jpeg);
    })().catch(() => {});
  }

  // ---------- 接管与交还 ----------
  /** 用户开始操作。AI 正忙时要先明确点"接管"，避免误触打断。 */
  touch(tab: Tab) {
    if (tab.control === 'human') return;
    const busy = tab.lastAgent && Date.now() - tab.lastAgent.at < AGENT_BUSY_MS;
    if (busy && !this.pendingFor(tab.id, 'handoff').length) throw new UserError('busy');
    tab.setControl('human');
  }
  take(tab: Tab) { tab.setControl('human'); }
  giveBack(tab: Tab) {
    if (tab.captured) { const c = tab.captured; tab.captured = null; this.#offer(tab, c); }
    for (const r of this.pendingFor(tab.id, 'handoff')) this.#finish(r, 'done');
    tab.setControl('agent');
    this.changed();
  }
  /** 手机断开一分钟后自动交还，免得 AI 一直等；还有交接任务时不自动交还。 */
  viewersChanged(tabId: string) {
    clearTimeout(this.#releaseTimers.get(tabId));
    this.#releaseTimers.delete(tabId);
    if (this.viewers(tabId) > 0) return;
    this.#releaseTimers.set(tabId, setTimeout(() => {
      this.#releaseTimers.delete(tabId);
      const tab = this.browser.list().find((t) => t.id === tabId);
      if (tab?.control === 'human' && !this.viewers(tabId) && !this.pendingFor(tabId, 'handoff').length) this.giveBack(tab);
    }, RELEASE_MS).unref());
  }

  // ---------- 请求 ----------
  pendingFor(tab: string, kind?: Request['kind']) {
    return [...this.requests.values()].filter((r) => r.tab === tab && r.status === 'pending' && (!kind || r.kind === kind));
  }
  /** 用户已经回答、但 AI 还没看到的提问。 */
  answered(tab: string, agentId: string) { return [...this.requests.values()].find((r) => r.tab === tab && r.kind === 'ask' && r.agentId === agentId && r.status !== 'pending' && !r.read); }
  ask(tab: Tab, agent: Agent, question: string, options: string[]) {
    return this.#ask({ kind: 'ask', tab: tab.id, agent: agent.name, agentId: agent.id, reason: question, origin: originOf(tab.url), options, key: question });
  }
  pending() { return [...this.requests.values()].filter((r) => r.status === 'pending'); }

  #ask(r: Omit<Request, 'id' | 'status' | 'createdAt'>): Request {
    const same = this.pendingFor(r.tab, r.kind).find((x) => x.agentId === r.agentId && x.entryId === r.entryId && x.key === r.key);
    if (same) { same.reason = r.reason; return same; }
    const req: Request = { ...r, id: newId(), status: 'pending', createdAt: Date.now() };
    this.requests.set(req.id, req);
    for (const [id, old] of this.requests) if (old.status !== 'pending' && Date.now() - old.createdAt > 3_600_000) this.requests.delete(id);
    this.changed();
    const host = hostOf(r.origin);
    const body = { handoff: r.reason, login: `想登录 ${host}（${r.username}）`, unlock: `想登录 ${host}，需要解锁密码库`,
      ask: r.reason, site: `想使用 ${host}`, confirm: `想在 ${host} 点“${r.reason}”`, upload: `想上传文件到 ${host}` }[r.kind];
    this.#push(`${r.agent} 需要你`, body, r.tab ? `/#tab=${r.tab}` : '/');
    return req;
  }
  #finish(r: Request, status: 'done' | 'declined') {
    r.status = status;
    this.emit(`request:${r.id}`);
    this.changed();
  }
  wait(r: Request, ms: number): Promise<Request> {
    if (r.status !== 'pending') return Promise.resolve(r);
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); this.off(`request:${r.id}`, done); resolve(r); };
      const timer = setTimeout(done, ms);
      this.once(`request:${r.id}`, done);
    });
  }

  handoff(tab: Tab, agent: Agent, reason: string) {
    return this.#ask({ kind: 'handoff', tab: tab.id, agent: agent.name, agentId: agent.id, reason, origin: originOf(tab.url) });
  }

  answer(id: string, ok: boolean, remember = false, reply = '') {
    const r = this.requests.get(id);
    if (!r || r.status !== 'pending') return;
    if (ok && r.kind === 'login') {
      this.#grants.set(this.#grantKey(r.tab, r.entryId!, r.agentId), Date.now() + GRANT_MS);
      if (remember) this.vault.setAllowed(r.entryId!, r.agentId, true);
    }
    if (ok && r.kind === 'ask') r.reply = reply;
    if (ok && r.kind === 'site') {
      const a = this.store.data.agents.find((x) => x.id === r.agentId);
      if (a && !a.sites?.includes(r.key!)) { (a.sites ??= []).push(r.key!); this.store.save(); }
    }
    if (ok && ['site', 'confirm', 'upload'].includes(r.kind)) this.#grants.set([r.kind, r.tab, r.agentId, r.key].join('|'), Date.now() + GRANT_MS);
    this.#finish(r, ok ? 'done' : 'declined');
  }
  #grantKey = (tab: string, entry: string, agent: string) => `${tab}|${entry}|${agent}`;

  async unlock(password: string) {
    await this.vault.unlock(password);
    for (const r of this.pending()) if (r.kind === 'unlock') this.#finish(r, 'done');
    this.changed();
  }

  // ---------- 用保存的账号登录 ----------
  /** 返回给 AI 的结果里只有用户名，永远没有密码。 */
  async login(tab: Tab, agent: Agent, username: string | undefined, submit: boolean, waitMs: number): Promise<string> {
    tab.guard();
    const origin = loginOrigin(tab.url);
    if (!origin) throw new UserError('这个页面不能用保存的账号登录（需要 https 或本机开发地址）');
    if (!this.vault.exists) throw new UserError('用户还没有设置密码库，请用 browser_handoff 让用户自己登录');
    const until = Date.now() + waitMs;

    if (!this.vault.unlocked) {
      const r = await this.wait(this.#ask({ kind: 'unlock', tab: tab.id, agent: agent.name, agentId: agent.id, reason: '', origin }), waitMs);
      if (r.status === 'declined') throw new UserError('用户拒绝了');
      if (r.status === 'pending') return '还在等用户在手机上解锁密码库。稍后用同样的参数再调用一次 browser_login。';
    }
    const all = this.vault.forOrigin(origin);
    if (!all.length) throw new UserError(`没有保存 ${hostOf(origin)} 的账号，请用 browser_handoff 让用户自己登录`);
    const matches = username ? all.filter((e) => e.username === username) : all;
    if (matches.length !== 1) throw new UserError(`${matches.length ? '有多个账号，请用 username 指定' : '没有这个用户名'}：${all.map((e) => e.username).join('、')}`);
    const entry = matches[0]!;

    const key = this.#grantKey(tab.id, entry.id, agent.id);
    if (!entry.allow.includes(agent.id) && (this.#grants.get(key) ?? 0) < Date.now()) {
      const r = await this.wait(this.#ask({ kind: 'login', tab: tab.id, agent: agent.name, agentId: agent.id, reason: '', origin, entryId: entry.id, username: entry.username }), Math.max(1000, until - Date.now()));
      if (r.status === 'declined') throw new UserError('用户拒绝了这次登录');
      if (r.status === 'pending') return '还在等用户在手机上同意。稍后用同样的参数再调用一次 browser_login。';
    }
    return tab.agent(agent.name, `登录 ${hostOf(origin)}`, async () => {
      const done = await this.fill(tab, entry).catch((e) => { if (!entry.totp) throw e; return { username: false, password: false, why: e as Error }; });
      const code = !!entry.totp && await this.fillCode(tab, entry);
      if ('why' in done && !code) throw done.why;
      if (code && !done.password) {
        if (submit) { await tab.key('Enter'); await tab.settle(); }
        return `已填入 ${entry.username} 的动态验证码${submit ? '并提交' : ''}。`;
      }
      if (submit) { await tab.key('Enter'); await tab.settle(); }
      return `已填入 ${entry.username} 的${done.username ? '用户名' : ''}${done.username && done.password ? '和' : ''}${done.password ? '密码' : ''}${submit ? '并提交' : ''}。${done.password ? '' : '这一步只有用户名，出现密码框后再调用一次 browser_login。'}`;
    });
  }

  fill(tab: Tab, e: Pick<Entry, 'origin' | 'username' | 'password'>) {
    const host = e.origin.replace('://www.', '://');
    return tab.fill([host, host.replace('://', '://www.')], e.username, e.password);
  }

  fillCode(tab: Tab, e: Entry): Promise<boolean> {
    if (!e.totp) return Promise.resolve(false);
    const host = e.origin.replace('://www.', '://');
    return tab.fillCode([host, host.replace('://', '://www.')], totp(parseTotp(e.totp)));
  }

  #offer(tab: Tab, c: Captured) {
    if (!loginOrigin(c.origin)) return;
    if (this.vault.unlocked) {
      const old = this.vault.forOrigin(c.origin).find((e) => e.username === c.username);
      if (old?.password === c.password) return;
    }
    this.offers.set(tab.id, c);
    setTimeout(() => { if (this.offers.get(tab.id) === c) { this.offers.delete(tab.id); this.changed(); } }, GRANT_MS).unref();
    this.changed();
  }

  // ---------- 配对 ----------
  newPairCode() {
    const code = String(randomInt(0, 1e8)).padStart(8, '0');
    this.#pair = { code, expires: Date.now() + 10 * 60_000, tries: 0 };
    return code;
  }
  /** 设置过密码库后，新手机除了配对码还必须知道主密码：能用终端的 AI 拿到配对码也没用。 */
  async pair(code: string, name: string, master: string | undefined): Promise<{ token: string } | { needMaster: true }> {
    const p = this.#pair;
    if (!p || p.expires < Date.now()) throw new UserError('配对码已过期，请在电脑上重新生成');
    if (++p.tries > 8) { this.#pair = null; throw new UserError('输错次数太多，请重新生成配对码'); }
    if (!equal(code.replace(/\D/g, ''), p.code)) throw new UserError('配对码不对');
    if (this.vault.exists) {
      if (!master) { p.tries--; return { needMaster: true }; }
      await this.vault.verify(master);
      if (this.#pair !== p) throw new UserError('配对码已经用过了');
    }
    this.#pair = null;
    const token = newToken();
    const d: Device = { id: newId(), name: name.slice(0, 40) || '手机', tokenHash: hash(token), createdAt: Date.now(), lastSeen: Date.now() };
    this.#push('有新手机配对成功', `${d.name} 现在可以控制浏览器。如果不是你，请在设置里移除。`, '/#settings');
    this.store.data.devices.push(d);
    this.store.save();
    return { token };
  }
  device(token: string | undefined) {
    const h = token && hash(token);
    return h ? this.store.data.devices.find((d) => d.tokenHash === h) : undefined;
  }
  removeDevice(id: string) {
    this.store.data.devices = this.store.data.devices.filter((d) => d.id !== id);
    this.store.save();
    this.emit('device-removed', id);
  }

  // ---------- AI ----------
  addAgent(name: string) {
    const token = newToken();
    const a: Agent = { id: newId(), name: name.slice(0, 40), tokenHash: hash(token), createdAt: Date.now() };
    this.store.data.agents.push(a);
    this.store.save();
    return { agent: a, token };
  }
  agent(token: string | undefined) {
    const h = token && hash(token);
    return h ? this.store.data.agents.find((a) => a.tokenHash === h) : undefined;
  }
  removeAgent(id: string) {
    this.store.data.agents = this.store.data.agents.filter((a) => a.id !== id);
    this.store.save();
  }

  // ---------- 通知 ----------
  vapidKey() {
    this.store.data.vapid ??= webpush.generateVAPIDKeys();
    this.store.save();
    return this.store.data.vapid.publicKey;
  }
  #push(title: string, body: string, url: string) {
    if (this.phoneVisible() || !this.store.data.vapid) return;
    for (const d of this.store.data.devices) {
      if (!d.push) continue;
      webpush.sendNotification(d.push, JSON.stringify({ title, body, url }), {
        vapidDetails: { subject: 'https://localhost', ...this.store.data.vapid }, TTL: 600, urgency: 'high', timeout: 10_000,
      }).catch((e: any) => {
        if (e.statusCode === 404 || e.statusCode === 410) { delete d.push; this.store.save(); }
        else console.error('通知发送失败', e.statusCode ?? e.message);
      });
    }
  }
}

export const hostOf = (origin: string) => origin.replace(/^https?:\/\/(www\.)?/, '');
/** 规则和记录里用的网站名，不带 www. 和端口。 */
export const siteOf = (url: string) => { try { const u = new URL(url); return /^https?:$/.test(u.protocol) ? u.hostname.replace(/^www\./, '') : ''; } catch { return ''; } };
const originOf = (url: string) => { try { return new URL(url).origin; } catch { return ''; } };
export const equal = (a: string, b: string) => timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));
export { sameLogin };
