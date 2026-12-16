/* PB Performance Coaching — site editor.
   Everything shown on screen is built with textContent / form values, never innerHTML,
   so nothing typed here can run as code in the editor. The server checks everything again. */
'use strict';
(() => {

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const clone = v => JSON.parse(JSON.stringify(v));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
let uid = 0;

function el(tag, a = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(a)) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = v;
    else if (k === 'value') n.value = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) n.append(c instanceof Node ? c : String(c));
  return n;
}

/* ───────── State ───────── */
const S = {
  token: null,
  base: null,          // GitHub version of the page we loaded (stops accidental overwrites)
  orig: null,          // values when loaded
  cur: null,           // values being edited
  pending: new Map(),  // new photos waiting to be published: path -> {data, url}
  loaded: false,
};
const tokenStore = {
  get() { try { return sessionStorage.getItem('pb_token'); } catch { return null; } },
  set(v) { try { v ? sessionStorage.setItem('pb_token', v) : sessionStorage.removeItem('pb_token'); } catch {} },
};

/* ───────── API ───────── */
async function call(action, data = {}) {
  let res;
  try {
    res = await fetch('/api', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(S.token ? { Authorization: 'Bearer ' + S.token } : {}) },
      body: JSON.stringify({ action, ...data }),
      cache: 'no-store',
      credentials: 'omit',
    });
  } catch { throw new Error('No connection. Check your internet and try again.'); }
  const out = await res.json().catch(() => ({}));
  if (res.status === 401 && action !== 'login') {
    S.token = null; tokenStore.set(null);
    showLogin('Your login ran out. Log in again — your unsaved changes are still here.');
    throw new Error('Please log in again.');
  }
  if (!res.ok) throw new Error(out.error || 'Something went wrong. Please try again.');
  return out;
}

/* ───────── UI helpers ───────── */
let toastT;
function toast(msg, kind = 'ok') {
  const t = $('#toast');
  t.textContent = msg; t.className = `toast show ${kind === 'err' ? 'err' : ''}`;
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), kind === 'err' ? 6000 : 3500);
}
function ask(title, text, ok = 'OK', danger = false) {
  const d = $('#dlg');
  $('#dlgTitle').textContent = title; $('#dlgText').textContent = text;
  $('#dlgOk').textContent = ok; $('#dlgOk').className = `btn ${danger ? 'btn--danger' : 'btn--main'}`;
  d.returnValue = '';
  d.showModal();
  return new Promise(r => d.addEventListener('close', () => r(d.returnValue === 'ok'), { once: true }));
}
async function busy(btn, fn) {
  btn.classList.add('is-busy'); btn.disabled = true;
  try { return await fn(); } finally { btn.classList.remove('is-busy'); btn.disabled = false; }
}
const grow = t => { if (t.tagName !== 'TEXTAREA' || t.id === 'artBody' || !t.offsetParent) return; t.style.height = 'auto'; t.style.height = t.scrollHeight + 2 + 'px'; };
const growAll = root => $$('textarea', root).forEach(grow);
const imgUrl = src => (S.pending.get(src) || {}).url || '/' + src;

/* ───────── Login ───────── */
function showLogin(msg) {
  $('#login').hidden = false;
  $('#app').hidden = !S.loaded;
  if (S.loaded) { $('#login').style.cssText = 'position:fixed;inset:0;z-index:70;background:rgba(8,14,18,.97)'; }
  if (msg) $('#loginMsg').textContent = msg;
  $('#loginErr').textContent = '';
  setTimeout(() => $('#pw').focus(), 50);
}
$('#loginForm').addEventListener('submit', async e => {
  e.preventDefault();
  const pw = $('#pw').value;
  if (!pw) return;
  $('#loginErr').textContent = '';
  await busy($('#loginBtn'), async () => {
    try {
      const { token } = await call('login', { password: pw });
      S.token = token; tokenStore.set(token);
      $('#pw').value = '';
      $('#login').hidden = true; $('#login').style.cssText = '';
      start();
    } catch (err) { $('#loginErr').textContent = err.message; }
  });
});
$('#pwEye').addEventListener('click', () => {
  const i = $('#pw'), show = i.type === 'password';
  i.type = show ? 'text' : 'password';
  $('#pwEye').textContent = show ? 'Hide' : 'Show';
  $('#pwEye').setAttribute('aria-label', show ? 'Hide password' : 'Show password');
});
$('#logout').addEventListener('click', async () => {
  if (dirty() && !(await ask('Log out?', 'You have changes that aren\'t published yet. They will be lost.', 'Log out', true))) return;
  S.token = null; tokenStore.set(null); S.orig = S.cur = null;
  location.reload();
});

/* ───────── Tabs ───────── */
$$('.tab').forEach(t => t.addEventListener('click', () => {
  $$('.tab').forEach(x => { x.classList.toggle('is-on', x === t); x.setAttribute('aria-selected', x === t); });
  $$('.panel').forEach(p => { p.hidden = p.id !== 'tab-' + t.dataset.tab; });
  if (t.dataset.tab === 'history') loadHistory();
  if (t.dataset.tab === 'site') growAll($('#sections'));
  refreshBar();
  window.scrollTo(0, 0);
}));

/* ───────── Reading the page ───────── */
function readRich(node) {
  const c = node.cloneNode(true);
  c.querySelectorAll('br').forEach(b => b.replaceWith('\n'));
  c.querySelectorAll('strong,b').forEach(b => b.replaceWith('**' + b.textContent + '**'));
  return c.textContent.replace(/[ \t]*\n[ \t]*/g, '\n').trim();
}
const txt = n => (n ? n.textContent.trim() : '');

function readList(node) {
  const kind = node.dataset.kind;
  const kids = [...node.children];
  if (kind === 'bullet') return kids.map(li => ({ text: readRich(li) }));
  if (kind === 'cred') return kids.map(s => ({ text: txt(s) }));
  if (kind === 'faq') return kids.map(d => ({ q: txt($('summary', d)), a: readRich($('.faq-body', d)) }));
  if (kind === 'stat') return kids.map(s => {
    const v = $('.stat__v', s).cloneNode(true);
    const before = txt($('s', v)), unit = txt($('u', v));
    v.querySelectorAll('s,u').forEach(x => x.remove());
    return { label: txt($('.stat__l', s)), before, after: v.textContent.replace('→', '').trim(), unit };
  });
  if (kind === 'testimonial') return kids.map(c => {
    const img = $('img', c);
    return {
      photo: img ? { src: img.getAttribute('src'), w: +img.getAttribute('width') || 800, h: +img.getAttribute('height') || 800 } : null,
      heading: txt($('.result-card__heading', c)),
      quote: readRich($('.result-card__quote', c)).replace(/^["“”]+|["“”]+$/g, ''),
      name: txt($('.result-card__attr', c)).replace(/^[—–-]\s*/, ''),
    };
  });
  return [];
}

function extract(doc) {
  const m = { settings: {}, text: {}, images: {}, lists: {}, hidden: {}, bg: {} };
  $$('[data-e]', doc).forEach(n => {
    const k = n.dataset.e;
    if (n.tagName === 'IMG') m.images[k] = { src: n.getAttribute('src') || '', alt: n.getAttribute('alt') || '', w: +n.getAttribute('width') || 0, h: +n.getAttribute('height') || 0 };
    else if (n.tagName === 'META') m.text[k] = n.getAttribute('content') || '';
    else if (n.tagName === 'TITLE') m.text[k] = n.textContent.trim();
    else m.text[k] = readRich(n);
  });
  $$('[data-list]', doc).forEach(n => { m.lists[n.dataset.list] = readList(n); });
  $$('section[data-sec]', doc).forEach(n => {
    m.hidden[n.dataset.sec] = n.hasAttribute('hidden');
    const b = /--img:url\('([^']*)'\)/.exec(n.getAttribute('style') || '');
    if (b) m.bg[n.dataset.sec] = b[1];
  });
  m.settings.apply = $('[data-e="nav-1"]', doc)?.getAttribute('href') || '';
  m.settings.email = ($('a[href^="mailto:"]', doc)?.getAttribute('href') || '').slice(7);
  m.settings.instagram = $('a[href*="instagram.com"]', doc)?.getAttribute('href') || '';
  m.settings.youtube = (/embed\/([A-Za-z0-9_-]{11})/.exec($('#vslFrame', doc)?.getAttribute('src') || '') || [])[1] || '';
  return m;
}

/* ───────── Changes ───────── */
function diff() {
  const o = S.orig, c = S.cur, ch = {};
  let n = 0;
  const put = (g, k, v) => { (ch[g] = ch[g] || {})[k] = v; n++; };
  for (const k in c.text) if (c.text[k] !== o.text[k]) put('text', k, c.text[k]);
  for (const k in c.images) {
    const a = c.images[k], b = o.images[k];
    if (a.src !== b.src) put('images', k, { src: a.src, w: a.w, h: a.h, alt: a.alt });
    else if (a.alt !== b.alt) put('images', k, { alt: a.alt });
  }
  for (const k in c.lists) if (!same(c.lists[k], o.lists[k])) put('lists', k, c.lists[k]);
  for (const k in c.hidden) if (c.hidden[k] !== o.hidden[k]) put('hidden', k, c.hidden[k]);
  for (const k in c.bg) if (c.bg[k] !== o.bg[k]) put('bg', k, c.bg[k]);
  for (const k in c.settings) if (c.settings[k] !== o.settings[k]) put('settings', k, c.settings[k]);
  const used = new Set(JSON.stringify(ch).match(/images\/uploads\/[a-z0-9-]+\.(?:jpg|png|webp)/g) || []);
  const images = [...S.pending].filter(([p]) => used.has(p)).map(([path, v]) => ({ path, data: v.data }));
  return { changes: ch, count: n, images };
}
const dirty = () => !!(S.cur && diff().count);

function refreshBar() {
  if (!S.cur) return;
  const { count } = diff();
  const onSite = !$('#tab-site').hidden;
  $('#bar').hidden = !count || !onSite;
  $('#barCount').textContent = `${count} change${count === 1 ? '' : 's'} not live yet`;
  $$('details.card').forEach(card => {
    const changed = !!card.querySelector('.is-changed');
    $('.pill--changed', card).hidden = !changed;
  });
}
window.addEventListener('beforeunload', e => { if (dirty()) { e.preventDefault(); e.returnValue = ''; } });

/* ───────── Photos ───────── */
function pickFile() {
  return new Promise(resolve => {
    const i = el('input', { type: 'file', accept: 'image/*' });
    i.addEventListener('change', () => resolve(i.files[0] || null), { once: true });
    i.click();
  });
}
async function processPhoto(file, maxSide = 1800) {
  if (!file || !/^image\//.test(file.type || 'image/')) throw new Error('Please choose a photo.');
  if (file.size > 40 * 1024 * 1024) throw new Error('That photo is too big. Try a smaller one.');
  let bmp;
  try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch {
    bmp = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error('That file couldn\'t be opened as a photo.')); im.src = URL.createObjectURL(file); });
  }
  const sw = bmp.width, sh = bmp.height, k = Math.min(1, maxSide / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * k)), h = Math.max(1, Math.round(sh * k));
  const cv = el('canvas', { width: w, height: h });
  const cx = cv.getContext('2d');
  cx.fillStyle = '#080e12'; cx.fillRect(0, 0, w, h);
  cx.drawImage(bmp, 0, 0, w, h);
  // Re-encoding as JPEG also strips hidden data like GPS location from phone photos.
  let blob, q = 0.84;
  do { blob = await new Promise(r => cv.toBlob(r, 'image/jpeg', q)); q -= 0.12; } while (blob && blob.size > 1.4 * 1024 * 1024 && q > 0.4);
  if (!blob) throw new Error('That photo couldn\'t be processed.');
  const data = await new Promise(r => { const fr = new FileReader(); fr.onload = () => r(String(fr.result).split(',')[1]); fr.readAsDataURL(blob); });
  const rand = [...crypto.getRandomValues(new Uint8Array(5))].map(b => b.toString(36).padStart(2, '0')).join('').slice(0, 8);
  const path = `images/uploads/${Date.now().toString(36)}-${rand}.jpg`;
  S.pending.set(path, { data, url: URL.createObjectURL(blob) });
  return { src: path, w, h };
}
async function choosePhoto(btn, maxSide) {
  const file = await pickFile();
  if (!file) return null;
  try { return await busy(btn, () => processPhoto(file, maxSide)); }
  catch (e) { toast(e.message, 'err'); return null; }
}

/* ───────── Field builders ───────── */
// A text field bound to get/set functions. `orig` returns the published value.
function textField({ label, get, set, orig, multi = true, type = 'text', hint, max, placeholder, validate, onInput }) {
  const id = 'f' + (++uid);
  // Plain one-line text still wraps on small screens (a textarea that refuses new lines), so nothing is hidden off the edge.
  const oneLine = !multi && type === 'text';
  const input = multi || oneLine ? el('textarea', { id, rows: 1, placeholder }) : el('input', { id, type, placeholder, autocomplete: 'off', spellcheck: 'false' });
  if (oneLine) {
    input.classList.add('one');
    input.addEventListener('keydown', e => { if (e.key === 'Enter') e.preventDefault(); });
    input.addEventListener('input', () => { if (/[\r\n]/.test(input.value)) input.value = input.value.replace(/\s*[\r\n]+\s*/g, ' '); }, true);
  }
  input.value = get();
  const err = el('span', { class: 'f__err', hidden: true });
  const count = max ? el('span', { class: 'f__count' }) : null;
  const undo = el('button', { type: 'button', class: 'undo', text: 'Undo' });
  const wrap = el('div', { class: 'f' },
    el('div', { class: 'f__top' }, el('label', { class: 'f__l', for: id, text: label }), el('span', { class: 'row' }, count, undo)),
    input, hint && el('span', { class: 'f__h', text: hint }), err);
  const sync = () => {
    wrap.classList.toggle('is-changed', get() !== orig() || input.value !== orig());
    if (count) { count.textContent = `${input.value.length}/${max}`; count.classList.toggle('is-over', input.value.length > max); }
  };
  input.addEventListener('input', () => {
    const v = input.value;
    const problem = validate ? validate(v) : null;
    err.hidden = !problem; err.textContent = problem || '';
    if (!problem) set(v);
    grow(input); sync(); refreshBar(); onInput && onInput(v);
  });
  undo.addEventListener('click', () => { set(orig()); input.value = orig(); err.hidden = true; grow(input); sync(); refreshBar(); onInput && onInput(input.value); });
  sync();
  return wrap;
}

// A photo field: value is {src, w, h}. Optional `alt` binding for the description.
function photoField({ label, get, set, orig, removable, maxSide, hint }) {
  const wrap = el('div', { class: 'f' });
  const draw = () => {
    const v = get();
    wrap.replaceChildren();
    const undo = el('button', { type: 'button', class: 'undo', text: 'Undo', onclick: () => { set(clone(orig())); draw(); refreshBar(); } });
    const pick = el('button', { type: 'button', class: 'btn', text: v && v.src ? 'Replace photo' : 'Add photo' });
    pick.addEventListener('click', async () => { const p = await choosePhoto(pick, maxSide); if (p) { set({ ...(get() || {}), ...p }); draw(); refreshBar(); } });
    const del = removable && v && v.src ? el('button', { type: 'button', class: 'btn btn--ghost btn--danger', text: 'Remove photo', onclick: () => { set(null); draw(); refreshBar(); } }) : null;
    wrap.append(
      el('div', { class: 'f__top' }, el('span', { class: 'f__l', text: label }), undo),
      el('div', { class: 'ph' },
        v && v.src ? el('img', { class: 'ph__img', src: imgUrl(v.src), alt: '' }) : el('div', { class: 'ph__img ph__img--empty', text: 'No photo' }),
        el('div', { class: 'ph__btns' }, pick, del)),
      hint ? el('span', { class: 'f__h', text: hint }) : '');
    const o = orig();
    wrap.classList.toggle('is-changed', (v && v.src) !== (o && o.src));
  };
  draw();
  return wrap;
}

function switchField({ get, set, orig }) {
  const input = el('input', { type: 'checkbox', role: 'switch', 'aria-label': 'Show this section on the website' });
  input.checked = !get();
  const sub = el('span', { class: 'switch__s' });
  const wrap = el('label', { class: 'f switch' }, el('span', {}, el('span', { class: 'switch__t', text: 'Show this section on the website' }), sub), input);
  const sync = () => {
    sub.textContent = input.checked ? 'Visible to visitors' : 'Hidden — visitors won\'t see it';
    wrap.classList.toggle('is-changed', get() !== orig());
    wrap.closest('.card')?.querySelector('.pill--hidden')?.toggleAttribute('hidden', !get());
  };
  input.addEventListener('change', () => { set(!input.checked); sync(); refreshBar(); });
  queueMicrotask(sync);
  return wrap;
}

/* ───────── Lists ───────── */
const KIND = {
  testimonial: { name: 'Testimonial', title: 'Testimonials', add: 'Add a testimonial', blank: () => ({ photo: null, heading: '', quote: '', name: '' }) },
  bullet: { name: 'Point', title: 'Bullet points', add: 'Add a point', blank: () => ({ text: '' }) },
  stat: { name: 'Result', title: 'Before → after results', add: 'Add a result', blank: () => ({ label: '', before: '', after: '', unit: 'kg' }) },
  cred: { name: 'Badge', title: 'Badges under the headline', add: 'Add a badge', blank: () => ({ text: '' }) },
  faq: { name: 'Question', title: 'Questions', add: 'Add a question', blank: () => ({ q: '', a: '' }) },
};

function listField(key, kind, title) {
  const K = KIND[kind];
  const wrap = el('div', { class: 'list' });
  const items = () => S.cur.lists[key];
  const origItems = () => S.orig.lists[key];
  const draw = () => {
    wrap.replaceChildren();
    const undo = el('button', { type: 'button', class: 'undo', text: 'Undo all', onclick: () => { S.cur.lists[key] = clone(origItems()); draw(); refreshBar(); } });
    wrap.append(el('div', { class: 'list__top' }, el('span', { class: 'f__l', text: title || K.title }), undo));
    items().forEach((it, i) => wrap.append(itemCard(kind, K, it, i)));
    wrap.append(el('button', { type: 'button', class: 'add', text: '＋ ' + K.add, onclick: () => {
      items().push(K.blank()); draw(); refreshBar();
      const last = wrap.querySelectorAll('.item'); last[last.length - 1]?.querySelector('textarea,input')?.focus();
    } }));
    sync();
    requestAnimationFrame(() => growAll(wrap));
  };
  const sync = () => wrap.classList.toggle('is-changed', !same(items(), origItems()));
  const move = (i, d) => { const a = items(); [a[i], a[i + d]] = [a[i + d], a[i]]; draw(); refreshBar(); };
  const remove = async i => {
    const it = items()[i];
    const label = it.name || it.heading || it.q || it.text || it.label || '';
    if (Object.values(it).some(v => v && String(v).trim()) && !(await ask(`Remove this ${K.name.toLowerCase()}?`, label ? `“${String(label).slice(0, 80)}”` : 'It will be removed when you publish.', 'Remove', true))) return;
    items().splice(i, 1); draw(); refreshBar();
  };
  const bind = (it, prop, opts) => textField({
    get: () => it[prop] ?? '', set: v => { it[prop] = v; sync(); }, orig: () => it[prop] ?? '', ...opts,
  });
  function itemCard(kind, K, it, i) {
    const n = items().length;
    const ctl = el('div', { class: 'item__ctl' },
      el('button', { type: 'button', class: 'ic', 'aria-label': 'Move up', title: 'Move up', text: '↑', disabled: i === 0, onclick: () => move(i, -1) }),
      el('button', { type: 'button', class: 'ic', 'aria-label': 'Move down', title: 'Move down', text: '↓', disabled: i === n - 1, onclick: () => move(i, 1) }),
      el('button', { type: 'button', class: 'ic ic--del', 'aria-label': 'Remove', title: 'Remove', text: '✕', onclick: () => remove(i) }));
    if (kind === 'bullet' || kind === 'cred') {
      return el('div', { class: 'item item--row' }, bind(it, 'text', { label: `${K.name} ${i + 1}`, multi: kind === 'bullet' }), ctl);
    }
    const card = el('div', { class: 'item' }, el('div', { class: 'item__head' }, el('span', { class: 'item__n', text: `${K.name} ${i + 1}` }), ctl));
    if (kind === 'testimonial') {
      card.append(
        photoField({ label: 'Photo (optional)', get: () => it.photo, set: v => { it.photo = v; sync(); }, orig: () => it.photo, removable: true, maxSide: 1400 }),
        bind(it, 'name', { label: 'Player\'s name', multi: false }),
        bind(it, 'heading', { label: 'Headline', multi: false }),
        bind(it, 'quote', { label: 'What they said', hint: 'Quote marks are added for you.' }));
    } else if (kind === 'faq') {
      card.append(bind(it, 'q', { label: 'Question', multi: false }), bind(it, 'a', { label: 'Answer' }));
    } else if (kind === 'stat') {
      card.append(el('div', { class: 'stat4' },
        bind(it, 'label', { label: 'What', multi: false, placeholder: 'Squat' }),
        bind(it, 'before', { label: 'Before', multi: false, placeholder: '125' }),
        bind(it, 'after', { label: 'After', multi: false, placeholder: '140' }),
        bind(it, 'unit', { label: 'Unit', multi: false, placeholder: 'kg' })));
    }
    return card;
  }
  draw();
  return wrap;
}

/* ───────── Building the editor ───────── */
const SECTION_NAMES = {
  hero: ['Top of the page', 'The first thing visitors see'],
  video: ['Video', 'Your YouTube video'],
  owen: ['Owen\'s story', 'Main result with before → after numbers'],
  familiar: ['Does this sound familiar?', 'The problems players recognise'],
  problem: ['The core problem', ''],
  results1: ['Testimonials · set 1', ''],
  how: ['How it works', 'The 3 steps'],
  results2: ['Testimonials · set 2', ''],
  included: ['What\'s included', ''],
  who: ['Who it\'s for', 'For you / not for you'],
  results3: ['Testimonials · set 3', ''],
  about: ['Meet Paddy', 'Your bio and photos'],
  faq: ['FAQs', 'Questions and answers'],
  final: ['Final call to action', 'Bottom of the page'],
};
function labelFor(n) {
  if (n.tagName === 'IMG') return 'Photo';
  if (n.closest('.btn-fill')) return 'Button text';
  if (n.tagName === 'FIGCAPTION') return 'Photo caption';
  const c = n.classList;
  const map = [['hero__tag', 'Label above the headline'], ['hero__h', 'Main headline'], ['hero__s', 'Intro line'], ['cta-note', 'Note under the button'],
    ['s-eyebrow', 'Small heading'], ['s-h', 'Headline'], ['s-strong', 'Highlighted line'], ['s-body', 'Paragraph'], ['outcome', 'Result line'],
    ['result-card__quote', 'Quote'], ['result-card__attr', 'Name'], ['step__title', 'Step title'], ['step__body', 'Step description'],
    ['inc-title', 'Included'], ['inc-note', 'Note under the list'], ['fit-head', 'List heading']];
  for (const [k, v] of map) if (c.contains(k)) return v;
  return 'Text';
}

function textFor(key, label, opts = {}) {
  return textField({ label, get: () => S.cur.text[key], set: v => { S.cur.text[key] = v; }, orig: () => S.orig.text[key], ...opts });
}
function imageFor(key, n) {
  const decorative = n.getAttribute('aria-hidden') === 'true';
  const box = el('div', { class: 'f', style: 'gap:.6rem' });
  box.append(photoField({
    label: n.classList.contains('hero__img') ? 'Main photo' : 'Photo',
    get: () => S.cur.images[key], orig: () => S.orig.images[key],
    set: v => { Object.assign(S.cur.images[key], v ? { src: v.src, w: v.w, h: v.h } : clone(S.orig.images[key])); },
    maxSide: n.classList.contains('hero__img') ? 1600 : 1800,
  }));
  if (!decorative) box.append(textField({
    label: 'Describe the photo', hint: 'One sentence about what\'s in it. Helps Google and blind visitors.',
    get: () => S.cur.images[key].alt, set: v => { S.cur.images[key].alt = v; }, orig: () => S.orig.images[key].alt,
  }));
  return box;
}

function card({ sec, name, sub, thumb, icon, open, body }) {
  const d = el('details', { class: 'card', 'data-sec': sec || null, open: open || null });
  d.append(el('summary', { class: 'card__head' },
    thumb ? el('img', { class: 'card__thumb', src: thumb, alt: '', loading: 'lazy', onerror: e => e.target.replaceWith(el('span', { class: 'card__ico', 'aria-hidden': 'true', text: icon || '•' })) }) : el('span', { class: 'card__ico', 'aria-hidden': 'true', text: icon || '•' }),
    el('span', { class: 'card__txt' },
      el('span', { class: 'card__name' }, name, el('span', { class: 'pill pill--hidden', text: 'Hidden', hidden: true }), el('span', { class: 'pill pill--changed', text: 'Edited', hidden: true })),
      sub ? el('span', { class: 'card__sub', text: sub }) : null),
    el('svg', {}),
  ));
  // chevron
  const chev = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  chev.setAttribute('class', 'card__chev'); chev.setAttribute('width', '18'); chev.setAttribute('height', '18'); chev.setAttribute('viewBox', '0 0 24 24');
  chev.innerHTML = '<path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>';
  d.querySelector('summary').lastChild.replaceWith(chev);
  const b = el('div', { class: 'card__body' });
  body.forEach(x => x && b.append(x));
  d.append(b);
  d.addEventListener('toggle', () => { if (d.open) requestAnimationFrame(() => growAll(d)); });
  return d;
}

const ytId = v => {
  v = v.trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(v)) return v;
  const m = /(?:youtu\.be\/|[?&]v=|\/embed\/|\/shorts\/|\/live\/)([A-Za-z0-9_-]{11})/.exec(v);
  return m ? m[1] : null;
};

function build(doc) {
  const root = $('#sections');
  root.replaceChildren();
  const set = k => v => { S.cur.settings[k] = v; };
  const orig = k => () => S.orig.settings[k];

  // Essentials
  root.append(card({
    name: 'Contact & links', sub: 'Apply button link, email, Instagram', icon: '@', body: [
      textField({ label: 'Application form link', multi: false, type: 'url', hint: 'Every "Apply" button on the site opens this link.',
        get: () => S.cur.settings.apply, set: set('apply'), orig: orig('apply'),
        validate: v => /^https:\/\/[^\s"'<>]+\.[^\s"'<>]+$/i.test(v.trim()) ? null : 'Paste the full link, starting with https://' }),
      textField({ label: 'Email address', multi: false, type: 'email', hint: 'Shown at the bottom of the page.',
        get: () => S.cur.settings.email, set: v => set('email')(v.trim()), orig: orig('email'),
        validate: v => /^[^\s@"<>]+@[^\s@"<>]+\.[a-z]{2,}$/i.test(v.trim()) ? null : 'That doesn\'t look like an email address.' }),
      textField({ label: 'Instagram link', multi: false, type: 'url',
        get: () => S.cur.settings.instagram, set: v => set('instagram')(v.trim()), orig: orig('instagram'),
        validate: v => /^https:\/\/(www\.)?instagram\.com\/[A-Za-z0-9._]{1,60}\/?$/.test(v.trim()) ? null : 'Should look like https://www.instagram.com/yourname/' }),
    ],
  }));

  // Google listing
  const serpT = el('div', { class: 'serp__t' }), serpD = el('div', { class: 'serp__d' });
  const drawSerp = () => {
    const t = S.cur.text['meta-title'], d = S.cur.text['meta-desc'];
    serpT.textContent = t.length > 62 ? t.slice(0, 60) + '…' : t;
    serpD.textContent = d.length > 160 ? d.slice(0, 157) + '…' : d;
  };
  drawSerp();
  root.append(card({
    name: 'Google listing', sub: 'How the site appears in Google search', icon: 'G', body: [
      el('div', { class: 'serp', 'aria-label': 'Google preview' }, el('div', { class: 'serp__url', text: 'pbperformancecoaching.com' }), serpT, serpD),
      textFor('meta-title', 'Page title', { max: 60, hint: 'The blue link on Google. Keep it under 60 characters.', onInput: drawSerp }),
      textFor('meta-desc', 'Description', { max: 155, hint: 'The grey text under the link. Keep it under 155 characters.', onInput: drawSerp }),
    ],
  }));

  // Top bar & sticky button
  root.append(card({
    name: 'Top bar & sticky button', sub: 'Header button and the Apply bar on phones', icon: '▤', body: [
      textFor('nav-1', 'Top bar button', { multi: false }),
      textFor('dock-1', 'Sticky bar text (phones)', { multi: false }),
      textFor('dock-2', 'Sticky bar button', { multi: false }),
    ],
  }));

  // Page sections, in page order
  $$('section[data-sec]', doc).forEach(sec => {
    const key = sec.dataset.sec;
    const [name, sub] = SECTION_NAMES[key] || [key, ''];
    const body = [switchField({ get: () => S.cur.hidden[key], set: v => { S.cur.hidden[key] = v; }, orig: () => S.orig.hidden[key] })];
    if (key === 'video') {
      const thumb = el('img', { class: 'yt', alt: 'Video thumbnail' });
      thumb.addEventListener('error', () => { thumb.hidden = true; });
      thumb.addEventListener('load', () => { thumb.hidden = false; });
      const drawThumb = () => { thumb.src = `https://i.ytimg.com/vi/${S.cur.settings.youtube}/hqdefault.jpg`; };
      drawThumb();
      body.push(textField({
        label: 'YouTube video', multi: false, type: 'url', hint: 'Paste the link from YouTube\'s Share button.',
        get: () => 'https://youtu.be/' + S.cur.settings.youtube, set: v => { S.cur.settings.youtube = ytId(v); },
        orig: () => 'https://youtu.be/' + S.orig.settings.youtube,
        validate: v => ytId(v) ? null : 'That doesn\'t look like a YouTube link.', onInput: drawThumb,
      }), thumb);
    }
    if (S.cur.bg[key] !== undefined) {
      body.push(photoField({
        label: 'Background photo', hint: 'Sits behind the text. Pick a photo with space where the words go.',
        get: () => ({ src: S.cur.bg[key] }), set: v => { S.cur.bg[key] = v ? v.src : S.orig.bg[key]; }, orig: () => ({ src: S.orig.bg[key] }), maxSide: 2000,
      }));
    }
    $$('[data-e], [data-list]', sec).forEach(n => {
      if (n.dataset.list) {
        const title = n.classList.contains('checklist--tick') ? 'This is for you if…' : n.classList.contains('checklist--x') ? 'This is not for you if…' : null;
        body.push(listField(n.dataset.list, n.dataset.kind, title));
      } else if (n.tagName === 'IMG') body.push(imageFor(n.dataset.e, n));
      else {
        const l = labelFor(n);
        body.push(textFor(n.dataset.e, l, { multi: !/^(Button text|Small heading|Label above the headline|Step title|Name|List heading)$/.test(l) }));
      }
    });
    const firstImg = $('img[data-e]', sec);
    const thumbSrc = S.cur.bg[key] || (firstImg && firstImg.getAttribute('src'));
    const headline = $('h1, h2', sec);
    const c = card({ sec: key, name, sub: sub || (headline ? txt(headline) : ''), thumb: key === 'video' ? `https://i.ytimg.com/vi/${S.cur.settings.youtube}/default.jpg` : thumbSrc ? '/' + thumbSrc : null, icon: '¶', body });
    $('.pill--hidden', c).hidden = !S.cur.hidden[key];
    root.append(c);
  });
  refreshBar();
}

function setFrom(html, sha) {
  // Read-only copy of the page; its inline event handlers are stripped (they never run here anyway).
  const doc = new DOMParser().parseFromString(html.replace(/\son[a-z]+="[^"]*"/gi, ''), 'text/html');
  S.base = sha;
  S.orig = extract(doc);
  S.cur = clone(S.orig);
  for (const v of S.pending.values()) URL.revokeObjectURL(v.url);
  S.pending.clear();
  build(doc);
}

async function load() {
  try {
    const { html, sha } = await call('load');
    S.loaded = true;
    setFrom(html, sha);
  } catch (e) {
    $('#sections').replaceChildren(el('p', { class: 'loading', text: e.message }), el('div', { class: 'row', style: 'justify-content:center' }, el('button', { type: 'button', class: 'btn', text: 'Try again', onclick: load })));
  }
}

function start() {
  $('#app').hidden = false;
  if (!S.loaded) load(); else refreshBar();
}

/* ───────── Publish / preview / discard ───────── */
$('#publish').addEventListener('click', async () => {
  const d = diff();
  if (!d.count) return;
  if (!(await ask(`Publish ${d.count} change${d.count === 1 ? '' : 's'}?`, 'Your changes will be live on the website in about a minute.', 'Publish'))) return;
  await busy($('#publish'), async () => {
    try {
      const r = await call('save', { base: S.base, changes: d.changes, images: d.images, count: d.count });
      setFrom(r.html, r.sha);
      toast('Published! Live in about a minute.');
    } catch (e) { toast(e.message, 'err'); }
  });
});

$('#discard').addEventListener('click', async () => {
  if (!(await ask('Discard your changes?', 'Everything you changed since the last publish will be undone.', 'Discard', true))) return;
  S.cur = clone(S.orig);
  const { html, sha } = await call('load').catch(e => { toast(e.message, 'err'); return {}; });
  if (html) setFrom(html, sha);
});

$('#previewBtn').addEventListener('click', async () => {
  const d = diff();
  await busy($('#previewBtn'), async () => {
    try {
      const { html } = await call('preview', { base: S.base, changes: d.changes, images: d.images });
      // Shown in a sealed frame: no scripts, no access to the editor or its login.
      $('#pvFrame').srcdoc = html;
      $('#pv').hidden = false;
      document.body.style.overflow = 'hidden';
    } catch (e) { toast(e.message, 'err'); }
  });
});
$('#pvClose').addEventListener('click', () => { $('#pv').hidden = true; document.body.style.overflow = ''; $('#pvFrame').removeAttribute('srcdoc'); });
$$('.seg__b').forEach(b => b.addEventListener('click', () => {
  $$('.seg__b').forEach(x => x.classList.toggle('is-on', x === b));
  $('#pv').classList.toggle('is-desktop', b.dataset.size === 'desktop');
}));

/* ───────── History ───────── */
const fmtDate = iso => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
async function loadHistory() {
  const box = $('#history');
  box.replaceChildren(el('p', { class: 'loading', text: 'Loading…' }));
  try {
    const { versions } = await call('history');
    box.replaceChildren(...versions.map((v, i) => el('div', { class: 'ver' },
      el('div', {}, el('div', { class: 'ver__d', text: fmtDate(v.date) }), el('div', { class: 'ver__m', text: v.message.replace(/^Site editor: /, '') })),
      i === 0 ? el('span', { class: 'ver__now', text: 'Live now' }) : el('button', { type: 'button', class: 'btn', text: 'Restore', onclick: e => restore(v, e.currentTarget) }))));
  } catch (e) { box.replaceChildren(el('p', { class: 'loading', text: e.message })); }
}
async function restore(v, btn) {
  const warn = dirty() ? '\n\nYour unpublished changes will be lost.' : '';
  if (!(await ask('Restore this version?', `The website will go back to how it was on ${fmtDate(v.date)}. You can undo this by restoring again.${warn}`, 'Restore'))) return;
  await busy(btn, async () => {
    try {
      const r = await call('restore', { sha: v.sha, label: fmtDate(v.date) });
      setFrom(r.html, r.sha);
      toast('Restored. Live in about a minute.');
      loadHistory();
    } catch (e) { toast(e.message, 'err'); }
  });
}

/* ───────── Articles ───────── */
const artBody = $('#artBody');
const insert = (before, after = '', placeholder = '') => {
  const s = artBody.selectionStart, e = artBody.selectionEnd, sel = artBody.value.slice(s, e) || placeholder;
  artBody.setRangeText(before + sel + after, s, e, 'end'); artBody.focus(); drawArticle();
};
const linePrefix = p => {
  const pos = artBody.selectionStart;
  const atStart = pos === 0 || artBody.value[pos - 1] === '\n';
  artBody.setRangeText((atStart ? '' : '\n') + p, pos, pos, 'end'); artBody.focus(); drawArticle();
};
$$('[data-md]').forEach(b => b.addEventListener('click', () => {
  ({ bold: () => insert('**', '**', 'bold text'), h2: () => linePrefix('## '), list: () => linePrefix('- '), quote: () => linePrefix('> ') })[b.dataset.md]();
}));
$('#artImg').addEventListener('change', async e => {
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  const chip = e.target.closest('.chip');
  chip.style.opacity = '.5';
  try {
    const p = await processPhoto(file, 1600);
    const { data } = S.pending.get(p.src); S.pending.delete(p.src);
    const { url } = await call('upload', { content: data });
    insert(`\n![photo](${url})\n`);
    toast('Photo added');
  } catch (err) { toast(err.message, 'err'); }
  finally { chip.style.opacity = ''; }
});

// Same rules as the live article page: escape everything, only http(s) links and photos.
function mdToNodes(md) {
  const out = document.createDocumentFragment();
  let list = null;
  const inline = (text) => {
    const f = document.createDocumentFragment();
    const re = /!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\*\*(.+?)\*\*|\*(.+?)\*/g;
    let last = 0, m;
    while ((m = re.exec(text))) {
      f.append(text.slice(last, m.index));
      if (m[2]) f.append(el('img', { src: m[2], alt: m[1] }));
      else if (m[4]) f.append(el('a', { href: m[4], target: '_blank', rel: 'noopener', text: m[3] }));
      else if (m[5]) f.append(el('strong', { text: m[5] }));
      else f.append(el('em', { text: m[6] }));
      last = re.lastIndex;
    }
    f.append(text.slice(last));
    return f;
  };
  for (const raw of md.split('\n')) {
    const line = raw.trimEnd();
    const li = /^[-*] (.*)/.exec(line);
    if (li) { if (!list) { list = el('ul'); out.append(list); } list.append(el('li', {}, inline(li[1]))); continue; }
    list = null;
    if (!line.trim()) continue;
    let m;
    if ((m = /^#{2,3} (.*)/.exec(line))) out.append(el('h2', {}, inline(m[1])));
    else if ((m = /^> (.*)/.exec(line))) out.append(el('blockquote', {}, inline(m[1])));
    else if (/^---+$/.test(line)) out.append(el('hr'));
    else out.append(el('p', {}, inline(line)));
  }
  return out;
}
function drawArticle() {
  const p = $('#artPreview');
  if (p.hidden) return;
  p.replaceChildren(el('h1', { text: $('#artTitle').value.trim() || 'Your title' }), mdToNodes(artBody.value));
}
artBody.addEventListener('input', drawArticle);
$('#artTitle').addEventListener('input', drawArticle);
$('#artPreviewBtn').addEventListener('click', () => {
  const p = $('#artPreview'); p.hidden = !p.hidden;
  $('#artPreviewBtn').textContent = p.hidden ? 'Preview' : 'Hide preview';
  drawArticle();
});
$('#artPublish').addEventListener('click', async () => {
  const title = $('#artTitle').value.trim(), content = artBody.value.trim();
  if (!title || !content) { toast('Add a title and some text first.', 'err'); return; }
  if (!(await ask('Publish this article?', `“${title}” will appear on the Articles page straight away.`, 'Publish'))) return;
  await busy($('#artPublish'), async () => {
    try {
      const { number } = await call('publish', { title, content });
      $('#artTitle').value = ''; artBody.value = ''; drawArticle();
      toast('Article published!');
      if (await ask('Article published', 'Do you want to open it?', 'Open article')) window.open(`/pb-article.html?id=${Number(number)}`, '_blank', 'noopener');
    } catch (e) { toast(e.message, 'err'); }
  });
});

/* ───────── Start ───────── */
(async () => {
  S.token = tokenStore.get();
  if (!S.token) { showLogin(); return; }
  try { await call('check'); start(); }
  catch { if ($('#login').hidden) showLogin(); }
})();

})();
