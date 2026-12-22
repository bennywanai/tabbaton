#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import qr from 'qrcode-terminal';
import { config } from './config.ts';

const LABEL = 'app.tabbaton.server';
const PLIST = join(homedir(), 'Library/LaunchAgents', `${LABEL}.plist`);
const [cmd = 'help', ...args] = process.argv.slice(2);

async function admin(path: string, body?: unknown) {
  const file = join(config.home, 'state.json');
  if (!existsSync(file)) fail('服务还没有运行过，先执行 start 或 install');
  const { adminToken } = JSON.parse(readFileSync(file, 'utf8'));
  const res = await fetch(`http://127.0.0.1:${config.agentPort}/admin/${path}`, {
    method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${adminToken}` }, ...(body ? { body: JSON.stringify(body) } : {}),
  }).catch(() => fail('连不上服务，先执行 start 或 install'));
  const data: any = await res.json();
  if (!res.ok) fail(data.error);
  return data;
}
const backup = (file: string) => { mkdirSync(dirname(file), { recursive: true }); if (existsSync(file)) copyFileSync(file, `${file}.before-tabbaton`); };
function addJson(file: string, server: object): string {
  const data = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  backup(file);
  data.mcpServers = { ...data.mcpServers, tabbaton: server };
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  return file;
}
function fail(msg: string): never { console.error(msg); process.exit(1); }

/** 找到 tailscale serve 已经指向本服务的 HTTPS 地址。 */
function phoneUrl(): string | null {
  for (const bin of ['tailscale', '/usr/local/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']) {
    try {
      const s = JSON.parse(execFileSync(bin, ['serve', 'status', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) || '{}');
      for (const [host, web] of Object.entries<any>(s.Web ?? {}))
        if (web.Handlers?.['/']?.Proxy?.endsWith(`:${config.phonePort}`)) return `https://${host.replace(/:443$/, '')}/`;
      return null;
    } catch { /* 换下一个位置 */ }
  }
  return null;
}

switch (cmd) {
  case 'start': {
    const { App } = await import('./app.ts');
    const { agentServer, phoneServer, listen } = await import('./server.ts');
    const app = new App();
    const servers = [agentServer(app), phoneServer(app)];
    // 先占端口：重复启动时不会去动正在使用的浏览器资料。
    await listen(servers[0]!, config.agentPort).catch((e) => fail(e.code === 'EADDRINUSE' ? '服务已经在运行了' : e.message));
    await listen(servers[1]!, config.phonePort).catch((e) => fail(e.message));
    let stopping = false;
    const stop = async (code: number) => {
      if (stopping) return;
      stopping = true;
      for (const s of servers) { s.close(); s.closeAllConnections(); }
      await app.browser.stop();
      process.exit(code);
    };
    process.on('SIGINT', () => stop(0));
    process.on('SIGTERM', () => stop(0));
    app.browser.on('crash', () => { console.error('浏览器意外退出'); stop(1); });
    await app.browser.start().catch((e) => { console.error(e.message); return stop(1); });
    console.log(`已启动。手机端 127.0.0.1:${config.phonePort}，AI 端 127.0.0.1:${config.agentPort}`);
    break;
  }
  case 'pair': {
    const { code } = await admin('pair', {});
    const url = phoneUrl();
    if (url) {
      qr.generate(url, { small: true });
      console.log(`手机打开：${url}`);
    } else {
      console.log(`手机还访问不到，先执行一次：\n  tailscale serve --bg --https=8443 http://127.0.0.1:${config.phonePort}\n然后重新运行 pair 查看网址。`);
    }
    console.log(`\n配对码：${code.slice(0, 4)} ${code.slice(4)}（10 分钟内有效，只能用一次）`);
    break;
  }
  case 'agent': {
    const name = args.join(' ') || fail('用法：agent <名字>，例如 agent Claude');
    const { token } = await admin('agent', { name });
    const url = `http://127.0.0.1:${config.agentPort}/mcp`;
    console.log(`已添加「${name}」，密钥只显示这一次。

Claude Code：
  claude mcp add --scope user --transport http tabbaton ${url} --header "Authorization: Bearer ${token}"

Codex（写入 ~/.codex/config.toml）：
  [mcp_servers.tabbaton]
  url = "${url}"
  http_headers = { Authorization = "Bearer ${token}" }
  tool_timeout_sec = 90`);
    break;
  }
  case 'connect': {
    const clients: Record<string, { name: string; add: (url: string, token: string) => string }> = {
      claude: { name: 'Claude Code', add: (url, token) => {
        execFileSync('claude', ['mcp', 'add', '--scope', 'user', '--transport', 'http', 'tabbaton', url, '--header', `Authorization: Bearer ${token}`], { stdio: 'ignore' });
        return 'Claude Code 的用户设置';
      } },
      codex: { name: 'Codex', add: (url, token) => {
        const file = join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'config.toml');
        if (existsSync(file) && /^\s*\[mcp_servers\.tabbaton\]/m.test(readFileSync(file, 'utf8'))) throw new Error('exists');
        backup(file);
        appendFileSync(file, `\n[mcp_servers.tabbaton]\nurl = "${url}"\nhttp_headers = { Authorization = "Bearer ${token}" }\ntool_timeout_sec = 90\n`, { mode: 0o600 });
        return file;
      } },
      cursor: { name: 'Cursor', add: (url, token) => addJson(join(homedir(), '.cursor/mcp.json'), { url, headers: { Authorization: `Bearer ${token}` } }) },
      gemini: { name: 'Gemini CLI', add: (url, token) => addJson(join(homedir(), '.gemini/settings.json'), { httpUrl: url, headers: { Authorization: `Bearer ${token}` }, timeout: 90_000 }) },
    };
    const c = Object.hasOwn(clients, args[0] ?? '') ? clients[args[0]!]! : fail(`用法：connect <${Object.keys(clients).join(' | ')}>\n其他支持 MCP 的工具用 agent <名字>，按显示的地址和密钥填写。`);
    if (args[0] === 'claude') try { execFileSync('claude', ['--version'], { stdio: 'ignore' }); } catch { fail('没有找到 claude 命令，先安装 Claude Code'); }
    const { token, id } = await admin('agent', { name: c.name });
    try {
      console.log(`已接入 ${c.name}，写在 ${c.add(`http://127.0.0.1:${config.agentPort}/mcp`, token)}。重新打开它就能用。`);
    } catch {
      await admin('agent-remove', { id }); // 没接上就不留下没用的密钥；报错里可能带密钥，不显示
      fail(`没有接上。如果 ${c.name} 里已经有 tabbaton，先移除它再试。`);
    }
    break;
  }
  case 'status': {
    const s = await admin('status');
    console.log(`标签页：${s.tabs}\n密码库：${s.vault}\n手机：${s.phones.join('、') || '无'}\nAI：${s.agents.join('、') || '无'}\n手机网址：${phoneUrl() ?? '还没有设置 tailscale serve'}`);
    break;
  }
  case 'install': {
    const x = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    mkdirSync(join(homedir(), 'Library/LaunchAgents'), { recursive: true });
    mkdirSync(config.home, { recursive: true, mode: 0o700 });
    const log = join(config.home, 'server.log');
    writeFileSync(PLIST, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>${x(process.execPath)}</string><string>${x(join(import.meta.dirname, 'cli.ts'))}</string><string>start</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>${x(log)}</string>
  <key>StandardErrorPath</key><string>${x(log)}</string>
</dict></plist>
`);
    const domain = `gui/${process.getuid!()}`;
    try { execFileSync('launchctl', ['bootout', `${domain}/${LABEL}`], { stdio: 'ignore' }); await new Promise((r) => setTimeout(r, 6000)); } catch { /* 之前没装过 */ }
    execFileSync('launchctl', ['bootstrap', domain, PLIST], { stdio: 'inherit' });
    console.log('已安装，登录 Mac 后会自动运行。');
    break;
  }
  case 'uninstall': {
    try { execFileSync('launchctl', ['bootout', `gui/${process.getuid!()}/${LABEL}`], { stdio: 'ignore' }); } catch { /* 没在运行 */ }
    rmSync(PLIST, { force: true });
    console.log(`已停止并取消自动运行。数据还在：${config.home}`);
    break;
  }
  default:
    console.log(`用法：npm run tabbaton -- <命令>
  install          安装为后台服务并启动
  uninstall        停止并取消后台服务（保留数据）
  start            在当前窗口运行
  connect <工具>   接入 claude、codex、cursor 或 gemini
  pair             显示手机网址和配对码
  agent <名字>     给其他 AI 工具生成地址和密钥
  status           查看状态`);
}
