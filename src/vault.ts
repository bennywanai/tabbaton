import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { newId, type Store } from './store.ts';
import { parseTotp } from './totp.ts';

export type Sealed = { iv: string; data: string; tag: string };
export type Entry = {
  id: string;
  /** 只在这个网址来源（协议 + 域名 + 端口）填入。 */
  origin: string;
  username: string;
  password: string;
  /** 以后不用再问就可以用这条账号登录的 AI。 */
  allow: string[];
  /** 验证器的动态码密钥，可以没有。 */
  totp?: string;
  updatedAt: number;
};

const SCRYPT = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password.normalize('NFKC'), salt, 32, SCRYPT, (err, key) => (err ? reject(err) : resolve(key))));
}

function seal(key: Buffer, plain: Buffer, aad: string): Sealed {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad));
  const data = Buffer.concat([c.update(plain), c.final()]);
  return { iv: iv.toString('base64'), data: data.toString('base64'), tag: c.getAuthTag().toString('base64') };
}

function open(key: Buffer, s: Sealed, aad: string): Buffer {
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(s.iv, 'base64'), { authTagLength: 16 });
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(Buffer.from(s.tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(s.data, 'base64')), d.final()]);
}

/** 能存密码的来源：https，或本机开发地址。 */
export function loginOrigin(url: string): string | null {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) || /\.(localhost|test)$/.test(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return null;
  return u.origin;
}

/** 完全一致才算同一个网站，只把 www. 视为相同；子域名不互通。 */
export const sameLogin = (a: string, b: string) => a.replace('://www.', '://') === b.replace('://www.', '://');

/**
 * 密码库。数据密钥由主密码（只在手机上输入）加密保存；
 * 服务重启后处于锁定状态，磁盘上没有任何可以直接解开的内容。
 */
export class Vault {
  #store: Store;
  #key: Buffer | null = null;
  #entries = new Map<string, Entry>();
  #failures = 0;
  #blockedUntil = 0;

  constructor(store: Store) { this.#store = store; }

  get exists() { return !!this.#store.data.vault; }
  get unlocked() { return !!this.#key; }

  async create(password: string) {
    if (this.exists) throw new Error('密码库已经存在');
    if (password.length < 8) throw new Error('主密码至少 8 位');
    const salt = randomBytes(16);
    const key = randomBytes(32);
    const kek = await derive(password, salt);
    if (this.exists) throw new Error('密码库已经存在');
    this.#store.data.vault = { salt: salt.toString('base64'), key: seal(kek, key, 'key'), entries: {} };
    this.#store.save();
    this.#key = key;
  }

  /** 验证主密码；连续输错会越等越久。 */
  async #check(password: string): Promise<Buffer> {
    const v = this.#store.data.vault;
    if (!v) throw new Error('还没有设置主密码');
    const wait = this.#blockedUntil - Date.now();
    if (wait > 0) throw new Error(`输错次数太多，请 ${Math.ceil(wait / 1000)} 秒后再试`);
    // 先计入失败，这样同时发来的多次尝试也会被限制。
    this.#failures++;
    if (this.#failures >= 5) this.#blockedUntil = Date.now() + Math.min(30_000 * 2 ** (this.#failures - 5), 3_600_000);
    const kek = await derive(password, Buffer.from(v.salt, 'base64'));
    let key: Buffer;
    try { key = open(kek, v.key, 'key'); } catch { throw new Error('主密码不对'); }
    this.#failures = 0;
    this.#blockedUntil = 0;
    return key;
  }

  async verify(password: string) { await this.#check(password); }

  async unlock(password: string) {
    const key = await this.#check(password);
    const entries = new Map<string, Entry>();
    for (const [id, s] of Object.entries(this.#store.data.vault!.entries)) entries.set(id, JSON.parse(open(key, s, id).toString('utf8')));
    this.#key = key;
    this.#entries = entries;
  }

  lock() {
    this.#key?.fill(0);
    this.#key = null;
    this.#entries.clear();
  }

  #need() {
    if (!this.#key) throw new Error('密码库已锁定');
    return this.#key;
  }

  #write(e: Entry) {
    const key = this.#need();
    this.#store.data.vault!.entries[e.id] = seal(key, Buffer.from(JSON.stringify(e)), e.id);
    this.#store.save();
    this.#entries.set(e.id, e);
  }

  list(): Entry[] {
    this.#need();
    return [...this.#entries.values()].sort((a, b) => a.origin.localeCompare(b.origin) || a.username.localeCompare(b.username));
  }

  get(id: string) { this.#need(); return this.#entries.get(id); }
  forOrigin(origin: string) { return this.list().filter((e) => sameLogin(e.origin, origin)); }

  /** 同网站同用户名则更新密码，否则新增。 */
  put(origin: string, username: string, password: string, totp?: string): Entry {
    const old = this.forOrigin(origin).find((e) => e.username === username);
    password ||= old?.password ?? '';
    if (!password) throw new Error('密码不能为空');
    if (totp) parseTotp(totp);
    const e: Entry = { id: old?.id ?? newId(), origin: old?.origin ?? origin, username, password, allow: old?.allow ?? [], totp: totp === undefined ? old?.totp : totp || undefined, updatedAt: Date.now() };
    this.#write(e);
    return e;
  }

  setAllowed(id: string, agentId: string, allowed: boolean) {
    const e = this.get(id);
    if (!e) return;
    const allow = e.allow.filter((a) => a !== agentId);
    if (allowed) allow.push(agentId);
    this.#write({ ...e, allow });
  }

  remove(id: string) {
    this.#need();
    delete this.#store.data.vault!.entries[id];
    this.#store.save();
    this.#entries.delete(id);
  }
}
