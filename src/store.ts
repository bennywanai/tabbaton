import { randomBytes, createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { config, ensureHome } from './config.ts';
import type { Sealed } from './vault.ts';

export type Device = { id: string; name: string; tokenHash: string; createdAt: number; lastSeen: number; push?: any };
export type Agent = { id: string; name: string; tokenHash: string; createdAt: number; /** 用户同意过它使用的网站。 */ sites?: string[] };
/** 用户在手机上定的规则，由服务执行，AI 改不了。 */
export type Rules = {
  /** 第一次用某个网站前先问。 */ askSites: boolean;
  /** 点付款、删除、发送这类按钮前先问。 */ confirmRisky: boolean;
  /** AI 只能用自己打开的标签页。 */ ownTabs: boolean;
  blocked: string[];
};
export type VaultFile = { salt: string; key: Sealed; entries: Record<string, Sealed> };

type Data = {
  adminToken: string;
  devices: Device[];
  agents: Agent[];
  vault: VaultFile | null;
  vapid: { publicKey: string; privateKey: string } | null;
  phone: { width: number; height: number; dpr: number };
  tabs: { url: string; mode: 'phone' | 'desktop' }[];
  rules: Rules;
  paused: boolean;
};

export const newId = () => randomBytes(8).toString('hex');
export const newToken = () => randomBytes(32).toString('base64url');
export const hash = (s: string) => createHash('sha256').update(s).digest('hex');

export class Store {
  data: Data;
  #file: string;

  constructor() {
    ensureHome();
    this.#file = join(config.home, 'state.json');
    const defaults: Data = {
      adminToken: newToken(), devices: [], agents: [], vault: null, vapid: null,
      phone: { width: 390, height: 700, dpr: 2 }, tabs: [],
      rules: { askSites: false, confirmRisky: true, ownTabs: false, blocked: [] }, paused: false,
    };
    this.data = existsSync(this.#file) ? { ...defaults, ...JSON.parse(readFileSync(this.#file, 'utf8')) } : defaults;
    this.save();
  }

  /** 先写临时文件再改名，断电也不会留下半个文件。 */
  save() {
    const tmp = this.#file + '.tmp';
    const fd = openSync(tmp, 'w', 0o600);
    writeSync(fd, JSON.stringify(this.data, null, 1));
    fsyncSync(fd);
    closeSync(fd);
    renameSync(tmp, this.#file);
  }
}
