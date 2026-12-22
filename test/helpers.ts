import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { WebSocket } from 'ws';

const page = (body: string) => `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>测试页</title><body style="margin:0;font:16px sans-serif">${body}`;
const PAGES: Record<string, (port: number) => string> = {
  '/': (port) => page(`<h1>首页</h1><button id=b style="width:200px;height:60px" onclick="out.textContent='点到了 '+navigator.userAgent.includes('Mobile')">点我</button><p id=out></p>
    <input id=name aria-label="姓名" style="display:block;height:40px;width:200px">
    <select id=city aria-label="城市" onchange="out.textContent='选了 '+value"><option>金边</option><option>暹粒</option></select>
    <button onclick="out.textContent='确认='+confirm('要继续吗')">弹窗</button><a href="/login" target=_blank>新窗口</a><div id=long style="height:3000px"></div>`),
  '/login': () => page(`<h1>登录</h1><form method=post action=/welcome><input name=user autocomplete=username aria-label="用户名" style="display:block;height:40px"><input id=pw name=pass type=password aria-label="密码" style="display:block;height:40px"><button type=button onclick="pw.type='text'">显示密码</button><button>登录</button></form>`),
  '/signup': () => page(`<form><input name=user><input type=password><input type=password></form>`),
  '/frames': (port) => page(`<h1>外层</h1><div style="height:90px"></div><iframe title="跨站" style="border:5px solid;margin-left:20px" width=300 height=200 src="http://localhost:${port}/inner"></iframe>`),
  '/inner': () => page(`<button style="width:150px;height:50px" onclick="this.textContent='内层点到了'">内层按钮</button><form><input name=user autocomplete=username><input type=password></form>`),
  '/tools': () => page(`<h1>工具</h1><p id=out>空</p><input type=file id=file aria-label="附件" onchange="out.textContent='文件='+[...files].map(f=>f.name+f.size)" style="display:block">
    <button onclick="file.click()">传文件</button><a href="/file.txt" download>下载报告</a>
    <div role=button tabindex=0 onmouseenter="out.textContent='悬停了'" style="width:120px;height:40px">菜单</div>
    <div role=button tabindex=0 id=src draggable=true ondragstart="event.dataTransfer.setData('text','货')" style="width:120px;height:40px">拖我</div>
    <div role=button tabindex=0 ondragover="event.preventDefault()" ondrop="event.preventDefault();out.textContent='放下='+event.dataTransfer.getData('text')" style="width:120px;height:40px">放这里</div>
    <button ondblclick="out.textContent='双击了'">双击我</button><button onclick="out.textContent='删掉了'">删除订单</button>
    <button onclick="fetch('/api',{method:'POST',body:'a=1'}).then(r=>r.json()).then(j=>out.textContent='接口='+j.ok)">请求</button>
    <form onsubmit="event.preventDefault();out.textContent='发出去了'"><input aria-label="评论"><button>发布</button></form>`),
  '/otp': () => page(`<h1>两步验证</h1><form method=post action=/welcome><input name=code autocomplete=one-time-code aria-label="验证码"><button>继续</button></form>`),
  '/covered': () => page(`<button style="width:200px;height:60px">下面的按钮</button><div style="position:fixed;inset:0;background:#0008">遮罩层</div>`),
};

export async function setup() {
  const home = mkdtempSync(join(tmpdir(), 'tabbaton-'));
  process.env.TABBATON_HOME = home;
  process.env.TABBATON_MOCK_KEYCHAIN = '1';
  const posts: string[] = [];
  const site = createServer(async (req, res) => {
    let b = '';
    for await (const c of req) b += c;
    if (req.method === 'POST') posts.push(new URLSearchParams(b).toString());
    const port = (site.address() as AddressInfo).port;
    if (req.url === '/api') return void res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'sid=SECRETCOOKIE' }).end('{"ok":"好"}');
    if (req.url === '/file.txt') return void res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="report.txt"' }).end('report-content');
    const f = PAGES[req.url!];
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(f ? f(port) : page(`<h1>欢迎</h1>`));
  });
  await new Promise<void>((r) => site.listen(0, () => r()));
  const sitePort = (site.address() as AddressInfo).port;

  const { App } = await import('../src/app.ts');
  const { agentServer, phoneServer, listen } = await import('../src/server.ts');
  const app = new App();
  const agents = agentServer(app), phones = phoneServer(app);
  await listen(agents, 0);
  await listen(phones, 0);
  const agentPort = (agents.address() as AddressInfo).port, phonePort = (phones.address() as AddressInfo).port;
  await app.browser.start();

  const { token, agent } = app.addAgent('Claude');
  const mcp = new Client({ name: 'test', version: '1' });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${agentPort}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }) as any);
  const use = async (name: string, args: object = {}) => {
    const r: any = await mcp.callTool({ name, arguments: args as any }, undefined, { timeout: 70_000 });
    return { text: r.content.map((c: any) => c.text ?? '').join('\n') as string, error: !!r.isError, content: r.content };
  };

  const phone = async (name = '测试手机', master?: string) => {
    const base = `http://127.0.0.1:${phonePort}`;
    const res = await fetch(`${base}/api/pair`, { method: 'POST', headers: { Origin: base }, body: JSON.stringify({ code: app.newPairCode(), name, master }) });
    const cookie = res.headers.get('set-cookie')!.split(';')[0]!;
    const ws = new WebSocket(`ws://127.0.0.1:${phonePort}/ws`, { headers: { Cookie: cookie, Origin: base } });
    const p = { ws, cookie, frames: 0, state: null as any, fields: [] as any[], messages: [] as any[], call: (op: string, data: object = {}) => new Promise<any>((resolve, reject) => { waiting.set(++seq, { resolve, reject }); ws.send(JSON.stringify({ op, id: seq, ...data })); }) };
    let seq = 0;
    const waiting = new Map<number, any>();
    ws.on('message', (d, binary) => {
      if (binary) { p.frames++; ws.send('{"op":"ack"}'); return; }
      const m = JSON.parse(String(d));
      p.messages.push(m);
      if (m.t === 'state') p.state = m;
      if (m.t === 'fields') p.fields = m.list;
      if (m.t === 'reply') { const w = waiting.get(m.id); if (m.error) w.reject(new Error(m.error)); else w.resolve(m.data); }
    });
    await until(() => p.state);
    return p;
  };
  const stop = async () => {
    await mcp.close();
    for (const s of [agents, phones, site]) { s.close(); s.closeAllConnections(); }
    await app.browser.stop();
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  return { app, use, phone, stop, posts, agent, token, agentPort, phonePort, home, url: `http://127.0.0.1:${sitePort}` };
}
export type Env = Awaited<ReturnType<typeof setup>>;

export async function until(f: () => any, ms = 8000, what = f.toString()) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`等不到：${what}`);
    await new Promise((r) => setTimeout(r, 30));
  }
}
export const tabOf = (text: string) => /标签页 (t\d+)/.exec(text)![1]!;
export const refOf = (text: string, name: string) => {
  const line = text.split('\n').find((l) => l.startsWith('[') && l.includes(`"${name}"`));
  if (!line) throw new Error(`页面上没有「${name}」：\n${text}`);
  return /\[(\w+)\]/.exec(line)![1]!;
};
