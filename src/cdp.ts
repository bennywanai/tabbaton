import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { Readable, Writable } from 'node:stream';

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

/**
 * Chrome 调试协议客户端。走管道（--remote-debugging-pipe），不开端口：
 * 本机其他程序（包括有终端权限的 AI）没法绕过本服务直接连上浏览器。
 * 事件名：`${sessionId}:${method}`，浏览器级事件的 sessionId 为空串。
 */
export class Cdp extends EventEmitter {
  #id = 0;
  #pending = new Map<number, Pending>();
  #out: Writable;
  closed = false;

  readonly child: ChildProcess;

  constructor(child: ChildProcess) {
    super();
    this.child = child;
    this.setMaxListeners(0);
    this.#out = child.stdio[3] as Writable;
    const input = child.stdio[4] as Readable;
    let chunks: Buffer[] = [];
    input.on('data', (data: Buffer) => {
      let start = 0;
      for (let end; (end = data.indexOf(0, start)) !== -1; start = end + 1) {
        chunks.push(data.subarray(start, end));
        const text = Buffer.concat(chunks).toString('utf8');
        chunks = [];
        this.#receive(JSON.parse(text));
      }
      if (start < data.length) chunks.push(data.subarray(start));
    });
    const close = () => this.#close();
    this.#out.on('error', close);
    input.on('error', close);
    child.once('exit', close);
    child.once('error', close);
  }

  static launch(executable: string, args: string[]): Cdp {
    const child = spawn(executable, ['--remote-debugging-pipe', ...args], {
      stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
    });
    return new Cdp(child);
  }

  send<T = any>(method: string, params: object = {}, sessionId?: string, timeoutMs = 15_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error('浏览器已关闭'));
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`${method} 超时`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      this.#out.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }

  #receive(msg: any) {
    if (msg.id !== undefined) {
      const p = this.#pending.get(msg.id);
      if (!p) return;
      this.#pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
      return;
    }
    this.emit(`${msg.sessionId ?? ''}:${msg.method}`, msg.params);
  }

  #close() {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.#pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('浏览器已关闭'));
    }
    this.#pending.clear();
    this.emit('close');
  }
}
