const $ = (s) => document.querySelector(s);
const root = $('#app');

/** 建元素。文字一律当纯文本处理，网页标题之类的内容不会被当成代码。 */
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v);
  }
  el.append(...kids.flat().filter((x) => x !== null && x !== undefined && x !== false));
  return el;
}
function icon(name) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('class', 'icon');
  s.setAttribute('aria-hidden', 'true');
  const u = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  u.setAttribute('href', `#i-${name}`);
  s.append(u);
  return s;
}
const iconBtn = (name, label, onclick, cls = '') => h('button', { class: cls, 'aria-label': label, onclick }, icon(name));
const btn = (label, onclick, cls = '') => h('button', { type: 'button', class: `btn ${cls}`, onclick }, label);
let toastTimer;
function toast(text) {
  const t = $('#toast');
  t.textContent = text;
  t.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('on'), 2600);
}
const host = (url) => { try { return new URL(url).host.replace(/^www\./, ''); } catch { return ''; } };
const safely = (p) => Promise.resolve(p).catch((e) => toast(e.message));

// ==================== 连接 ====================
let ws, state = null, screen = null, seq = 0, retry = 0;
const replies = new Map();
const online = () => ws?.readyState === WebSocket.OPEN;
/** 不需要结果的操作（触摸等），断线时直接丢弃。 */
const send = (op, data = {}) => { if (online()) ws.send(JSON.stringify({ op, ...data })); };
const call = (op, data = {}) => new Promise((resolve, reject) => {
  if (!online()) return reject(new Error('正在重新连接，请稍后再试'));
  const id = ++seq;
  replies.set(id, { resolve, reject });
  ws.send(JSON.stringify({ op, id, ...data }));
});

function connect() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => { retry = 0; send('visible', { on: !document.hidden }); screen?.resume?.(); };
  ws.onmessage = (e) => {
    if (typeof e.data !== 'string') return screen?.frame?.(e.data);
    const m = JSON.parse(e.data);
    if (m.t === 'reply') {
      const r = replies.get(m.id);
      replies.delete(m.id);
      if (m.error) r?.reject(new Error(m.error === 'busy' ? 'AI 正在操作，先点“接管”' : m.error)); else r?.resolve(m.data);
    } else if (m.t === 'state') { const first = !state; state = m; if (first) route(); else { screen?.update?.(); } autoSheets(); }
    else if (m.t === 'notice') toast(m.text);
    else screen?.message?.(m);
  };
  ws.onclose = async (e) => {
    for (const r of replies.values()) r.reject(new Error('连接断开了'));
    replies.clear();
    screen?.offline?.();
    if (e.code === 4001) { location.reload(); return; }
    setTimeout(async () => {
      const me = await fetch('/api/me').then((r) => r.json()).catch(() => null);
      if (me && !me.paired) location.reload(); else connect();
    }, Math.min(500 * 2 ** retry++, 8000));
  };
}
document.addEventListener('visibilitychange', () => {
  send('visible', { on: !document.hidden });
  // 手机从后台回来时，旧连接常常已经失效但还没报错。
  if (!document.hidden && ws && ws.readyState !== WebSocket.OPEN && ws.readyState !== WebSocket.CONNECTING) retry = 0;
});

function show(next) {
  screen?.leave?.();
  closeSheet();
  screen = next;
  root.replaceChildren(next.el);
  next.enter?.();
  next.update?.();
  autoSheets(); // 点进来时已经有请求在等，马上显示
}
function route() {
  const tab = /tab=(t\d+)/.exec(location.hash)?.[1];
  if (!state.vault.exists) return show(setupScreen());
  if (tab && state.tabs.some((t) => t.id === tab)) return show(viewer(tab));
  show(home());
  if (location.hash === '#settings') settingsSheet();
}
function go(hash) { history.replaceState(null, '', hash || '/'); route(); }
addEventListener('hashchange', () => state && route());
navigator.serviceWorker?.addEventListener('message', (e) => { if (e.data.open) go(e.data.open.replace(/^\//, '')); });

// ==================== 弹层 ====================
let sheet = null;
function openSheet(title, ...content) {
  closeSheet();
  const d = h('dialog', { 'aria-label': title, onclose: () => { d.remove(); if (sheet === d) sheet = null; } },
    h('header', {}, h('h2', {}, title), iconBtn('close', '关闭', () => d.close(), 'round')), h('div', { class: 'in' }, content));
  d.addEventListener('click', (e) => { if (e.target === d) d.close(); });
  document.body.append(d);
  sheet = d;
  d.showModal();
  return d;
}
function closeSheet() { sheet?.close(); }

/** 表单：提交时显示进行中，失败时把原因写在按钮上方。 */
function form(fields, label, onsubmit, extra) {
  const err = h('p', { class: 'error', role: 'alert' });
  const submit = h('button', { class: 'btn main', type: 'submit' }, label);
  const f = h('form', { onsubmit: async (e) => {
    e.preventDefault();
    err.textContent = '';
    submit.disabled = true;
    try { await onsubmit(Object.fromEntries(new FormData(f))); } catch (x) { err.textContent = x.message; } finally { submit.disabled = false; }
  } }, fields, err, submit, extra);
  return f;
}
const field = (label, props) => h('label', { class: 'field' }, label, h('input', { autocapitalize: 'off', autocorrect: 'off', spellcheck: false, ...props }));

// ==================== 首次使用 ====================
function pairScreen() {
  let needMaster = false;
  const master = h('div', { hidden: true }, field('主密码', { name: 'master', type: 'password', autocomplete: 'current-password' }));
  const isIos = /iPhone|iPad/.test(navigator.userAgent), installed = matchMedia('(display-mode: standalone)').matches;
  const f = form([field('电脑上显示的 8 位配对码', { name: 'code', inputMode: 'numeric', autocomplete: 'one-time-code', required: true, maxLength: 12 }), master], '配对', async (v) => {
    const name = isIos ? 'iPhone' : /Android/.test(navigator.userAgent) ? '安卓手机' : '浏览器';
    const res = await fetch('/api/pair', { method: 'POST', body: JSON.stringify({ code: v.code, name, master: needMaster ? v.master : undefined }) });
    const r = await res.json();
    if (r.error) throw new Error(r.error);
    if (r.needMaster) { needMaster = true; master.hidden = false; master.querySelector('input').focus(); throw new Error('请再输入主密码，确认是你本人'); }
    start();
  });
  root.replaceChildren(h('div', { class: 'page welcome' }, h('div', { class: 'stack' },
    h('img', { src: '/icon.svg', alt: '' }), h('h1', {}, '连接你的浏览器'),
    isIos && !installed && h('p', { class: 'dim' }, '建议先点“分享”，选“添加到主屏幕”，再从主屏幕打开配对。这样才能收到通知。'), f)));
}
function setupScreen() {
  return { el: h('div', { class: 'page welcome' }, h('div', { class: 'stack' },
    h('h1', {}, '设置主密码'),
    h('p', { class: 'dim' }, '保存的账号都用它加密。AI 看不到你的密码。主密码忘了就找不回来，建议存进手机的密码管理器。'),
    form([h('input', { name: 'user', autocomplete: 'username', value: 'TabBaton', hidden: true, readOnly: true }),
      field('主密码（至少 8 位）', { name: 'a', type: 'password', autocomplete: 'new-password', minLength: 8, required: true }),
      field('再输入一次', { name: 'b', type: 'password', autocomplete: 'new-password', required: true })], '完成', async (v) => {
      if (v.a !== v.b) throw new Error('两次输入不一样');
      await call('vault.create', { password: v.a });
      show(home());
    }))) };
}

// ==================== 首页 ====================
const requestText = (r) => ({
  handoff: r.reason, ask: r.reason, login: `想用 ${r.username} 登录 ${host(r.origin)}`, unlock: `想登录 ${host(r.origin)}，需要解锁密码库`,
  site: `想使用 ${host(r.origin)}`, confirm: `想点“${r.reason}”`, upload: `想上传文件到 ${host(r.origin)}`,
})[r.kind];
const target = (s) => {
  s = s.trim();
  return /^[a-z]+:\/\//i.test(s) || /^(localhost|[\w-]+(\.[\w-]+)+)(:\d+)?([/?#].*)?$/i.test(s) ? s : `https://www.google.com/search?q=${encodeURIComponent(s)}`;
};
function home() {
  const calls = h('div', { class: 'stack' });
  const pause = iconBtn('pause', '暂停所有 AI', () => safely(call('pause', { on: true }).then(() => toast('所有 AI 都暂停了'))), 'round');
  const grid = h('div', { class: 'tabs' });
  const cards = new Map();
  const input = h('input', { name: 'q', placeholder: '搜索或输入网址', 'aria-label': '搜索或输入网址', enterKeyHint: 'go', autocapitalize: 'off', autocorrect: 'off', autocomplete: 'off', spellcheck: false });
  const el = h('div', { class: 'page home' },
    h('div', { class: 'scroll' }, h('header', {}, h('h1', {}, '浏览器'), h('div', { class: 'row' }, pause, iconBtn('log', '操作记录', () => logSheet(), 'round'), iconBtn('key', '账号密码', () => vaultSheet(), 'round'), iconBtn('gear', '设置', () => settingsSheet(), 'round'))), calls, grid),
    h('div', { class: 'bar' }, h('form', { onsubmit: (e) => {
      e.preventDefault();
      const q = input.value;
      if (!q.trim()) return;
      input.blur();
      safely(call('open', { url: target(q) }).then((id) => openWhenReady(id)));
    } }, input, h('button', { class: 'btn main', 'aria-label': '打开' }, icon('go')))));
  el.querySelector('.scroll').append(h('div', { class: 'row' }, btn('隐私标签页', () => privateSheet(), 'small'), btn('下载的文件', () => downloadsSheet(), 'small')));
  let timer, busy = false;
  const thumbs = async () => {
    if (busy || document.hidden || !online()) return;
    busy = true;
    for (const [id, c] of cards) await call('thumb', { tab: id }).then((src) => { c.img.src = src; }).catch(() => {});
    busy = false;
  };
  return {
    el,
    enter() { timer = setInterval(() => { for (const t of state.tabs) if (t.agent) t.agent.ago += 3000; this.update(); thumbs(); }, 3000); },
    leave() { clearInterval(timer); },
    update() {
      pause.hidden = state.paused;
      calls.replaceChildren(...(state.paused ? [h('div', { class: 'call' }, h('div', { class: 'row' }, h('b', { class: 'grow' }, '所有 AI 已暂停'), btn('让 AI 继续', () => safely(call('pause', { on: false })), 'small main')))] : []),
        ...state.requests.map((r) => h('button', { class: 'call', onclick: () => { if (r.tab) go(`#tab=${r.tab}`); else { skipped.delete(r.id); autoKey = null; autoSheets(); } } }, h('div', {}, h('b', {}, `${r.agent} 需要你`), h('p', {}, requestText(r))))));
      let added = false;
      for (const [id, c] of cards) if (!state.tabs.some((t) => t.id === id)) { c.el.remove(); cards.delete(id); }
      for (const t of state.tabs) {
        let c = cards.get(t.id);
        if (!c) {
          c = { img: h('img', { alt: '' }), name: h('div', { class: 'name cut' }), who: h('div', { class: 'who cut' }) };
          c.el = h('div', { class: 'tab' }, h('button', { class: 'open', onclick: () => go(`#tab=${t.id}`) }, h('div', { class: 'shot' }, c.img), c.name, c.who),
            h('button', { class: 'x', 'aria-label': '关闭标签页', onclick: () => safely(call('close', { tab: t.id })) }, h('span', {}, icon('close'))));
          cards.set(t.id, c);
          grid.append(c.el);
          added = true;
        }
        c.name.textContent = t.title || host(t.url) || '新标签页';
        c.who.textContent = (t.private ? '隐私 · ' : '') + (t.control === 'human' ? '你在操作' : t.agent && t.agent.ago < 15000 ? `${t.agent.name} 正在${t.agent.doing}` : host(t.url));
      }
      grid.querySelector('.empty')?.remove();
      if (!state.tabs.length) grid.append(h('div', { class: 'empty', style: 'grid-column:1/-1' }, h('b', {}, '还没有打开的网页'), h('p', { class: 'dim' }, '在下面输入网址，或让 AI 打开一个。')));
      if (added) thumbs();
    },
  };
}
function privateSheet() {
  openSheet('隐私标签页', h('p', { class: 'dim' }, '不带已有的登录状态，关掉后不保留登录和浏览记录。下载的文件会留下。'), form([field('网址或搜索', { name: 'q', enterKeyHint: 'go', autocomplete: 'off' })], '打开', async (v) => {
    if (!v.q.trim()) return;
    const id = await call('open', { url: target(v.q), private: true });
    closeSheet();
    openWhenReady(id);
  }));
}
function openWhenReady(id) {
  const until = Date.now() + 4000;
  const check = () => state.tabs.some((t) => t.id === id) ? go(`#tab=${id}`) : Date.now() < until && setTimeout(check, 50);
  check();
}

// ==================== 看和操作浏览器 ====================
const PAD = '\u00b7'.repeat(24); // 隐藏输入框里的垫底字符，用来识别退格
function viewer(id) {
  const canvas = h('canvas');
  const ctx = canvas.getContext('2d', { alpha: false });
  const wait = h('div', { class: 'wait' }, '正在载入画面…');
  const load = h('div', { class: 'load', hidden: true });
  const stage = h('div', { class: 'stage' }, canvas, load, wait);
  const strip = h('div', { class: 'strip' });
  const addr = h('button', { class: 'addr cut', onclick: () => addressSheet() });
  const peek = h('div', { class: 'peek grow cut dim' });
  const kbBtn = iconBtn('keyboard', '键盘', () => { if (ready()) openKeyboard('text', stage.clientHeight / 2); });
  const typing = h('div', { class: 'typing' }, peek, btn('下一项', () => { flush(true); send('key', { key: 'Tab' }); }, 'small'), btn('回车', () => { flush(true); send('key', { key: 'Enter' }); }, 'small'), btn('收起', () => closeKeyboard(), 'small main'));
  for (const b of typing.querySelectorAll('button')) b.addEventListener('pointerdown', (e) => e.preventDefault()); // 不抢走键盘焦点
  const el = h('div', { class: 'page viewer' }, strip, stage, h('div', { class: 'tools' },
    iconBtn('back', '后退', () => act('nav', { to: 'back' })), addr,
    iconBtn('key', '填账号密码', () => fillSheet(tab())), kbBtn,
    iconBtn('more', '更多', () => moreSheet()), iconBtn('tabs', '所有标签页', () => go(''))), typing);

  const tab = () => state.tabs.find((t) => t.id === id);
  const act = (op, data) => safely(call(op, data));
  const handoff = () => state.requests.find((r) => r.tab === id && r.kind === 'handoff');
  let fields = [], page = { width: 390, height: 700 }, zoom = { s: 1, x: 0, y: 0 }, gone = false, stripKey = '';

  /** AI 正忙时先提醒点"接管"，不把触摸发过去。 */
  function ready() {
    const t = tab();
    if (!t) return false;
    if (t.control === 'human' || handoff() || !t.agent || t.agent.ago + (Date.now() - stateAt) > 15000) return true;
    nudge();
    return false;
  }
  let stateAt = Date.now();
  function nudge() {
    strip.classList.remove('nudge');
    void strip.offsetWidth;
    strip.classList.add('nudge');
    toast('AI 正在操作，先点“接管”');
  }

  // ---------- 画面 ----------
  let decoding = false, nextFrame = null;
  async function draw(buf) {
    nextFrame = buf;
    if (decoding) return;
    decoding = true;
    while (nextFrame) {
      const b = nextFrame;
      nextFrame = null;
      try {
        const img = await createImageBitmap(new Blob([b], { type: 'image/jpeg' }));
        if (canvas.width !== img.width || canvas.height !== img.height) { canvas.width = img.width; canvas.height = img.height; }
        ctx.drawImage(img, 0, 0);
        img.close();
        wait.remove();
        layout();
      } catch { /* 坏帧跳过 */ }
      send('ack');
    }
    decoding = false;
  }
  function base() {
    const W = stage.clientWidth, H = stage.clientHeight, s = Math.min(W / page.width, H / page.height);
    return { s, x: (W - page.width * s) / 2, y: 0 };
  }
  function layout() {
    const b = base(), s = b.s * zoom.s;
    canvas.style.width = `${page.width}px`;
    canvas.style.height = `${page.height}px`;
    canvas.style.transform = `translate(${b.x + zoom.x}px,${b.y + zoom.y}px) scale(${s})`;
  }
  const toPage = (t) => {
    const r = stage.getBoundingClientRect(), b = base(), s = b.s * zoom.s;
    return { x: (t.clientX - r.left - b.x - zoom.x) / s, y: (t.clientY - r.top - b.y - zoom.y) / s, id: t.identifier % 10 };
  };
  const inside = (p) => p.x >= 0 && p.y >= 0 && p.x <= page.width && p.y <= page.height;
  const fieldAt = (p) => fields.find((f) => p.x >= f.x && p.x <= f.x + f.w && p.y >= f.y && p.y <= f.y + f.h);

  // ---------- 触摸 ----------
  let g = null; // 当前手势
  let moving = null;
  const sendMove = () => { if (moving) { send(...moving); moving = null; } };
  const queueMove = (op, data) => { if (!moving) requestAnimationFrame(sendMove); moving = [op, data]; };
  stage.addEventListener('touchstart', (e) => {
    e.preventDefault();
    const pts = [...e.touches].map(toPage), desktop = tab()?.mode === 'desktop';
    if (!g) {
      if (!inside(pts[0]) || !ready()) { g = { dead: true }; return; }
      const f = fieldAt(pts[0]);
      g = { at: Date.now(), start: pts[0], raw: e.touches[0], moved: false, field: f, desktop, held: desktop || f?.kind === 'select' };
    }
    if (g.dead) return;
    if (desktop && e.touches.length === 2) { g.moved = true; g.pinch = pinch(e.touches); g.zoom = { ...zoom }; }
    if (!g.held) { sendMove(); send('touch', { type: 'touchStart', points: pts }); }
  }, { passive: false });
  const pinch = (t) => ({ d: Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY), x: (t[0].clientX + t[1].clientX) / 2, y: (t[0].clientY + t[1].clientY) / 2 });
  stage.addEventListener('touchmove', (e) => {
    e.preventDefault();
    if (!g || g.dead) return;
    const t = e.touches[0];
    if (Math.hypot(t.clientX - g.raw.clientX, t.clientY - g.raw.clientY) > 9) g.moved = true;
    const pts = [...e.touches].map(toPage);
    if (g.desktop) {
      if (g.pinch && e.touches.length === 2) {
        // 电脑版页面在手机本地放大，不改变网页本身。
        const n = pinch(e.touches), r = stage.getBoundingClientRect(), b = base();
        const s = Math.min(6, Math.max(1, g.zoom.s * n.d / g.pinch.d)), k = s / g.zoom.s;
        const cx = g.pinch.x - r.left - b.x, cy = g.pinch.y - r.top - b.y;
        zoom = { s, x: cx - (cx - g.zoom.x) * k + n.x - g.pinch.x, y: cy - (cy - g.zoom.y) * k + n.y - g.pinch.y };
        zoom.x = Math.min(0, Math.max(zoom.x, page.width * b.s * (1 - s)));
        zoom.y = s === 1 ? 0 : Math.min(0, Math.max(zoom.y, -(page.height * b.s * s - stage.clientHeight / 2)));
        layout();
      } else if (g.moved && !g.pinch) {
        const last = g.last ?? g.start;
        g.sum = { x: (moving?.[1].dx ?? 0) + last.x - pts[0].x, y: (moving?.[1].dy ?? 0) + last.y - pts[0].y };
        g.last = pts[0];
        queueMove('wheel', { x: g.start.x, y: g.start.y, dx: g.sum.x, dy: g.sum.y });
      }
      return;
    }
    if (g.held && g.moved) { g.held = false; send('touch', { type: 'touchStart', points: [g.start] }); }
    if (!g.held) queueMove('touch', { type: 'touchMove', points: pts });
  }, { passive: false });
  const end = (e) => {
    e.preventDefault();
    if (!g) return;
    const last = !e.touches.length, now = g;
    if (last) g = null;
    if (now.dead) return;
    sendMove();
    const tapped = last && !now.moved && Date.now() - now.at < 600 && e.type === 'touchend';
    if (tapped && now.field?.kind === 'select') return selectSheet(now.field);
    if (now.desktop) { if (tapped) send('tap', { x: now.start.x, y: now.start.y }); }
    else if (!now.held) send('touch', e.type === 'touchcancel' ? { type: 'touchCancel', points: [] } : { type: 'touchEnd', points: [...e.touches].map(toPage) });
    // iOS 只在手指抬起的这一刻允许弹出键盘，所以要提前知道输入框在哪。
    if (tapped) { if (now.field) openKeyboard(now.field.kind, now.raw.clientY - stage.getBoundingClientRect().top); else closeKeyboard(); }
  };
  stage.addEventListener('touchend', end, { passive: false });
  stage.addEventListener('touchcancel', end, { passive: false });
  // 用电脑浏览器打开时也能用鼠标。
  stage.addEventListener('click', (e) => {
    if (e.pointerType !== 'mouse') return;
    const p = toPage({ clientX: e.clientX, clientY: e.clientY, identifier: 0 });
    if (!inside(p) || !ready()) return;
    const f = fieldAt(p);
    if (f?.kind === 'select') return selectSheet(f);
    send('tap', { x: p.x, y: p.y });
    if (f) openKeyboard(f.kind, e.clientY - stage.getBoundingClientRect().top); else closeKeyboard();
  });
  stage.addEventListener('wheel', (e) => { if (ready()) queueMove('wheel', { ...toPage({ clientX: e.clientX, clientY: e.clientY, identifier: 0 }), dx: e.deltaX, dy: e.deltaY }); }, { passive: true });

  // ---------- 键盘 ----------
  let box = null, focusY = 0;
  function openKeyboard(kind, y) {
    const next = kind === 'password' ? $('#kbp') : $('#kb');
    next.inputMode = ['email', 'tel', 'url', 'numeric', 'decimal', 'search'].includes(kind) ? kind : kind === 'number' ? 'decimal' : 'text';
    focusY = y;
    if (box && box !== next) { const old = box; box = next; next.value = PAD; next.focus({ preventScroll: true }); old.value = ''; } else { box = next; next.value = PAD; next.focus({ preventScroll: true }); }
    next.setSelectionRange(PAD.length, PAD.length);
    peek.textContent = '';
    typing.classList.add('on');
    avoid();
  }
  /** 输入法里还没上屏的字也送出去，不然会丢。 */
  function flush(keepOpen) {
    const b = box, text = b?.value.startsWith(PAD) ? b.value.slice(PAD.length) : '';
    if (!text) return;
    box = null; // 让输入法收尾时触发的事件不再重复发送
    send('text', { text });
    b.blur();
    b.value = PAD;
    peek.textContent = '';
    if (keepOpen) { b.focus({ preventScroll: true }); b.setSelectionRange(PAD.length, PAD.length); }
    box = b;
  }
  function closeKeyboard() {
    flush(false);
    const b = box;
    box = null;
    if (b) { b.value = ''; b.blur(); }
    typing.classList.remove('on');
    stage.style.transform = '';
  }
  /** 键盘弹出后，把正在输入的位置移到键盘上方。 */
  function avoid() {
    if (!box) return;
    const vv = visualViewport, hidden = Math.max(0, innerHeight - vv.height - vv.offsetTop);
    typing.style.transform = `translateY(${-hidden}px)`;
    const room = innerHeight - hidden - typing.offsetHeight - stage.offsetTop;
    stage.style.transform = focusY > room - 60 ? `translateY(${Math.max(-(focusY - room * 0.5), -(stage.clientHeight - room))}px)` : '';
    if (scrollY) scrollTo(0, 0);
  }
  function typed(e) {
    if (e.target !== box) return;
    const v = box.value;
    if (e.isComposing) { peek.textContent = box.id === 'kbp' ? '' : v.replace(PAD, ''); return; }
    if (v.startsWith(PAD)) {
      const parts = v.slice(PAD.length).split('\n');
      parts.forEach((p, i) => { if (i) send('key', { key: 'Enter' }); if (p) send('text', { text: p }); });
    } else if (PAD.startsWith(v)) for (let i = v.length; i < PAD.length && i < v.length + 24; i++) send('key', { key: 'Backspace' });
    else send('text', { text: v.replaceAll('\u00b7', '') }); // 密码管理器会整个替换
    peek.textContent = '';
    box.value = PAD;
    box.setSelectionRange(PAD.length, PAD.length);
  }
  const composed = (e) => typed({ target: e.target, isComposing: false });
  const keydown = (e) => {
    if (e.target !== box || e.isComposing) return;
    if (['Enter', 'Tab', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) { e.preventDefault(); send('key', { key: e.key }); }
  };
  const blurred = (e) => { if (e.target === box) setTimeout(() => { if (box && document.activeElement !== box && !document.hidden) closeKeyboard(); }, 100); };
  const listeners = [[$('#kb')], [$('#kbp')]].flatMap(([b]) => [[b, 'input', typed], [b, 'compositionend', composed], [b, 'keydown', keydown], [b, 'blur', blurred]]).concat([[visualViewport, 'resize', avoid], [visualViewport, 'scroll', avoid]]);

  // ---------- 弹层 ----------
  function addressSheet() {
    const t = tab();
    const f = form([field('网址或搜索', { name: 'q', value: t.url === 'about:blank' ? '' : t.url, enterKeyHint: 'go', autocomplete: 'off' })], '前往', async (v) => {
      if (!v.q.trim()) return;
      const p = call('nav', { to: target(v.q) });
      closeSheet();
      safely(p);
    });
    openSheet('前往网页', f);
    const i = f.querySelector('input');
    i.focus();
    i.select();
  }
  function selectSheet(f) {
    openSheet(f.label || '选择', h('div', { class: 'list' }, f.options.map((o, i) => h('button', { class: `item ${i === f.value ? 'on' : ''}`, onclick: () => { closeSheet(); act('select', { ref: f.ref, index: i }); } }, o || '（空）'))));
    sheet.querySelector('.on')?.scrollIntoView({ block: 'center' });
  }
  function moreSheet() {
    const t = tab(), item = (label, f) => h('button', { class: 'item', onclick: () => { closeSheet(); f(); } }, label);
    openSheet('更多', h('div', { class: 'list' },
      item(t.notes ? `给 AI 留言（${t.notes} 条还没送到）` : '给 AI 留言', () => noteSheet(id)), item('复制页面文字', () => textSheet()),
      item('下载的文件', () => downloadsSheet()), item('操作记录', () => logSheet(id))),
    h('div', { class: 'list' },
      item('刷新', () => act('nav', { to: 'reload' })), item('前进', () => act('nav', { to: 'forward' })),
      item(t.mode === 'phone' ? '切换为电脑版页面' : '切换为手机版页面', () => act('mode', { mode: t.mode === 'phone' ? 'desktop' : 'phone' })),
      item('复制网址', () => navigator.clipboard.writeText(t.url).then(() => toast('已复制'), () => toast('复制失败')))),
    h('div', { class: 'list' }, h('button', { class: 'item', style: 'color:var(--danger)', onclick: () => act('close', { tab: id }) }, '关闭标签页')));
  }

  function updateStrip() {
    if (state.paused && tab().control !== 'human') return pausedStrip();
    const t = tab(), r = handoff(), other = state.requests.find((x) => x.tab === id && x.kind !== 'handoff');
    const busy = t.agent && t.agent.ago < 15000;
    const parts = t.control === 'human'
      ? { cls: 'human', text: r ? r.reason : '你在操作，AI 已暂停', buttons: [['交还 AI', () => { closeKeyboard(); act('giveBack'); }]] }
      : r ? { cls: 'call-on', text: `${r.agent}：${r.reason}`, buttons: [['拒绝', () => act('answer', { request: r.id, ok: false })], ['接管', () => act('take'), 'main']] }
      : other ? { cls: 'call-on', text: `${other.agent} ${requestText(other)}`, buttons: [['查看', () => { skipped.delete(other.id); autoKey = null; autoSheets(); }, 'main']] }
        : { cls: busy ? 'agent' : '', text: busy ? `${t.agent.name} 正在${t.agent.doing}` : t.agent ? `${t.agent.name} 刚才在用` : 'AI 没有在操作', buttons: [['接管', () => act('take'), 'main']] };
    const key = JSON.stringify([parts.cls, parts.text, parts.buttons.map((b) => b[0]), r?.id, other?.id]);
    if (key === stripKey) return;
    stripKey = key;
    strip.className = `strip ${parts.cls}`;
    strip.replaceChildren(h('span', { class: 'dot' }), h('span', { class: 'what grow' }, parts.text), ...parts.buttons.map(([l, f, c = '']) => btn(l, f, `small ${c}`)));
  }

  function pausedStrip() {
    if (stripKey === 'paused') return;
    stripKey = 'paused';
    strip.className = 'strip';
    strip.replaceChildren(h('span', { class: 'dot' }), h('span', { class: 'what grow' }, '所有 AI 已暂停'), btn('让 AI 继续', () => act('pause', { on: false }), 'small'), btn('接管', () => act('take'), 'small main'));
  }

  const size = () => ({ width: stage.clientWidth, height: stage.clientHeight, dpr: devicePixelRatio });
  let resizeTimer, idleTimer;
  const resized = new ResizeObserver(() => {
    if (box) return;
    layout();
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(async () => { send('size', size()); if (tab()?.mode === 'phone') { page = { width: Math.round(stage.clientWidth), height: Math.round(stage.clientHeight) }; layout(); } }, 200);
  });
  async function resume() {
    try { page = await call('view', { tab: id, ...size() }); layout(); } catch (e) { if (tab()) toast(e.message); }
  }
  let mode = null;
  return {
    el, tabId: id, resume, frame: draw,
    enter() {
      for (const [o, n, f] of listeners) o.addEventListener(n, f);
      resume();
      resized.observe(stage);
      idleTimer = setInterval(() => { const t = tab(); if (t?.agent) { t.agent.ago += 2000; stateAt = Date.now(); updateStrip(); } }, 2000);
    },
    leave() {
      gone = true;
      closeKeyboard();
      for (const [o, n, f] of listeners) o.removeEventListener(n, f);
      resized.disconnect();
      clearInterval(idleTimer);
      send('unview');
    },
    offline() { strip.className = 'strip'; stripKey = ''; strip.replaceChildren(h('span', { class: 'dot' }), h('span', { class: 'what grow' }, '连接断开，正在重连…')); },
    update() {
      if (gone) return;
      const t = tab();
      if (!t) { toast('标签页已关闭'); return go(''); }
      stateAt = Date.now();
      addr.textContent = host(t.url) || '输入网址';
      load.hidden = !t.loading;
      stage.classList.toggle('desktop', t.mode === 'desktop');
      if (mode && mode !== t.mode) { zoom = { s: 1, x: 0, y: 0 }; resume(); }
      mode = t.mode;
      updateStrip();
    },
    message(m) {
      if (m.t === 'fields') fields = m.list;
      if (m.t === 'busy') nudge();
      if (m.t === 'chooser') { closeKeyboard(); chooserSheet(m.multiple); }
      if (m.t === 'pointer') {
        const b = base(), s = b.s * zoom.s;
        const p = h('div', { class: 'ptr', style: `left:${m.x * s + b.x + zoom.x}px;top:${m.y * s + b.y + zoom.y}px`, onanimationend: () => p.remove() });
        stage.append(p);
      }
    },
  };
}

// ==================== 自动弹出：AI 的请求、网页弹窗、保存密码 ====================
let autoKey = null;
const skipped = new Set();
function autoSheets() {
  if (!state.vault.exists || !screen?.el.isConnected) return;
  const id = screen.tabId;
  const t = id && state.tabs.find((x) => x.id === id);
  const r = state.requests.find((x) => x.kind !== 'handoff' && (x.tab === id || !x.tab) && !skipped.has(x.id));
  const offer = t?.offer.origin && !skipped.has(`${id}${t.offer.origin}${t.offer.username}`) ? t.offer : null;
  const key = t?.dialog ? `d${t.dialog.message}` : r ? r.id : offer ? `o${offer.origin}${offer.username}` : null;
  if (key === autoKey) return;
  const had = autoKey;
  autoKey = key;
  if (had && sheet?.dataset.auto) closeSheet();
  if (!key) return;
  if (t?.dialog) dialogSheet(t.dialog);
  else if (r) requestSheet(r);
  else offerSheet(id, offer);
  sheet.dataset.auto = '1';
}
/** 关掉弹层就先不再打扰；请求仍然留在首页，AI 继续等。 */
const skipOnClose = (key) => sheet.addEventListener('close', () => { skipped.add(key); setTimeout(() => autoSheets(), 0); });

function dialogSheet(d) {
  const reply = (accept) => { const text = d.type === 'prompt' ? sheet.querySelector('input').value : undefined; closeSheet(); safely(call('dialog', { accept, text })); };
  openSheet('网页提示', h('p', {}, d.message), d.type === 'prompt' && field('输入内容', { value: d.defaultPrompt }),
    h('div', { class: 'row' }, d.type !== 'alert' && btn('取消', () => reply(false)), btn('确定', () => reply(true), 'main')));
}
function requestSheet(r) {
  const deny = btn('拒绝', () => { closeSheet(); safely(call('answer', { request: r.id, ok: false })); }, 'danger');
  if (r.kind === 'unlock') {
    openSheet('解锁密码库', h('p', {}, `${r.agent} ${requestText(r)}。解锁后还会再问你用哪个账号。`), unlockForm(() => closeSheet(), deny));
  } else if (r.kind === 'ask') {
    const answer = (reply) => { closeSheet(); safely(call('answer', { request: r.id, ok: true, reply })); };
    const f = form([field('自己写', { name: 'q', maxLength: 2000, enterKeyHint: 'send', autocomplete: 'off' })], '回答', (v) => { if (!v.q.trim()) throw new Error('先写点内容'); answer(v.q.trim()); });
    openSheet(`${r.agent} 问你`, h('p', { style: 'overflow-wrap:anywhere;white-space:pre-line' }, r.reason),
      r.options.length > 0 && h('div', { class: 'list' }, r.options.map((o) => h('button', { class: 'item', onclick: () => answer(o) }, h('span', { class: 'grow wrap' }, o)))), f, btn('不回答', () => { closeSheet(); safely(call('answer', { request: r.id, ok: false })); }));
  } else if (r.kind !== 'login') {
    const ok = btn('允许', () => { closeSheet(); safely(call('answer', { request: r.id, ok: true })); }, 'main');
    const [title, body, hint] = {
      site: [`允许 ${r.agent} 使用 ${host(r.origin)} 吗？`, null, '同意后，以后用这个网站不再问。可以在设置里取消。'],
      confirm: [`允许 ${r.agent} 点这个按钮吗？`, r.reason, `在 ${host(r.origin)}。只同意这一次。`],
      upload: [`允许 ${r.agent} 上传这些文件吗？`, r.reason, `会交给 ${host(r.origin)}。只同意这一次。`],
    }[r.kind];
    openSheet(title, body && h('p', { style: 'overflow-wrap:anywhere;white-space:pre-line;font-weight:600' }, body), h('p', { class: 'dim' }, hint), h('div', { class: 'row' }, deny, ok));
  } else {
    const remember = h('input', { type: 'checkbox' });
    openSheet(`允许 ${r.agent} 登录吗？`, h('div', { class: 'list' }, h('div', { class: 'item' }, h('div', { class: 'grow' }, h('b', { class: 'cut' }, host(r.origin)), h('div', { class: 'dim cut' }, r.username)))),
      h('p', { class: 'dim' }, `密码由电脑直接填进网页，${r.agent} 看不到。`),
      h('label', { class: 'check' }, remember, `以后 ${r.agent} 用这个账号不再问我`),
      h('div', { class: 'row' }, deny, btn('允许', () => { const ok = remember.checked; closeSheet(); safely(call('answer', { request: r.id, ok: true, remember: ok })); }, 'main')));
  }
  skipOnClose(r.id);
}
function offerSheet(tabId, o) {
  const save = () => {
    const username = sheet.querySelector('input[name=username]').value;
    return call('offer', { tab: tabId, save: true, username }).then(() => { closeSheet(); toast('已保存'); });
  };
  const user = field('用户名', { name: 'username', value: o.username });
  const err = h('p', { class: 'error' });
  const run = () => save().catch((e) => { err.textContent = e.message; });
  const no = btn('不保存', () => { closeSheet(); safely(call('offer', { tab: tabId, save: false })); });
  openSheet(`保存 ${host(o.origin)} 的密码？`, user, err, state.vault.unlocked ? h('div', { class: 'row' }, no, btn('保存', run, 'main')) : unlockForm(run, no, '解锁并保存'));
  skipOnClose(`${tabId}${o.origin}${o.username}`);
}

// ==================== 留言、文件、记录 ====================
function noteSheet(tabId) {
  const box = h('textarea', { class: 'box', name: 'text', maxLength: 2000, placeholder: '例如：用工作账号，不要动已经发货的订单', 'aria-label': '留言内容' });
  openSheet('给 AI 留言', h('p', { class: 'dim' }, 'AI 下次操作这个网页时会看到。'), form([box], '发送', async (v) => {
    if (!v.text.trim()) throw new Error('先写点内容');
    await call('note', { tab: tabId, text: v.text });
    closeSheet();
    toast('已留言');
  }));
  box.focus();
}
async function textSheet() {
  const text = await call('pageText').catch((e) => (toast(e.message), null));
  if (text === null) return;
  openSheet('页面文字', h('p', { class: 'dim' }, '长按可以只选一部分。'), h('textarea', { class: 'box tall', readOnly: true, value: text, 'aria-label': '页面文字' }),
    btn('全部复制', () => navigator.clipboard.writeText(text).then(() => { closeSheet(); toast('已复制'); }, () => toast('复制失败，请长按选择')), 'main'));
}
const bytes = (n) => n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`;
const when = (t) => new Date(t).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
async function downloadsSheet() {
  const list = await call('downloads').catch((e) => (toast(e.message), null));
  if (!list) return;
  const row = (d) => {
    const inside = h('div', { class: 'grow' }, h('div', { class: 'wrap' }, d.name), h('div', { class: 'dim' }, d.state === 'done' ? `${bytes(d.received)} · ${when(d.at)}` : d.state === 'failed' ? '下载失败' : `正在下载 ${bytes(d.received)}${d.total ? ` / ${bytes(d.total)}` : ''}`));
    return d.state === 'done' ? h('a', { class: 'item', href: `/api/download?id=${encodeURIComponent(d.id)}`, download: d.name }, inside, h('span', { class: 'dim' }, '存到手机')) : h('div', { class: 'item' }, inside);
  };
  openSheet('下载的文件', list.length ? h('div', { class: 'list' }, list.map(row)) : h('p', { class: 'dim' }, '这次启动后还没有下载过文件。'), h('p', { class: 'dim' }, '文件都在电脑上，点一下存到手机。'));
}
/** 网页点了"选择文件"：从手机上选，先传到电脑，再交给网页。 */
function chooserSheet(multiple) {
  const status = h('p', { class: 'dim', role: 'status' }, '从手机里选照片、拍照，或选文件。');
  const input = h('input', { type: 'file', multiple, onchange: async () => {
    const files = [...input.files];
    if (!files.length) return;
    try {
      const ids = [];
      for (const [i, f] of files.entries()) {
        status.textContent = `正在上传 ${files.length > 1 ? `${i + 1}/${files.length} ` : ''}${f.name}`;
        const r = await fetch('/api/upload', { method: 'POST', headers: { 'X-Name': encodeURIComponent(f.name) }, body: f }).then((x) => x.json());
        if (r.error) throw new Error(r.error);
        ids.push(r.id);
      }
      await call('files', { files: ids });
      closeSheet();
      toast('已交给网页');
    } catch (e) { status.textContent = `没有成功：${e.message}`; input.value = ''; }
  } });
  openSheet('选择文件', status, h('label', { class: 'btn main file' }, '从手机选择', input));
}
async function logSheet(tabId) {
  const steps = (await call('log').catch((e) => (toast(e.message), null)))?.filter((s) => !tabId || s.tab === tabId);
  if (!steps) return;
  const seen = new IntersectionObserver((list) => { for (const e of list) if (e.isIntersecting) { seen.unobserve(e.target); call('log.image', { step: e.target.dataset.id }).then((src) => { if (src) e.target.src = src; }).catch(() => {}); } });
  const row = (s) => {
    const img = s.shot && h('img', { alt: '' });
    if (img) { img.dataset.id = s.id; seen.observe(img); }
    return h(s.shot ? 'button' : 'div', { class: 'item', ...(s.shot && { onclick: () => stepSheet(s, tabId) }) }, img, h('div', { class: 'grow' }, h('div', { class: 'wrap' }, s.doing), h('div', { class: 'dim cut' }, `${s.agent} · ${s.site || '空白页'} · ${when(s.at)}`), s.error && h('div', { class: 'bad wrap' }, s.error)));
  };
  let sure = false;
  const clear = btn('清空记录', () => { if (!sure) { sure = true; clear.textContent = '再点一次确认清空'; return; } safely(call('log.clear').then(() => logSheet())); }, 'danger');
  openSheet(tabId ? '这个网页的操作记录' : 'AI 操作记录', h('p', { class: 'dim' }, '最近 7 天，只存在电脑上。你自己操作的部分不记录。'),
    steps.length ? h('div', { class: 'list' }, steps.map(row)) : h('p', {}, '还没有记录。'), steps.length > 0 && !tabId && clear);
}
async function stepSheet(s, tabId) {
  const src = await call('log.image', { step: s.id }).catch((e) => (toast(e.message), null));
  if (src) openSheet(s.doing, h('p', { class: 'dim' }, `${s.agent} · ${s.site} · ${when(s.at)}`), s.error && h('p', { class: 'error' }, s.error), h('img', { class: 'big', src, alt: '这一步之后的画面' }), btn('返回列表', () => logSheet(tabId)));
}

// ==================== 密码库 ====================
function unlockForm(done, extra, label = '解锁') {
  return form([h('input', { name: 'user', autocomplete: 'username', value: 'TabBaton', hidden: true, readOnly: true }), field('主密码', { name: 'p', type: 'password', autocomplete: 'current-password', required: true })], label,
    async (v) => { await call('vault.unlock', { password: v.p }); await done(); }, extra);
}
async function vaultSheet() {
  if (!state.vault.unlocked) { openSheet('账号密码', unlockForm(() => vaultSheet())); return; }
  const list = await call('vault.list').catch((e) => (toast(e.message), null));
  if (!list) return;
  openSheet('账号密码',
    list.length ? h('div', { class: 'list' }, list.map((e) => h('button', { class: 'item', onclick: () => entrySheet(e) }, h('div', { class: 'grow' }, h('div', { class: 'cut' }, host(e.origin)), h('div', { class: 'dim cut' }, e.username || '（没有用户名）')), e.code && h('span', { class: 'dim' }, '有动态码'))))
      : h('p', { class: 'dim' }, '还没有保存账号。在网页上登录后会问你要不要保存，也可以现在手动添加。'),
    h('div', { class: 'row' }, btn('锁定', () => safely(call('vault.lock').then(closeSheet))), btn('添加账号', () => entryForm(), 'main')), btn('从其他密码管理器导入', () => importSheet()));
}
/** 逐字解析 CSV，支持引号、换行和逗号。 */
function parseCsv(text) {
  const rows = [[]];
  let cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) { if (c !== '"') cell += c; else if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
    else if (c === '"') quoted = true;
    else if (c === ',') { rows.at(-1).push(cell); cell = ''; }
    else if (c === '\n') { rows.at(-1).push(cell); cell = ''; rows.push([]); }
    else if (c !== '\r') cell += c;
  }
  rows.at(-1).push(cell);
  return rows.filter((r) => r.length > 1);
}
function importSheet() {
  const status = h('p', { role: 'status' });
  const input = h('input', { type: 'file', accept: '.csv,text/csv', onchange: async () => {
    try {
      const [head, ...rows] = parseCsv((await input.files[0].text()).replace(/^\ufeff/, ''));
      const col = (re) => head.findIndex((x) => re.test(x.trim()));
      const at = { site: col(/^(url|website|login_uri|网址|网站)$/i), username: col(/^(username|login_username|用户名)$/i), password: col(/^(password|login_password|密码)$/i), totp: col(/^(otpauth|otp|totp|login_totp|one-time password)$/i) };
      if (at.site < 0 || at.password < 0) throw new Error('看不懂这个文件，需要有网址和密码两列');
      const items = rows.map((r) => ({ site: r[at.site] ?? '', username: r[at.username] ?? '', password: r[at.password] ?? '', totp: at.totp < 0 ? '' : r[at.totp] ?? '' }));
      let added = 0, skipped = 0;
      for (let i = 0; i < items.length; i += 100) { const r = await call('vault.import', { rows: items.slice(i, i + 100) }); added += r.added; skipped += r.skipped; status.textContent = `正在导入 ${added + skipped}/${items.length}`; }
      status.textContent = `导入了 ${added} 个账号${skipped ? `，跳过 ${skipped} 个（没有密码，或不是 https 网站）` : ''}。现在请删掉这个 CSV 文件，里面的密码没有加密。`;
    } catch (e) { status.textContent = `没有成功：${e.message}`; }
    input.value = '';
  } });
  openSheet('导入账号', h('p', {}, '先从 Chrome、Apple 密码、1Password 或 Bitwarden 导出 CSV 文件，再在这里选择它。'), status, h('label', { class: 'btn main file' }, '选择 CSV 文件', input));
}
function entrySheet(e) {
  let sure = false;
  const del = btn('删除', () => {
    if (!sure) { sure = true; del.textContent = '再点一次确认删除'; return; }
    safely(call('vault.remove', { entry: e.id }).then(vaultSheet));
  }, 'danger');
  openSheet(host(e.origin), h('p', { class: 'dim' }, e.username || '（没有用户名）'), e.code && codeRow(e),
    e.allow.length > 0 && h('div', { class: 'sec' }, h('h3', {}, '不用问就能用它登录的 AI'), h('div', { class: 'list' }, e.allow.map((a) => h('div', { class: 'item' }, h('span', { class: 'grow cut' }, a.name), btn('取消', () => safely(call('vault.disallow', { entry: e.id, agent: a.id }).then(vaultSheet)), 'small'))))),
    h('div', { class: 'row' }, del, btn('修改', () => entryForm(e), 'main')));
}
/** 动态码会过期，点的时候取最新的。 */
const codeRow = (e) => h('div', { class: 'list' }, h('button', { class: 'item', onclick: async (ev) => {
  const row = ev.currentTarget, now = (await call('vault.list').catch(() => [])).find((x) => x.id === e.id)?.code;
  if (!now) return;
  row.querySelector('.code').textContent = now;
  navigator.clipboard?.writeText(now).then(() => toast('已复制'), () => {});
} }, h('span', { class: 'grow' }, '动态验证码'), h('span', { class: 'code' }, e.code), h('span', { class: 'dim' }, '刷新并复制')));
const randomPassword = () => { const set = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789-_!@#'; let s = ''; while (s.length < 20) for (const b of crypto.getRandomValues(new Uint8Array(32))) if (b < 244 && s.length < 20) s += set[b % 61]; return s; };
function entryForm(e) {
  const pw = field(e ? '新密码（不改就留空）' : '密码', { name: 'password', type: 'password', required: !e, autocomplete: 'off' }), input = pw.querySelector('input');
  openSheet(e ? '修改账号' : '添加账号', form([
    field('网站', { name: 'site', value: e?.origin ?? '', readOnly: !!e, required: true, placeholder: 'example.com', inputMode: 'url' }),
    field('用户名', { name: 'username', value: e?.username ?? '', readOnly: !!e, autocomplete: 'off' }),
    pw, btn('生成一个强密码', () => { input.type = 'text'; input.value = randomPassword(); }),
    field(e?.code ? '动态码密钥（不改就留空）' : '动态码密钥（可以不填）', { name: 'totp', autocomplete: 'off', placeholder: '网站给的密钥或 otpauth:// 链接' })], '保存', async (v) => { if (!v.totp) delete v.totp; await call('vault.put', v); await vaultSheet(); toast('已保存'); }));
}
async function fillSheet(t) {
  const saved = state.vault.unlocked ? (await call('vault.list').catch(() => [])).filter((e) => host(e.origin) === host(t.url)) : [];
  const fill = (data) => call('fill', data).then((r) => { closeSheet(); toast(r.code ? '已填动态验证码' : r.password ? '已填好，检查后点登录' : '已填用户名，下一步再填密码'); });
  const manual = form([field('用户名', { name: 'username', autocomplete: 'username' }), field('密码', { name: 'password', type: 'password', autocomplete: 'current-password', required: true }),
    state.vault.unlocked && h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'save', checked: true }), '保存这个账号')], '填进网页', (v) => fill({ username: v.username, password: v.password, save: !!v.save }));
  openSheet(`填 ${host(t.url)} 的账号`,
    saved.length > 0 && h('div', { class: 'list' }, saved.map((e) => h('button', { class: 'item', onclick: () => safely(fill({ entry: e.id })) }, h('span', { class: 'grow cut' }, e.username || '（没有用户名）'), h('span', { class: 'dim' }, '填入')))),
    !state.vault.unlocked && h('div', { class: 'sec' }, h('h3', {}, '用保存的账号'), unlockForm(() => fillSheet(t))),
    h('div', { class: 'sec' }, h('h3', {}, '手动输入，或从手机的密码管理器选'), manual));
}

// ==================== 设置 ====================
async function settingsSheet() {
  const s = await call('settings').catch((e) => (toast(e.message), null));
  if (!s) return;
  const ago = when;
  const rule = (key, label, hint) => h('label', { class: 'item' }, h('span', { class: 'grow' }, label, h('span', { class: 'dim' }, hint)), h('input', { type: 'checkbox', checked: s.rules[key], onchange: (e) => safely(call('rules', { [key]: e.target.checked })) }));
  const setBlocked = (blocked) => call('rules', { blocked }).then(settingsSheet);
  const remove = (label, op, data) => { let sure = false; const b = btn(label, () => { if (!sure) { sure = true; b.textContent = '确认移除'; return; } safely(call(op, data).then(settingsSheet)); }, 'small danger'); return b; };
  openSheet('设置',
    h('div', { class: 'sec' }, h('h3', {}, '通知'), h('div', { class: 'list' }, h('div', { class: 'item' }, h('span', { class: 'grow' }, 'AI 需要你时通知我'), btn(s.push ? '关闭' : '打开', () => safely(togglePush(s).then(settingsSheet)), `small ${s.push ? '' : 'main'}`)))),
    h('div', { class: 'sec' }, h('h3', {}, 'AI 的规则'), h('div', { class: 'list' },
      rule('confirmRisky', '重要按钮先问我', '付款、删除、发送、发布这类按钮。按名字识别，可能有漏掉的'),
      rule('askSites', '用新网站先问我', '每个 AI 第一次用某个网站时'),
      rule('ownTabs', '只能用自己打开的网页', '看不到你和其他 AI 打开的'))),
    h('div', { class: 'sec' }, h('h3', {}, '禁止 AI 使用的网站'), s.rules.blocked.length > 0 && h('div', { class: 'list' }, s.rules.blocked.map((b) => h('div', { class: 'item' }, h('span', { class: 'grow cut' }, b), btn('取消', () => safely(setBlocked(s.rules.blocked.filter((x) => x !== b))), 'small')))),
      form([field('网站，包括它的子域名', { name: 'site', placeholder: 'bank.example.com', inputMode: 'url', autocomplete: 'off' })], '禁止', async (v) => { if (v.site.trim()) await setBlocked([...s.rules.blocked, v.site.trim()]); })),
    h('div', { class: 'sec' }, h('h3', {}, '已配对的手机'), h('div', { class: 'list' }, s.devices.map((d) => h('div', { class: 'item' }, h('div', { class: 'grow' }, d.name + (d.id === s.me ? '（这台）' : ''), h('div', { class: 'dim' }, `最近连接 ${ago(d.lastSeen)}`)), remove('移除', 'device.remove', { device: d.id }))))),
    h('div', { class: 'sec' }, h('h3', {}, '能用浏览器的 AI'), s.agents.length ? h('div', { class: 'list' }, s.agents.map((a) => h('div', { class: 'item' }, h('div', { class: 'grow' }, a.name, h('div', { class: 'dim' }, `添加于 ${ago(a.createdAt)}`), a.sites.length > 0 && h('button', { class: 'dim', style: 'text-decoration:underline;min-height:32px', onclick: () => sitesSheet(a) }, `同意过 ${a.sites.length} 个网站`)), remove('移除', 'agent.remove', { agent: a.id })))) : h('p', { class: 'dim' }, '还没有。在电脑上添加后会显示在这里。')));
}
function sitesSheet(a) {
  openSheet(`${a.name} 能用的网站`, h('div', { class: 'list' }, a.sites.map((site) => h('div', { class: 'item' }, h('span', { class: 'grow cut' }, site), btn('取消', () => safely(call('agent.forget', { agent: a.id, site }).then(() => { a.sites = a.sites.filter((x) => x !== site); return a.sites.length ? sitesSheet(a) : settingsSheet(); })), 'small')))), btn('返回设置', () => settingsSheet()));
}
async function togglePush(s) {
  if (s.push) return call('push.off');
  if (!('PushManager' in window)) throw new Error('先把这个网页添加到主屏幕，再从主屏幕打开');
  if (await Notification.requestPermission() !== 'granted') throw new Error('没有得到通知权限，可以在手机设置里打开');
  const reg = await navigator.serviceWorker.ready;
  const key = Uint8Array.from(atob(s.vapid.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  await (await reg.pushManager.getSubscription())?.unsubscribe();
  await call('push.on', { sub: (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })).toJSON() });
  toast('通知已打开');
}

// ==================== 启动 ====================
async function start() {
  const me = await fetch('/api/me').then((r) => r.json()).catch(() => null);
  if (!me) { root.replaceChildren(h('div', { class: 'page welcome' }, h('div', { class: 'stack' }, h('h1', {}, '连不上电脑'), h('p', { class: 'dim' }, '确认电脑没有休眠，手机上的 Tailscale 已打开。'), btn('重试', () => location.reload(), 'main')))); return; }
  if (me.paired) connect(); else pairScreen();
}
navigator.serviceWorker?.register('/sw.js').catch(() => {});
start();
