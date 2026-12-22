import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { equal, type App } from './app.ts';
import { UserError, type Tab } from './browser.ts';
import { handleMcp } from './mcp.ts';
import type { Device } from './store.ts';
import { loginOrigin } from './vault.ts';

const PUBLIC = join(import.meta.dirname, '../public');
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml' };
const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-cache',
};
const COOKIE = 'tabbaton';

const json = (res: ServerResponse, status: number, body: unknown, headers = {}) =>
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }).end(JSON.stringify(body));
async function body(req: IncomingMessage) {
  let s = '';
  for await (const c of req) { s += c; if (s.length > 20_000) throw new UserError('内容太长'); }
  try { return JSON.parse(s || '{}'); } catch { throw new UserError('格式不对'); }
}
const bearer = (req: IncomingMessage) => /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
const cookie = (req: IncomingMessage) => new RegExp(`(?:^|; )${COOKIE}=([\\w-]+)`).exec(req.headers.cookie ?? '')?.[1];
/** 浏览器发来的请求必须来自本页面自己。 */
const sameOrigin = (req: IncomingMessage) => {
  try { return new URL(req.headers.origin ?? '').host === req.headers.host; } catch { return false; }
};

// ==================== AI 与命令行（只在本机） ====================
export function agentServer(app: App) {
  return createServer(async (req, res) => {
    try {
      const host = (req.headers.host ?? '').replace(/:\d+$/, '');
      // 网页不能借用户的浏览器访问这里。
      if (!['127.0.0.1', 'localhost'].includes(host) || req.headers.origin) return json(res, 403, { error: 'forbidden' });
      const path = new URL(req.url!, 'http://x').pathname;
      if (path === '/mcp') {
        const agent = app.agent(bearer(req));
        if (!agent) return json(res, 401, { error: 'unauthorized' });
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
        return await handleMcp(app, agent, req, res);
      }
      if (!equal(bearer(req) ?? '', app.store.data.adminToken)) return json(res, 401, { error: 'unauthorized' });
      if (req.method === 'POST' && path === '/admin/pair') return json(res, 200, { code: app.newPairCode() });
      if (req.method === 'POST' && path === '/admin/agent') return json(res, 200, { token: app.addAgent(String((await body(req)).name || 'AI')).token });
      if (path === '/admin/status') return json(res, 200, {
        tabs: app.browser.list().length, phones: app.store.data.devices.map((d) => d.name), agents: app.store.data.agents.map((a) => a.name),
        vault: !app.vault.exists ? '未设置' : app.vault.unlocked ? '已解锁' : '已锁定',
      });
      json(res, 404, { error: 'not found' });
    } catch (e: any) {
      if (!res.headersSent) json(res, 500, { error: e.message }); else res.end();
    }
  });
}

// ==================== 手机端 ====================
type Client = { ws: WebSocket; device: Device; visible: boolean; tab: Tab | null; off: (() => void) | null; send: (m: unknown) => void };

export function phoneServer(app: App) {
  const clients = new Set<Client>();
  app.phoneVisible = () => [...clients].some((c) => c.visible);
  app.viewers = (id) => [...clients].filter((c) => c.tab?.id === id).length;

  const http = createServer(async (req, res) => {
    try {
      const path = new URL(req.url!, 'http://x').pathname;
      if (req.method === 'POST') {
        if (!sameOrigin(req)) return json(res, 403, { error: '请求来源不对' });
        if (path === '/api/pair') {
          const b = await body(req);
          const r = await app.pair(String(b.code ?? ''), String(b.name ?? ''), b.master ? String(b.master) : undefined);
          if ('needMaster' in r) return json(res, 200, r);
          const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
          return json(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE}=${r.token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=34560000${secure}` });
        }
        return json(res, 404, { error: 'not found' });
      }
      if (path === '/api/me') return json(res, 200, { paired: !!app.device(cookie(req)) });
      const file = path === '/' ? 'index.html' : path.slice(1);
      if (!/^[\w-]+\.\w+$/.test(file) || !TYPES[extname(file)]) return json(res, 404, { error: 'not found' });
      const data = await readFile(join(PUBLIC, file)).catch(() => null);
      if (!data) return json(res, 404, { error: 'not found' });
      res.writeHead(200, { ...HEADERS, 'Content-Type': TYPES[extname(file)]! }).end(data);
    } catch (e: any) {
      if (!res.headersSent) json(res, 400, { error: e.message }); else res.end();
    }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  http.on('upgrade', (req, socket, head) => {
    const device = app.device(cookie(req));
    if (!device || !sameOrigin(req) || req.url !== '/ws') return socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
    wss.handleUpgrade(req, socket, head, (ws) => connect(ws, device));
  });
  // 清掉已经断线但没有正常关闭的手机。
  const alive = new WeakSet<WebSocket>();
  const ping = setInterval(() => {
    for (const { ws } of clients) {
      if (!alive.has(ws)) { ws.terminate(); continue; }
      alive.delete(ws);
      ws.ping();
    }
  }, 20_000);
  http.on('close', () => { clearInterval(ping); for (const c of clients) c.ws.terminate(); });

  const state = () => ({
    t: 'state',
    tabs: app.browser.list().map((t) => ({
      id: t.id, title: t.title, url: t.url, loading: t.loading, mode: t.mode, control: t.control, dialog: t.dialog,
      agent: t.lastAgent && { name: t.lastAgent.name, doing: t.lastAgent.doing, ago: Date.now() - t.lastAgent.at },
      offer: (({ origin, username }) => ({ origin, username }))(app.offers.get(t.id) ?? { origin: '', username: '' }),
    })),
    requests: app.pending(),
    vault: { exists: app.vault.exists, unlocked: app.vault.unlocked },
  });
  let queued: NodeJS.Timeout | null = null;
  app.on('state', () => {
    queued ??= setTimeout(() => { queued = null; const s = state(); for (const c of clients) c.send(s); }, 60);
  });
  app.on('device-removed', (id) => { for (const c of clients) if (c.device.id === id) c.ws.close(4001); });

  function connect(ws: WebSocket, device: Device) {
    alive.add(ws);
    ws.on('pong', () => alive.add(ws));
    const c: Client = { ws, device, visible: true, tab: null, off: null, send: (m) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m)); } };
    clients.add(c);
    device.lastSeen = Date.now();
    app.store.save();
    c.send(state());
    // 触摸和文字必须按顺序送到浏览器。
    let chain: Promise<unknown> = Promise.resolve();
    ws.on('message', (raw, binary) => {
      if (binary) return;
      let m: any;
      try { m = JSON.parse(String(raw)); } catch { return; }
      const run = async () => {
        try {
          const op = Object.hasOwn(ops, m.op) ? ops[m.op] : undefined;
          if (!op) throw new UserError('不支持的操作');
          const data = await op(c, m);
          if (m.id) c.send({ t: 'reply', id: m.id, data: data ?? null });
        } catch (e: any) {
          if (e.message === 'busy') c.send({ t: 'busy' });
          if (m.id) c.send({ t: 'reply', id: m.id, error: e.message });
          else if (!(e instanceof UserError)) console.error(m.op, e.message);
        }
      };
      if (INPUT.has(m.op)) chain = chain.then(run); else run();
    });
    ws.on('close', () => { clients.delete(c); unview(c); });
    ws.on('error', () => ws.terminate());
  }

  function unview(c: Client) {
    const tab = c.tab;
    c.off?.();
    c.off = null;
    c.tab = null;
    if (!tab) return;
    if (!app.viewers(tab.id)) tab.stopCast().catch(() => {});
    app.viewersChanged(tab.id);
  }

  function view(c: Client, tab: Tab) {
    unview(c);
    c.tab = tab;
    app.viewersChanged(tab.id);
    // 手机确认收到上一帧才发下一帧，网络慢时只跳帧、不积压延迟。
    let inflight = 0, sentAt: number[] = [], latest: Buffer | null = null, slow = 0, fast = 0;
    const flush = () => {
      if (!latest || inflight >= 2 || !c.visible || c.ws.readyState !== c.ws.OPEN) return;
      inflight++;
      sentAt.push(Date.now());
      c.ws.send(latest);
      latest = null;
    };
    const ack = () => {
      inflight = Math.max(0, inflight - 1);
      const took = Date.now() - (sentAt.shift() ?? Date.now());
      if (took > 450) { slow++; fast = 0; } else if (took < 150) { fast++; slow = 0; }
      if (slow >= 4) { slow = 0; tab.setQuality(tab.quality + 1).catch(() => {}); }
      if (fast >= 40) { fast = 0; tab.setQuality(tab.quality - 1).catch(() => {}); }
      flush();
    };
    const frame = (b: Buffer) => { latest = b; flush(); };
    const pointer = (x: number, y: number) => c.send({ t: 'pointer', x, y });
    const notice = (text: string) => c.send({ t: 'notice', text });
    const closed = () => { unview(c); c.send({ t: 'closed' }); };
    let last = '', polling = false;
    const poll = setInterval(async () => {
      if (polling || !c.visible || tab.dialog) return;
      polling = true;
      try {
        const list = await tab.lib(tab.frameFor(tab.session), 'fields');
        const s = JSON.stringify(list);
        if (s !== last) { last = s; c.send({ t: 'fields', list }); }
      } catch { /* 页面正在跳转 */ } finally { polling = false; }
    }, 300);
    tab.on('frame', frame).on('pointer', pointer).on('notice', notice).once('closed', closed);
    c.off = () => { clearInterval(poll); tab.off('frame', frame).off('pointer', pointer).off('notice', notice).off('closed', closed); acks.delete(c); };
    acks.set(c, ack);
  }
  const acks = new Map<Client, () => void>();

  const cur = (c: Client) => { if (!c.tab) throw new UserError('先打开一个标签页'); return c.tab; };
  /** 用户的操作：没接管时按规则自动接管。 */
  const human = (c: Client) => { const t = cur(c); app.touch(t); return t; };
  const num = (v: any) => { if (typeof v !== 'number' || !Number.isFinite(v)) throw new UserError('参数不对'); return v; };
  const str = (v: any, max = 10_000) => { if (typeof v !== 'string' || v.length > max) throw new UserError('参数不对'); return v; };

  const INPUT = new Set(['touch', 'tap', 'wheel', 'text', 'key', 'select']);
  const ops: Record<string, (c: Client, m: any) => any> = {
    ack: (c) => acks.get(c)?.(),
    visible: (c, m) => { c.visible = !!m.on; if (c.visible && c.tab) return c.tab.applyMode(); },
    view: async (c, m) => {
      const tab = app.browser.get(str(m.tab));
      await app.browser.setPhone(num(m.width), num(m.height), num(m.dpr), tab);
      view(c, tab);
      const casting = app.viewers(tab.id) > 1;
      await tab.startCast();
      if (casting) await tab.applyMode(); // 画面静止时，让新加入的手机也立刻收到一帧
      return tab.metrics();
    },
    unview: (c) => unview(c),
    size: (c, m) => app.browser.setPhone(num(m.width), num(m.height), num(m.dpr), c.tab ?? undefined),

    touch: (c, m) => {
      const t = human(c);
      if (!['touchStart', 'touchMove', 'touchEnd', 'touchCancel'].includes(m.type)) throw new UserError('参数不对');
      const touchPoints = (m.points as any[]).slice(0, 5).map((p) => ({ x: num(p.x), y: num(p.y), id: num(p.id) }));
      return t.touch(m.type, touchPoints);
    },
    tap: (c, m) => human(c).tapAt(num(m.x), num(m.y)),
    wheel: async (c, m) => {
      const t = human(c);
      await t.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: num(m.x), y: num(m.y), deltaX: num(m.dx), deltaY: num(m.dy) });
    },
    text: (c, m) => human(c).insertText(str(m.text)),
    key: (c, m) => human(c).key(str(m.key, 40)),
    select: async (c, m) => { const t = human(c); if (await t.lib(t.frameFor(t.session), 'chooseIndex', num(m.ref), num(m.index)) !== 'ok') throw new UserError('页面已经变了，请重试'); },
    dialog: (c, m) => human(c).handleDialog(!!m.accept, m.text === undefined ? undefined : str(m.text)),
    nav: async (c, m) => {
      const t = human(c);
      if (m.to === 'back' || m.to === 'forward') return void (await t.history(m.to === 'back' ? -1 : 1));
      if (m.to === 'reload') return void (await t.send('Page.reload'));
      if (m.to === 'stop') return void (await t.send('Page.stopLoading'));
      await t.navigate(str(m.to));
    },

    open: async (c, m) => { const t = await app.browser.open(str(m.url || 'about:blank'), 'phone', false); return t.id; },
    close: (c, m) => app.browser.get(str(m.tab)).close(),
    mode: (c, m) => human(c).setMode(m.mode === 'desktop' ? 'desktop' : 'phone'),
    take: (c) => app.take(cur(c)),
    giveBack: (c) => app.giveBack(cur(c)),
    answer: (c, m) => app.answer(str(m.request), !!m.ok, !!m.remember),
    thumb: async (c, m) => { const t = app.browser.get(str(m.tab)); return `data:image/jpeg;base64,${(await t.screenshot(45, t.mode === 'phone' ? 0.45 : 0.2)).toString('base64')}`; },

    'vault.create': async (c, m) => { await app.vault.create(str(m.password)); app.changed(); },
    'vault.unlock': (c, m) => app.unlock(str(m.password)),
    'vault.lock': () => { app.vault.lock(); app.changed(); },
    'vault.list': () => app.vault.list().map(({ password, ...e }) => ({ ...e, allow: e.allow.map((id) => ({ id, name: app.store.data.agents.find((a) => a.id === id)?.name ?? '已移除的 AI' })) })),
    'vault.put': (c, m) => {
      const origin = loginOrigin(/^https?:/.test(m.site) ? str(m.site) : `https://${str(m.site)}`);
      if (!origin) throw new UserError('网址不对，需要 https 网站');
      app.vault.put(origin, str(m.username, 300), str(m.password, 1000));
    },
    'vault.remove': (c, m) => app.vault.remove(str(m.entry)),
    'vault.disallow': (c, m) => app.vault.setAllowed(str(m.entry), str(m.agent), false),
    /** 用户自己填：已保存的，或用手机的密码管理器现选的。 */
    fill: async (c, m) => {
      const t = human(c);
      if (m.entry) {
        const e = app.vault.get(str(m.entry));
        if (!e) throw new UserError('没有这条账号');
        return app.fill(t, e);
      }
      const origin = loginOrigin(t.url);
      if (!origin) throw new UserError('这个页面不是 https，不填密码');
      const e = { origin, username: str(m.username, 300), password: str(m.password, 1000) };
      const r = await app.fill(t, e);
      if (m.save) app.vault.put(origin, e.username, e.password);
      return r;
    },
    offer: (c, m) => {
      const id = str(m.tab), o = app.offers.get(id);
      if (o && m.save) app.vault.put(o.origin, str(m.username ?? o.username, 300), o.password);
      app.offers.delete(id);
      app.changed();
    },

    settings: (c) => ({
      me: c.device.id,
      devices: app.store.data.devices.map(({ id, name, lastSeen }) => ({ id, name, lastSeen })),
      agents: app.store.data.agents.map(({ id, name, createdAt }) => ({ id, name, createdAt })),
      push: !!c.device.push, vapid: app.vapidKey(),
    }),
    'device.remove': (c, m) => app.removeDevice(str(m.device)),
    'agent.remove': (c, m) => app.removeAgent(str(m.agent)),
    'push.on': (c, m) => {
      if (!/^https:\/\//.test(m.sub?.endpoint)) throw new UserError('通知地址不对');
      c.device.push = { endpoint: m.sub.endpoint, keys: { p256dh: str(m.sub.keys.p256dh, 200), auth: str(m.sub.keys.auth, 100) } };
      app.store.save();
    },
    'push.off': (c) => { delete c.device.push; app.store.save(); },
  };
  return http;
}

export const listen = (s: ReturnType<typeof createServer>, port: number) =>
  new Promise<void>((resolve, reject) => { s.once('error', reject); s.listen(port, '127.0.0.1', () => resolve()); });
