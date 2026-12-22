// 首页演示：AI 自动走到需要验证码的一步，然后等访客自己接管和交还。
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
let timers = [];
const later = (ms, f) => timers.push(setTimeout(f, ms));

const log = (tool, text, wait) => $('log').append(el('li', { className: wait ? 'wait' : '' }, el('code', { textContent: tool }), el('span', { textContent: text })));
function bar(state, text, ...buttons) {
  $('phone').dataset.s = state;
  $('bar').replaceChildren(el('span', { textContent: text }), ...buttons);
}
const button = (textContent, onclick, className = '') => el('button', { type: 'button', textContent, onclick, className });
const site = (...kids) => $('site').replaceChildren(...kids);

const login = (user, pass) => site(el('b', { textContent: '店铺后台' }), el('div', { className: 'f', textContent: user || '邮箱' }), el('div', { className: 'f', textContent: pass || '密码' }), el('div', { className: 'cta', textContent: '登录' }));
function codePage(enabled) {
  const input = el('input', { className: 'f code', inputMode: 'numeric', maxLength: 6, disabled: !enabled, placeholder: enabled ? '6 位数字' : '', autocomplete: 'off' });
  input.setAttribute('aria-label', '验证码，随便输入 6 位数字');
  site(el('b', { textContent: '输入验证码' }), el('small', { textContent: '已发送到尾号 0142 的手机' }), input,
    el('small', { textContent: enabled ? '这是演示，随便输入 6 位数字。' : '' }));
  return input;
}
const finished = () => site(el('b', { textContent: '今日订单' }), el('table', {}, el('tbody', {}, ...[['手冲壶', '¥268'], ['滤纸 100 张', '¥36'], ['磨豆机', '¥899']].map(([a, b]) => el('tr', {}, el('td', { textContent: a }), el('td', { textContent: b }))))));

function play() {
  timers.forEach(clearTimeout);
  timers = [];
  $('log').replaceChildren();
  $('foot').textContent = 'shop.example';
  bar('agent', 'Claude 正在打开网页');
  login();
  log('browser_open', '打开店铺后台');
  later(1500, () => { bar('agent', 'Claude 正在登录'); login('lin@shop.example', '••••••••••'); log('browser_login', '已填入用户名和密码并提交'); });
  later(3200, () => {
    codePage(false);
    log('browser_handoff', '请用户输入短信验证码，等待中', true);
    bar('call', 'Claude：请输入短信验证码', button('拒绝', refuse, 'plain'), button('接管', take, 'take'));
  });
}
function take() {
  const back = button('交还 AI', giveBack);
  back.disabled = true;
  bar('human', '你在操作，AI 已暂停', back);
  const input = codePage(true);
  input.oninput = () => { input.value = input.value.replace(/\D/g, ''); back.disabled = input.value.length < 6; };
  input.focus({ preventScroll: true });
}
function settle() {
  const li = $('log').querySelector('.wait');
  if (li) { li.className = ''; li.lastChild.textContent = '请用户输入短信验证码'; }
}
const again = () => $('foot').replaceChildren(button('再看一遍', play));
function giveBack() {
  bar('agent', 'Claude 正在查看页面');
  finished();
  settle();
  log('用户已交还', '继续工作');
  later(1100, () => { log('browser_snapshot', '读到今天的 3 笔订单'); bar('agent', 'AI 没有在操作'); again(); });
}
function refuse() {
  bar('agent', 'AI 没有在操作');
  settle();
  log('用户已拒绝', '在对话里问你接下来怎么做');
  again();
}
play();
