import { createHmac } from 'node:crypto';

export type Totp = { secret: string; digits: number; period: number; algorithm: string };

/** 接受网站给的密钥文字，或二维码里的 otpauth:// 链接。 */
export function parseTotp(input: string): Totp {
  let secret = input.trim(), digits = 6, period = 30, algorithm = 'sha1';
  if (/^otpauth:/i.test(secret)) {
    const u = new URL(secret);
    if (!/^\/*totp(\/|$)/i.test(u.host ? `/${u.host}` : u.pathname)) throw new Error('只支持按时间变化的验证码（TOTP）');
    digits = Number(u.searchParams.get('digits') ?? 6);
    period = Number(u.searchParams.get('period') ?? 30);
    algorithm = (u.searchParams.get('algorithm') ?? 'SHA1').toLowerCase().replace('-', '');
    secret = u.searchParams.get('secret') ?? '';
  }
  secret = secret.replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase();
  if (!/^[A-Z2-7]{8,}$/.test(secret) || ![6, 7, 8].includes(digits) || !(period >= 10 && period <= 120) || !['sha1', 'sha256', 'sha512'].includes(algorithm)) throw new Error('动态码密钥格式不对');
  return { secret, digits, period, algorithm };
}

function base32(s: string): Buffer {
  const out: number[] = [];
  let bits = 0, value = 0;
  for (const c of s) {
    value = (value << 5) | 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c);
    bits += 5;
    if (bits >= 8) { bits -= 8; out.push((value >> bits) & 255); value &= (1 << bits) - 1; }
  }
  return Buffer.from(out);
}

export function totp(t: Totp, now = Date.now()): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 1000 / t.period)));
  const h = createHmac(t.algorithm, base32(t.secret)).update(counter).digest();
  const at = h[h.length - 1]! & 15;
  return String((h.readUInt32BE(at) & 0x7fffffff) % 10 ** t.digits).padStart(t.digits, '0');
}
