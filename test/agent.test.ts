import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { refOf, setup, tabOf, until, type Env } from './helpers.ts';

let e: Env;
before(async () => { e = await setup(); });
after(() => e.stop());

test('打开、点击、输入、选择', async () => {
  let r = await e.use('browser_open', { url: e.url });
  const tab = tabOf(r.text);
  assert.match(r.text, /# 首页/);
  r = await e.use('browser_click', { tab, ref: refOf(r.text, '点我') });
  assert.match(r.text, /点到了 true/);
  r = await e.use('browser_type', { tab, ref: refOf(r.text, '姓名'), text: '你好 Alice' });
  assert.match(r.text, /value="你好 Alice"/);
  r = await e.use('browser_type', { tab, ref: refOf(r.text, '姓名'), text: '改了' });
  assert.match(r.text, /value="改了"/);
  r = await e.use('browser_select', { tab, ref: refOf(r.text, '城市'), option: '暹粒' });
  assert.match(r.text, /选了 暹粒/);
  await e.use('browser_scroll', { tab, dy: 500 });
  assert.ok(Number((await e.use('browser_evaluate', { tab, expression: 'scrollY' })).text) > 300);
  r = await e.use('browser_view', { tab, view: 'desktop' });
  r = await e.use('browser_click', { tab, ref: refOf(r.text, '点我') });
  assert.match(r.text, /点到了 false/);
  const shot = await e.use('browser_screenshot', { tab });
  assert.equal(shot.content[0].mimeType, 'image/jpeg');
});

test('网页弹窗不会卡住', async () => {
  let r = await e.use('browser_open', { url: e.url });
  const tab = tabOf(r.text);
  r = await e.use('browser_click', { tab, ref: refOf(r.text, '弹窗') });
  assert.match(r.text, /要继续吗/);
  r = await e.use('browser_dialog', { tab, accept: true });
  assert.match(r.text, /确认=true/);
});

test('链接打开的新窗口会出现在列表里', async () => {
  const r = await e.use('browser_open', { url: e.url });
  await e.use('browser_click', { tab: tabOf(r.text), ref: refOf(r.text, '新窗口') });
  await until(async () => (await e.use('browser_tabs')).text.includes('/login'));
});

test('跨站 iframe 里也能看和点', async () => {
  let r = await e.use('browser_open', { url: `${e.url}/frames` });
  const tab = tabOf(r.text);
  await until(async () => (r = await e.use('browser_snapshot', { tab })).text.includes('内层按钮'));
  r = await e.use('browser_click', { tab, ref: refOf(r.text, '内层按钮') });
  assert.match(r.text, /内层点到了/);
});

test('错误说得清楚', async () => {
  let r = await e.use('browser_open', { url: `${e.url}/covered` });
  const tab = tabOf(r.text);
  r = await e.use('browser_click', { tab, ref: refOf(r.text, '下面的按钮') });
  assert.ok(r.error && r.text.includes('遮罩层'), r.text);
  assert.match((await e.use('browser_click', { tab, ref: 'e9999' })).text, /重新 browser_snapshot/);
  assert.ok((await e.use('browser_open', { url: 'file:///etc/passwd' })).error);
  assert.match((await e.use('browser_open', { url: 'http://127.0.0.1:1' })).text, /打不开/);
});

test('没有密钥或来自网页的请求进不来', async () => {
  const url = `http://127.0.0.1:${e.agentPort}`;
  const post = (path: string, headers: Record<string, string>) => fetch(url + path, { method: 'POST', headers, body: '{}' }).then((r) => r.status);
  assert.equal(await post('/mcp', {}), 401);
  assert.equal(await post('/mcp', { Authorization: 'Bearer x' }), 401);
  assert.equal(await post('/mcp', { Authorization: `Bearer ${e.token}`, Origin: 'https://evil.com' }), 403);
  assert.equal(await post('/admin/pair', { Authorization: `Bearer ${e.token}` }), 401);
});
