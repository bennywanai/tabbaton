import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.ts';
import { newId } from './store.ts';

export type Step = { id: string; at: number; agent: string; tab: string; site: string; doing: string; error?: string; shot?: boolean };

const KEEP = 400;
const DAYS = 7;

/** AI 的操作记录：每一步做了什么，附一张当时的小图。只存在本机，超过数量或 7 天自动删。 */
export class Activity {
  #dir = join(config.home, 'activity');
  #file = join(this.#dir, 'log.jsonl');
  steps: Step[] = [];

  constructor() {
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    if (existsSync(this.#file)) {
      const last = new Map<string, Step>();
      for (const line of readFileSync(this.#file, 'utf8').split('\n')) try { const s = JSON.parse(line); last.set(s.id, s); } catch { /* 写到一半的行 */ }
      this.steps = [...last.values()];
    }
    this.#prune(true);
  }
  add(s: Omit<Step, 'id' | 'at'>): Step {
    const step = { id: newId(), at: Date.now(), ...s };
    this.steps.push(step);
    appendFileSync(this.#file, JSON.stringify(step) + '\n', { mode: 0o600 });
    if (this.steps.length > KEEP + 100) this.#prune();
    return step;
  }
  attach(step: Step, jpeg: Buffer) {
    if (!this.steps.includes(step)) return;
    writeFileSync(this.#path(step.id), jpeg, { mode: 0o600 });
    step.shot = true;
    appendFileSync(this.#file, JSON.stringify(step) + '\n');
  }
  image(id: string): Buffer | null {
    return this.steps.some((s) => s.id === id && s.shot) ? readFileSync(this.#path(id)) : null;
  }
  clear() { this.#drop(this.steps); this.steps = []; this.#write(); }
  #path(id: string) { return join(this.#dir, `${id}.jpg`); }
  #drop(steps: Step[]) { for (const s of steps) if (s.shot) rmSync(this.#path(s.id), { force: true }); }
  #write() { writeFileSync(this.#file, this.steps.map((s) => JSON.stringify(s) + '\n').join(''), { mode: 0o600 }); }
  #prune(always = false) {
    const from = Date.now() - DAYS * 86_400_000;
    const keep = this.steps.filter((s) => s.at > from).slice(-KEEP);
    if (keep.length === this.steps.length && !always) return;
    this.#drop(this.steps.filter((s) => !keep.includes(s)));
    this.steps = keep;
    this.#write();
  }
}
