import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setup, tabOf, until, type Env } from './helpers.ts';

let e: Env, p: Awaited<ReturnType<Env['phone']>>;
const MASTER = 'test-master-1';
const size = { width: 390, height: 640, dpr: 3 };
before(async () => { e = await setup(); p = await e.phone(); await p.call('vault.create', { password: MASTER }); });
after(() => e.stop());

const touch = async (type: string, points: object[] = []) => p.call('touch', { type, points });
const tapAt = async (f: any) => { await touch('touchStart', [{ x: f.x + f.w / 2, y: f.y + f.h / 2, id: 0 }]); await touch('touchEnd'); };
const seen = new Set<string>();
/** 等这个标签页出现新的请求；状态是稍后才推送的，要跳过已经答过的。 */
const request = async (tab: string) => { const r = await until(() => p.state.requests.find((x: any) => x.tab === tab && !seen.has(x.id))); seen.add(r.id); return r; };
const state = (tab: string) => p.state.tabs.find((t: any) => t.id === tab);
const open = async (path: string) => { const r = await e.use('browser_open', { url: e.url + path }); return { tab: tabOf(r.text), text: r.text }; };

test('手机看画面、滑动、打字；AI 忙时不会误触', async () => {
  const { tab } = await open('/');
  const m = await p.call('view', { tab, ...size });
  assert.deepEqual([m.width, m.height, m.dpr], [390, 640, 2]);
  await until(() => p.frames > 0 && p.fields.length === 2);
  await assert.rejects(touch('touchStart', [{ x: 1, y: 1, id: 0 }]), /busy/);
  await p.call('take');
  await tapAt(p.fields.find((f) => f.kind === 'text'));
  await p.call('text', { text: '手机输入' });
  await p.call('key', { key: 'Backspace' });
  const t = e.app.browser.get(tab);
  assert.equal(await t.evaluate('document.querySelector("#name").value'), '"手机输"');
  const sel = p.fields.find((f) => f.kind === 'select');
  await p.call('select', { ref: sel.ref, index: 1 });
  assert.match(await t.evaluate('out.textContent'), /选了 暹粒/);

  const before = p.frames;
  await touch('touchStart', [{ x: 200, y: 500, id: 0 }]);
  for (let y = 480; y >= 200; y -= 20) await touch('touchMove', [{ x: 200, y, id: 0 }]);
  await touch('touchEnd');
  await until(async () => Number(await t.evaluate('scrollY')) > 200);
  assert.ok(p.frames > before + 3, `滑动时画面在更新：${p.frames - before}`);

  assert.match((await e.use('browser_snapshot', { tab })).text, /用户正在手机上操作/);
  await p.call('giveBack');
  assert.equal((await e.use('browser_snapshot', { tab })).error, false);
});

test('交接：AI 等用户做完再继续', async () => {
  const { tab } = await open('/');
  const waiting = e.use('browser_handoff', { tab, reason: '请输入验证码' });
  const r = await request(tab);
  assert.equal(r.reason, '请输入验证码');
  await p.call('view', { tab, ...size });
  await p.call('tap', { x: 100, y: 5 }); // 有交接任务时直接碰屏幕就算接管
  await until(() => state(tab).control === 'human');
  await p.call('giveBack');
  assert.match((await waiting).text, /已经交还/);
  const again = e.use('browser_handoff', { tab, reason: '再来一次' });
  const r2 = await request(tab);
  await p.call('answer', { request: r2.id, ok: false });
  assert.match((await again).text, /拒绝/);
});

test('配对：错误的码、缺主密码、跨站请求都进不来；移除后立刻断开', async () => {
  const base = `http://127.0.0.1:${e.phonePort}`;
  const pair = async (b: object, origin = base) => { const r = await fetch(`${base}/api/pair`, { method: 'POST', headers: { Origin: origin }, body: JSON.stringify(b) }); return { status: r.status, cookie: r.headers.get('set-cookie'), ...(await r.json() as any) }; };
  const code = e.app.newPairCode();
  assert.match((await pair({ code: '00000000' })).error, /不对/);
  assert.deepEqual(await pair({ code }), { status: 200, cookie: null, needMaster: true });
  assert.match((await pair({ code, master: 'wrong-master' })).error, /不对/);
  assert.equal((await pair({ code, master: MASTER }, 'https://evil.com')).status, 403);
  const ok = await pair({ code, master: MASTER, name: '第二台' });
  assert.match(ok.cookie!, /HttpOnly; SameSite=Strict/);
  assert.match((await pair({ code, master: MASTER })).error, /过期/);

  const p2 = await e.phone('第三台', MASTER);
  const closed = new Promise<number>((r) => p2.ws.on('close', r));
  const s = await p.call('settings');
  await p.call('device.remove', { device: s.devices.find((d: any) => d.name === '第三台').id });
  assert.equal(await closed, 4001);
  assert.deepEqual(await (await fetch(`${base}/api/me`, { headers: { Cookie: p2.cookie } })).json(), { paired: false });
});

test('手指能点到跨站 iframe 里的按钮', async () => {
  const { tab } = await open('/frames');
  await p.call('view', { tab, ...size });
  await p.call('take');
  const t = e.app.browser.get(tab);
  await until(async () => (await t.snapshot()).includes('内层按钮'));
  await touch('touchStart', [{ x: 100, y: 205, id: 0 }]);
  await touch('touchEnd');
  await until(async () => (await t.snapshot()).includes('内层点到了'));
});

test('多个标签页同时更新画面', async () => {
  const a = await open('/'), b = await open('/login');
  const p2 = await e.phone('另一台', MASTER);
  const [n1, n2] = [p.frames, p2.frames];
  await p.call('view', { tab: a.tab, ...size });
  await p2.call('view', { tab: b.tab, ...size });
  await until(() => p.frames > n1 && p2.frames > n2);
  const n = p.frames;
  await e.use('browser_scroll', { tab: a.tab, dy: 300 });
  await until(() => p.frames > n);
});
