import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { refOf, setup, tabOf, until, type Env } from './helpers.ts';

let e: Env, p: Awaited<ReturnType<Env['phone']>>;
const MASTER = 'test-master-1', SECRET = 'Tr0ub4dor-测试';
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

test('AI 用保存的账号登录，全程看不到密码', async () => {
  await p.call('vault.put', { site: e.url, username: 'alice', password: SECRET });
  const { tab } = await open('/login');
  const login = e.use('browser_login', { tab, submit: false });
  const r = await request(tab);
  assert.equal(r.username, 'alice');
  assert.ok(!JSON.stringify(p.messages).includes(SECRET), '密码不会发到手机');
  await p.call('answer', { request: r.id, ok: true });
  const done = await login;
  assert.match(done.text, /已填入 alice/);
  assert.match(done.text, /value=\(hidden\)/);

  const js = await e.use('browser_evaluate', { tab, expression: 'pw.value' });
  assert.ok(js.error && !js.text.includes(SECRET));
  const shown = await e.use('browser_click', { tab, ref: refOf(done.text, '显示密码') });
  assert.ok(!shown.text.includes(SECRET), shown.text);
  assert.ok((await e.use('browser_screenshot', { tab })).error, '明文显示时不能截图');
  await e.use('browser_click', { tab, ref: refOf(shown.text, '登录') });
  await until(() => e.posts.length);
  assert.equal(new URLSearchParams(e.posts.pop()).get('pass'), SECRET);
});

test('勾选"不再问我"后直接登录；拒绝有效', async () => {
  const { tab } = await open('/login');
  const first = e.use('browser_login', { tab });
  await p.call('answer', { request: (await request(tab)).id, ok: false });
  assert.match((await first).text, /拒绝/);
  const second = e.use('browser_login', { tab });
  await p.call('answer', { request: (await request(tab)).id, ok: true, remember: true });
  assert.match((await second).text, /欢迎/);
  const next = await open('/login');
  assert.match((await e.use('browser_login', { tab: next.tab })).text, /欢迎/);
});

test('不会填到别的网站、别站的 iframe 或注册页', async () => {
  const other = e.url.replace('127.0.0.1', 'localhost');
  const r = await e.use('browser_open', { url: `${other}/login` });
  assert.match((await e.use('browser_login', { tab: tabOf(r.text) })).text, /没有保存/);
  const f = await open('/frames');
  assert.ok((await e.use('browser_login', { tab: f.tab })).error);
  assert.match((await e.use('browser_login', { tab: (await open('/signup')).tab })).text, /多个密码框/);
});

test('用户自己登录后可以保存，而且 AI 看不到', async () => {
  const { tab } = await open('/login');
  await p.call('view', { tab, ...size });
  await p.call('take');
  await until(() => p.fields.length === 2);
  await tapAt(p.fields[0]);
  await p.call('text', { text: 'new-user' });
  await tapAt(p.fields[1]);
  await p.call('text', { text: 'my-own-pass-9' });
  await p.call('key', { key: 'Enter' });
  await until(() => state(tab).offer.username === 'new-user');
  await p.call('offer', { tab, save: true });
  assert.ok((await p.call('vault.list')).some((x: any) => x.username === 'new-user'));
  await p.call('giveBack');
  assert.ok(!(await e.use('browser_snapshot', { tab })).text.includes('my-own-pass-9'));
});

test('交还时密码还留在页面上，AI 也读不到', async () => {
  const { tab } = await open('/login');
  await p.call('view', { tab, ...size });
  await p.call('take');
  await until(() => p.fields.length === 2);
  await tapAt(p.fields[1]);
  await p.call('text', { text: 'left-behind-7' });
  await p.call('giveBack');
  const js = await e.use('browser_evaluate', { tab, expression: 'pw.value' });
  assert.ok(js.error && !js.text.includes('left-behind-7'), js.text);
});

test('锁定后 AI 登录会先请用户解锁', async () => {
  await p.call('vault.lock');
  const { tab } = await open('/login');
  const login = e.use('browser_login', { tab, username: 'alice' });
  assert.equal((await request(tab)).kind, 'unlock');
  await assert.rejects(p.call('vault.unlock', { password: 'nope-nope' }), /不对/);
  await p.call('vault.unlock', { password: MASTER });
  assert.match((await login).text, /欢迎/);
});

