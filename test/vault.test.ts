import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

process.env.TABBATON_HOME = mkdtempSync(join(tmpdir(), 'tabbaton-'));
const { Store } = await import('../src/store.ts');
const { Vault, loginOrigin, sameLogin } = await import('../src/vault.ts');
const { normalizeUrl } = await import('../src/browser.ts');
const file = join(process.env.TABBATON_HOME, 'state.json');
after(() => rmSync(process.env.TABBATON_HOME!, { recursive: true, force: true }));

test('密码加密保存，重启后要主密码才能读', async () => {
  const v = new Vault(new Store());
  await v.create('correct horse');
  const e = v.put('https://github.com', 'alice', 'S3cret-值');
  v.setAllowed(e.id, 'a1', true);
  const raw = readFileSync(file, 'utf8');
  for (const s of ['S3cret', 'alice', 'github.com', 'correct horse']) assert.ok(!raw.includes(s), s);
  assert.equal(statSync(file).mode & 0o777, 0o600);

  const again = new Vault(new Store());
  assert.equal(again.unlocked, false);
  assert.throws(() => again.list(), /锁定/);
  await assert.rejects(again.unlock('wrong pass'), /不对/);
  await again.unlock('correct horse');
  assert.deepEqual(again.list().map((x) => [x.username, x.password, x.allow]), [['alice', 'S3cret-值', ['a1']]]);
  again.lock();
  assert.throws(() => again.list(), /锁定/);
});

test('连续输错主密码会被暂停', async () => {
  const v = new Vault(new Store());
  for (let i = 0; i < 5; i++) await assert.rejects(v.unlock(`bad ${i}`), /不对/);
  await assert.rejects(v.unlock('correct horse'), /再试/);
});

test('同一网站才匹配', () => {
  assert.ok(sameLogin('https://www.a.com', 'https://a.com'));
  for (const other of ['http://a.com', 'https://b.a.com', 'https://a.com.evil.com', 'https://a.com:8443']) assert.ok(!sameLogin('https://a.com', other), other);
  assert.equal(loginOrigin('http://example.com/x'), null);
  assert.equal(loginOrigin('http://localhost:3000/x'), 'http://localhost:3000');
  assert.equal(loginOrigin('https://example.com/x'), 'https://example.com');
});

test('网址规范化，拒绝本机文件和脚本', () => {
  assert.equal(normalizeUrl('example.com'), 'https://example.com/');
  assert.equal(normalizeUrl('localhost:3000/a'), 'http://localhost:3000/a');
  assert.equal(normalizeUrl('example.com:8080'), 'https://example.com:8080/');
  for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'chrome://settings', 'data:text/html,x', 'view-source:https://a.com']) assert.throws(() => normalizeUrl(bad), bad);
});
