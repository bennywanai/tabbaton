import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const home = process.env.TABBATON_HOME ?? join(homedir(), 'Library/Application Support/TabBaton');

export const config = {
  home,
  profile: join(home, 'chrome'),
  downloads: join(home, 'downloads'),
  /** 手机传上来、准备交给网页的文件，重启时清空。 */
  uploads: join(home, 'uploads'),
  /** 手机端。只监听本机，由 tailscale serve 加上 HTTPS 后提供给手机。 */
  phonePort: Number(process.env.TABBATON_PHONE_PORT ?? 47900),
  /** AI 与命令行。只监听本机，不要对外转发。 */
  agentPort: Number(process.env.TABBATON_AGENT_PORT ?? 47901),
  chrome: process.env.TABBATON_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  /** 测试用：不碰系统钥匙串。 */
  mockKeychain: process.env.TABBATON_MOCK_KEYCHAIN === '1',
};

export function ensureHome() {
  for (const dir of [config.home, config.profile, config.downloads, config.uploads]) mkdirSync(dir, { recursive: true, mode: 0o700 });
}
