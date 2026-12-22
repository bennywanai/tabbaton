import { randomBytes, createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { config, ensureHome } from './config.ts';
import type { Sealed } from './vault.ts';

export type Device = { id: string; name: string; tokenHash: string; createdAt: number; lastSeen: number; push?: any };
export type Agent = { id: string; name: string; tokenHash: string; createdAt: number };
export type VaultFile = { salt: string; key: Sealed; entries: Record<string, Sealed> };

type Data = {
  adminToken: string;
  devices: Device[];
  agents: Agent[];
  vault: VaultFile | null;
  vapid: { publicKey: string; privateKey: string } | null;
  phone: { width: number; height: number; dpr: number };
  tabs: { url: string; mode: 'phone' | 'desktop' }[];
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
