/*
 * PB Performance Coaching — Cloudflare Worker
 *
 * Serves the static site and powers the private site editor at /admin.html.
 *
 * Security model
 *  - Secrets live only in Cloudflare (ADMIN_PASSWORD, GITHUB_PAT, optional SESSION_SECRET).
 *  - Logging in returns a signed session token that expires after 8 hours. It is sent as an
 *    Authorization header (never a cookie), so other sites can't make requests on Paddy's behalf.
 *  - Failed logins are slowed down and locked out after repeated attempts.
 *  - The editor can only change parts of the page that are marked as editable (data-e, data-list,
 *    data-sec). Every piece of text is HTML-escaped here on the server, links and image paths are
 *    checked against strict patterns, and uploads must really be JPEG, PNG or WebP files.
 *  - Writes are limited to the home page files and images/uploads/ (plus article images/issues).
 *  - The coaching app can publish/update/remove articles with its own key (APP_PUBLISH_KEY), nothing else.
 *  - A save is refused if the page changed since the editor loaded it, so nothing is overwritten.
 */

const REPO = 'pbwebsite/Website';
const BRANCH = 'main';
const PAGE = 'pb-one-to-one.html';
const MIRROR = 'index.html';
const SESSION_HOURS = 8;
const MAX_FAILS = 5;            // failed logins allowed…
const LOCK_SECONDS = 15 * 60;   // …per 15 minutes, per IP address
const MAX_BODY = 20 * 1024 * 1024;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    // Tracked links from the PB Performance app, e.g. /go/instagram: the click is counted, then the visitor
    // is sent on to the page Paddy chose in the app.
    const go = url.pathname.match(/^\/go\/([a-z0-9][a-z0-9-]{1,29})\/?$/i);
    if (go) return Response.redirect(`https://sxrdqmppfddrqhafhuzl.supabase.co/functions/v1/go/${go[1].toLowerCase()}${url.search}`, 302);
    if (url.pathname === '/api') {
      try {
        return await api(req, env, url);
      } catch (e) {
        if (e instanceof HttpError) return json({ error: e.message }, e.status);
        console.error(e && e.stack || e);
        return json({ error: 'Something went wrong. Please try again.' }, 500);
      }
    }
    let res = await env.ASSETS.fetch(req);
    // The app demo at /app-demo/ is a single-page app: any screen inside it is served by its index page.
    if (res.status === 404 && req.method === 'GET' && url.pathname.startsWith('/app-demo/') && !/\.[a-z0-9]{2,5}$/i.test(url.pathname)) {
      res = await env.ASSETS.fetch(new Request(new URL('/app-demo/', url), req));
    }
    // Static files normally skip the Worker; Cloudflare already serves them with max-age=0, must-revalidate.
    if ((res.headers.get('content-type') || '').includes('text/html')) {
      const fresh = new Response(res.body, res);
      fresh.headers.set('Cache-Control', 'no-cache');
      return fresh;
    }
    return res;
  }
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new HttpError(status, message); };

const SECURE_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
};
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-Frame-Options': 'DENY', ...SECURE_HEADERS },
});

/* ───────────────────────────── API ───────────────────────────── */

async function api(req, env, url) {
  if (req.method !== 'POST') fail(405, 'Method not allowed');
  // The editor only runs on the real domain (the workers.dev address has no login lockout).
  if (url.hostname.endsWith('.workers.dev')) fail(404, 'Not found');
  // The PB Performance app's server publishes articles with its own key (no browser, so no Origin).
  if (req.headers.has('X-PB-App-Key')) return appApi(req, env);
  if (!env.ADMIN_PASSWORD || !env.GITHUB_PAT) fail(503, 'The editor is not set up yet (missing Cloudflare secrets).');

  // Only accept requests made from this site's own pages, sent as JSON.
  const origin = req.headers.get('Origin');
  if (!origin || origin !== url.origin) fail(403, 'Forbidden');
  if (!(req.headers.get('Content-Type') || '').startsWith('application/json')) fail(415, 'Bad request');
  if (Number(req.headers.get('Content-Length') || 0) > MAX_BODY) fail(413, 'That upload is too large.');

  // Check the login before reading anything large: without a session only a small login request is accepted.
  const auth = req.headers.get('Authorization') || '';
  const hasToken = auth.startsWith('Bearer ');
  if (hasToken) await verifyToken(auth.slice(7), env);
  else if (!(Number(req.headers.get('Content-Length')) <= 2048)) fail(401, 'Please log in again.');

  const raw = await req.text();
  if (raw.length > MAX_BODY) fail(413, 'That upload is too large.');
  const body = parseJSON(raw);
  const action = body.action;

  if (action === 'login') return login(req, env, body);
  if (!hasToken) fail(401, 'Please log in again.');

  switch (action) {
    case 'check':   return json({ ok: true });
    case 'load':    return load(env);
    case 'save':    return save(env, body);
    case 'preview': return preview(env, body);
    case 'history': return history(env);
    case 'restore': return restore(env, body);
    case 'publish': return publishArticle(env, body);
    case 'upload':  return uploadArticleImage(env, body);
    default:        fail(400, 'Unknown action');
  }
}

function parseJSON(text) {
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw 0;
    return v;
  } catch { fail(400, 'Bad request'); }
}

/* ───────────────────────────── Auth ───────────────────────────── */

const enc = new TextEncoder();
const b64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sha256 = async s => new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)));

async function sameSecret(a, b) {
  // Compare hashes in constant time so the password can't be guessed by timing.
  const [x, y] = await Promise.all([sha256(String(a)), sha256(String(b))]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function hmacKey(env) {
  // Changing ADMIN_PASSWORD (or the GitHub token) instantly logs out every device.
  const raw = await sha256(`pb-session|${env.SESSION_SECRET || ''}|${env.ADMIN_PASSWORD}|${env.GITHUB_PAT}`);
  return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function makeToken(env) {
  const payload = b64url(enc.encode(JSON.stringify({ exp: Date.now() + SESSION_HOURS * 3600e3, n: b64url(crypto.getRandomValues(new Uint8Array(12))) })));
  const sig = b64url(await crypto.subtle.sign('HMAC', await hmacKey(env), enc.encode(payload)));
  return `${payload}.${sig}`;
}

async function verifyToken(token, env) {
  const [payload, sig, extra] = String(token).split('.');
  if (!payload || !sig || extra !== undefined || token.length > 400) fail(401, 'Please log in again.');
  const expected = b64url(await crypto.subtle.sign('HMAC', await hmacKey(env), enc.encode(payload)));
  if (!(await sameSecret(sig, expected))) fail(401, 'Please log in again.');
  let data;
  try { data = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))); } catch { fail(401, 'Please log in again.'); }
  if (!data || typeof data.exp !== 'number' || data.exp < Date.now()) fail(401, 'Your session has ended. Please log in again.');
}

// Failed-login counter kept in Cloudflare's edge cache (per data centre, per IP).
const limiterKey = ip => new Request(`https://login-limit.pbperformancecoaching.com/${encodeURIComponent(ip)}`);
async function getFails(ip) {
  if (typeof caches === 'undefined') return 0;
  const hit = await caches.default.match(limiterKey(ip));
  return hit ? Number(await hit.text()) || 0 : 0;
}
async function setFails(ip, n) {
  if (typeof caches === 'undefined') return;
  if (n <= 0) { await caches.default.delete(limiterKey(ip)); return; }
  await caches.default.put(limiterKey(ip), new Response(String(n), { headers: { 'Cache-Control': `max-age=${LOCK_SECONDS}` } }));
}

// Instant in-memory counter: updated before any await, so a burst of parallel guesses
// can't all slip through together. The edge-cache counter above survives restarts.
const recent = new Map();
function burstCheck(ip) {
  const now = Date.now();
  const r = recent.get(ip);
  const n = r && r.until > now ? r.n + 1 : 1;
  recent.set(ip, { n, until: now + LOCK_SECONDS * 1000 });
  if (recent.size > 5000) recent.clear();
  return n;
}

async function login(req, env, body) {
  const ip = req.headers.get('CF-Connecting-IP') || 'unknown';
  if (burstCheck(ip) > MAX_FAILS + 1) fail(429, 'Too many attempts. Wait 15 minutes and try again.');
  const fails = await getFails(ip);
  if (fails >= MAX_FAILS) fail(429, 'Too many wrong passwords. Wait 15 minutes and try again.');
  await setFails(ip, fails + 1);   // counted before checking, so a failure is never lost
  const ok = typeof body.password === 'string' && body.password.length <= 200 && await sameSecret(body.password, env.ADMIN_PASSWORD);
  if (!ok) {
    await new Promise(r => setTimeout(r, 700));
    fail(401, fails + 1 >= MAX_FAILS ? 'Too many wrong passwords. Wait 15 minutes and try again.' : 'Wrong password. Try again.');
  }
  await setFails(ip, 0);
  recent.delete(ip);
  return json({ token: await makeToken(env), hours: SESSION_HOURS });
}

/* ───────────────────────────── GitHub ───────────────────────────── */

async function gh(env, path, method = 'GET', data) {
  const res = await fetch(`https://api.github.com/repos/${REPO}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.GITHUB_PAT}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'pbwebsite-editor',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: data ? JSON.stringify(data) : undefined,
  });
  const out = res.status === 204 ? {} : await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data: out };
}

async function ghOk(env, path, method, data) {
  const r = await gh(env, path, method, data);
  if (!r.ok) {
    console.error('GitHub', method || 'GET', path, r.status, JSON.stringify(r.data).slice(0, 300));
    fail(502, 'Could not reach GitHub. Please try again in a minute.');
  }
  return r.data;
}

const fromB64 = b64 => Uint8Array.from(atob(b64.replace(/\s/g, '')), c => c.charCodeAt(0));

async function readPage(env, ref = BRANCH) {
  const d = await ghOk(env, `/contents/${PAGE}?ref=${encodeURIComponent(ref)}`);
  return { html: new TextDecoder().decode(fromB64(d.content)), sha: d.sha };
}

// One commit containing both copies of the page plus any new photos (= one deploy).
async function commit(env, files, message) {
  const blobs = new Map();
  for (const f of files) if (f.base64) blobs.set(f.path, (await ghOk(env, '/git/blobs', 'POST', { content: f.base64, encoding: 'base64' })).sha);
  for (let attempt = 0; attempt < 3; attempt++) {
    const head = await ghOk(env, `/git/ref/heads/${BRANCH}`);
    const parent = await ghOk(env, `/git/commits/${head.object.sha}`);
    const tree = files.map(f => f.base64
      ? { path: f.path, mode: '100644', type: 'blob', sha: blobs.get(f.path) }
      : { path: f.path, mode: '100644', type: 'blob', content: f.text });
    const newTree = await ghOk(env, '/git/trees', 'POST', { base_tree: parent.tree.sha, tree });
    const c = await ghOk(env, '/git/commits', 'POST', { message, tree: newTree.sha, parents: [head.object.sha] });
    const upd = await gh(env, `/git/refs/heads/${BRANCH}`, 'PATCH', { sha: c.sha, force: false });
    if (upd.ok) return c.sha;
    if (upd.status !== 422) fail(502, 'Could not save to GitHub. Please try again.');
    // 422 = something else was committed in between; rebuild on top of the new head.
  }
  fail(409, 'The site was busy updating. Please press Publish again.');
}

/* ───────────────────────────── Editor actions ───────────────────────────── */

async function load(env) {
  const { html, sha } = await readPage(env);
  return json({ html, sha });
}

async function prepare(env, body) {
  if (typeof body.base !== 'string') fail(400, 'Bad request');
  const current = await readPage(env);
  if (current.sha !== body.base) fail(409, 'The site has changed since you opened the editor. Reload the page to get the latest version (copy any long text first).');
  const images = checkImages(body.images);
  const html = applyChanges(current.html, body.changes || {});
  return { html, images };
}

async function save(env, body) {
  const { html, images } = await prepare(env, body);
  const n = Math.max(1, Math.min(999, Math.floor(Number(body.count)) || 1));
  const used = images.filter(i => html.includes(i.path));
  const files = [
    ...used.map(i => ({ path: i.path, base64: i.base64 })),
    { path: PAGE, text: html },
    { path: MIRROR, text: html },
  ];
  const sha = await commit(env, files, `Site editor: ${n} change${n === 1 ? '' : 's'}`);
  const fresh = await readPage(env);
  return json({ ok: true, commit: sha, html: fresh.html, sha: fresh.sha });
}

async function preview(env, body) {
  let { html, images } = await prepare(env, body);
  for (const i of images) html = html.split(i.path).join(`data:${i.mime};base64,${i.base64}`);
  // Shown inside a sealed frame in the editor where page scripts don't run, so reveal
  // the scroll-in animations and label it clearly as a preview.
  html = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe\b[\s\S]*?<\/iframe>/gi, '')
    .replace(/\son[a-z]+="[^"]*"/gi, '')
    .replace(/<head>/i, '<head><style>.rv{opacity:1!important;transform:none!important}.popup-overlay{display:none!important}a,button{pointer-events:none}</style>');
  html = html.replace(/<body([^>]*)>/i, '<body$1><div style="position:fixed;z-index:9999;left:50%;top:76px;transform:translateX(-50%);white-space:nowrap;background:#f6c344;color:#1a1300;font:800 11px/1 system-ui,sans-serif;letter-spacing:.08em;text-transform:uppercase;padding:7px 12px;border-radius:99px;box-shadow:0 4px 18px rgba(0,0,0,.4);pointer-events:none">Preview · not live yet</div>');
  return json({ html });
}

async function history(env) {
  const list = await ghOk(env, `/commits?path=${PAGE}&sha=${BRANCH}&per_page=25`);
  return json({
    versions: list.map(c => ({
      sha: c.sha,
      date: c.commit.committer.date,
      message: String(c.commit.message).split('\n')[0].slice(0, 120),
    })),
  });
}

async function restore(env, body) {
  if (typeof body.sha !== 'string' || !/^[0-9a-f]{40}$/.test(body.sha)) fail(400, 'Bad request');
  const old = await readPage(env, body.sha);
  if (!/data-e="/.test(old.html)) fail(400, 'That version is from before the editor existed, so it can\'t be restored here. Ask Joseph.');
  const label = typeof body.label === 'string' ? body.label.replace(/[^\w ,:/.-]/g, '').slice(0, 40) : body.sha.slice(0, 7);
  const sha = await commit(env, [{ path: PAGE, text: old.html }, { path: MIRROR, text: old.html }], `Site editor: restored the version from ${label}`);
  const fresh = await readPage(env);
  return json({ ok: true, commit: sha, html: fresh.html, sha: fresh.sha });
}

/* ───────────────────────────── Photos ───────────────────────────── */

const UPLOAD_PATH = /^images\/uploads\/[a-z0-9-]{6,80}\.(jpg|png|webp)$/;
const IMG_SRC = /^images\/(?!.*\.\.)[a-z0-9][a-z0-9_\/-]{0,120}\.(jpe?g|png|webp)$/i;

function sniff(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return ['jpg', 'image/jpeg'];
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return ['png', 'image/png'];
  if (String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP') return ['webp', 'image/webp'];
  return null;
}

// Checks base64 photo data without decoding all of it: real base64, under 5 MB, and the
// first bytes really are a JPEG/PNG/WebP header.
function checkB64Image(data) {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data) || data.length % 4) fail(400, 'Bad photo.');
  if (data.length * 0.75 > 5 * 1024 * 1024) fail(413, 'A photo is too large (max 5 MB).');
  let head;
  try { head = fromB64(data.slice(0, 16)); } catch { fail(400, 'Bad photo.'); }
  const kind = sniff(head);
  if (!kind) fail(400, 'Photos must be JPEG, PNG or WebP.');
  return kind;
}

function checkImages(list) {
  if (list == null) return [];
  if (!Array.isArray(list) || list.length > 12) fail(400, 'Too many photos in one go.');
  return list.map(i => {
    if (!i || typeof i.path !== 'string' || typeof i.data !== 'string' || !UPLOAD_PATH.test(i.path)) fail(400, 'Bad photo.');
    const data = i.data.replace(/\s/g, '');
    const kind = checkB64Image(data);
    if (!kind || !i.path.endsWith('.' + kind[0])) fail(400, 'Photos must be JPEG, PNG or WebP.');
    return { path: i.path, base64: data, mime: kind[1] };
  });
}

/* ───────────────────────────── Page editing ───────────────────────────── */

const KEY = /^[a-z0-9-]{1,40}$/;
const VOID = new Set(['img', 'meta', 'link', 'input', 'br', 'hr', 'source']);

const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function clean(v, max, label = 'text') {
  if (typeof v !== 'string') fail(400, `Bad ${label}.`);
  // Normalise line endings, drop invisible control characters, trim.
  v = v.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u2028\u2029]/g, '').trim();
  if (v.length > max) fail(400, `Some ${label} is too long (max ${max} characters).`);
  return v;
}
const plain = (v, max = 300) => esc(clean(v, max).replace(/\s*\n+\s*/g, ' '));
// Rich text: escaped first, then **bold** and line breaks are the only formatting allowed.
const rich = (v, max = 3000) => esc(clean(v, max)).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/\n/g, '<br>');
// Empty boxes would publish blank headings or cards, so they are refused with a clear message.
const need = (v, what) => { if (typeof v !== 'string' || !v.trim()) fail(400, `${what} is empty. Fill it in (or remove it) before publishing.`); return v; };
const flat = s => s.replace(/\*\*/g, '').replace(/\s*\n+\s*/g, ' ').trim();

function findEl(html, attr, key) {
  if (typeof key !== 'string' || !KEY.test(key)) fail(400, 'Bad request');
  const needle = ` ${attr}="${key}"`;
  const at = html.indexOf(needle);
  if (at < 0 || html.indexOf(needle, at + 1) >= 0) fail(400, 'Part of the page could not be found. Reload the editor.');
  const start = html.lastIndexOf('<', at);
  const tag = /^<([a-z0-9]+)/i.exec(html.slice(start))[1].toLowerCase();
  const openEnd = html.indexOf('>', at) + 1;
  const el = { start, openEnd, tag, open: html.slice(start, openEnd), closeStart: openEnd, end: openEnd };
  if (VOID.has(tag)) return el;
  const re = new RegExp(`<(/?)${tag}(?=[\\s>/])`, 'gi');
  re.lastIndex = openEnd;
  let depth = 1, m;
  while ((m = re.exec(html))) {
    if (m[1]) { if (--depth === 0) { el.closeStart = m.index; el.end = html.indexOf('>', m.index) + 1; return el; } }
    else depth++;
  }
  fail(400, 'Part of the page could not be read.');
}

function attrOf(open, name) {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(open);
  return m ? m[1] : null;
}
function setAttr(open, name, value) {
  const re = new RegExp(`\\s${name}="[^"]*"`);
  if (re.test(open)) return open.replace(re, () => ` ${name}="${value}"`);
  return open.replace(/\s*\/?>$/, m => ` ${name}="${value}"${m}`);
}
const splice = (html, a, b, text) => html.slice(0, a) + text + html.slice(b);
const indentAt = (html, pos) => /[ \t]*$/.exec(html.slice(html.lastIndexOf('\n', pos - 1) + 1, pos))[0];

function int(v, lo, hi) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) fail(400, 'Bad photo size.');
  return n;
}
function imgSrc(src) {
  if (typeof src !== 'string' || !IMG_SRC.test(src)) fail(400, 'Bad photo.');
  return src;
}

const LIST_LIMIT = 40;
const TEMPLATES = {
  bullet: it => `<li>${rich(need(it.text, 'A bullet point'), 400)}</li>`,
  cred: it => `<span class="about-cred">${plain(need(it.text, 'A badge'), 60)}</span>`,
  stat: it => {
    const before = clean(it.before || '', 20), unit = clean(it.unit || '', 12);
    return `<div class="stat"><span class="stat__l">${plain(need(it.label, 'A result name'), 40)}</span><span class="stat__v">${before ? `<s>${esc(before)}</s> → ` : ''}${plain(need(it.after, 'An "after" number'), 20)}${unit ? `<u>${esc(unit)}</u>` : ''}</span></div>`;
  },
  faq: (it, ind) => `<details class="faq">\n${ind}  <summary>${plain(need(it.q, 'A question'), 200)}</summary>\n${ind}  <div class="faq-body">${rich(need(it.a, 'An answer'), 2000)}</div>\n${ind}</details>`,
  testimonial: (it, ind, i) => {
    const name = clean(need(it.name, 'A testimonial name'), 60, 'name');
    const delay = i % 3 ? ` style="transition-delay:${(0.06 * (i % 3)).toFixed(2)}s"` : '';
    let photo = '';
    if (it.photo && it.photo.src) {
      const p = it.photo;
      photo = `\n${ind}  <img width="${int(p.w, 1, 10000)}" height="${int(p.h, 1, 10000)}" src="${esc(imgSrc(p.src))}" alt="${esc(name)}" class="result-card__img" loading="lazy" decoding="async">`;
    }
    const quote = rich(need(String(it.quote || ''), 'A testimonial quote').trim().replace(/^["“”]+|["“”]+$/g, ''), 1500);
    return `<div class="result-card rv"${delay}>${photo}\n${ind}  <div class="result-card__body">\n${ind}    ${it.heading && String(it.heading).trim() ? `<p class="result-card__heading">${plain(it.heading, 160)}</p>\n${ind}    ` : ''}<p class="result-card__quote">"${quote}"</p>\n${ind}    <p class="result-card__attr">— ${esc(name.replace(/^[—–-]\s*/, ''))}</p>\n${ind}  </div>\n${ind}</div>`;
  },
};

function applyChanges(html, ch) {
  if (!ch || typeof ch !== 'object' || Array.isArray(ch)) fail(400, 'Bad request');
  const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

  // 1. Text (including the Google title and description)
  for (const [key, value] of Object.entries(obj(ch.text))) {
    need(value, 'A text box');
    const el = findEl(html, 'data-e', key);
    if (el.tag === 'img') fail(400, 'Bad request');
    if (el.tag === 'meta') html = splice(html, el.start, el.openEnd, setAttr(el.open, 'content', plain(value, 320)));
    else if (el.tag === 'title') html = splice(html, el.openEnd, el.closeStart, plain(value, 120));
    else html = splice(html, el.openEnd, el.closeStart, rich(value));
  }

  // 2. Photos
  for (const [key, v] of Object.entries(obj(ch.images))) {
    const el = findEl(html, 'data-e', key);
    if (el.tag !== 'img' || !v || typeof v !== 'object') fail(400, 'Bad request');
    const oldSrc = attrOf(el.open, 'src');
    let open = el.open;
    if (v.src !== undefined) {
      open = setAttr(open, 'src', esc(imgSrc(v.src)));
      open = setAttr(open, 'width', String(int(v.w, 1, 10000)));
      open = setAttr(open, 'height', String(int(v.h, 1, 10000)));
    }
    if (v.alt !== undefined && attrOf(open, 'aria-hidden') !== 'true') open = setAttr(open, 'alt', plain(v.alt, 300));
    html = splice(html, el.start, el.openEnd, open);
    // Keep the hero photo's preload hint in step with the hero photo.
    if (v.src !== undefined && oldSrc && /fetchpriority="high"/.test(open)) {
      html = html.replace(`<link rel="preload" as="image" href="${oldSrc}"`, `<link rel="preload" as="image" href="${esc(v.src)}"`);
    }
  }

  // 3. Lists (testimonials, bullet points, stats, badges, FAQs)
  let faqItems = null;
  for (const [key, items] of Object.entries(obj(ch.lists))) {
    if (!Array.isArray(items) || items.length > LIST_LIMIT) fail(400, 'Too many items in a list.');
    const el = findEl(html, 'data-list', key);
    const kind = attrOf(el.open, 'data-kind');
    const tpl = TEMPLATES[kind];
    if (!tpl) fail(400, 'Bad request');
    const outer = indentAt(html, el.start), ind = outer + '  ';
    const parts = items.map((it, i) => {
      if (!it || typeof it !== 'object' || Array.isArray(it)) fail(400, 'Bad request');
      return tpl(it, ind, i);
    });
    html = splice(html, el.openEnd, el.closeStart, parts.length ? `\n${ind}${parts.join(`\n${ind}`)}\n${outer}` : '');
    if (kind === 'faq') faqItems = items;
  }
  if (faqItems) html = syncFaqSchema(html, faqItems);

  // 4. Show / hide sections, and section background photos
  for (const [key, hide] of Object.entries(obj(ch.hidden))) {
    const el = findEl(html, 'data-sec', key);
    let open = el.open.replace(/\shidden(?=[\s>])/g, '');
    if (hide === true) open = open.replace(/^<section/, '<section hidden');
    html = splice(html, el.start, el.openEnd, open);
  }
  for (const [key, src] of Object.entries(obj(ch.bg))) {
    const el = findEl(html, 'data-sec', key);
    if (!/--img:url\('[^']*'\)/.test(el.open)) fail(400, 'Bad request');
    const safe = esc(imgSrc(src));
    html = splice(html, el.start, el.openEnd, el.open.replace(/--img:url\('[^']*'\)/, () => `--img:url('${safe}')`));
  }

  // 5. Site-wide settings: every use of the old value is swapped for the new one.
  const s = obj(ch.settings);
  if (s.apply !== undefined) {
    const v = clean(s.apply, 300, 'link');
    if (!/^https:\/\/[a-z0-9.-]+\.[a-z]{2,}(\/[^\s"'<>\\]*)?$/i.test(v)) fail(400, 'The application link must start with https://');
    const old = attrOf(findEl(html, 'data-e', 'nav-1').open, 'href');
    if (old) html = html.split(`href="${old}"`).join(`href="${esc(v)}"`);
  }
  if (s.email !== undefined) {
    const v = clean(s.email, 120, 'email');
    if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(v)) fail(400, 'That email address doesn\'t look right.');
    const old = (/<footer>[^]*?href="mailto:([^"?]+)"/.exec(html) || [])[1];
    if (old) html = html.split(old).join(v);
  }
  if (s.instagram !== undefined) {
    const v = clean(s.instagram, 200, 'link');
    if (!/^https:\/\/(www\.)?instagram\.com\/[A-Za-z0-9._]{1,60}\/?$/.test(v)) fail(400, 'The Instagram link should look like https://www.instagram.com/yourname/');
    const old = (/<footer>[^]*?href="(https:\/\/(?:www\.)?instagram\.com\/[A-Za-z0-9._]+\/?)"/.exec(html) || [])[1];
    if (old) html = html.split(old).join(v);
  }
  if (s.youtube !== undefined) {
    if (typeof s.youtube !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(s.youtube)) fail(400, 'That YouTube link doesn\'t look right.');
    const old = (/id="vslFrame" src="https:\/\/www\.youtube\.com\/embed\/([A-Za-z0-9_-]{11})/.exec(html) || [])[1];
    if (old) html = html.split(old).join(s.youtube);
  }

  if (html.length > 600000) fail(400, 'The page is too large.');
  return html;
}

function syncFaqSchema(html, items) {
  const m = /(<script type="application\/ld\+json">)([\s\S]*?)(<\/script>)/.exec(html);
  if (!m) return html;
  let data;
  try { data = JSON.parse(m[2]); } catch { return html; }
  const graph = Array.isArray(data['@graph']) ? data['@graph'] : [data];
  const node = graph.find(n => n && n['@type'] === 'FAQPage');
  if (!node) return html;
  node.mainEntity = items.map(it => ({
    '@type': 'Question',
    name: flat(clean(it.q, 200)),
    acceptedAnswer: { '@type': 'Answer', text: flat(clean(it.a, 2000)) },
  }));
  const out = JSON.stringify(data, null, 2).replace(/</g, '\\u003c');
  return html.slice(0, m.index) + m[1] + '\n' + out + '\n' + m[3] + html.slice(m.index + m[0].length);
}

/* ───────────────────────────── Articles ───────────────────────────── */

/*
 * App publishing: the coaching app's server (Supabase) sends Paddy's articles here so one tap puts them
 * on the website too. It needs the APP_PUBLISH_KEY secret, set in both Cloudflare and Supabase, and it
 * can only publish, update or remove articles and upload article photos. Nothing else on the site.
 */
async function appApi(req, env) {
  if (!env.APP_PUBLISH_KEY || !env.GITHUB_PAT) fail(503, 'Website publishing is not set up yet (missing Cloudflare secrets).');
  const key = req.headers.get('X-PB-App-Key') || '';
  if (key.length < 32 || !(await sameSecret(key, env.APP_PUBLISH_KEY))) fail(401, 'Not allowed');
  if (!(req.headers.get('Content-Type') || '').startsWith('application/json')) fail(415, 'Bad request');
  const raw = await req.text();
  if (raw.length > 8 * 1024 * 1024) fail(413, 'That upload is too large.');
  const body = parseJSON(raw);
  switch (body.action) {
    case 'publish':   return body.number == null ? publishArticle(env, body) : updateArticle(env, body);
    case 'unpublish': return unpublishArticle(env, body);
    case 'upload':    return uploadArticleImage(env, body);
    default:          fail(400, 'Unknown action');
  }
}

// Only issues that really are articles can be changed this way.
async function articleIssue(env, number) {
  if (!Number.isInteger(number) || number < 1) fail(400, 'Bad article number.');
  const r = await gh(env, `/issues/${number}`);
  if (r.status === 404) return null;
  if (!r.ok) fail(502, 'Could not reach GitHub. Please try again in a minute.');
  if (r.data.pull_request || !(r.data.labels || []).some(l => l.name === 'article')) fail(400, 'That is not an article.');
  return r.data;
}

async function updateArticle(env, body) {
  const title = clean(body.title, 150, 'title');
  const content = clean(body.content, 60000, 'article');
  if (!title || !content) fail(400, 'Add a title and some text first.');
  const issue = await articleIssue(env, body.number);
  if (!issue) return publishArticle(env, body); // removed on GitHub meanwhile: publish it again
  await ghOk(env, `/issues/${body.number}`, 'PATCH', { title, body: content, state: 'open' });
  return json({ number: body.number });
}

async function unpublishArticle(env, body) {
  const issue = await articleIssue(env, body.number);
  if (issue && issue.state === 'open') await ghOk(env, `/issues/${body.number}`, 'PATCH', { state: 'closed' });
  return json({ ok: true });
}

async function publishArticle(env, body) {
  const title = clean(body.title, 150, 'title');
  const content = clean(body.content, 60000, 'article');
  if (!title || !content) fail(400, 'Add a title and some text first.');
  const label = await gh(env, '/labels/article');
  if (label.status === 404) await gh(env, '/labels', 'POST', { name: 'article', color: '27bad6', description: 'Published article' });
  const issue = await ghOk(env, '/issues', 'POST', { title, body: content, labels: ['article'] });
  return json({ number: issue.number });
}

async function uploadArticleImage(env, body) {
  if (typeof body.content !== 'string') fail(400, 'Bad photo.');
  const data = body.content.replace(/\s/g, '');
  const kind = checkB64Image(data);
  const name = `${Date.now().toString(36)}-${b64url(crypto.getRandomValues(new Uint8Array(6))).toLowerCase().replace(/[^a-z0-9]/g, '')}.${kind[0]}`;
  const d = await ghOk(env, `/contents/images/articles/${name}`, 'PUT', { message: 'Article photo', content: data, branch: BRANCH });
  return json({ url: d.content && d.content.download_url });
}
