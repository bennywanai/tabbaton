/**
 * 注入到网页"隔离环境"里的代码：能读写页面元素，但网页自己的脚本看不到它。
 * 整个函数会被 toString() 后发给浏览器，所以不能引用外面的任何东西。
 */
export function pageLib() {
  const g = globalThis as any;
  if (g.__th) return;

  const ids = new WeakMap<Element, number>();
  const els = new Map<number, WeakRef<Element>>();
  const secrets = new Set<WeakRef<HTMLInputElement>>();
  let next = 1;

  const refOf = (el: Element) => {
    let id = ids.get(el);
    if (!id) { id = next++; ids.set(el, id); els.set(id, new WeakRef(el)); }
    return id;
  };
  const byRef = (id: number) => {
    const el = els.get(id)?.deref();
    return el?.isConnected ? (el as HTMLElement) : null;
  };
  const clean = (s: string | null | undefined, max = 120) => {
    const t = (s ?? '').replace(/\s+/g, ' ').trim();
    return t.length > max ? t.slice(0, max) + '…' : t;
  };
  const visible = (el: Element) => (el as any).checkVisibility({ visibilityProperty: true, opacityProperty: false });

  const TEXT_INPUTS = ['text', 'search', 'email', 'tel', 'url', 'number', 'password', 'date', 'time', 'datetime-local', 'month', 'week'];
  const isTextInput = (el: Element): el is HTMLInputElement => el instanceof HTMLInputElement && TEXT_INPUTS.includes(el.type);
  const isEditable = (el: Element) =>
    (isTextInput(el) && !el.readOnly && !el.disabled) || (el instanceof HTMLTextAreaElement && !el.readOnly && !el.disabled) || (el as HTMLElement).isContentEditable;

  const ROLES = ['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'combobox', 'textbox', 'searchbox', 'slider', 'treeitem'];
  function roleOf(el: HTMLElement): string | null {
    const role = el.getAttribute('role');
    if (role && ROLES.includes(role)) return role;
    if (el instanceof HTMLAnchorElement && el.href) return 'link';
    if (el instanceof HTMLButtonElement || el.tagName === 'SUMMARY') return 'button';
    if (el instanceof HTMLSelectElement) return 'select';
    if (el instanceof HTMLTextAreaElement) return 'textbox';
    if (el instanceof HTMLInputElement) {
      if (el.type === 'hidden') return null;
      if (['button', 'submit', 'reset', 'image'].includes(el.type)) return 'button';
      return TEXT_INPUTS.includes(el.type) ? (el.type === 'text' ? 'textbox' : `textbox:${el.type}`) : el.type;
    }
    if (el.isContentEditable && !el.parentElement?.isContentEditable) return 'textbox';
    if (el.hasAttribute('onclick') || (el.tabIndex >= 0 && el.hasAttribute('tabindex'))) return 'clickable';
    if (getComputedStyle(el).cursor === 'pointer' && el.parentElement && getComputedStyle(el.parentElement).cursor !== 'pointer' && el.tagName !== 'LABEL') return 'clickable';
    return null;
  }
  function nameOf(el: HTMLElement): string {
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria);
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const root = el.getRootNode() as Document | ShadowRoot;
      const t = by.split(/\s+/).map((i) => root.getElementById(i)?.textContent ?? '').join(' ');
      if (t.trim()) return clean(t);
    }
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
      if (el instanceof HTMLInputElement && ['button', 'submit', 'reset'].includes(el.type)) return clean(el.value || el.type);
      const label = clean([...(el.labels ?? [])].map((l) => l.innerText).join(' '));
      return label || clean((el as HTMLInputElement).placeholder) || clean(el.title) || clean(el.name);
    }
    return clean(el.innerText) || clean(el.title) || clean(el.querySelector('img[alt]')?.getAttribute('alt')) || clean(el.querySelector('svg title')?.textContent);
  }
  function describe(el: HTMLElement, role: string, prefix: string) {
    const bits: string[] = [];
    const a = el as any;
    if (a.disabled || el.getAttribute('aria-disabled') === 'true') bits.push('disabled');
    if (a.checked === true || el.getAttribute('aria-checked') === 'true') bits.push('checked');
    if (el.getAttribute('aria-selected') === 'true') bits.push('selected');
    const exp = el.getAttribute('aria-expanded');
    if (exp) bits.push(exp === 'true' ? 'expanded' : 'collapsed');
    if (el.getRootNode() instanceof Document ? document.activeElement === el : (el.getRootNode() as ShadowRoot).activeElement === el) bits.push('focused');
    if (el instanceof HTMLSelectElement) bits.push(`value="${clean(el.selectedOptions[0]?.label)}"`, `options: ${[...el.options].slice(0, 20).map((o) => clean(o.label, 40)).join(' | ')}${el.options.length > 20 ? ' | …' : ''}`);
    else if (isTextInput(el) || el instanceof HTMLTextAreaElement) {
      const hidden = (el as HTMLInputElement).type === 'password' || isSecret(el as HTMLInputElement);
      if (el.value) bits.push(hidden ? 'value=(hidden)' : `value="${clean(el.value)}"`);
    }
    return `[${prefix}${refOf(el)}] ${role} "${nameOf(el)}"${bits.length ? ` (${bits.join(', ')})` : ''}`;
  }

  function snapshot(prefix: string, max: number): string {
    const lines: string[] = [];
    let size = 0, text = '', full = false;
    const push = (s: string) => {
      if (full) return;
      if (size + s.length > max) { full = true; lines.push('… (truncated)'); return; }
      size += s.length + 1;
      lines.push(s);
    };
    const flush = () => { const t = clean(text, 500); text = ''; if (t) push(t); };
    const walk = (node: Node) => {
      if (full) return;
      if (node.nodeType === Node.TEXT_NODE) { text += node.textContent; return; }
      if (!(node instanceof Element)) return;
      if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'svg'].includes(node.tagName)) return;
      if (getComputedStyle(node).display !== 'contents' && !visible(node)) return;
      const el = node as HTMLElement;
      if (el.tagName === 'IFRAME') { flush(); push(`(iframe ${clean(el.title || (el as HTMLIFrameElement).src, 80)})`); return; }
      const role = el === document.body ? null : roleOf(el);
      if (role) {
        flush();
        push(describe(el, role, prefix));
        const nested = el.querySelector('a[href],button,input,select,textarea,[role=button],[role=link]');
        if (!nested) return;
      }
      const block = !getComputedStyle(el).display.startsWith('inline');
      if (block) flush();
      const h = /^H([1-6])$/.exec(el.tagName);
      if (h && !el.querySelector('a[href],button')) { push('#'.repeat(+h[1]!) + ' ' + clean(el.innerText, 200)); return; }
      if (el.tagName === 'IMG' && (el as HTMLImageElement).alt) text += ` (image: ${clean((el as HTMLImageElement).alt, 80)}) `;
      for (const c of el.shadowRoot ? el.shadowRoot.childNodes : el instanceof HTMLSlotElement && el.assignedNodes().length ? el.assignedNodes() : el.childNodes) walk(c);
      if (block) flush();
    };
    if (document.body) walk(document.body);
    flush();
    return lines.join('\n');
  }

  function deepFromPoint(x: number, y: number): Element | null {
    let el = document.elementFromPoint(x, y);
    while (el?.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }
  const contains = (a: Element, b: Node | null) => {
    for (let n = b; n; n = n.parentNode ?? (n as ShadowRoot).host ?? null) if (n === a) return true;
    return false;
  };

  /** 滚动到可见并返回点击位置；被别的东西挡住时说明是什么。 */
  async function locate(id: number, scroll = true) {
    const el = byRef(id);
    if (!el) return { error: 'stale' };
    if (scroll) {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      await new Promise((r) => setTimeout(r, 60));
    }
    const rects = [...el.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
    if (!rects.length) return { error: 'hidden' };
    let blocker = '';
    for (const r of rects) {
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      const hit = deepFromPoint(x, y);
      if (hit && (contains(el, hit) || contains(hit, el) || (hit.closest('label') as HTMLLabelElement | null)?.control === el)) return { x, y };
      if (hit) blocker = `<${hit.tagName.toLowerCase()}> "${clean((hit as HTMLElement).innerText, 60)}"`;
    }
    return { error: 'covered', by: blocker };
  }

  function focusForTyping(id: number, clear: boolean) {
    const el = byRef(id);
    if (!el) return 'stale';
    if (!isEditable(el)) return 'not-editable';
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    el.focus();
    if (clear) {
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) el.select();
      else getSelection()?.selectAllChildren(el);
    }
    return 'ok';
  }

  function choose(id: number, wanted: string) {
    const el = byRef(id);
    if (!el) return 'stale';
    if (!(el instanceof HTMLSelectElement)) return 'not-select';
    const opt = [...el.options].find((o) => o.label.trim() === wanted.trim() || o.value === wanted);
    if (!opt) return 'no-option';
    el.value = opt.value;
    if (el.selectedOptions[0] !== opt) el.selectedIndex = opt.index;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return 'ok';
  }

  /** 手机端需要提前知道哪里能打字：iOS 只允许在手指点下的那一刻弹出键盘。 */
  function fields() {
    const vv = visualViewport!;
    const out: any[] = [];
    for (const el of document.querySelectorAll('input,textarea,select,[contenteditable=""],[contenteditable=true]')) {
      if (out.length >= 60) break;
      const select = el instanceof HTMLSelectElement && !el.disabled;
      if (!select && !isEditable(el)) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || r.bottom < 0 || r.top > innerHeight || !visible(el)) continue;
      const hit = deepFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      if (hit && !contains(el, hit) && !contains(hit, el)) continue;
      out.push({
        x: (r.x - vv.offsetLeft) * vv.scale, y: (r.y - vv.offsetTop) * vv.scale, w: r.width * vv.scale, h: r.height * vv.scale,
        kind: select ? 'select' : (el as HTMLInputElement).type === 'password' ? 'password' : (el as HTMLInputElement).inputMode || (el as HTMLInputElement).type || 'text',
        ...(select ? { ref: refOf(el), label: nameOf(el as HTMLElement), value: (el as HTMLSelectElement).selectedIndex, options: [...(el as HTMLSelectElement).options].slice(0, 300).map((o) => o.label) } : {}),
      });
    }
    return out;
  }
  function chooseIndex(id: number, index: number) {
    const el = byRef(id);
    if (!(el instanceof HTMLSelectElement)) return 'stale';
    el.selectedIndex = index;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return 'ok';
  }

  // ---------- 密码 ----------
  const passwordInputs = () => [...document.querySelectorAll<HTMLInputElement>('input[type=password]')].filter((e) => visible(e) && !e.disabled && !e.readOnly);
  function usernameInput(pw: HTMLInputElement | null): HTMLInputElement | null {
    const scope: ParentNode = pw?.form ?? document;
    const all = [...scope.querySelectorAll<HTMLInputElement>('input')].filter((e) => ['text', 'email', 'tel'].includes(e.type) && visible(e) && !e.disabled && !e.readOnly);
    const marked = all.find((e) => /username|email/.test(e.autocomplete));
    if (marked) return marked;
    if (pw) return all.filter((e) => e.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING).at(-1) ?? null;
    return all.find((e) => e.type === 'email' || /user|email|login|account|phone|账号|用户|邮箱|手机/i.test(`${e.name} ${e.id} ${e.placeholder} ${nameOf(e)}`)) ?? null;
  }
  function setValue(el: HTMLInputElement, value: string) {
    el.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  /** 检查网址和填入在同一步完成，中途页面跳走也不会填到别的网站。 */
  function fill(origins: string[], username: string, password: string) {
    if (!origins.includes(location.origin)) return { error: 'origin' };
    const pws = passwordInputs();
    // 两个以上的密码框通常是"注册"或"改密码"，不自动填。
    if (pws.length > 1) return { error: 'many' };
    const pw = pws[0] ?? null;
    const user = usernameInput(pw);
    if (!pw && !user) return { error: 'none' };
    if (user && username) setValue(user, username);
    if (pw) { secrets.add(new WeakRef(pw)); setValue(pw, password); }
    return { username: !!(user && username), password: !!pw };
  }
  /** 填动态验证码：一个输入框，或每格一个数字的几个小框。 */
  function fillCode(origins: string[], code: string) {
    if (!origins.includes(location.origin)) return 'origin';
    const all = [...document.querySelectorAll<HTMLInputElement>('input')].filter((e) => ['text', 'tel', 'number', 'password'].includes(e.type) && visible(e) && !e.disabled && !e.readOnly);
    const cells = all.filter((e) => e.maxLength === 1);
    if (cells.length === code.length) { cells.forEach((e, i) => setValue(e, code[i]!)); return 'ok'; }
    const one = all.find((e) => e.autocomplete === 'one-time-code')
      ?? all.find((e) => e.type !== 'password' && /otp|totp|2fa|mfa|one.?time|verif|auth.*code|验证码|动态码|驗證碼/i.test(`${e.name} ${e.id} ${e.placeholder} ${nameOf(e)}`));
    if (!one) return 'none';
    setValue(one, code);
    return 'ok';
  }
  const isSecret = (el: HTMLInputElement) => [...secrets].some((r) => r.deref() === el);
  function markSecrets() {
    for (const el of document.querySelectorAll<HTMLInputElement>('input[type=password]')) if (el.value && !isSecret(el)) secrets.add(new WeakRef(el));
  }
  /** present：页面上还留着用户的密码；exposed：而且正以明文显示。 */
  function secretState() {
    let present = false, exposed = false;
    for (const r of secrets) {
      const el = r.deref();
      if (!el?.isConnected) { secrets.delete(r); continue; }
      if (el.value) { present = true; if (el.type !== 'password') exposed = true; }
    }
    return { present, exposed };
  }

  /** 给确认规则用：这个元素叫什么；没有编号时，取按回车会触发的提交按钮。 */
  function label(id?: number, submit = false): string {
    if (id !== undefined && !submit) { const el = byRef(id); return el ? nameOf(el) || clean((el.closest('button,a,[role=button]') as HTMLElement | null)?.innerText) : ''; }
    let el: Element | null = id !== undefined ? byRef(id) : document.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    if (!el) return '';
    if (el instanceof HTMLButtonElement || el instanceof HTMLAnchorElement) return nameOf(el);
    const f = (el as HTMLInputElement).form;
    const b = f && [...f.elements].find((x) => (x instanceof HTMLButtonElement || x instanceof HTMLInputElement) && ['submit', 'image'].includes(x.type));
    return b ? nameOf(b as HTMLElement) : '';
  }
  function labelAt(x: number, y: number): string {
    const el = deepFromPoint(x, y)?.closest('button,a,input,[role=button],[onclick]') as HTMLElement | null | undefined;
    return el ? nameOf(el) : '';
  }
  const isSelect = (id: number) => byRef(id) instanceof HTMLSelectElement;
  const element = (id: number) => byRef(id);
  const pageText = () => getSelection()?.toString().trim() || (document.body?.innerText ?? '').slice(0, 100_000);

  // 记下正在输入的账号密码，登录后问用户要不要保存。只发给本服务，网页看不到。
  const report = (e: Event) => {
    const el = e.composedPath()[0];
    if (!(el instanceof HTMLInputElement) || typeof g.__thReport !== 'function') return;
    if (el.type === 'password') g.__thReport(JSON.stringify({ origin: location.origin, username: usernameInput(el)?.value ?? '', password: el.value, count: passwordInputs().length }));
    else if (['text', 'email', 'tel'].includes(el.type) && usernameInput(passwordInputs()[0] ?? null) === el) g.__thReport(JSON.stringify({ origin: location.origin, username: el.value }));
  };
  addEventListener('input', report, true);

  g.__th = { snapshot, locate, focusForTyping, choose, chooseIndex, fields, fill, fillCode, label, labelAt, isSelect, element, pageText, markSecrets, secretState };
}
