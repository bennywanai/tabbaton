import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { totp, parseTotp } from '../src/totp.ts';
import { refOf, setup, tabOf, until, type Env } from './helpers.ts';

let e: Env, p: Awaited<ReturnType<Env['phone']>>;
before(async () => { e = await setup(); p = await e.phone(); await p.call('vault.create', { password: 'test-master-1' }); });
after(() => e.stop());
const open = async (path: string, more = {}) => { const r = await e.use('browser_open', { url: e.url + path, ...more }); return { tab: tabOf(r.text), text: r.text }; };
const answered = new Set<string>();
const request = async (kind: string) => { const r = await until(() => p.state.requests.find((x: any) => x.kind === kind && !answered.has(x.id)), 8000, `请求 ${kind}`); answered.add(r.id); return r; };

test('悬停、双击、拖放、填表、查找', async () => {
  const { tab, text } = await open('/tools', { view: 'desktop' });
  assert.match((await e.use('browser_hover', { tab, ref: refOf(text, '菜单') })).text, /悬停了/);
  assert.match((await e.use('browser_click', { tab, ref: refOf(text, '双击我'), double: true })).text, /双击了/);
  assert.match((await e.use('browser_drag', { tab, from: refOf(text, '拖我'), to: refOf(text, '放这里') })).text, /放下=货/);
  assert.match((await e.use('browser_find', { tab, query: '放下=' })).text, /放下=货/);
  const f = await open('/');
  const r = await e.use('browser_fill_form', { tab: f.tab, fields: [{ ref: refOf(f.text, '姓名'), value: '小林' }, { ref: refOf(f.text, '城市'), value: '暹粒' }] });
  assert.match(r.text, /value="小林"/);
  assert.match(r.text, /选了 暹粒/);
});

test('网络请求能看，但看不到 cookie', async () => {
  const { tab, text } = await open('/tools');
  await e.use('browser_click', { tab, ref: refOf(text, '请求') });
  const list = await until(async () => { const t = (await e.use('browser_network', { tab, filter: '/api' })).text; return t.includes(' 200 ') && t; });
  const one = (await e.use('browser_network', { tab, id: /r\d+/.exec(list)![0] })).text;
  assert.match(one, /"ok":"好"/);
  assert.match(one, /a=1/);
  assert.ok(!one.includes('SECRETCOOKIE'), one);
});

test('模拟深色和窗口大小，存 PDF', async () => {
  const { tab } = await open('/');
  await e.use('browser_emulate', { tab, dark: true, width: 900, height: 600 });
  assert.equal((await e.use('browser_evaluate', { tab, expression: 'innerWidth + " " + matchMedia("(prefers-color-scheme: dark)").matches' })).text, '"900 true"');
  const path = (await e.use('browser_pdf', { tab })).text.replace('已保存：', '');
  assert.equal(readFileSync(path).subarray(0, 4).toString(), '%PDF');
});

test('下载：AI 拿到路径，手机能存；没配对的拿不到', async () => {
  const { tab, text } = await open('/tools');
  await e.use('browser_click', { tab, ref: refOf(text, '下载报告') });
  const t = await until(async () => { const x = (await e.use('browser_downloads')).text; return x.includes('report.txt  /') && x; });
  assert.equal(readFileSync(/report\.txt {2}(.+)/.exec(t)![1]!, 'utf8'), 'report-content');
  const d = (await p.call('downloads')).find((x: any) => x.name === 'report.txt');
  const url = `http://127.0.0.1:${e.phonePort}/api/download?id=${d.id}`;
  const ok = await fetch(url, { headers: { Cookie: p.cookie } });
  assert.equal(await ok.text(), 'report-content');
  assert.match(ok.headers.get('content-disposition')!, /^attachment/);
  assert.equal((await fetch(url)).status, 404);
});

test('上传：AI 要用户同意，手机可以直接选文件', async () => {
  const { tab, text } = await open('/tools');
  const file = join(e.home, 'a.txt');
  writeFileSync(file, 'hello');
  let going = e.use('browser_upload', { tab, paths: [file], ref: refOf(text, '附件') });
  let r = await request('upload');
  assert.equal(r.reason, file);
  await p.call('answer', { request: r.id, ok: false });
  assert.ok((await going).error);
  going = e.use('browser_upload', { tab, paths: [file], ref: refOf(text, '附件') });
  r = await request('upload');
  await p.call('answer', { request: r.id, ok: true });
  assert.match((await going).text, /文件=a\.txt5/);

  await p.call('view', { tab, width: 390, height: 640, dpr: 2 });
  await p.call('take');
  const t = e.app.browser.get(tab);
  await t.tapAt(...(await t.evaluate('(()=>{const r=[...document.querySelectorAll("button")][0].getBoundingClientRect();return [r.x+9,r.y+9]})()').then((s) => JSON.parse(s) as [number, number])));
  await until(() => p.messages.some((m) => m.t === 'chooser'));
  const base = `http://127.0.0.1:${e.phonePort}`;
  const up = (cookie: string) => fetch(`${base}/api/upload`, { method: 'POST', headers: { Origin: base, Cookie: cookie, 'X-Name': encodeURIComponent('../../照片.jpg') }, body: '1234567' });
  assert.equal((await up('')).status, 401);
  const { id } = await (await up(p.cookie)).json() as any;
  await p.call('files', { files: [id] });
  assert.match(await t.evaluate('out.textContent'), /文件=照片\.jpg7/);
  await p.call('giveBack');
});

test('提问和留言', async () => {
  const { tab } = await open('/');
  const going = e.use('browser_ask', { tab, question: '用哪个账号？', options: ['工作', '个人'] });
  const r = await request('ask');
  assert.deepEqual(r.options, ['工作', '个人']);
  await p.call('answer', { request: r.id, ok: true, reply: '工作' });
  assert.match((await going).text, /用户的回答：工作/);
  await p.call('note', { tab, text: '别动旧订单' });
  assert.match((await e.use('browser_snapshot', { tab })).text, /用户留言：\n别动旧订单/);
  assert.ok(!(await e.use('browser_snapshot', { tab })).text.includes('别动旧订单'));
});

test('重要按钮先问；回车提交也算', async () => {
  const { tab, text } = await open('/tools');
  let going = e.use('browser_click', { tab, ref: refOf(text, '删除订单') });
  let r = await request('confirm');
  assert.equal(r.reason, '删除订单');
  await p.call('answer', { request: r.id, ok: false });
  assert.ok((await going).error);
  assert.ok(!(await e.use('browser_snapshot', { tab })).text.includes('删掉了'));
  going = e.use('browser_click', { tab, ref: refOf(text, '删除订单') });
  await p.call('answer', { request: (await request('confirm')).id, ok: true });
  assert.match((await going).text, /删掉了/);
  going = e.use('browser_type', { tab, ref: refOf(text, '评论'), text: '你好', submit: true });
  r = await request('confirm');
  assert.equal(r.reason, '发布');
  await p.call('answer', { request: r.id, ok: true });
  assert.match((await going).text, /发出去了/);
  await p.call('rules', { confirmRisky: false });
  assert.match((await e.use('browser_click', { tab, ref: refOf(text, '删除订单') })).text, /删掉了/);
  await p.call('rules', { confirmRisky: true });
});

test('网站规则、标签页隔离、全部暂停', async () => {
  const { tab } = await open('/');
  await p.call('rules', { blocked: ['https://127.0.0.1/x'] });
  assert.match((await e.use('browser_snapshot', { tab })).text, /不允许 AI 使用/);
  assert.ok((await e.use('browser_open', { url: e.url })).error);
  assert.ok(!(await e.use('browser_tabs')).text.includes('首页'));
  await p.call('rules', { blocked: [] });

  await p.call('rules', { askSites: true });
  const agent = e.app.store.data.agents[0]!;
  assert.equal(e.app.siteState(agent, 'https://shop.example/x'), 'ask');
  assert.equal(e.app.siteState(agent, e.url), 'ok');
  const going = e.app.site(agent, 'https://shop.example/x');
  await p.call('answer', { request: (await request('site')).id, ok: true });
  await going;
  assert.equal(e.app.siteState(agent, 'https://www.shop.example/'), 'ok');
  await p.call('rules', { askSites: false });

  const mine = await p.call('open', { url: e.url });
  await p.call('rules', { ownTabs: true });
  assert.match((await e.use('browser_snapshot', { tab: mine })).text, /没有标签页/);
  assert.equal((await e.use('browser_snapshot', { tab })).error, false);
  await p.call('rules', { ownTabs: false });

  await p.call('pause', { on: true });
  assert.match((await e.use('browser_snapshot', { tab })).text, /暂停了所有 AI/);
  await p.call('pause', { on: false });
  assert.equal((await e.use('browser_snapshot', { tab })).error, false);
});

test('隐私标签页不带登录状态，也不会留到下次', async () => {
  const a = await open('/');
  await e.use('browser_evaluate', { tab: a.tab, expression: 'localStorage.x = "1"' });
  const b = await open('/', { private: true });
  assert.equal((await e.use('browser_evaluate', { tab: b.tab, expression: 'String(localStorage.x)' })).text, '"undefined"');
  assert.match((await e.use('browser_tabs')).text, new RegExp(`${b.tab} .*隐私`));
  await e.use('browser_click', { tab: b.tab, ref: refOf(b.text, '点我') });
  const log = (await p.call('log')).filter((s: any) => s.tab === b.tab);
  assert.ok(log.length > 0);
  assert.ok(log.every((s: any) => s.site === '隐私标签页' && s.doing === '操作网页' && !s.shot), JSON.stringify(log));
  assert.equal((await e.use('browser_close', { tab: b.tab })).error, false);
});

test('动态验证码：算得对，自动填，AI 看不到', async () => {
  // RFC 6238 的标准例子
  assert.equal(totp({ ...parseTotp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'), digits: 8 }, 59_000), '94287082');
  assert.throws(() => parseTotp('不是密钥'));
  const secret = 'JBSWY3DPEHPK3PXP';
  await p.call('vault.put', { site: e.url, username: 'alice', password: 'pw-123456', totp: `otpauth://totp/x?secret=${secret}` });
  const { tab } = await open('/otp');
  const going = e.use('browser_login', { tab, submit: false });
  await p.call('answer', { request: (await request('login')).id, ok: true });
  const r = await going;
  assert.match(r.text, /动态验证码/);
  const v = await e.app.browser.get(tab).lib(e.app.browser.get(tab).frameFor(e.app.browser.get(tab).session), 'pageText') !== undefined && JSON.parse(await e.app.browser.get(tab).evaluate('String(document.querySelector("input").value.length)'));
  assert.equal(v, '6');
  assert.ok(!r.text.includes(totp(parseTotp(secret))), r.text);
  const list = await p.call('vault.list');
  assert.match(list[0].code, /^\d{6}$/);
  assert.ok(!JSON.stringify(list).includes(secret));
  assert.deepEqual(await p.call('vault.import', { rows: [{ site: 'https://a.example/login', username: 'u', password: 'x1' }, { site: 'http://b.example', username: 'u', password: 'x' }] }), { added: 1, skipped: 1 });
});

test('操作记录有截图，能清空', async () => {
  const { tab, text } = await open('/');
  await e.use('browser_click', { tab, ref: refOf(text, '点我') });
  const step = await until(async () => (await p.call('log')).find((s: any) => s.tab === tab && s.doing === '点击“点我”' && s.shot));
  assert.match(await p.call('log.image', { step: step.id }), /^data:image\/jpeg/);
  await p.call('log.clear');
  assert.equal((await p.call('log')).length, 0);
  assert.ok(!existsSync(join(e.home, 'activity', `${step.id}.jpg`)));
});
