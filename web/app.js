// primetime dashboard. Plain ES modules, no build step.
const $app = document.getElementById('app');
let S = null; // server state
const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const STATUS_LABEL = { pending_approval: 'Needs approval', queued: 'In queue', scheduled: 'Scheduled', publishing: 'Publishing', published: 'Published', failed: 'Failed', needs_attention: 'Needs attention', cancelled: 'Cancelled' };
const ROLE_LABEL = { owner: 'Owner', admin: 'Admin', editor: 'Editor', viewer: 'Viewer' };
const ROLE_HELP = { admin: 'Everything except changing the owner', editor: 'Writes and schedules posts; an admin approves them', viewer: 'Sees the calendar and results' };
const ROLES = ['viewer', 'editor', 'admin', 'owner'];

// ---------- tiny DOM helper ----------
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
// replaceChildren() prints a null as the word "null"; skip those here, once.
const swap = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false));
const mount = (node) => { $app.replaceChildren(node); };

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || (opts.body !== undefined ? 'POST' : 'GET'),
    headers: { 'x-primetime': '1', ...(opts.raw ? {} : { 'content-type': 'application/json' }), ...(opts.headers || {}) },
    body: opts.raw ? opts.body : opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? await res.json() : await res.text();
  if (!res.ok) { const e = new Error(data?.error || data || res.statusText); e.data = data; e.status = res.status; throw e; }
  return data;
}

let toastT;
function toast(msg, bad = false) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.className = 'show' + (bad ? ' bad' : '');
  clearTimeout(toastT); toastT = setTimeout(() => { t.className = ''; }, bad ? 6500 : 2800);
}
const act = (fn, okMsg) => async (ev) => {
  const btn = ev?.currentTarget instanceof HTMLElement ? ev.currentTarget : null;
  if (btn) { btn.disabled = true; btn.setAttribute('aria-busy', 'true'); }
  try { const r = await fn(ev); if (okMsg) toast(typeof okMsg === 'function' ? okMsg(r) : okMsg); return r; }
  catch (e) { if (e.status === 401) return showAuth(); toast(e.message, true); }
  finally { if (btn) { btn.disabled = false; btn.removeAttribute('aria-busy'); } }
};

// ---------- theme ----------
function applyTheme(t) {
  if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t);
  else document.documentElement.removeAttribute('data-theme');
}
const savedTheme = () => { try { return localStorage.getItem('pt-theme') || 'system'; } catch { return 'system'; } };
applyTheme(savedTheme());
function themeToggle() {
  const order = ['system', 'light', 'dark'];
  const label = { system: 'Theme: system', light: 'Theme: light', dark: 'Theme: dark' };
  const b = h('button', { class: 'theme', type: 'button' }, label[savedTheme()]);
  b.onclick = () => {
    const next = order[(order.indexOf(savedTheme()) + 1) % 3];
    try { localStorage.setItem('pt-theme', next); } catch { /* private mode */ }
    applyTheme(next); b.textContent = label[next];
  };
  return b;
}

// ---------- time helpers (Intl, mirrors server) ----------
const fmtCache = {};
function parts(date, tz) {
  const f = fmtCache[tz] ||= new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short' });
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour % 24, mi: +p.minute, dow: DAY.indexOf(p.weekday) };
}
function zonedToUtc(y, m, d, hh, mi, tz) {
  const target = Date.UTC(y, m - 1, d, hh, mi); let g = target;
  for (let i = 0; i < 4; i++) { const p = parts(new Date(g), tz); const diff = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi) - target; if (!diff) break; g -= diff; }
  return new Date(g);
}
const tz = () => S.projects[0]?.timezone || S.defaultTz;
function fmtWhen(iso, zone = tz()) {
  if (!iso) return '';
  return new Intl.DateTimeFormat('en-GB', { timeZone: zone, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso));
}
function fromNow(iso) {
  const ms = new Date(iso) - Date.now();
  if (Math.abs(ms) < 60e3) return ms >= 0 ? 'in a moment' : 'just now';
  const m = Math.round(Math.abs(ms) / 60e3);
  const s = m < 60 ? `${m} min` : m < 48 * 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${Math.round(m / 1440)} days`;
  return ms >= 0 ? `in ${s}` : `${s} ago`;
}
const pad = (n) => String(n).padStart(2, '0');
const platName = (p) => S.platforms[p]?.name || p;
const platDot = (p) => h('span', { class: 'dot', style: { background: S.platforms[p]?.color || '#888' }, 'aria-hidden': 'true' });
const can = (role) => ROLES.indexOf(S?.me?.role) >= ROLES.indexOf(role);
const lift = (n) => `${n >= 0 ? '+' : ''}${n}%`;
const field = (label, input, hint) => h('label', { class: 'field' }, h('span', {}, label), input, hint ? h('small', { class: 'muted' }, hint) : null);
const head = (title, sub, ...actions) => h('div', { class: 'head' }, h('div', {}, h('h1', {}, title), sub ? h('p', { class: 'sub' }, sub) : null), actions.filter(Boolean).length ? h('div', { class: 'row' }, actions) : null);

// ---------- auth screens ----------
function authFrame(title, sub, form) {
  const cells = h('div', { class: 'auth-guide', 'aria-hidden': 'true' }, [...Array(5)].map((_, r) => h('div', { class: 'ag-row' }, [...Array(18)].map((__, c) => {
    const v = Math.max(0, Math.sin((c - 4 - r) / 3.2) * 0.9 + (c > 11 && c < 16 ? 0.5 : 0) - (r === 1 && c > 11 ? 0.6 : 0) + (r === 1 && c < 7 && c > 2 ? 0.9 : 0));
    return h('i', { class: v > 1 ? 'h4' : v > 0.75 ? 'h3' : v > 0.5 ? 'h2' : v > 0.25 ? 'h1' : '' });
  }))));
  return h('div', { class: 'auth' },
    h('aside', { class: 'auth-side' },
      h('div', { class: 'brand' }, h('img', { src: '/favicon.svg', alt: '', width: 28, height: 28 }), 'primetime'),
      h('p', { class: 'auth-line' }, 'Your posts, on air when your audience is.'),
      cells,
      h('p', { class: 'auth-foot' }, 'Self-hosted. Your accounts, tokens and data stay on your machine.')),
    h('main', { class: 'auth-main' }, h('div', { class: 'auth-card' }, h('h1', {}, title), sub ? h('p', { class: 'muted' }, sub) : null, form)));
}

async function showAuth() {
  const st = await api('/api/auth/state');
  const params = new URLSearchParams((location.hash.split('?')[1]) || '');
  if (location.hash.startsWith('#signup') && params.get('invite')) return signupView(params.get('invite'));
  if (st.needsSetup) return st.local ? setupView() : mount(authFrame('Finish setup on the host computer', 'primetime has no accounts yet. Open it at localhost on the machine it runs on, or run "primetime init" there.', null));
  if (st.totpPending) return totpView();
  return signinView();
}

function setupView() {
  const name = h('input', { type: 'text', autocomplete: 'name', required: true });
  const email = h('input', { type: 'email', autocomplete: 'email', required: true });
  const pw = h('input', { type: 'password', autocomplete: 'new-password', minlength: 10, required: true });
  mount(authFrame('Create the owner account', 'This is the first account on this primetime. You can invite your team afterwards.',
    h('form', { class: 'stack', onsubmit: act(async (e) => { e.preventDefault(); await api('/api/auth/setup', { body: { name: name.value, email: email.value, password: pw.value } }); location.hash = '#accounts'; boot(); }) },
      field('Your name', name), field('Email', email), field('Password', pw, 'At least 10 characters. You can turn on two-step sign-in next.'),
      h('button', { class: 'btn primary wide' }, 'Create account'))));
  name.focus();
}

function signinView(msg) {
  const email = h('input', { type: 'email', autocomplete: 'username', required: true });
  const pw = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  mount(authFrame('Sign in', msg || null,
    h('form', { class: 'stack', onsubmit: act(async (e) => {
      e.preventDefault();
      const r = await api('/api/auth/login', { body: { email: email.value, password: pw.value } });
      if (r.totpRequired) return totpView(); boot();
    }) }, field('Email', email), field('Password', pw), h('button', { class: 'btn primary wide' }, 'Sign in'),
    h('p', { class: 'small muted' }, 'New here? Ask the owner for an invite link. Forgot your password? The owner can reset it with "primetime user reset-password".'))));
  email.focus();
}

function totpView() {
  const code = h('input', { type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 12, required: true, class: 'code-input' });
  mount(authFrame('Two-step sign-in', 'Enter the 6-digit code from your authenticator app, or one of your recovery codes.',
    h('form', { class: 'stack', onsubmit: act(async (e) => { e.preventDefault(); await api('/api/auth/totp', { body: { code: code.value } }); boot(); }) },
      field('Code', code), h('button', { class: 'btn primary wide' }, 'Continue'),
      h('button', { class: 'btn ghost', type: 'button', onclick: act(async () => { await api('/api/auth/logout', { body: {} }); signinView(); }) }, 'Use a different account'))));
  code.focus();
}

async function signupView(invite) {
  let info;
  try { info = await api('/api/auth/invite', { body: { code: invite } }); }
  catch (e) { return signinView(e.message); }
  const name = h('input', { type: 'text', autocomplete: 'name', required: true });
  const email = h('input', { type: 'email', autocomplete: 'email', required: true, value: info.email || '', readonly: info.email ? true : null });
  const pw = h('input', { type: 'password', autocomplete: 'new-password', minlength: 10, required: true });
  mount(authFrame('Join the team', `You were invited as ${ROLE_LABEL[info.role].toLowerCase()}: ${ROLE_HELP[info.role].toLowerCase()}.`,
    h('form', { class: 'stack', onsubmit: act(async (e) => { e.preventDefault(); await api('/api/auth/signup', { body: { invite, name: name.value, email: email.value, password: pw.value } }); location.hash = '#guide'; boot(); }) },
      field('Your name', name), field('Email', email), field('Password', pw, 'At least 10 characters.'), h('button', { class: 'btn primary wide' }, 'Create my account'))));
  name.focus();
}

// ---------- boot / shell ----------
async function boot() {
  const st = await api('/api/auth/state');
  if (!st.user || location.hash.startsWith('#signup')) return showAuth();
  await refresh();
  if (!window.__routed) { window.addEventListener('hashchange', route); window.__routed = true; document.addEventListener('keydown', shortcuts); }
  if (S.me.needs_2fa_setup) location.hash = '#account';
  route();
}
// One brand at a time: the chosen one is always S.projects[0], and S.accounts holds only its accounts.
const chosenBrand = () => { try { return localStorage.getItem('pt-brand'); } catch { return null; } };
async function refresh() {
  S = await api('/api/state');
  const cur = S.projects.find((p) => p.id === chosenBrand()) || S.projects[0];
  S.brands = [...S.projects];
  S.projects = [cur, ...S.projects.filter((p) => p !== cur)];
  S.allAccounts = S.accounts;
  S.accounts = S.accounts.filter((a) => a.project_id === cur.id);
  S.runway = S.runway.filter((r) => S.accounts.some((a) => a.id === r.account_id));
  S.stats.counts = S.stats.by_project[cur.id] || {};
}
const brand = () => S.projects[0];
const inBrand = () => `project=${brand().id}`;
function switchBrand(id) { try { localStorage.setItem('pt-brand', id); } catch { /* private mode */ } guideDay = 0; draft.accounts.clear(); insightAcct = null; return refresh().then(rerender); }

function shortcuts(e) {
  if (e.target.closest('input,textarea,select,[contenteditable]') || e.metaKey || e.ctrlKey || e.altKey || !S) return;
  const map = { n: '#compose', g: '#guide', c: '#calendar', p: '#posts', i: '#insights', l: '#library' };
  if (map[e.key]) { location.hash = map[e.key]; e.preventDefault(); }
}

function nav() {
  return [['guide', 'Guide'], ['calendar', 'Calendar'], ['compose', 'New post', 'editor'], ['posts', 'Posts'], ['autopilot', 'Autopilot'], ['library', 'Library'], ['insights', 'Insights'], ['accounts', 'Accounts'], ['claude', 'Claude'], ['team', 'Team', 'admin'], ['settings', 'Settings', 'admin']]
    .filter(([, , role]) => !role || can(role));
}

function shell(active, content) {
  const attention = (S.stats.counts.needs_attention || 0) + (S.stats.counts.failed || 0) + (S.stats.counts.pending_approval || 0);
  return h('div', { class: 'shell' },
    h('a', { class: 'skip', href: '#main', onclick: (e) => { e.preventDefault(); document.getElementById('main')?.focus(); } }, 'Skip to content'),
    h('nav', { class: 'rail', 'aria-label': 'Main' },
      h('div', { class: 'brand' }, h('img', { src: '/favicon.svg', alt: '', width: 26, height: 26 }), 'primetime'),
      S.brands.length > 1 ? h('select', { class: 'brand-pick', 'aria-label': 'Brand', onchange: act((e) => switchBrand(e.target.value)) }, S.brands.map((b) => h('option', { value: b.id, selected: b.id === brand().id }, b.name))) : null,
      nav().map(([id, label]) => h('a', { href: '#' + id, 'aria-current': active === id ? 'page' : null }, label, id === 'posts' && attention ? h('span', { class: 'count', title: 'Need a look' }, attention) : null)),
      h('div', { class: 'spacer' }),
      h('a', { href: '#account', class: 'me', 'aria-current': active === 'account' ? 'page' : null }, h('span', { class: 'avatar', 'aria-hidden': 'true' }, (S.me.name || S.me.email)[0].toUpperCase()), h('span', { class: 'me-text' }, h('b', {}, S.me.name || S.me.email), h('small', {}, ROLE_LABEL[S.me.role]))),
      h('div', { class: 'meta' }, themeToggle(), h('span', {}, `Times in ${tz()}, v${S.version}`))),
    h('main', { id: 'main', tabindex: '-1' }, pausedBar(), content));
}

function pausedBar() {
  if (!S.paused) return null;
  return h('div', { class: 'alert bad paused', role: 'status' }, h('span', {}, h('b', {}, 'Publishing is paused. '), `${S.paused.by} stopped it ${fromNow(S.paused.at)}${S.paused.reason ? `: ${S.paused.reason}` : ''}. Nothing goes out on any account.`),
    can('admin') ? h('button', { class: 'btn', onclick: act(async () => { await api('/api/pause', { body: { paused: false } }); await refresh(); rerender(); }, 'Publishing is back on') }, 'Resume publishing') : null);
}

async function route() {
  const [name, qs] = (location.hash.slice(1) || 'guide').split('?');
  const params = new URLSearchParams(qs || '');
  if (name === 'signup') return showAuth();
  if (params.get('connected')) { toast(`Connected ${params.get('connected')}`); history.replaceState(null, '', '#accounts'); await refresh(); }
  const views = { guide: guideView, calendar: calendarView, autopilot: autopilotView, compose: composeView, posts: postsView, library: libraryView, insights: insightsView, accounts: accountsView, claude: claudeView, team: teamView, settings: settingsView, account: accountView };
  const view = S.me.needs_2fa_setup ? 'account' : (views[name] ? name : 'guide');
  try { mount(shell(view, await views[view](params))); }
  catch (e) { if (e.status === 401) return showAuth(); mount(shell(view, h('div', { class: 'alert bad' }, e.message))); }
  window.scrollTo(0, 0);
}
const rerender = () => route();

// ---------- Guide ----------
let guideDay = 0;
async function guideView() {
  const zone = tz();
  const today = parts(new Date(), zone);
  const dayStart = (off) => { const d = new Date(Date.UTC(today.y, today.m - 1, today.d + off)); return zonedToUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), 0, 0, zone); };
  const start = dayStart(guideDay), end = dayStart(guideDay + 1);
  const accounts = S.accounts.filter((a) => a.status !== 'paused');
  const newPost = [
    can('admin') && !S.paused && S.accounts.length ? h('button', { class: 'btn ghost', onclick: act(async () => { const reason = prompt('Stop every account from publishing? Add a reason for your team if you like.', ''); if (reason === null) return; await api('/api/pause', { body: { paused: true, reason } }); await refresh(); rerender(); }) }, 'Pause everything') : null,
    can('editor') ? h('a', { class: 'btn primary', href: '#compose' }, 'New post') : null];
  if (!accounts.length) return [head('Guide', null, ...newPost), onboarding(), h('div', { class: 'panel empty' }, h('h2', {}, 'No accounts yet'), h('p', {}, can('admin') ? 'Connect Instagram, LinkedIn, X and the rest; posts then appear here on their time slots.' : 'An admin needs to connect the social accounts first.'), can('admin') ? h('a', { class: 'btn primary', href: '#accounts' }, 'Connect accounts') : null)];
  const [targets, ins, upcoming, unplaced] = await Promise.all([
    api(`/api/targets?from=${start.toISOString()}&to=${end.toISOString()}&${inBrand()}`),
    api(`/api/insights?days=120&${inBrand()}`).catch(() => []),
    api(`/api/targets?status=scheduled&from=${new Date().toISOString()}&limit=1&${inBrand()}`),
    api(`/api/targets?status=pending_approval,needs_attention,failed&limit=50&${inBrand()}`),
  ]);
  const heatBy = Object.fromEntries(ins.map((i) => [i.account.id, i.heatmap]));
  const next = upcoming[0];
  const days = h('div', { class: 'days', role: 'group', 'aria-label': 'Day' }, [...Array(8).keys()].map((i) => {
    const d = parts(dayStart(i), zone);
    return h('button', { 'aria-pressed': String(i === guideDay), onclick: () => { guideDay = i; rerender(); } }, h('b', {}, i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : DAY[d.dow]), `${d.d}/${d.m}`);
  }));
  const legend = h('div', { class: 'legend' }, 'Quieter', h('span', { class: 'ramp' }, ['--cold', '--heat-1', '--heat-2', '--heat-3', '--heat-4'].map((v) => h('i', { style: { background: `var(${v})` } }))), 'Peak');
  const nowP = parts(new Date(), zone);
  const hours = h('div', { class: 'g-row hours' }, h('div', { class: 'g-corner' }), [...Array(24).keys()].map((hh) => h('div', { class: guideDay === 0 && hh === nowP.h ? 'now-col' : '' }, pad(hh))));
  const rows = accounts.map((a) => {
    const heat = heatBy[a.id] || [];
    const [h0, h1] = (a.active_hours || '7-23').split('-').map(Number);
    const awake = (x) => (h1 > h0 ? x >= h0 && x < h1 : x >= h0 || x < h1); // "20-2" runs past midnight
    const vals = heat.map((x) => x.lift_pct);
    const max = Math.max(10, ...vals), min = Math.min(-10, ...vals);
    const cells = [...Array(24).keys()].map((hh) => {
      const lp = parts(new Date(start.getTime() + hh * 3600e3 + 1800e3), a.tz);
      const cell = heat.find((x) => x.dow === lp.dow && x.hour === lp.h);
      let cls = 'g-cell';
      if (!awake(lp.h)) cls += ' off';
      else if (cell) { const r = (cell.lift_pct - min) / (max - min); cls += r > 0.85 ? ' h4' : r > 0.68 ? ' h3' : r > 0.5 ? ' h2' : r > 0.32 ? ' h1' : ''; }
      return h('div', { class: cls, title: cell ? `${DAY[lp.dow]} ${pad(lp.h)}:00 their time, ${lift(cell.lift_pct)} vs a typical post` : '' });
    });
    const blocks = targets.filter((t) => t.account_id === a.id && t.status !== 'cancelled').map((t) => {
      const at = new Date(t.published_at || t.scheduled_at);
      const p = parts(at, zone);
      const L = (((at - start) / 864e5) * 100).toFixed(3);
      return h('button', { class: `prog ${t.status}`, style: { left: `min(${L}%, calc(100% - 112px))`, maxWidth: `max(112px, min(220px, calc(100% - ${L}%)))`, borderLeftColor: S.platforms[a.platform]?.color }, onclick: () => openTarget(t.id) },
        h('span', { class: 't' }, `${pad(p.h)}:${pad(p.mi)} ${STATUS_LABEL[t.status]}`), h('span', { class: 'x' }, t.text || '(media only)'));
    });
    return h('div', { class: 'g-row' },
      h('div', { class: 'g-chan' }, h('span', { class: 'name' }, platDot(a.platform), a.handle), h('span', { class: 'tz' }, `${platName(a.platform)} · ${a.tz.split('/').pop().replace('_', ' ')} · ${a.cadence_per_day}/day`)),
      cells, h('div', { class: 'g-blocks' }, blocks));
  });
  const nowFrac = (Date.now() - start) / 864e5;
  const nowLine = guideDay === 0 ? h('div', { class: 'nowline' + (nowFrac > 0.85 ? ' flip' : ''), style: { left: `calc(var(--chan) + (100% - var(--chan)) * ${nowFrac.toFixed(4)})` } }) : null;
  setTimeout(() => {
    const g = document.querySelector('.guide'); if (!g || g.scrollWidth <= g.clientWidth) return;
    const firstAt = targets.map((t) => new Date(t.published_at || t.scheduled_at)).sort((a, b) => a - b)[0];
    const frac = guideDay === 0 ? nowFrac : firstAt ? (firstAt - start) / 864e5 : 7 / 24;
    const chan = parseFloat(getComputedStyle(g).getPropertyValue('--chan')) || 172;
    g.scrollLeft = Math.max(0, (g.scrollWidth - chan) * frac - 40);
  }, 0);
  const quiet = quietFor(start);
  return [head('Guide', 'Each row is an account, shaded by how well each hour tends to do for its audience. Darker means more reach.', ...newPost),
    onboarding(),
    next ? h('p', { class: 'nextup' }, 'Next on air: ', platDot(next.platform), h('b', {}, `${platName(next.platform)} ${next.handle}`), ` at ${fmtWhen(next.scheduled_at)}, ${fromNow(next.scheduled_at)}.`) : null,
    unplaced.length ? h('div', { class: 'alert' }, `${unplaced.length} post${unplaced.length > 1 ? 's' : ''} need${unplaced.length > 1 ? '' : 's'} you: approvals, failures or checks. `, h('a', { href: '#posts?status=attention' }, 'Review them')) : null,
    quiet ? h('div', { class: 'alert' }, `Quiet day${quiet.reason ? ` (${quiet.reason})` : ''}: nothing is scheduled here. `, can('admin') ? h('a', { href: '#settings' }, 'Change quiet days') : null) : null,
    h('div', { class: 'guide-tools' }, days, legend),
    h('div', { class: 'guide' }, h('div', { class: 'guide-inner' }, hours, rows, nowLine)),
    runwayNote()];
}

function onboarding() {
  try { if (localStorage.getItem('pt-onboarded') === '1') return null; } catch { /* ignore */ }
  if (!can('admin')) return null;
  const steps = [
    ['Connect a social account', S.accounts.length > 0, '#accounts'],
    ['Describe your brand voice', !!S.projects[0]?.voice, '#settings'],
    ['Turn on two-step sign-in', S.me.totp_enabled, '#account'],
    ['Queue a week of posts', S.runway.some((r) => r.days_covered >= 7), '#compose'],
    ['Tell autopilot what you talk about', !!brand().autopilot?.pillars?.length, '#autopilot'],
  ];
  const done = steps.filter((s) => s[1]).length;
  if (done >= 4) return null;
  return h('div', { class: 'panel onboard' }, h('div', { class: 'row', style: { justifyContent: 'space-between' } }, h('h2', { style: { margin: 0 } }, `Getting set up: ${done} of ${steps.length}`),
    h('button', { class: 'btn ghost', onclick: () => { try { localStorage.setItem('pt-onboarded', '1'); } catch { /* ignore */ } rerender(); } }, 'Hide')),
  h('ol', { class: 'steps' }, steps.map(([label, ok, href]) => h('li', { class: ok ? 'done' : '' }, ok ? h('span', {}, label) : h('a', { href }, label)))));
}

function runwayNote() {
  const low = S.runway.filter((r) => r.days_covered < (S.settings.queue_low_days || 3));
  if (!low.length) return null;
  return h('p', { class: 'small muted', style: { marginTop: '12px' } }, 'Running low: ', low.map((r) => `${r.handle} on ${platName(r.platform)} has ${r.days_covered} days queued`).join('; '), '. ', h('a', { href: '#autopilot' }, 'Let autopilot draft more'), ' or ', h('a', { href: '#claude' }, 'ask Claude'), '.');
}

// ---------- target drawer ----------
async function openTarget(tid) {
  const t = await api(`/api/targets/${tid}`).catch((e) => { toast(e.message, true); });
  if (!t) return;
  const opener = document.activeElement;
  const close = () => { scrim.remove(); dr.remove(); opener?.focus?.(); };
  const scrim = h('div', { class: 'scrim', onclick: close });
  const go = (action, body, msg) => act(async () => { await api(`/api/targets/${tid}/${action}`, { body: body || {} }); close(); await refresh(); rerender(); }, msg);
  const when = h('input', { type: 'datetime-local', 'aria-label': 'New time' });
  const actions = [];
  const editable = ['queued', 'scheduled', 'pending_approval', 'failed', 'needs_attention'].includes(t.status);
  if (t.status === 'pending_approval' && can('admin')) actions.push(h('button', { class: 'btn primary', onclick: go('approve', null, 'Approved') }, 'Approve'));
  if (['failed', 'needs_attention'].includes(t.status) && can('editor')) actions.push(h('button', { class: 'btn primary', onclick: go('retry', null, 'Retrying now') }, 'Retry now'), h('button', { class: 'btn', onclick: go('mark-published', {}, 'Marked as published') }, 'It went out: mark published'));
  if (['queued', 'scheduled', 'failed'].includes(t.status) && can('editor')) actions.push(h('button', { class: 'btn onair', onclick: go('publish-now', null, 'Publishing') }, 'Publish now'));
  if (editable && can('editor')) actions.push(h('button', { class: 'btn danger', onclick: go('cancel', null, 'Cancelled') }, 'Cancel post'));
  const fields = ['views', 'likes', 'comments', 'shares', 'saves'];
  const f = {};
  const metricForm = t.status === 'published' && can('editor') ? h('details', { class: 'more' }, h('summary', {}, 'Enter numbers by hand'),
    h('div', { class: 'grid3', style: { marginTop: '8px' } }, fields.map((k) => field(k[0].toUpperCase() + k.slice(1), f[k] = h('input', { type: 'number', min: 0, value: t.last_metrics?.[k] ?? '' })))),
    h('button', { class: 'btn', style: { marginTop: '8px' }, onclick: (ev) => go('metrics', Object.fromEntries(fields.map((k) => [k, f[k].value === '' ? null : Number(f[k].value)])), 'Saved')(ev) }, 'Save numbers')) : null;
  const bodyBox = h('div', {}, h('div', { class: 'body' }, t.text || '(no text)'));
  if (editable && can('editor')) bodyBox.append(h('button', { class: 'btn', onclick: act(async () => {
    const post = await api(`/api/posts/${t.post_id}`);
    const others = post.targets.filter((x) => x.id !== t.id && ['queued', 'scheduled', 'pending_approval', 'failed', 'needs_attention'].includes(x.status)).length;
    const ta = h('textarea', { rows: 9, 'aria-label': 'Post text' }); ta.value = t.text;
    const all = h('input', { type: 'checkbox' });
    bodyBox.replaceChildren(h('div', { class: 'stack', style: { margin: '12px 0' } }, ta,
      others ? h('label', { class: 'check' }, all, `Use this text on the ${others} other account${others > 1 ? 's' : ''} too`) : null,
      S.me.role === 'editor' && S.security.editor_requires_approval && t.status !== 'pending_approval' ? h('p', { class: 'small muted', style: { margin: 0 } }, 'After a change, an admin approves the post again.') : null,
      h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: act(async () => { await api(`/api/posts/${t.post_id}`, { method: 'PATCH', body: all.checked ? { text: ta.value } : { overrides: { [t.account_id]: ta.value } } }); close(); await refresh(); rerender(); }, 'Text saved') }, 'Save text'), h('button', { class: 'btn ghost', onclick: () => { close(); openTarget(tid); } }, 'Discard'))));
    ta.focus();
  }) }, 'Edit text'));
  const dr = h('aside', { class: 'drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Post details' },
    h('button', { class: 'btn ghost close', onclick: close }, 'Close'),
    h('div', { class: 'row' }, platDot(t.platform), h('b', {}, `${platName(t.platform)} ${t.handle}`), h('span', { class: `pill ${t.status}` }, STATUS_LABEL[t.status])),
    h('p', { class: 'muted small' }, t.published_at ? `Published ${fmtWhen(t.published_at)}` : t.scheduled_at ? `Goes out ${fmtWhen(t.scheduled_at)}, ${fromNow(t.scheduled_at)} (${t.slot_source === 'optimizer' ? 'picked by the optimizer' : t.slot_source === 'manual' ? 'your time' : t.slot_source || ''})` : 'Waiting for a slot', t.author ? `. Written by ${t.author}.` : ''),
    t.last_error ? h('div', { class: 'alert bad' }, t.last_error) : null,
    bodyBox,
    t.media_ids?.length ? h('div', { class: 'thumbs' }, t.media_ids.map((m) => h('div', { class: 'thumb' }, h('img', { src: `/api/media/${m}/raw`, alt: '', onerror: (e) => e.target.replaceWith(h('span', { class: 'k' }, 'video')) })))) : null,
    t.external_url ? h('p', {}, h('a', { href: t.external_url, target: '_blank', rel: 'noopener' }, `Open on ${platName(t.platform)}`)) : null,
    t.last_metrics ? h('p', { class: 'small' }, Object.entries(t.last_metrics).filter(([, v]) => v != null).map(([k, v]) => `${Number(v).toLocaleString()} ${k}`).join(', ')) : null,
    metricForm,
    editable && can('editor') ? h('div', { class: 'stack', style: { marginTop: '16px' } }, h('h3', {}, 'Move it'),
      h('div', { class: 'row' }, h('button', { class: 'btn', onclick: go('reschedule', { when: 'best' }, 'Moved to the next best slot') }, 'Next best slot'), h('button', { class: 'btn', onclick: go('reschedule', { when: 'queue' }, 'Back in the queue') }, 'Back to queue')),
      h('div', { class: 'row' }, when, h('button', { class: 'btn', onclick: act(async () => { if (!when.value) throw new Error('Pick a time'); await go('reschedule', { when: when.value.replace('T', ' ') }, 'Rescheduled')(); }) }, 'Set time'))) : null,
    actions.length ? [h('hr'), h('div', { class: 'row' }, actions)] : null);
  document.body.append(scrim, dr);
  dr.querySelector('button').focus();
  dr.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') return close();
    if (e.key !== 'Tab') return;
    const f = [...dr.querySelectorAll('a[href],button,input,textarea,select,summary')].filter((x) => !x.disabled && x.offsetParent);
    const edge = e.shiftKey ? f[0] : f.at(-1);
    if (document.activeElement === edge) { e.preventDefault(); (e.shiftKey ? f.at(-1) : f[0]).focus(); }
  });
}

// ---------- Calendar ----------
const ymd = (p) => `${p.y}-${pad(p.m)}-${pad(p.d)}`;
const fmtDay = (s) => new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(`${s}T12:00:00Z`));
const quietFor = (date) => { const d = ymd(parts(date, tz())); return brand().quiet_dates.find((q) => d >= q.from && d <= q.to); };
let calMonth = 0; // months from now
async function calendarView() {
  const zone = tz(), now = parts(new Date(), zone), today = ymd(now);
  const first = new Date(Date.UTC(now.y, now.m - 1 + calMonth, 1));
  const lead = (first.getUTCDay() + 6) % 7; // weeks start on Monday
  const nDays = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  const days = Array.from({ length: Math.ceil((lead + nDays) / 7) * 7 }, (_, i) => new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), 1 - lead + i)));
  const at = (d) => zonedToUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), 0, 0, zone);
  const end = at(new Date(days.at(-1).getTime() + 864e5));
  const rows = (await api(`/api/targets?from=${at(days[0]).toISOString()}&to=${end.toISOString()}&limit=3000&${inBrand()}`)).filter((t) => t.status !== 'cancelled');
  const byDay = {};
  for (const t of rows) (byDay[ymd(parts(new Date(t.published_at || t.scheduled_at), zone))] ??= []).push(t);
  const movable = (t) => can('editor') && ['scheduled', 'pending_approval', 'failed', 'needs_attention'].includes(t.status);
  let dragging = null;
  const chip = (t) => {
    const p = parts(new Date(t.published_at || t.scheduled_at), zone);
    // A div, because Firefox never starts a drag from a <button>.
    return h('div', { class: `cal-post ${t.status}`, role: 'button', tabindex: '0', onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openTarget(t.id); } }, draggable: movable(t) ? 'true' : null, style: { borderLeftColor: t.platform === 'x' ? 'var(--ink)' : S.platforms[t.platform]?.color }, onclick: () => openTarget(t.id), 'aria-label': `${platName(t.platform)} ${t.handle}, ${pad(p.h)}:${pad(p.mi)}, ${STATUS_LABEL[t.status]}: ${(t.text || 'media only').slice(0, 80)}`,
      ondragstart: (e) => { dragging = { t, p }; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', t.id); e.currentTarget.classList.add('lifting'); },
      ondragend: (e) => { dragging = null; e.currentTarget.classList.remove('lifting'); } },
    h('b', {}, `${pad(p.h)}:${pad(p.mi)}`), ' ', t.text || '(media only)');
  };
  const cell = (d) => {
    const key = d.toISOString().slice(0, 10), list = byDay[key] || [], past = key < today, other = d.getUTCMonth() !== first.getUTCMonth();
    const quiet = brand().quiet_dates.find((q) => key >= q.from && key <= q.to);
    const el = h('div', { class: `cal-day${other ? ' other' : ''}${past ? ' past' : ''}${key === today ? ' today' : ''}${quiet ? ' quiet' : ''}${list.length ? '' : ' none'}` },
      h('header', {}, h('span', { class: 'num' }, h('span', { class: 'wd' }, DAY[d.getUTCDay()]), d.getUTCDate()), quiet ? h('span', { class: 'why' }, quiet.reason || 'Quiet day') : null,
        !past && !quiet && can('editor') ? h('a', { class: 'add', href: `#compose?at=${key}T${key === today ? pad(Math.min(23, now.h + 1)) : '10'}:00`, 'aria-label': `New post on ${fmtDay(key)}`, title: 'New post on this day' }, '+') : null),
      list.slice(0, 4).map(chip), list.length > 4 ? h('button', { class: 'linkish small', onclick: (e) => e.currentTarget.replaceWith(...list.slice(4).map(chip)) }, `${list.length - 4} more`) : null);
    if (!past && !quiet) {
      el.addEventListener('dragover', (e) => { if (dragging) { e.preventDefault(); el.classList.add('over'); } });
      el.addEventListener('dragleave', () => el.classList.remove('over'));
      el.addEventListener('drop', act(async (e) => {
        e.preventDefault(); el.classList.remove('over');
        const { t, p } = dragging || {};
        if (!t || ymd(p) === key) return;
        try { await api(`/api/targets/${t.id}/reschedule`, { body: { when: `${key} ${pad(p.h)}:${pad(p.mi)}` } }); toast(`Moved to ${fmtDay(key)}, ${pad(p.h)}:${pad(p.mi)}`); }
        finally { await refresh(); rerender(); }
      }));
    }
    return el;
  };
  const go = (n) => () => { calMonth = n; rerender(); };
  const title = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', month: 'long', year: 'numeric' }).format(first);
  const waiting = (S.stats.counts.queued || 0);
  // On a phone the days stack up, so start at today instead of the 1st.
  if (calMonth === 0 && innerWidth <= 900) setTimeout(() => { const el = document.querySelector('.cal-day.today'); if (el) scrollTo(0, el.getBoundingClientRect().top + scrollY - 76); }, 60);
  return [head(title, can('editor') ? (matchMedia('(pointer: coarse)').matches ? 'Tap a post to edit or move it.' : 'Drag a post to another day to move it; it keeps its time. Click one to edit it.') : 'Everything planned and published this month.',
    h('div', { class: 'row' }, h('button', { class: 'btn', onclick: go(calMonth - 1), 'aria-label': 'Previous month' }, 'Earlier'), h('button', { class: 'btn', onclick: go(0), disabled: calMonth === 0 }, 'This month'), h('button', { class: 'btn', onclick: go(calMonth + 1), 'aria-label': 'Next month' }, 'Later')), can('editor') ? h('a', { class: 'btn primary', href: '#compose' }, 'New post') : null),
  waiting ? h('p', { class: 'small muted' }, `${waiting} post${waiting > 1 ? 's' : ''} in the queue without a time yet.`) : null,
  h('div', { class: 'cal' }, [1, 2, 3, 4, 5, 6, 0].map((d) => h('div', { class: 'cal-head' }, DAY[d])), days.map(cell)),
  rows.length ? null : h('p', { class: 'muted cal-empty' }, 'Nothing planned this month.')];
}

// ---------- Autopilot ----------
async function autopilotView() {
  const st = await api(`/api/autopilot?${inBrand()}`);
  const admin = can('admin'), dis = admin ? null : true;
  const pillars = st.pillars.map((p) => ({ ...p }));
  const box = h('div', { class: 'stack' });
  const draw = () => box.replaceChildren(...pillars.map((p, i) => {
    const notes = h('textarea', { rows: 4, disabled: dis, 'aria-label': `Notes for ${p.name || 'pillar'}`, placeholder: 'What to say and which facts may be used: services, prices, results, opinions, stories. Autopilot never goes beyond these.', oninput: (e) => { p.notes = e.target.value; } });
    notes.value = p.notes || '';
    return h('div', { class: 'pillar' },
      h('div', { class: 'row nowrap' }, h('input', { type: 'text', value: p.name, disabled: dis, placeholder: 'e.g. Behind the scenes', 'aria-label': 'Pillar name', oninput: (e) => { p.name = e.target.value; } }),
        h('label', { class: 'share' }, 'Share', h('input', { type: 'number', min: 1, max: 10, value: p.share || 1, disabled: dis, oninput: (e) => { p.share = Number(e.target.value); } })),
        admin ? h('button', { class: 'btn ghost danger', type: 'button', onclick: () => { pillars.splice(i, 1); draw(); } }, 'Remove') : null), notes,
      p.recent !== undefined ? h('p', { class: 'small muted', style: { margin: 0 } }, p.recent ? `${p.recent} recent post${p.recent > 1 ? 's' : ''}` : 'No posts yet') : null);
  }));
  if (!pillars.length && admin) pillars.push({ name: '', notes: '', share: 1 });
  draw();
  const f = {
    enabled: h('input', { type: 'checkbox', checked: st.enabled, disabled: dis }), approval: h('input', { type: 'checkbox', checked: st.approval, disabled: dis }),
    days: h('input', { type: 'number', min: 1, max: 30, value: st.days_ahead, class: 'narrow', disabled: dis }), lang: h('input', { type: 'text', value: st.language, placeholder: 'English', disabled: dis }),
  };
  const pickBox = h('div', { class: 'cover' }, st.coverage.map((a) => {
    const share = Math.min(1, a.have / a.want);
    return h('label', { class: `cover-row${a.writable ? '' : ' off'}` }, h('input', { type: 'checkbox', value: a.id, checked: a.chosen && a.writable, disabled: dis || !a.writable }),
      h('span', { class: 'row nowrap' }, platDot(a.platform), h('b', {}, a.handle), h('span', { class: 'muted small' }, platName(a.platform))),
      h('span', { class: 'track' }, h('span', { style: { width: `${share * 100}%` } })), h('span', { class: 'small num' }, `${a.have} of ${a.want}`), a.writable ? null : h('span', { class: 'small muted note' }, S.platforms[a.platform]?.requiresMedia ? 'Needs an image or video, so plan these with Claude or by hand' : 'Autopilot leaves this one to you'));
  }));
  const save = async () => api('/api/autopilot', { method: 'PATCH', body: { project_id: brand().id, enabled: f.enabled.checked, approval: f.approval.checked, days_ahead: Number(f.days.value), language: f.lang.value.trim(), pillars, accounts: [...pickBox.querySelectorAll('input:checked')].map((i) => i.value) } });
  const problems = h('div', {});
  return [head('Autopilot', `Keeps ${brand().name}'s queue full. When an account has fewer posts lined up than its cadence needs, primetime drafts the missing ones from your pillars, in your brand voice.`,
    h('span', { class: `pill ${st.enabled && st.available ? 'published' : 'queued'}` }, st.enabled ? (st.available ? 'On' : 'On, but no AI key') : 'Off')),
  st.available ? null : h('div', { class: 'alert' }, 'Autopilot writes with your AI key. ', admin ? h('a', { href: '#settings' }, 'Add one in Settings') : 'An admin can add one in Settings', '. Without one, Claude can fill the queue from these same pillars: connect it and ask it to run the "plan" prompt.'),
  h('div', { class: 'grid2 tight' },
    h('div', { class: 'panel stack' }, h('h2', {}, 'What this brand talks about'), h('p', { class: 'small muted', style: { margin: 0 } }, 'Three to five pillars work well. A pillar with share 2 gets twice as many posts as one with share 1.'), box,
      admin && pillars.length < 12 ? h('button', { class: 'btn', type: 'button', style: { justifySelf: 'start' }, onclick: () => { pillars.push({ name: '', notes: '', share: 1 }); draw(); box.lastElementChild.querySelector('input').focus(); } }, 'Add a pillar') : null),
    h('div', { class: 'stack16' },
      h('div', { class: 'panel stack' }, h('h2', {}, `Lined up for the next ${st.days_ahead} day${st.days_ahead > 1 ? 's' : ''}`), st.coverage.length ? pickBox : h('p', { class: 'muted' }, 'Connect an account first.')),
      h('div', { class: 'panel stack' }, h('h2', {}, 'How it runs'), h('label', { class: 'check' }, f.enabled, 'Check a few times a day and draft what is missing'), h('label', { class: 'check' }, f.approval, 'Hold every draft for approval (recommended)'),
        h('div', { class: 'grid2' }, field('Keep this many days full', f.days), field('Language', f.lang)),
        st.last_run ? h('p', { class: 'small muted', style: { margin: 0 } }, `Last wrote ${st.last_created} post${st.last_created === 1 ? '' : 's'} ${fromNow(st.last_run)}.`) : null,
        admin ? h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: act(async () => { await save(); await refresh(); rerender(); }, 'Saved') }, 'Save'),
          st.available ? h('button', { class: 'btn', onclick: act(async () => { await save(); const r = await api('/api/autopilot/run', { body: { project_id: brand().id } }); await refresh(); if (r.problems.length) problems.replaceChildren(h('p', { class: 'small' }, `${r.problems.length} didn't fit: ${r.problems.join(' ')}`)); toast(r.message); if (r.created && !r.problems.length) location.hash = st.approval ? '#posts?status=attention' : '#calendar'; }) }, 'Draft the missing posts now') : null) : null, problems)))];
}

// ---------- Compose ----------
const BLANK = () => ({ id: null, text: '', media: [], overrides: {}, when: 'queue', at: '', options: {}, approval: false, campaign: '', pillar: '', evergreen: false, recycle: 60, variants: '', previewTab: null });
const draft = { ...BLANK(), accounts: new Set() };
const packDraft = () => { const { accounts, previewTab, ...d } = draft; return { ...d, accounts: [...accounts] }; };
const unpackDraft = (d) => Object.assign(draft, BLANK(), d, { accounts: new Set(d.accounts || []) });
// What you're writing survives a reload or a closed tab, in this browser only.
const keepDraft = () => { try { if (draft.text || draft.media.length) localStorage.setItem('pt-writing', JSON.stringify(packDraft())); else localStorage.removeItem('pt-writing'); } catch { /* private mode or full */ } };
try { const d = JSON.parse(localStorage.getItem('pt-writing')); if (d) unpackDraft(d); } catch { /* nothing saved */ }
const TEXT_FIRST = ['x', 'threads', 'mastodon', 'bluesky', 'linkedin', 'facebook', 'telegram', 'discord', 'reddit'];
const FOLD = { instagram: 125, linkedin: 210, facebook: 480, tiktok: 100, threads: 500, x: 280, pinterest: 100 };

async function composeView(params) {
  if (params?.get('at')) { draft.when = 'at'; draft.at = params.get('at'); }
  if (!S.accounts.length) return [head('New post'), h('div', { class: 'panel empty' }, h('h2', {}, 'Connect an account first'), can('admin') ? h('a', { class: 'btn primary', href: '#accounts' }, 'Connect accounts') : h('p', {}, 'Ask an admin to connect the social accounts.'))];
  const active = S.accounts.filter((a) => a.status !== 'paused');
  for (const id of [...draft.accounts]) if (!active.some((a) => a.id === id)) draft.accounts.delete(id);
  if (!draft.accounts.size) active.forEach((a) => draft.accounts.add(a.id));
  const chosen = () => active.filter((a) => draft.accounts.has(a.id));
  const plats = () => [...new Set(chosen().map((a) => a.platform))];
  const textFor = (p) => draft.overrides[p] ?? draft.text;

  const checks = h('div', {});
  const slotsBox = h('div', {});
  const preview = h('div', { class: 'previews' });
  const text = h('textarea', { rows: 9, 'aria-label': 'Post text', placeholder: 'Write the post. On X, Threads, Mastodon and Bluesky, a line with only --- starts the next post in the thread.', oninput: (e) => { draft.text = e.target.value; changed(); } });
  text.value = draft.text;
  const setText = (t) => { draft.text = t; text.value = t; changed(); };
  const counter = h('span', { class: 'counter' });

  const thumbs = h('div', { class: 'thumbs' });
  const drawThumbs = () => thumbs.replaceChildren(...draft.media.map((m, i) => h('div', { class: 'thumb' },
    m.kind === 'video' ? h('video', { src: `/api/media/${m.id}/raw`, muted: true }) : h('img', { src: `/api/media/${m.id}/raw`, alt: m.alt || m.filename }),
    h('span', { class: 'k' }, m.kind === 'video' && m.duration ? `${Math.round(m.duration)}s` : m.alt ? 'alt text' : m.kind),
    h('button', { 'aria-label': `Remove ${m.filename}`, onclick: () => { draft.media.splice(i, 1); drawThumbs(); changed(); } }, '×'))));
  const fileIn = h('input', { type: 'file', multiple: true, accept: 'image/*,video/*', class: 'sr-only', onchange: (e) => upload([...e.target.files]) });
  async function upload(files) {
    for (const f of files) {
      toast(`Uploading ${f.name}…`);
      try { draft.media.push(await api(`/api/media?filename=${encodeURIComponent(f.name)}&mime=${encodeURIComponent(f.type)}`, { body: f, raw: true, headers: { 'content-type': f.type || 'application/octet-stream' } })); }
      catch (e) { toast(e.message, true); }
    }
    drawThumbs(); changed(); toast('Media added');
  }
  const drop = h('div', { class: 'drop', tabindex: 0, role: 'button', onclick: () => fileIn.click(), onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileIn.click(); } },
    ondragover: (e) => { e.preventDefault(); drop.classList.add('over'); }, ondragleave: () => drop.classList.remove('over'),
    ondrop: (e) => { e.preventDefault(); drop.classList.remove('over'); upload([...e.dataTransfer.files]); } }, 'Drop images or video here, or click to choose. ', h('a', { href: '#library', onclick: (e) => e.stopPropagation() }, 'Pick from the library'));
  try {
    const picked = JSON.parse(sessionStorage.getItem('pt-pick') || '[]');
    if (picked.length) { draft.media.push(...picked.filter((m) => !draft.media.some((x) => x.id === m.id))); sessionStorage.removeItem('pt-pick'); }
  } catch { /* ignore */ }
  drawThumbs();

  const pick = h('div', { class: 'acct-pick' }, active.map((a) => h('label', {}, h('input', { type: 'checkbox', checked: draft.accounts.has(a.id), onchange: (e) => { e.target.checked ? draft.accounts.add(a.id) : draft.accounts.delete(a.id); drawCustom(); drawOptions(); changed(); } }), platDot(a.platform), `${platName(a.platform)} ${a.handle}`)));

  const customBox = h('div', { class: 'stack' });
  const customDetails = h('details', { class: 'more' }, h('summary', {}, 'Different text per platform'), h('div', { class: 'stack', style: { marginTop: '10px' } }, customBox));
  function drawCustom() {
    customBox.replaceChildren(...plats().map((p) => {
      const on = draft.overrides[p] !== undefined;
      const ta = h('textarea', { rows: 4, 'aria-label': `${platName(p)} text`, oninput: (e) => { draft.overrides[p] = e.target.value; changed(); } });
      ta.value = draft.overrides[p] ?? '';
      return h('div', {}, h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: on, onchange: (e) => { if (e.target.checked) draft.overrides[p] = draft.text; else delete draft.overrides[p]; drawCustom(); changed(); } }), `Different text for ${platName(p)}`), on ? ta : null);
    }));
  }
  drawCustom();

  // --- AI panel
  function buildAi() {
    const brief = h('textarea', { rows: 3, 'aria-label': 'Brief', placeholder: 'What is this post about? Facts, offer, link. Leave empty to use the text above.' });
    const goal = h('select', { 'aria-label': 'Goal' }, ['reach', 'engagement', 'clicks', 'followers', 'leads'].map((g) => h('option', { value: g }, `Goal: ${g}`)));
    const lang = h('select', { 'aria-label': 'Language' }, h('option', { value: '' }, 'English'), h('option', { value: 'Arabic (Modern Standard, natural for a UAE audience)' }, 'Arabic'), h('option', { value: 'English, then an Arabic version underneath' }, 'English + Arabic'));
    const out = h('div', { class: 'ai-out' });
    const quick = (skill, extra, apply) => act(async () => {
      if (!draft.text.trim()) throw new Error('Write something first.');
      apply(await api(`/api/ai/${skill}`, { body: { text: draft.text, platforms: plats(), accounts: [...draft.accounts], platform: plats()[0], ...extra } }));
    });
    const writeAll = act(async () => {
      const b = brief.value.trim() || draft.text.trim();
      if (!b) throw new Error('Write a brief or some text first.');
      const r = await api('/api/ai/captions', { body: { brief: b, platforms: plats(), accounts: [...draft.accounts], goal: goal.value, language: lang.value || undefined, link: draft.options.link } });
      const ps = Object.keys(r.variants || {});
      if (!ps.length) throw new Error('The model returned nothing usable; try again.');
      draft.text = r.variants[ps[0]]; text.value = draft.text;
      delete draft.overrides[ps[0]];
      for (const p of ps.slice(1)) draft.overrides[p] = r.variants[p];
      drawCustom(); changed();
      customDetails.open = ps.length > 1;
      out.replaceChildren(h('p', { class: 'small muted' }, `${r.notes ? `Angle: ${r.notes} ` : ''}Each platform got its own version; review them before scheduling.`));
    }, 'Drafted for each platform');
    const hooks = act(async () => {
      const r = await api('/api/ai/hooks', { body: { topic: draft.text || brief.value, platform: plats()[0] } });
      out.replaceChildren(h('h3', {}, 'Pick a hook'), h('ul', { class: 'hooks' }, (r.hooks || []).map((x) => h('li', {}, h('button', { type: 'button', class: 'linkish', onclick: () => { const lines = draft.text.split('\n'); lines[0] = x.text; setText(draft.text ? lines.join('\n') : x.text); } }, x.text), h('small', { class: 'muted' }, ` ${x.style || ''}`)))));
    });
    const tags = quick('hashtags', {}, (r) => out.replaceChildren(h('h3', {}, 'Hashtags'), ...Object.entries(r).map(([p, list]) => h('p', { class: 'small' }, h('b', {}, `${platName(p)}: `), list.join(' '), ' ', h('button', { type: 'button', class: 'linkish', onclick: () => { draft.overrides[p] = `${textFor(p).trimEnd()}\n\n${list.join(' ')}`; drawCustom(); customDetails.open = true; changed(); } }, 'Add')))));
    const alts = act(async () => {
      const imgs = draft.media.filter((x) => x.kind === 'image' && !x.alt);
      if (!imgs.length) throw new Error('No images without alt text.');
      for (const m of imgs) { const r = await api('/api/ai/alt_text', { body: { media_id: m.id } }); await api(`/api/media/${m.id}`, { method: 'PATCH', body: { alt: r.alt } }); m.alt = r.alt; }
      drawThumbs();
    }, 'Alt text added');
    const edits = [['shorter', 'Shorter'], ['punchier', 'Punchier'], ['friendlier', 'Friendlier'], ['professional', 'More professional'], ['cta', 'Add a call to action'], ['grammar', 'Fix grammar']];
    return h('div', { class: 'panel stack ai' }, h('h2', {}, 'Write with AI'),
      h('p', { class: 'small muted', style: { margin: 0 } }, `Uses ${S.ai.provider === 'anthropic' ? 'Claude' : S.ai.model}, your brand voice and what has worked on these accounts.`),
      brief, h('div', { class: 'row' }, goal, lang, h('button', { class: 'btn primary', type: 'button', onclick: writeAll }, 'Write for each platform')),
      h('div', { class: 'chips', role: 'group', 'aria-label': 'Quick edits' },
        edits.map(([k, l]) => h('button', { type: 'button', onclick: quick('rewrite', { instruction: k }, (r) => setText(r.text)) }, l)),
        h('button', { type: 'button', onclick: quick('translate', { language: 'Arabic' }, (r) => setText(r.text)) }, 'Arabic'),
        h('button', { type: 'button', onclick: hooks }, 'Hooks'),
        h('button', { type: 'button', onclick: tags }, 'Hashtags'),
        h('button', { type: 'button', onclick: alts }, 'Alt text for images')),
      out);
  }
  const aiBox = can('editor') ? (S.ai.available ? buildAi() : h('div', { class: 'panel ai-off small muted' }, 'AI writing is off. ', can('admin') ? h('a', { href: '#settings' }, 'Add a Claude or OpenAI-compatible key') : 'Ask an admin to add an AI key', ' to draft captions, hooks, hashtags, Arabic versions and alt text here.')) : null;

  // --- timing
  const atIn = h('input', { type: 'datetime-local', value: draft.at, 'aria-label': 'Time', oninput: (e) => { draft.at = e.target.value; keepDraft(); } });
  const timing = h('div', { class: 'seg', role: 'group', 'aria-label': 'When' }, [['queue', 'Queue it'], ['best', 'Best time soon'], ['at', 'Pick a time'], ['now', 'Now']].map(([k, l]) =>
    h('button', { type: 'button', 'aria-pressed': String(draft.when === k), onclick: () => { draft.when = k; rerenderTiming(); } }, l)));
  const timingHelp = h('p', { class: 'small muted', style: { margin: 0 } });
  function rerenderTiming() {
    timing.querySelectorAll('button').forEach((b, i) => b.setAttribute('aria-pressed', String(['queue', 'best', 'at', 'now'][i] === draft.when)));
    atIn.style.display = draft.when === 'at' ? '' : 'none';
    timingHelp.textContent = { queue: 'Each account gets the next open peak slot that fits its daily cadence.', best: 'The strongest slot in the next 3 days for each account.', at: `Same time on every account, in ${tz()}.`, now: 'Goes out within a minute.' }[draft.when];
  }
  rerenderTiming();

  // --- options
  const opt = (k, label, attrs = {}) => field(label, h('input', { type: 'text', value: draft.options[k] || '', ...attrs, oninput: (e) => { draft.options[k] = e.target.value; changed(); } }));
  const optionsBox = h('div', { class: 'stack' });
  for (const ev of ['input', 'change']) optionsBox.addEventListener(ev, () => keepDraft());
  const pillars = brand().autopilot?.pillars || [];
  const again = h('div', { class: 'stack' });
  const drawAgain = () => {
    const alt = h('textarea', { rows: 4, 'aria-label': 'Alternate versions', placeholder: 'Another way to say it\n===\nAnd a third', oninput: (e) => { draft.variants = e.target.value; keepDraft(); } });
    alt.value = draft.variants;
    again.replaceChildren(h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: draft.evergreen, onchange: (e) => { draft.evergreen = e.target.checked; drawAgain(); keepDraft(); } }), 'Evergreen: post it again later'),
      ...(draft.evergreen ? [field('Repeat after (days)', h('input', { type: 'number', min: 7, max: 730, value: draft.recycle, class: 'narrow', oninput: (e) => { draft.recycle = Number(e.target.value) || 60; keepDraft(); } })),
        field('Alternate versions (optional)', alt, 'Separate them with a line of ===. They take turns, so followers don\'t see the same text twice.')] : []));
  };
  drawAgain();
  function drawOptions() {
    const ps = plats();
    swap(optionsBox, 
      opt('first_comment', 'First comment (posted right after; the place for links on LinkedIn and Instagram)'),
      ps.some((p) => ['threads', 'pinterest', 'bluesky', 'reddit', 'linkedin'].includes(p)) ? opt('link', 'Link (preview card on Threads and Bluesky, destination on Pinterest)', { placeholder: 'https://' }) : null,
      ps.some((p) => ['reddit', 'youtube', 'pinterest'].includes(p)) ? opt('title', 'Title (Reddit, YouTube, Pinterest; otherwise the first line)') : null,
      ps.includes('reddit') ? opt('subreddit', 'Subreddit', { placeholder: 'SideProject' }) : null,
      ps.includes('tiktok') ? field('TikTok', h('select', { onchange: (e) => { draft.options.tiktok_mode = e.target.value; } }, h('option', { value: 'direct' }, 'Post directly (public needs an audited TikTok app)'), h('option', { value: 'inbox', selected: draft.options.tiktok_mode === 'inbox' }, 'Send to my TikTok inbox as a draft'))) : null,
      pillars.length ? field('Pillar', h('select', { onchange: (e) => { draft.pillar = e.target.value; keepDraft(); } }, h('option', { value: '' }, 'None'), pillars.map((p) => h('option', { value: p.name, selected: p.name === draft.pillar }, p.name)))) : null,
      again,
      field('Campaign (groups posts in insights)', h('input', { type: 'text', value: draft.campaign, oninput: (e) => { draft.campaign = e.target.value; } })),
      can('admin') ? h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: draft.approval, onchange: (e) => { draft.approval = e.target.checked; } }), 'Hold for approval before it is scheduled') : (S.security.editor_requires_approval ? h('p', { class: 'small muted', style: { margin: 0 } }, 'An admin approves your posts before they are scheduled.') : null),
    );
  }
  drawOptions();

  // --- previews
  function drawPreview() {
    const ps = chosen();
    if (!ps.length) return preview.replaceChildren(h('p', { class: 'muted small' }, 'Pick an account to see a preview.'));
    if (!draft.previewTab || !ps.some((a) => a.id === draft.previewTab)) draft.previewTab = ps[0].id;
    const a = ps.find((x) => x.id === draft.previewTab);
    const parts = S.platforms[a.platform]?.thread ? textFor(a.platform).split(/\n-{3,}[ \t]*\n/) : [textFor(a.platform)];
    const t = parts[0].trim();
    const fold = FOLD[a.platform];
    const shown = fold && t.length > fold ? [t.slice(0, fold).trimEnd(), h('span', { class: 'more' }, a.platform === 'linkedin' ? '…see more' : '… more')] : [t];
    const m = draft.media[0];
    const mediaEl = m ? (m.kind === 'video' ? h('video', { src: `/api/media/${m.id}/raw`, muted: true }) : h('img', { src: `/api/media/${m.id}/raw`, alt: '' })) : null;
    const tall = ['tiktok', 'youtube'].includes(a.platform) || (a.platform === 'instagram' && m?.kind === 'video');
    swap(preview,
      h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Preview platform' }, ps.map((x) => h('button', { role: 'tab', 'aria-selected': String(x.id === a.id), onclick: () => { draft.previewTab = x.id; drawPreview(); } }, platDot(x.platform), platName(x.platform)))),
      h('div', { class: `pv pv-${a.platform}${tall ? ' tall' : ''}` },
        h('div', { class: 'pv-head' }, h('span', { class: 'avatar', style: { background: S.platforms[a.platform]?.color } }, (a.handle || '?')[0].toUpperCase()), h('div', {}, h('b', {}, a.display_name || a.handle), h('small', { class: 'muted' }, a.platform === 'x' ? `@${a.handle}` : 'Just now'))),
        mediaEl && !TEXT_FIRST.includes(a.platform) ? h('div', { class: 'pv-media' }, mediaEl, draft.media.length > 1 ? h('span', { class: 'pv-count' }, `1/${draft.media.length}`) : null) : null,
        h('div', { class: 'pv-text' }, t ? shown : h('span', { class: 'muted' }, 'Your text appears here')),
        parts.length > 1 ? parts.slice(1).map((x, i) => h('div', { class: 'pv-text pv-reply' }, h('small', { class: 'muted' }, `${i + 2} of ${parts.length}`), x.trim())) : null,
        mediaEl && TEXT_FIRST.includes(a.platform) ? h('div', { class: 'pv-media wide' }, mediaEl) : null,
        draft.options.first_comment && ['linkedin', 'instagram', 'facebook'].includes(a.platform) ? h('div', { class: 'pv-comment' }, h('b', {}, a.handle), ' ', draft.options.first_comment) : null));
  }

  // --- lint, counters, preview refresh
  let lintT;
  function changed() {
    const first = plats()[0];
    counter.textContent = first ? `${[...draft.text].length} characters; ${platName(first)} allows ${S.platforms[first].maxChars}` : '';
    drawPreview(); keepDraft();
    clearTimeout(lintT); lintT = setTimeout(runLint, 350);
  }
  async function runLint() {
    const ids = [...draft.accounts];
    if (!ids.length) { checks.replaceChildren(h('p', { class: 'muted', style: { margin: 0 } }, 'Pick at least one account.')); return; }
    if (!draft.text.trim() && !draft.media.length && !Object.keys(draft.overrides).length) { checks.replaceChildren(h('p', { class: 'muted', style: { margin: 0 } }, 'Start writing or add media. Each account is checked against its platform as you type.')); return; }
    try {
      const res = await api('/api/lint', { body: { text: draft.text, accounts: ids, media: draft.media.map((m) => m.id), options: draft.options, overrides: draft.overrides } });
      checks.replaceChildren(...ids.map((id) => {
        const a = S.accounts.find((x) => x.id === id); const l = res[id];
        if (!a || !l) return null;
        const ch = Array.isArray(l.chars) ? Math.max(...l.chars) : l.chars;
        return h('div', { class: 'check-card' + (l.errors.length ? ' has-error' : '') },
          h('header', {}, h('span', { class: 'row' }, platDot(a.platform), h('b', {}, `${platName(a.platform)} ${a.handle}`)), h('span', { class: 'meter' + (ch > l.limit ? ' over' : '') }, `${ch} / ${l.limit}`)),
          l.errors.length + l.warnings.length + l.tips.length ? h('ul', {}, l.errors.map((x) => h('li', { class: 'e' }, x)), l.warnings.map((x) => h('li', { class: 'w' }, x)), l.tips.map((x) => h('li', { class: 't' }, x))) : h('p', { class: 'small muted', style: { margin: 0 } }, 'Looks good.'));
      }));
    } catch (e) { checks.replaceChildren(h('p', { class: 'alert bad' }, e.message)); }
  }
  changed();
  (async () => {
    const lists = await Promise.all(chosen().slice(0, 4).map(async (a) => [a, await api(`/api/best-times?account=${a.id}&count=3`).catch(() => [])]));
    slotsBox.replaceChildren(...lists.map(([a, s]) => h('div', {}, h('h3', { class: 'row' }, platDot(a.platform), `${platName(a.platform)} ${a.handle}`), h('ul', { class: 'slot-list' }, s.map((x) => h('li', {}, h('span', {}, fmtWhen(x.at)), h('span', { class: 'muted' }, lift(x.expected_lift_pct))))))));
  })();

  const submit = act(async () => {
    if (!draft.accounts.size) throw new Error('Pick at least one account');
    let when = draft.when;
    if (when === 'at') { if (!draft.at) throw new Error('Pick a time'); when = draft.at.replace('T', ' '); }
    if (when === 'now' && !confirm(`Publish to ${draft.accounts.size} account(s) right now?`)) return;
    const body = { text: draft.text, accounts: [...draft.accounts], media: draft.media.map((m) => m.id), overrides: draft.overrides, when, options: draft.options, campaign: draft.campaign || undefined, project: brand().id, pillar: draft.pillar || undefined, approval: draft.approval ? 'required' : undefined,
      evergreen: draft.evergreen, recycle_after_days: draft.evergreen ? draft.recycle : undefined, variants: draft.evergreen ? draft.variants.split(/\n={3,}[ \t]*\n/).map((v) => v.trim()).filter(Boolean) : undefined };
    let p;
    try { p = await api('/api/posts', { body }); }
    catch (e) { if (e.data?.lint) runLint(); throw e; }
    const held = p.targets.some((t) => t.status === 'pending_approval');
    if (draft.id) api(`/api/drafts/${draft.id}`, { method: 'DELETE' }).catch(() => {});
    unpackDraft({ accounts: draft.accounts }); keepDraft();
    await refresh(); toast(`${held ? 'Sent for approval' : when === 'now' ? 'Publishing now' : 'Scheduled'}: ${p.targets.length} account${p.targets.length > 1 ? 's' : ''}`); location.hash = '#guide';
  });

  return [head('New post', 'Write once, adjust per platform if you want, and let primetime place it.'),
    h('div', { class: 'compose' },
      h('div', { class: 'stack' },
        h('div', { class: 'panel stack' }, h('h2', {}, 'Where'), pick),
        h('div', { class: 'panel stack' }, h('h2', {}, 'What'), text, counter, drop, fileIn, thumbs, customDetails),
        aiBox,
        h('div', { class: 'panel stack' }, h('h2', {}, 'When'), timing, atIn, timingHelp),
        h('div', { class: 'panel' }, h('details', { class: 'more' }, h('summary', {}, 'More options'), h('div', { style: { marginTop: '10px' } }, optionsBox))),
        h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: submit }, 'Schedule post'),
          h('button', { class: 'btn', onclick: act(async () => { if (!draft.text.trim() && !draft.media.length) throw new Error('Nothing to save yet.'); await api('/api/drafts', { body: { id: draft.id, project_id: brand().id, data: { ...packDraft(), id: undefined } } }); unpackDraft({ accounts: draft.accounts }); keepDraft(); location.hash = '#posts?status=drafts'; }, 'Draft saved') }, draft.id ? 'Update draft' : 'Save as draft'),
          h('button', { class: 'btn ghost', onclick: () => { if ((draft.text || draft.media.length) && !confirm('Clear everything you wrote here?')) return; unpackDraft({}); keepDraft(); rerender(); } }, 'Clear'))),
      h('div', { class: 'stack sticky' }, h('div', { class: 'panel' }, h('h2', {}, 'Preview'), preview), h('div', { class: 'panel' }, h('h2', {}, 'Checks'), checks), h('div', { class: 'panel' }, h('h2', {}, 'Strongest upcoming slots'), slotsBox)))];
}

// ---------- Posts ----------
const FILTERS = [['upcoming', 'Upcoming', 'scheduled,queued,publishing'], ['attention', 'Needs you', 'pending_approval,needs_attention,failed'], ['drafts', 'Drafts', null], ['published', 'Published', 'published'], ['cancelled', 'Cancelled', 'cancelled']];
const filterChips = (f) => h('div', { class: 'chips', role: 'group', 'aria-label': 'Filter' }, FILTERS.map(([k, l]) => h('button', { 'aria-pressed': String(k === f[0]), onclick: () => { location.hash = `#posts?status=${k}`; } }, l)));

async function draftsView(f) {
  const drafts = await api(`/api/drafts?${inBrand()}`);
  const open = (d) => { if ((draft.text || draft.media.length) && draft.id !== d.id && !confirm('Replace what you are writing now?')) return; unpackDraft({ ...d.data, id: d.id }); keepDraft(); location.hash = '#compose'; };
  return [head('Posts', 'Every post, per account.', can('editor') ? h('a', { class: 'btn primary', href: '#compose' }, 'New post') : null), h('div', { class: 'row toolbar' }, filterChips(f)),
    drafts.length ? h('div', { class: 'panel flush' }, h('table', { class: 'list' }, h('tbody', {}, drafts.map((d) => h('tr', {},
      h('td', { class: 'txt' }, h('p', {}, d.data.text || '(media only)'), h('div', { class: 'small muted' }, `Saved ${fromNow(d.updated_at)}${d.author ? ` by ${d.author}` : ''}${d.data.media?.length ? `, ${d.data.media.length} file${d.data.media.length > 1 ? 's' : ''}` : ''}`)),
      h('td', {}, can('editor') ? h('div', { class: 'row nowrap end' }, h('button', { class: 'btn', onclick: () => open(d) }, 'Continue writing'), h('button', { class: 'btn ghost danger', onclick: act(async () => { if (!confirm('Delete this draft?')) return; await api(`/api/drafts/${d.id}`, { method: 'DELETE' }); if (draft.id === d.id) draft.id = null; rerender(); }) }, 'Delete')) : null))))))
      : h('div', { class: 'panel empty' }, h('p', {}, 'No drafts. Save one from the New post page when an idea isn\'t ready yet.'))];
}

let postSearch = '';
async function postsView(params) {
  const f = FILTERS.find((x) => x[0] === params.get('status')) || FILTERS[0];
  if (f[0] === 'drafts') return draftsView(f);
  const rows = await api(`/api/targets?status=${f[2]}&limit=500&${inBrand()}${postSearch ? `&q=${encodeURIComponent(postSearch)}` : ''}`);
  if (f[0] === 'published') rows.reverse();
  const selected = new Set();
  const chips = filterChips(f);
  const search = h('input', { type: 'search', placeholder: 'Search text or campaign, then Enter', value: postSearch, 'aria-label': 'Search posts', onkeydown: (e) => { if (e.key === 'Enter') { postSearch = e.target.value; rerender(); } } });
  const bulkBar = h('div', { class: 'bulk', hidden: true });
  const bulk = (action, label, cls) => h('button', { class: `btn ${cls || ''}`, onclick: act(async () => { if (action === 'cancel' && !confirm(`Cancel ${selected.size} posts?`)) return; const r = await api('/api/bulk', { body: { action, ids: [...selected] } }); await refresh(); rerender(); return r; }, (r) => `${label}: ${r?.done ?? 0}`) }, label);
  const drawBulk = () => {
    bulkBar.hidden = !selected.size;
    bulkBar.replaceChildren(h('span', {}, `${selected.size} selected`),
      f[0] === 'attention' && can('admin') ? bulk('approve', 'Approve') : null,
      f[0] === 'attention' ? bulk('retry', 'Retry') : null,
      ['attention', 'cancelled'].includes(f[0]) ? bulk('queue', 'Put back in the queue') : null,
      !['cancelled', 'published'].includes(f[0]) ? bulk('cancel', 'Cancel', 'danger') : null);
  };
  const csv = h('textarea', { rows: 6, 'aria-label': 'CSV', placeholder: 'date,time,platforms,text,media,title,subreddit,first_comment,campaign\n2026-12-24,19:30,instagram|x,"Merry Christmas from Old Port",https://…/card.jpg,,,,holiday\n,,linkedin,"No date means: queue it at the best slot",,,,,' });
  const importBox = can('editor') ? h('details', { class: 'more panel' }, h('summary', {}, 'Import a content calendar (CSV)'),
    h('div', { class: 'stack', style: { marginTop: '10px' } }, h('p', { class: 'small muted', style: { margin: 0 } }, 'Columns: date, time, platforms (separate with |), text, media (URLs, separate with |), title, subreddit, first_comment, campaign. Leave date empty to let the optimizer place it.'), csv,
      h('div', { class: 'row' },
        h('button', { class: 'btn', onclick: act(async () => { const r = await api('/api/import', { body: { csv: csv.value, project: brand().id, dry_run: true } }); toast(`${r.imported} rows OK, ${r.failed} with problems${r.failed ? ': ' + r.results.filter((x) => !x.ok).map((x) => `row ${x.row} ${x.error}`).join('; ') : ''}`, r.failed > 0); }) }, 'Check'),
        h('button', { class: 'btn primary', onclick: act(async () => { const r = await api('/api/import', { body: { csv: csv.value, project: brand().id } }); await refresh(); toast(`Imported ${r.imported}${r.failed ? `, ${r.failed} failed` : ''}`, r.failed > 0); rerender(); }) }, 'Import')))) : null;
  const editor = can('editor');
  const table = rows.length ? h('div', { class: 'panel flush' }, h('table', { class: 'list' },
    h('thead', {}, h('tr', {}, editor ? h('th', { class: 'sel' }, h('input', { type: 'checkbox', 'aria-label': 'Select all', onchange: (e) => { document.querySelectorAll('.row-sel').forEach((c) => { c.checked = e.target.checked; c.dispatchEvent(new Event('change')); }); } })) : null, h('th', {}, 'When'), h('th', {}, 'Account'), h('th', {}, 'Post'), h('th', { class: 'hide-sm' }, 'Status'), h('th', { class: 'hide-sm' }, f[0] === 'published' ? 'Results' : ''))),
    h('tbody', {}, rows.map((t) => h('tr', {},
      editor ? h('td', { class: 'sel' }, h('input', { type: 'checkbox', class: 'row-sel', 'aria-label': 'Select', onchange: (e) => { e.target.checked ? selected.add(t.id) : selected.delete(t.id); drawBulk(); } })) : null,
      h('td', { class: 'when' }, fmtWhen(t.published_at || t.scheduled_at) || 'Waiting for a slot'),
      h('td', {}, h('span', { class: 'row nowrap' }, platDot(t.platform), t.handle)),
      h('td', { class: 'txt' }, h('p', {}, t.text || '(media only)'), t.last_error ? h('div', { class: 'err' }, t.last_error) : null, t.author || t.campaign ? h('div', { class: 'small muted' }, [t.author && `by ${t.author}`, t.campaign].filter(Boolean).join(', ')) : null),
      h('td', { class: 'hide-sm' }, h('span', { class: `pill ${t.status}` }, STATUS_LABEL[t.status])),
      h('td', { class: 'hide-sm' }, f[0] === 'published' && t.last_metrics ? h('span', { class: 'small' }, `${Number(t.last_metrics.views ?? 0).toLocaleString()} views `) : null, h('button', { class: 'btn ghost', onclick: () => openTarget(t.id) }, 'Open')))))))
    : h('div', { class: 'panel empty' }, h('p', {}, postSearch ? 'Nothing matches that search.' : f[0] === 'attention' ? 'Nothing needs you right now.' : 'Nothing here yet.'));
  return [head('Posts', 'Every post, per account.', can('editor') ? h('a', { class: 'btn primary', href: '#compose' }, 'New post') : null),
    h('div', { class: 'row toolbar' }, chips, h('div', { class: 'search' }, search)), bulkBar, table, h('div', { style: { marginTop: '16px' } }, importBox)];
}

// ---------- Library ----------
async function libraryView() {
  const media = await api('/api/media?limit=300');
  const picked = new Set();
  const useBtn = can('editor') ? h('button', { class: 'btn primary', disabled: true, onclick: () => { try { sessionStorage.setItem('pt-pick', JSON.stringify(media.filter((m) => picked.has(m.id)))); } catch { /* ignore */ } location.hash = '#compose'; } }, 'Use in a new post') : null;
  const fileIn = h('input', { type: 'file', multiple: true, accept: 'image/*,video/*', class: 'sr-only', onchange: act(async (e) => { for (const f of e.target.files) await api(`/api/media?filename=${encodeURIComponent(f.name)}`, { body: f, raw: true, headers: { 'content-type': f.type || 'application/octet-stream' } }); rerender(); }, 'Uploaded') });
  const grid = media.length ? h('div', { class: 'lib' }, media.map((m) => {
    const alt = h('textarea', { rows: 2, placeholder: 'Alt text', 'aria-label': `Alt text for ${m.filename}` });
    alt.value = m.alt || '';
    return h('figure', { class: 'lib-item' },
      useBtn ? h('label', { class: 'lib-pick' }, h('input', { type: 'checkbox', 'aria-label': `Select ${m.filename}`, onchange: (e) => { e.target.checked ? picked.add(m.id) : picked.delete(m.id); useBtn.disabled = !picked.size; } })) : null,
      m.kind === 'video' ? h('video', { src: `/api/media/${m.id}/raw`, muted: true, controls: true, preload: 'metadata' }) : h('img', { src: `/api/media/${m.id}/raw`, alt: m.alt || m.filename, loading: 'lazy' }),
      h('figcaption', {}, h('span', { class: 'small name' }, m.filename), h('span', { class: 'small muted' }, `${(m.bytes / 1048576).toFixed(1)} MB${m.width ? `, ${m.width}×${m.height}` : ''}${m.duration ? `, ${Math.round(m.duration)}s` : ''}`),
        can('editor') ? [alt, h('div', { class: 'row' },
          h('button', { class: 'btn ghost', onclick: act(() => api(`/api/media/${m.id}`, { method: 'PATCH', body: { alt: alt.value } }), 'Alt text saved') }, 'Save'),
          S.ai.available && m.kind === 'image' ? h('button', { class: 'btn ghost', onclick: act(async () => { const r = await api('/api/ai/alt_text', { body: { media_id: m.id } }); alt.value = r.alt; await api(`/api/media/${m.id}`, { method: 'PATCH', body: { alt: r.alt } }); }, 'Alt text written') }, 'Write with AI') : null,
          h('button', { class: 'btn ghost danger', onclick: act(async () => { if (!confirm(`Delete ${m.filename}?`)) return; await api(`/api/media/${m.id}`, { method: 'DELETE' }); rerender(); }) }, 'Delete'))] : null));
  })) : h('div', { class: 'panel empty' }, h('p', {}, 'No media yet. Upload images and videos here or while writing a post.'));
  return [head('Library', 'Every image and video you have uploaded. Good alt text helps reach on Mastodon, Bluesky and Pinterest.', can('editor') ? h('button', { class: 'btn', onclick: () => fileIn.click() }, 'Upload') : null, useBtn), fileIn, grid];
}

// ---------- Insights ----------
let insightAcct = null;
async function insightsView() {
  if (!S.accounts.length) return [head('Insights'), h('div', { class: 'panel empty' }, h('p', {}, 'Connect accounts and publish a few posts; results show up here after a day.'))];
  if (!S.accounts.some((a) => a.id === insightAcct)) insightAcct = S.accounts[0].id;
  const [[ins], campaigns, growth] = await Promise.all([api(`/api/insights?account=${insightAcct}&days=120`), api(`/api/campaigns?${inBrand()}`), api(`/api/growth?${inBrand()}&days=90`)]);
  const sel = h('select', { onchange: (e) => { insightAcct = e.target.value; rerender(); }, 'aria-label': 'Account' }, S.accounts.map((a) => h('option', { value: a.id, selected: a.id === insightAcct }, `${platName(a.platform)} ${a.handle}`)));
  const vals = ins.heatmap.map((x) => x.lift_pct); const max = Math.max(10, ...vals), min = Math.min(-10, ...vals);
  const heat = h('div', { class: 'heat', role: 'img', 'aria-label': 'Expected performance by weekday and hour' },
    h('span'), [...Array(24).keys()].map((hh) => h('span', { class: 'lab', style: { textAlign: 'center' } }, hh % 3 === 0 ? pad(hh) : '')),
    [1, 2, 3, 4, 5, 6, 0].map((d) => [h('span', { class: 'lab' }, DAY[d]), ins.heatmap.filter((x) => x.dow === d).map((x) => {
      const r = (x.lift_pct - min) / (max - min);
      return h('span', { class: `c ${r > 0.85 ? 'h4' : r > 0.68 ? 'h3' : r > 0.5 ? 'h2' : r > 0.32 ? 'h1' : ''}${x.confidence < 0.2 ? ' low' : ''}`, title: `${DAY[d]} ${pad(x.hour)}:00, ${lift(x.lift_pct)}, confidence ${Math.round(x.confidence * 100)}%` });
    })]));
  const bars = (items, fmt = (k) => k) => items.length ? h('div', { class: 'bars' }, items.map((x) => {
    const w = Math.min(50, Math.abs(x.lift_pct) / 2);
    return h('div', { class: 'bar' }, h('span', {}, fmt(x.key), h('span', { class: 'muted small' }, ` (${x.posts})`)), h('span', { class: 'track' }, h('span', { class: 'fill' + (x.lift_pct < 0 ? ' neg' : ''), style: { left: x.lift_pct < 0 ? `${50 - w}%` : '50%', width: `${w}%` } })), h('span', { class: 'v' }, lift(x.lift_pct)));
  })) : h('p', { class: 'muted small' }, 'Needs a few more posts.');
  const postList = (items) => items.length ? h('table', { class: 'list' }, h('tbody', {}, items.map((p) => h('tr', {}, h('td', { class: 'when' }, fmtWhen(p.published_at)), h('td', { class: 'txt' }, h('p', {}, p.excerpt)), h('td', { class: 'when' }, lift(p.lift_pct)), h('td', {}, p.url ? h('a', { href: p.url, target: '_blank', rel: 'noopener' }, 'View') : null))))) : h('p', { class: 'muted small' }, 'No measured posts yet.');
  const aiReview = h('div', {});
  const reviewBtn = S.ai.available && can('editor') ? h('button', { class: 'btn', onclick: act(async () => { const r = await api('/api/ai/review', { body: { account: insightAcct, insights: ins } }); aiReview.replaceChildren(h('p', {}, r.summary), h('ol', { class: 'recs' }, (r.changes || []).map((c) => h('li', {}, c)))); }) }, 'Write a review with AI') : null;
  const noMetrics = S.platforms[ins.account.platform]?.noMetrics;
  const campRows = campaigns.map((c) => {
    const cell = h('td', {}, h('button', { class: 'btn ghost', onclick: act(async () => { const r = await api(`/api/campaign-report?name=${encodeURIComponent(c.campaign)}`); cell.replaceChildren(h('span', { class: 'small' }, r.measured ? `${Number(r.total_views).toLocaleString()} views, ${lift(r.avg_lift_pct)} vs typical` : 'No results yet')); }) }, 'Results'));
    return h('tr', {}, h('td', {}, c.campaign), h('td', {}, c.posts), h('td', {}, c.published), h('td', {}, c.upcoming), h('td', { class: 'when' }, `${fmtWhen(c.first_at).split(',')[0]} to ${fmtWhen(c.last_at).split(',')[0]}`), cell);
  });
  return [head('Insights', `${ins.measured_posts} measured posts. Percentages compare against this account's typical post, so a small account and a big one read the same way.`, sel, h('a', { class: 'btn', href: `/report?${inBrand()}&days=30`, target: '_blank', rel: 'noopener' }, 'Monthly report'), h('a', { class: 'btn ghost', href: `/api/export.csv?${inBrand()}` }, 'Export CSV')),
    noMetrics ? h('div', { class: 'alert' }, `${platName(ins.account.platform)} doesn't share post numbers with apps. Open a published post and enter numbers by hand so timing can learn.`) : null,
    h('div', { class: 'panel' }, h('div', { class: 'row', style: { justifyContent: 'space-between' } }, h('h2', { style: { margin: 0 } }, 'What to do next'), reviewBtn), h('ul', { class: 'recs', style: { marginTop: '12px' } }, ins.recommendations.map((r) => h('li', {}, r))), aiReview),
    h('div', { class: 'grid2', style: { marginTop: '16px' } },
      h('div', { class: 'panel' }, h('h2', {}, `When it lands (${ins.account.tz})`), heat, h('p', { class: 'small muted' }, 'Faded cells are mostly platform norms; solid cells come from your own posts.')),
      h('div', { class: 'panel' }, h('h2', {}, 'Next strong slots'), h('ul', { class: 'slot-list' }, [...ins.best_upcoming].sort((a, b) => b.expected_lift_pct - a.expected_lift_pct).map((x) => h('li', {}, h('span', {}, fmtWhen(x.at)), h('span', { class: 'muted' }, lift(x.expected_lift_pct))))))),
    growthPanel(growth),
    h('div', { class: 'grid3', style: { marginTop: '16px' } },
      h('div', { class: 'panel' }, h('h2', {}, 'Formats'), bars(ins.formats)),
      h('div', { class: 'panel' }, h('h2', {}, 'Caption length'), bars(ins.caption_length)),
      h('div', { class: 'panel' }, h('h2', {}, 'Hashtags'), bars(ins.hashtags.slice(0, 8), (k) => '#' + k))),
    h('div', { class: 'grid2', style: { marginTop: '16px' } },
      h('div', { class: 'panel' }, h('h2', {}, 'Best posts'), postList(ins.top_posts)),
      h('div', { class: 'panel' }, h('h2', {}, 'Weakest posts'), postList(ins.weakest_posts))),
    campaigns.length ? h('div', { class: 'panel flush', style: { marginTop: '16px' } }, h('h2', { class: 'pad' }, 'Campaigns'), h('table', { class: 'list' }, h('thead', {}, h('tr', {}, h('th', {}, 'Campaign'), h('th', {}, 'Posts'), h('th', {}, 'Published'), h('th', {}, 'Upcoming'), h('th', {}, 'Runs'), h('th', {}, ''))), h('tbody', {}, campRows))) : null];
}

const SVG = (tag, attrs, ...kids) => { const el = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v); el.append(...kids); return el; };
function growthPanel(all) {
  const rows = all.filter((g) => g.followers != null);
  if (!rows.length) return null;
  const spark = (g) => {
    const W = 220, H = 36, v = g.series.map((x) => x.followers), lo = Math.min(...v), hi = Math.max(...v);
    const t = g.series.map((x) => Date.parse(x.day)), span = Math.max(1, t.at(-1) - t[0]);
    const pt = g.series.map((x, i) => [4 + ((t[i] - t[0]) / span) * (W - 8), hi === lo ? H / 2 : H - 5 - ((v[i] - lo) / (hi - lo)) * (H - 10)]);
    return SVG('svg', { viewBox: `0 0 ${W} ${H}`, class: 'spark', role: 'img', 'aria-label': `From ${lo.toLocaleString()} to ${hi.toLocaleString()} followers since ${fmtDay(g.since)}` },
      SVG('polyline', { points: pt.map((p) => p.map((n) => n.toFixed(1)).join(',')).join(' ') }), SVG('circle', { cx: pt.at(-1)[0], cy: pt.at(-1)[1], r: 3 }));
  };
  return h('div', { class: 'panel', style: { marginTop: '16px' } }, h('h2', {}, 'Followers'), h('div', { class: 'growth' }, rows.map((g) => h('div', { class: 'growth-row' },
    h('span', { class: 'row nowrap' }, platDot(g.platform), h('b', {}, g.handle), h('span', { class: 'muted small' }, platName(g.platform))), g.series.length > 1 ? spark(g) : h('span', { class: 'small muted' }, 'The line starts tomorrow'),
    h('span', { class: 'num' }, h('b', {}, g.followers.toLocaleString()), g.change != null ? h('span', { class: `small ${g.change < 0 ? 'down' : 'muted'}` }, ` ${g.change >= 0 ? '+' : ''}${g.change.toLocaleString()} since ${fmtDay(g.since)}`) : null)))));
}

// ---------- Accounts ----------
async function accountsView() {
  const rw = Object.fromEntries(S.runway.map((r) => [r.account_id, r]));
  const admin = can('admin');
  const connected = S.accounts.length ? h('div', { class: 'panel flush' }, h('table', { class: 'list' },
    h('thead', {}, h('tr', {}, h('th', {}, 'Account'), h('th', {}, 'Posts a day'), h('th', {}, 'Min gap (h)'), h('th', {}, 'Audience time zone'), h('th', {}, 'Active hours'), h('th', {}, 'Posts via'), h('th', {}, ''))),
    h('tbody', {}, S.accounts.map((a) => {
      const patch = (k, cast = (v) => v) => (e) => act(async () => { await api(`/api/accounts/${a.id}`, { method: 'PATCH', body: { [k]: cast(e.target.value) } }); await refresh(); }, 'Saved')();
      const exp = a.token_expires_at ? Math.round((new Date(a.token_expires_at) - Date.now()) / 864e5) : null;
      const dis = admin ? null : true;
      return h('tr', {},
        h('td', {}, h('div', { class: 'row nowrap' }, platDot(a.platform), h('b', {}, a.handle)), h('div', { class: 'small muted' }, platName(a.platform), rw[a.id] ? `, ${rw[a.id].days_covered} days queued` : '', exp !== null ? `, access ${exp > 0 ? `for ${exp} more days` : 'expired'}` : ''),
          a.status !== 'active' ? h('div', {}, h('span', { class: `pill ${a.status === 'reauth' ? 'failed' : 'queued'}` }, a.status === 'reauth' ? 'Reconnect needed' : 'Paused')) : null,
          a.last_error && a.status === 'reauth' ? h('div', { class: 'small', style: { color: 'var(--bad)' } }, a.last_error) : null,
          admin && S.brands.length > 1 ? h('select', { class: 'mini', 'aria-label': `Brand of ${a.handle}`, onchange: act(async (e) => { await api(`/api/accounts/${a.id}`, { method: 'PATCH', body: { project_id: e.target.value } }); await refresh(); rerender(); }, 'Moved') }, S.brands.map((b) => h('option', { value: b.id, selected: b.id === a.project_id }, `Brand: ${b.name}`))) : null,
          a.platform === 'pinterest' && a.boards?.length ? h('select', { 'aria-label': 'Board', disabled: dis, onchange: patch('board_id'), style: { marginTop: '6px' } }, a.boards.map((b) => h('option', { value: b.id, selected: b.id === a.board_id }, `Board: ${b.name}`))) : null),
        h('td', {}, h('input', { type: 'number', step: '0.25', min: '0.05', value: a.cadence_per_day, disabled: dis, class: 'narrow', onchange: patch('cadence_per_day', Number), 'aria-label': 'Posts per day' })),
        h('td', {}, h('input', { type: 'number', step: '0.5', min: '0', value: a.min_gap_minutes / 60, disabled: dis, class: 'narrow', onchange: patch('min_gap_minutes', (v) => Math.round(Number(v) * 60)), 'aria-label': 'Minimum gap in hours' })),
        h('td', {}, h('input', { type: 'text', value: a.audience_tz || '', placeholder: a.tz, disabled: dis, style: { width: '170px' }, onchange: patch('audience_tz'), 'aria-label': 'Audience time zone' })),
        h('td', {}, h('input', { type: 'text', value: a.active_hours, disabled: dis, class: 'narrow', onchange: patch('active_hours'), 'aria-label': 'Active hours' })),
        h('td', {}, h('select', { onchange: patch('driver'), disabled: dis, 'aria-label': 'Posts via' }, h('option', { value: 'api', selected: a.driver === 'api' }, 'API'), h('option', { value: 'browser', selected: a.driver === 'browser' }, 'Chrome')),
          a.driver === 'browser' ? h('select', { onchange: patch('browser_mode'), disabled: dis, 'aria-label': 'Chrome mode', style: { marginTop: '4px' } }, h('option', { value: 'assist', selected: a.browser_mode !== 'auto' }, 'I press Post'), h('option', { value: 'auto', selected: a.browser_mode === 'auto' }, 'Press Post for me')) : null),
        h('td', {}, admin ? h('div', { class: 'row nowrap' },
          h('button', { class: 'btn ghost', onclick: act(async () => { await api(`/api/accounts/${a.id}`, { method: 'PATCH', body: { status: a.status === 'paused' ? 'active' : 'paused' } }); await refresh(); rerender(); }) }, a.status === 'paused' ? 'Resume' : 'Pause'),
          h('button', { class: 'btn ghost danger', onclick: act(async () => { if (!confirm(`Remove ${a.handle}? Its unpublished posts are cancelled.`)) return; await api(`/api/accounts/${a.id}`, { method: 'DELETE' }); await refresh(); rerender(); }) }, 'Remove')) : null));
    })))) : h('div', { class: 'panel empty' }, h('h2', {}, 'Nothing connected yet'), h('p', {}, admin ? 'Start with the platforms you post to most. Each card below says what it needs.' : 'Ask an admin to connect the social accounts.'));
  if (!admin) return [head('Accounts', 'Where primetime posts. Admins manage these.'), connected];

  const credOk = { meta: ['META_APP_ID'], threads: ['THREADS_APP_ID'], x: ['X_CLIENT_ID'], linkedin: ['LINKEDIN_CLIENT_ID'], tiktok: ['TIKTOK_CLIENT_KEY'], youtube: ['GOOGLE_CLIENT_ID'], reddit: ['REDDIT_CLIENT_ID'], pinterest: ['PINTEREST_APP_ID'] };
  const project = S.projects[0]?.id;
  const groups = [['Networks with a developer app', ['facebook', 'x', 'linkedin', 'tiktok', 'youtube', 'threads', 'pinterest', 'reddit']], ['No developer app needed', ['bluesky', 'mastodon', 'telegram', 'discord']]];
  const cardFor = (c) => {
    const name = c.platform === 'facebook' ? 'Facebook Pages and Instagram' : platName(c.platform);
    const ready = c.provider ? (credOk[c.provider] || []).every((k) => S.appCreds[k]) : true;
    const manualFields = {};
    const manual = c.manual ? h('details', { class: 'more', open: !c.provider ? true : null }, h('summary', {}, c.provider ? 'Paste a token instead' : 'Connect'),
      h('div', { class: 'stack', style: { marginTop: '8px' } }, c.manualHelp ? h('p', { class: 'small muted', style: { margin: 0 } }, c.manualHelp) : null,
        c.manualFields.map((f) => field(f.label, manualFields[f.name] = h('input', { type: f.secret ? 'password' : 'text', autocomplete: 'off' }))),
        h('button', { class: 'btn', style: { justifySelf: 'start' }, onclick: act(async () => { const fields = Object.fromEntries(Object.entries(manualFields).map(([k, i]) => [k, i.value.trim()])); const out = await api('/api/accounts/manual', { body: { platform: c.platform, fields, project_id: project } }); await refresh(); toast(`Connected ${out.map((a) => a.handle).join(', ')}`); rerender(); }) }, 'Connect'))) : null;
    return h('div', { class: 'panel stack connect-card' },
      h('h3', { class: 'row' }, platDot(c.platform), name),
      c.provider ? (ready ? h('a', { class: 'btn primary', href: `/connect/${c.provider}?project=${project}`, style: { justifySelf: 'start' } }, `Connect ${name}`) : h('p', { class: 'small muted', style: { margin: 0 } }, 'Add your app keys in Settings first. ', h('a', { href: '#settings' }, 'Open settings'))) : null,
      c.redirectUri ? h('p', { class: 'small muted', style: { margin: 0 } }, 'Redirect URL for the developer app: ', h('code', {}, c.redirectUri)) : null,
      manual);
  };
  const chromeHandle = h('input', { type: 'text', placeholder: 'oldport', 'aria-label': 'Handle' });
  const chromePlat = h('select', { 'aria-label': 'Platform' }, ['instagram', 'tiktok', 'linkedin', 'x', 'facebook', 'reddit', 'threads', 'youtube', 'pinterest', 'bluesky'].map((p) => h('option', { value: p }, platName(p))));
  const chrome = h('div', { class: 'panel stack' }, h('h2', {}, 'No developer app? Post through Chrome'),
    h('p', { class: 'muted', style: { margin: 0 } }, 'primetime opens the composer in its own Chrome window at the scheduled time and fills in the text and media. By default you review and press Post yourself, which keeps you inside each platform\'s rules. This needs primetime running on your computer.'),
    h('div', { class: 'row' }, chromePlat, chromeHandle, h('button', { class: 'btn', onclick: act(async () => { await api('/api/accounts/browser', { body: { platform: chromePlat.value, handle: chromeHandle.value, project_id: project } }); await refresh(); rerender(); }, 'Added') }, 'Add Chrome account'),
      S.browserWorker ? h('button', { class: 'btn ghost', onclick: act(() => api('/api/browser/login', { body: { platform: chromePlat.value } }), 'Chrome opened: sign in, then close the tab') }, 'Sign in to it in Chrome') : null));
  return [head('Accounts', 'Cadence is the target number of posts a day (0.5 is every other day). The queue fills each day up to that, at the best hours in the audience\'s time zone.'),
    connected,
    groups.map(([g, ps]) => [h('h2', { class: 'section' }, g), h('div', { class: 'grid3' }, S.catalog.filter((c) => ps.includes(c.platform)).map(cardFor))]),
    h('div', { style: { marginTop: '16px' } }, chrome)];
}

// ---------- Claude ----------
async function claudeView() {
  const mcpUrl = `${S.publicUrl}/mcp`;
  const keyOut = h('div', {});
  const isLocalUrl = /localhost|127\.0\.0\.1/.test(S.publicUrl);
  return [head('Connect Claude', 'Give Claude your queue: it reads what worked, writes native copy per platform, checks it, and schedules it at the strongest slots. You confirm before anything is scheduled.'),
    h('div', { class: 'grid2' },
      h('div', { class: 'panel stack' }, h('h2', {}, 'Claude Code or Claude Desktop'),
        h('p', { style: { margin: 0 } }, 'Over HTTP while primetime is running (acts with your permissions):'),
        h('pre', { class: 'code' }, `claude mcp add --transport http primetime ${S.localUrl}/mcp --header "Authorization: Bearer YOUR_API_KEY"`),
        h('p', { style: { margin: 0 } }, 'Or over stdio on this computer (also publishes due posts while Claude is open):'),
        h('pre', { class: 'code' }, 'claude mcp add primetime -- primetime mcp'),
        h('p', { class: 'small muted', style: { margin: 0 } }, 'The plugin in the claude-plugin folder adds skills: plan-month, weekly-review, caption-writer, hook-writer, hashtag-strategy, repurpose, carousel-writer, video-script and arabic-localize.'),
        h('div', { class: 'row' }, h('button', { class: 'btn', onclick: act(async () => { const r = await api('/api/me/keys', { body: { name: 'Claude Code', scope: can('editor') ? 'write' : 'read' } }); keyOut.replaceChildren(h('p', { class: 'small' }, 'Your new key. It is shown once; manage keys on your account page.'), h('div', { class: 'keybox' }, r.key)); }) }, 'Make an API key for Claude Code')), keyOut),
      h('div', { class: 'panel stack' }, h('h2', {}, 'claude.ai projects'),
        isLocalUrl ? h('div', { class: 'alert' }, 'claude.ai reaches primetime over the internet, so it needs a public HTTPS address. Set PRIMETIME_PUBLIC_URL (a free Cloudflare Tunnel works; see docs/public-url.md) and restart.') : null,
        h('ol', { style: { margin: 0, paddingLeft: '20px' } },
          h('li', {}, 'In Claude, open Settings, then Connectors, then Add custom connector.'),
          h('li', {}, 'Paste this URL: ', h('code', {}, mcpUrl)),
          h('li', {}, 'Claude opens a primetime page; sign in with your email, password and two-step code.'),
          h('li', {}, 'Turn the connector on in a project chat and paste the project instructions from docs/claude.md.')),
        h('p', { class: 'small muted', style: { margin: 0 } }, 'Claude gets your role: editors\' posts still wait for approval, viewers can only read. The connector also brings writing prompts (captions, repurpose, carousel, video script, review) you can pick from Claude\'s menu.'))),
    h('div', { class: 'panel', style: { marginTop: '16px' } }, h('h2', {}, 'Things to ask Claude'),
      h('ul', { class: 'recs' },
        h('li', {}, '"Look at my primetime insights and plan 30 days of Instagram and LinkedIn posts for Old Port. Show me the plan before scheduling."'),
        h('li', {}, '"Turn this article into a week of posts for X, Threads and LinkedIn and queue them."'),
        h('li', {}, '"Write an Arabic version of tomorrow\'s Instagram post and schedule it for 9pm."'),
        h('li', {}, '"Which hashtags actually help my posts?"'),
        h('li', {}, '"Anything that failed or needs me in primetime?"')))];
}

// ---------- Team ----------
async function teamView() {
  const [users, invites, audit] = await Promise.all([api('/api/users'), api('/api/invites'), api('/api/audit?limit=60')]);
  const invEmail = h('input', { type: 'email', placeholder: 'name@company.com (optional)' });
  const invRole = h('select', {}, ['editor', 'viewer', 'admin'].map((r) => h('option', { value: r }, `${ROLE_LABEL[r]}: ${ROLE_HELP[r]}`)));
  const invOut = h('div', {});
  const sec = S.security;
  const sessDays = h('input', { type: 'number', min: 1, max: 90, value: sec.session_days, class: 'narrow' });
  const req2fa = h('input', { type: 'checkbox', checked: !!sec.require_2fa_admins });
  const edApprove = h('input', { type: 'checkbox', checked: !!sec.editor_requires_approval });
  return [head('Team', 'Everyone who can sign in, what they can do, and what happened.'),
    h('div', { class: 'panel flush' }, h('table', { class: 'list' }, h('thead', {}, h('tr', {}, h('th', {}, 'Person'), h('th', {}, 'Role'), h('th', {}, 'Two-step'), h('th', {}, 'Last sign-in'), h('th', {}, ''))),
      h('tbody', {}, users.map((u) => h('tr', {},
        h('td', {}, h('b', {}, u.name || u.email), h('div', { class: 'small muted' }, u.email), u.disabled ? h('span', { class: 'pill failed' }, 'Disabled') : null),
        h('td', {}, u.role === 'owner' || u.id === S.me.id ? ROLE_LABEL[u.role] : h('select', { 'aria-label': `Role for ${u.email}`, onchange: (e) => act(async () => { await api(`/api/users/${u.id}`, { method: 'PATCH', body: { role: e.target.value } }); }, 'Role changed')() }, ['admin', 'editor', 'viewer', ...(S.me.role === 'owner' ? ['owner'] : [])].map((r) => h('option', { value: r, selected: r === u.role }, ROLE_LABEL[r])))),
        h('td', {}, u.totp_enabled ? h('span', { class: 'pill published' }, 'On') : h('span', { class: 'pill queued' }, 'Off')),
        h('td', { class: 'when' }, u.last_login_at ? fmtWhen(u.last_login_at) : 'Never'),
        h('td', {}, u.role !== 'owner' && u.id !== S.me.id ? h('div', { class: 'row nowrap' },
          h('button', { class: 'btn ghost', onclick: act(async () => { await api(`/api/users/${u.id}`, { method: 'PATCH', body: { disabled: !u.disabled } }); rerender(); }) }, u.disabled ? 'Enable' : 'Disable'),
          h('button', { class: 'btn ghost danger', onclick: act(async () => { if (!confirm(`Remove ${u.email}? Their API keys stop working.`)) return; await api(`/api/users/${u.id}`, { method: 'DELETE' }); rerender(); }) }, 'Remove')) : null)))))),
    h('div', { class: 'grid2', style: { marginTop: '16px' } },
      h('div', { class: 'panel stack' }, h('h2', {}, 'Invite someone'),
        field('Role', invRole), field('Email', invEmail, 'If you set an email, only that address can use the link.'),
        h('button', { class: 'btn primary', style: { justifySelf: 'start' }, onclick: act(async () => { const r = await api('/api/invites', { body: { role: invRole.value, email: invEmail.value.trim() || undefined } }); invOut.replaceChildren(h('p', { class: 'small' }, 'Send this link. It works once and expires in 7 days.'), h('div', { class: 'keybox' }, r.link), h('button', { class: 'btn ghost', onclick: () => navigator.clipboard?.writeText(r.link).then(() => toast('Link copied')) }, 'Copy link')); }) }, 'Create invite link'), invOut,
        invites.length ? [h('h3', {}, 'Open invites'), h('ul', { class: 'plain' }, invites.map((i) => h('li', { class: 'row' }, h('span', {}, `${ROLE_LABEL[i.role]}${i.email ? ` for ${i.email}` : ''}, expires ${fmtWhen(i.expires_at).split(',')[0]}`), h('button', { class: 'btn ghost danger', onclick: act(async () => { await api(`/api/invites/${i.id}`, { method: 'DELETE' }); rerender(); }) }, 'Revoke'))))] : null),
      h('div', { class: 'panel stack' }, h('h2', {}, 'Security'),
        h('label', { class: 'check' }, req2fa, 'Admins must use two-step sign-in'),
        h('label', { class: 'check' }, edApprove, 'Editors\' posts wait for an admin\'s approval'),
        field('Stay signed in for (days)', sessDays),
        h('button', { class: 'btn', style: { justifySelf: 'start' }, onclick: act(async () => { S.security = await api('/api/security', { method: 'PATCH', body: { require_2fa_admins: req2fa.checked, editor_requires_approval: edApprove.checked, session_days: Number(sessDays.value) } }); }, 'Saved') }, 'Save'),
        h('p', { class: 'small muted', style: { margin: 0 } }, 'Always on: encrypted tokens and secrets, lockout after repeated wrong passwords, rate limits, signed alerts, strict browser security headers, uploads checked to be real images or video, and no fetching of private network addresses.'))),
    h('div', { class: 'panel', style: { marginTop: '16px' } }, h('h2', {}, 'Audit log'), h('table', { class: 'list' }, h('tbody', {}, audit.map((a) => h('tr', {}, h('td', { class: 'when' }, fmtWhen(a.at)), h('td', {}, a.email || 'system'), h('td', {}, h('span', { class: `pill ${/failed/.test(a.action) ? 'failed' : 'queued'}` }, a.action)), h('td', { class: 'small' }, a.detail || ''), h('td', { class: 'small muted hide-sm' }, a.ip || ''))))))];
}

// ---------- My account ----------
async function accountView() {
  const [sessions, keys, conns] = await Promise.all([api('/api/me/sessions'), api('/api/me/keys'), api('/api/me/connections')]);
  const name = h('input', { type: 'text', value: S.me.name || '' });
  const cur = h('input', { type: 'password', autocomplete: 'current-password' });
  const nxt = h('input', { type: 'password', autocomplete: 'new-password', minlength: 10 });
  const twofa = h('div', { class: 'stack' });
  function draw2fa() {
    if (S.me.totp_enabled) {
      const pw = h('input', { type: 'password', autocomplete: 'current-password' });
      twofa.replaceChildren(h('p', { style: { margin: 0 } }, h('span', { class: 'pill published' }, 'On'), ' You\'ll be asked for a code from your authenticator app when you sign in.'),
        h('details', { class: 'more' }, h('summary', {}, 'Turn it off'), h('div', { class: 'stack', style: { marginTop: '8px' } }, field('Password', pw), h('button', { class: 'btn danger', style: { justifySelf: 'start' }, onclick: act(async () => { await api('/api/me/2fa/disable', { body: { password: pw.value } }); await refresh(); rerender(); }, 'Two-step sign-in is off') }, 'Turn off'))));
      return;
    }
    twofa.replaceChildren(h('p', { style: { margin: 0 } }, 'Protects your social accounts and tokens even if your password leaks. Works with any authenticator app (Google Authenticator, 1Password, Authy).'),
      h('button', { class: 'btn primary', style: { justifySelf: 'start' }, onclick: act(async () => {
        const r = await api('/api/me/2fa/begin', { body: {} });
        const qr = h('div', { class: 'qr', role: 'img', 'aria-label': 'QR code for your authenticator app' });
        const code = h('input', { type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, class: 'code-input' });
        twofa.replaceChildren(h('p', { style: { margin: 0 } }, '1. Scan this with your authenticator app, or type the key.'), qr, h('div', { class: 'keybox' }, r.secret.match(/.{1,4}/g).join(' ')),
          field('2. Enter the 6-digit code it shows', code),
          h('button', { class: 'btn primary', style: { justifySelf: 'start' }, onclick: act(async () => {
            const out = await api('/api/me/2fa/enable', { body: { code: code.value } });
            await refresh();
            twofa.replaceChildren(h('p', { style: { margin: 0 } }, h('b', {}, 'Two-step sign-in is on. '), 'Save these recovery codes somewhere safe. Each works once if you lose your phone.'), h('div', { class: 'keybox codes' }, out.recovery_codes.join('   ')),
              h('button', { class: 'btn', style: { justifySelf: 'start' }, onclick: () => rerender() }, 'I saved them'));
          }) }, 'Turn on'));
        renderQr(qr, r.uri);
        code.focus();
      }) }, 'Set up two-step sign-in'));
  }
  draw2fa();
  const keyName = h('input', { type: 'text', placeholder: 'e.g. Claude Code laptop', 'aria-label': 'Key name' });
  const keyScope = h('select', { 'aria-label': 'Access' }, h('option', { value: 'write' }, 'Read and write'), h('option', { value: 'read' }, 'Read only'));
  const keyOut = h('div', {});
  return [head('Your account', `Signed in as ${S.me.email}, ${ROLE_LABEL[S.me.role].toLowerCase()}.`, h('button', { class: 'btn ghost', onclick: act(async () => { await api('/api/auth/logout', { body: {} }); showAuth(); }) }, 'Sign out')),
    S.me.needs_2fa_setup ? h('div', { class: 'alert bad' }, 'Your workspace requires two-step sign-in for admins. Turn it on below to continue.') : null,
    h('div', { class: 'grid2' },
      h('div', { class: 'panel stack' }, h('h2', {}, 'Two-step sign-in'), twofa),
      h('div', { class: 'panel stack' }, h('h2', {}, 'Profile and password'), field('Name', name), h('button', { class: 'btn', style: { justifySelf: 'start' }, onclick: act(async () => { await api('/api/me', { method: 'PATCH', body: { name: name.value } }); await refresh(); }, 'Saved') }, 'Save name'),
        h('hr'), field('Current password', cur), field('New password', nxt, 'At least 10 characters. Your other devices are signed out.'),
        h('button', { class: 'btn', style: { justifySelf: 'start' }, onclick: act(async () => { await api('/api/me/password', { body: { current: cur.value, next: nxt.value } }); cur.value = nxt.value = ''; }, 'Password changed') }, 'Change password'))),
    h('div', { class: 'grid2', style: { marginTop: '16px' } },
      h('div', { class: 'panel stack' }, h('div', { class: 'row', style: { justifyContent: 'space-between' } }, h('h2', { style: { margin: 0 } }, 'Where you\'re signed in'), h('button', { class: 'btn ghost', onclick: act(async () => { await api('/api/me/sessions/others', { body: {} }); rerender(); }, 'Signed out everywhere else') }, 'Sign out other devices')),
        h('table', { class: 'list' }, h('tbody', {}, sessions.map((s) => h('tr', {}, h('td', {}, h('div', { class: 'small' }, uaName(s.ua)), h('div', { class: 'small muted' }, `${s.ip || ''}${s.current ? ', this device' : ''}`)), h('td', { class: 'when small' }, fmtWhen(s.last_seen_at)), h('td', {}, s.current ? null : h('button', { class: 'btn ghost', onclick: act(async () => { await api(`/api/me/sessions/${s.id}`, { method: 'DELETE' }); rerender(); }) }, 'Sign out'))))))),
      h('div', { class: 'panel stack' }, h('h2', {}, 'API keys'),
        h('p', { class: 'small muted', style: { margin: 0 } }, 'For Claude Code and scripts. A key acts as you, with your role. Read-only keys can\'t schedule anything.'),
        h('div', { class: 'row' }, keyName, keyScope, h('button', { class: 'btn', onclick: act(async () => { const r = await api('/api/me/keys', { body: { name: keyName.value || 'API key', scope: keyScope.value } }); keyOut.replaceChildren(h('p', { class: 'small' }, 'Copy it now; it is not shown again.'), h('div', { class: 'keybox' }, r.key)); }) }, 'Create key')), keyOut,
        keys.length ? h('table', { class: 'list' }, h('tbody', {}, keys.map((k) => h('tr', {}, h('td', {}, h('b', {}, k.name), h('div', { class: 'small muted' }, `pt_${k.prefix}…, ${k.scope === 'read' ? 'read only' : 'read and write'}`)), h('td', { class: 'small muted' }, k.last_used_at ? `Used ${fmtWhen(k.last_used_at)}` : 'Never used'), h('td', {}, h('button', { class: 'btn ghost danger', onclick: act(async () => { await api(`/api/me/keys/${k.id}`, { method: 'DELETE' }); rerender(); }, 'Key revoked') }, 'Revoke')))))) : null,
        conns.length ? [h('h3', {}, 'claude.ai connections'), h('ul', { class: 'plain' }, conns.map((c) => h('li', { class: 'row' }, h('span', {}, `${c.name}, last refreshed ${fmtWhen(c.last)}`), h('button', { class: 'btn ghost danger', onclick: act(async () => { await api(`/api/me/connections?client=${encodeURIComponent(c.client_id)}`, { method: 'DELETE' }); rerender(); }, 'Disconnected') }, 'Disconnect'))))] : null))];
}

function uaName(ua = '') {
  const b = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : /curl|node/i.test(ua) ? 'Script' : 'Browser';
  const os = /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'macOS' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Linux/.test(ua) ? 'Linux' : '';
  return [b, os].filter(Boolean).join(' on ');
}

// QR codes come from a small pinned library on jsDelivr (checked with SRI); without it the typed key still works.
function renderQr(el, text) {
  const fallback = () => el.replaceChildren(h('p', { class: 'small muted' }, 'Type the key below into your app.'));
  const draw = () => {
    try {
      const q = window.qrcode(0, 'M'); q.addData(text); q.make();
      const n = q.getModuleCount(); const s = 5; const c = document.createElement('canvas');
      c.width = c.height = (n + 8) * s; const g = c.getContext('2d');
      g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.fillStyle = '#1A1F2B';
      for (let r = 0; r < n; r++) for (let k = 0; k < n; k++) if (q.isDark(r, k)) g.fillRect((k + 4) * s, (r + 4) * s, s, s);
      el.replaceChildren(c);
    } catch { fallback(); }
  };
  if (window.qrcode) return draw();
  const sc = document.createElement('script');
  sc.src = 'https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.js';
  sc.integrity = 'sha384-8FWZA6BGMXhsfO+BLtrJK0We6gg5o1JyO8xQm6peWDEUs17ACA5ziE/NIAkl9z2k';
  sc.crossOrigin = 'anonymous';
  sc.onload = draw;
  sc.onerror = fallback;
  document.head.append(sc);
}

// ---------- Settings ----------
async function settingsView() {
  const [allFeeds, events, backup] = await Promise.all([api('/api/feeds'), api('/api/events?limit=30'), api('/api/backup')]);
  const feeds = allFeeds.filter((f) => f.project_id === brand().id);
  const p = S.projects[0];
  const pf = {};
  const project = h('div', { class: 'panel stack' }, h('h2', {}, 'Brand'),
    h('div', { class: 'grid2' }, field('Name', pf.name = h('input', { type: 'text', value: p.name })), field('Your time zone', pf.timezone = h('input', { type: 'text', value: p.timezone }), 'IANA name, e.g. Asia/Dubai')),
    field('Voice and rules for writing', pf.voice = h('textarea', { rows: 3, placeholder: 'e.g. Plain, confident, no em dashes, no hype words. Old Port is a Dubai brand strategy studio.' }), 'Used by the built-in AI and shared with Claude.'),
    field('Your website domains', pf.utm_domains = h('input', { type: 'text', value: p.utm_domains || '', placeholder: 'oldport.ae, gaatly.com' }), 'Links to these get campaign tags (utm_source and so on) when a post goes out, so your site analytics show which platform sent each visit. Leave empty to turn it off.'),
    h('label', { class: 'check' }, pf.require_approval = h('input', { type: 'checkbox', checked: !!p.require_approval }), 'Every new post waits for approval'),
    h('button', { class: 'btn', style: { justifySelf: 'start' }, onclick: act(async () => { await api(`/api/projects/${p.id}`, { method: 'PATCH', body: { name: pf.name.value, timezone: pf.timezone.value, voice: pf.voice.value, utm_domains: pf.utm_domains.value.trim(), require_approval: pf.require_approval.checked } }); await refresh(); rerender(); }, 'Saved') }, 'Save'));
  pf.voice.value = p.voice || '';

  const groups = [['Meta (Facebook + Instagram)', ['META_APP_ID', 'META_APP_SECRET']], ['Threads', ['THREADS_APP_ID', 'THREADS_APP_SECRET']], ['X', ['X_CLIENT_ID', 'X_CLIENT_SECRET']], ['LinkedIn', ['LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET']], ['TikTok', ['TIKTOK_CLIENT_KEY', 'TIKTOK_CLIENT_SECRET']], ['YouTube (Google)', ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET']], ['Pinterest', ['PINTEREST_APP_ID', 'PINTEREST_APP_SECRET']], ['Reddit', ['REDDIT_CLIENT_ID', 'REDDIT_CLIENT_SECRET', 'REDDIT_USERNAME']], ['AI and GitHub', ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GITHUB_TOKEN']]];
  const credIn = {};
  const creds = h('div', { class: 'panel stack' }, h('h2', {}, 'Platform apps'), h('p', { class: 'muted', style: { margin: 0 } }, 'Each platform makes you register a free developer app; docs/platforms.md walks through every one. Saved values are encrypted and never shown again. Telegram, Discord, Mastodon and Bluesky need no app.'),
    h('div', { class: 'grid2' }, groups.map(([g, keys]) => h('div', { class: 'stack cred-group' }, h('h3', { style: { margin: '8px 0 0' } }, g), keys.map((k) => h('label', { class: 'field' }, h('span', {}, k, S.appCreds[k] ? h('span', { class: 'pill published', style: { marginLeft: '6px' } }, S.appCreds[k] === 'env' ? 'from .env' : 'saved') : null),
      credIn[k] = h('input', { type: /SECRET|API_KEY|TOKEN/.test(k) ? 'password' : 'text', placeholder: S.appCreds[k] ? 'Leave empty to keep' : '', autocomplete: 'off', disabled: S.appCreds[k] === 'env' })))))),
    h('button', { class: 'btn primary', style: { justifySelf: 'start' }, onclick: act(async () => { const body = Object.fromEntries(Object.entries(credIn).filter(([, i]) => i.value.trim()).map(([k, i]) => [k, i.value.trim()])); await api('/api/app-creds', { method: 'PUT', body }); await refresh(); rerender(); }, 'Saved') }, 'Save app keys'));

  const aiProv = h('select', {}, h('option', { value: 'anthropic', selected: S.ai.provider === 'anthropic' }, 'Claude (Anthropic API)'), h('option', { value: 'openai', selected: S.ai.provider === 'openai' }, 'OpenAI-compatible (OpenAI, OpenRouter, Ollama)'));
  const aiModel = h('input', { type: 'text', value: S.ai.model || '' });
  const aiBase = h('input', { type: 'url', value: S.ai.base_url || '' });
  const ai = h('div', { class: 'panel stack' }, h('h2', {}, 'AI writing'),
    h('p', { style: { margin: 0 } }, S.ai.available ? h('span', { class: 'pill published' }, 'Ready') : h('span', { class: 'pill queued' }, 'Off'), ' ', S.ai.available ? `Using ${S.ai.model}.` : 'Add an Anthropic or OpenAI key under Platform apps (a local Ollama server needs no key).'),
    h('div', { class: 'grid3' }, field('Provider', aiProv), field('Model', aiModel, 'e.g. claude-sonnet-5-6'), field('Base URL', aiBase, 'Only for OpenAI-compatible servers')),
    h('button', { class: 'btn', style: { justifySelf: 'start' }, onclick: act(async () => { await api('/api/ai-config', { method: 'PATCH', body: { provider: aiProv.value, model: aiModel.value.trim(), base_url: aiBase.value.trim() } }); await refresh(); rerender(); }, 'Saved') }, 'Save'),
    h('p', { class: 'small muted', style: { margin: 0 } }, `Writing skills: ${S.skills.map((s) => s.title.toLowerCase()).join(', ')}.`));

  const st = S.settings;
  const hook = h('input', { type: 'url', value: st.webhook_url || '', placeholder: 'Discord, Slack or ntfy.sh webhook URL' });
  const low = h('input', { type: 'number', min: 1, value: st.queue_low_days ?? 3 });
  const late = h('input', { type: 'number', min: 1, value: st.max_late_hours ?? 6 });
  const digest = h('input', { type: 'checkbox', checked: !!st.weekly_digest });
  const notifyPub = h('input', { type: 'checkbox', checked: !!st.notify_published });
  const alerts = h('div', { class: 'panel stack' }, h('h2', {}, 'Alerts'),
    field('Send alerts to', hook, 'Other URLs get JSON with an x-primetime-signature HMAC header.'),
    h('div', { class: 'grid2' }, field('Warn when an account has fewer days queued than', low), field('Skip a post that is late by more than (hours)', late)),
    h('label', { class: 'check' }, digest, 'Send a results summary every Monday at 9:00'),
    h('label', { class: 'check' }, notifyPub, 'Also alert on every successful post'),
    h('div', { class: 'row' }, h('button', { class: 'btn', onclick: act(async () => { await api('/api/settings', { method: 'PATCH', body: { weekly_digest: digest.checked,  webhook_url: hook.value.trim() || null, queue_low_days: Number(low.value), max_late_hours: Number(late.value), notify_published: notifyPub.checked } }); await refresh(); }, 'Saved') }, 'Save'),
      st.webhook_url ? h('button', { class: 'btn ghost', onclick: act(() => api('/api/webhook-test', { body: {} }), 'Sent') }, 'Send a test alert') : null));

  const src = h('input', { type: 'text', placeholder: 'https://oldport.ae/feed/ or aijacob/unbot', 'aria-label': 'Blog feed or GitHub repository' });
  const feedAccts = h('div', { class: 'acct-pick' }, S.accounts.filter((a) => !S.platforms[a.platform]?.requiresMedia || a.platform === 'instagram' || a.platform === 'pinterest').map((a) => h('label', {}, h('input', { type: 'checkbox', value: a.id }), platDot(a.platform), `${platName(a.platform)} ${a.handle}`)));
  const feedBox = h('div', { class: 'panel stack' }, h('h2', {}, 'Turn articles and releases into posts'),
    h('p', { class: 'muted', style: { margin: 0 } }, `Give the feed of a blog or a GitHub repository. Each new article or release becomes a post that waits for your approval${S.ai.available ? ', written per platform by the AI' : ''}. Instagram and Pinterest join in when the article has an image.`),
    feeds.length ? h('ul', { class: 'plain' }, feeds.map((f) => h('li', { class: 'row' }, h('b', {}, f.config.repo || f.config.title), h('span', { class: 'muted' }, `${f.kind === 'rss' ? 'articles' : 'releases'}, ${(f.config.accounts || []).length} account${f.config.accounts?.length === 1 ? '' : 's'}`), h('button', { class: 'btn ghost danger', onclick: act(async () => { await api(`/api/feeds/${f.id}`, { method: 'DELETE' }); rerender(); }) }, 'Remove')))) : null,
    field('Feed or repository', src), feedAccts,
    h('button', { class: 'btn', style: { justifySelf: 'start' }, onclick: act(async () => {
      const v = src.value.trim().replace(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(\.git|\/)?$/, '$1');
      const accounts = [...feedAccts.querySelectorAll('input:checked')].map((i) => i.value);
      const rss = /^https?:\/\//.test(v);
      await api('/api/feeds', { body: { project_id: p.id, kind: rss ? 'rss' : 'github_releases', config: rss ? { url: v, accounts } : { repo: v, accounts } } }); rerender();
    }, 'Watching for new ones') }, 'Watch it'));

  // --- quiet days
  const qf = h('input', { type: 'date', 'aria-label': 'From' }), qt = h('input', { type: 'date', 'aria-label': 'To' }), qr = h('input', { type: 'text', placeholder: 'Reason, e.g. Eid holiday', 'aria-label': 'Reason' });
  const saveQuiet = (list, msg) => act(async () => { const r = await api(`/api/projects/${p.id}`, { method: 'PATCH', body: { quiet_dates: list } }); await refresh(); rerender(); toast([msg, r.moved ? `${r.moved} post${r.moved > 1 ? 's' : ''} moved to other days` : '', r.yours ? `${r.yours} you timed yourself will be held` : ''].filter(Boolean).join('. ')); });
  const quietBox = h('div', { class: 'panel stack' }, h('h2', {}, 'Quiet days'),
    h('p', { class: 'muted', style: { margin: 0 } }, 'Nothing goes out on these dates: holidays, days of mourning, a competitor\'s big day. Queued posts move to other days on their own.'),
    p.quiet_dates.length ? h('ul', { class: 'plain' }, p.quiet_dates.map((q, i) => h('li', { class: 'row' }, h('b', {}, q.from === q.to ? fmtDay(q.from) : `${fmtDay(q.from)} to ${fmtDay(q.to)}`), h('span', { class: 'muted' }, q.reason), h('button', { class: 'btn ghost danger', onclick: saveQuiet(p.quiet_dates.filter((_, k) => k !== i), 'Removed') }, 'Remove')))) : null,
    h('div', { class: 'row' }, qf, qt, qr, h('button', { class: 'btn', onclick: (e) => { if (!qf.value) return toast('Pick the first day', true); saveQuiet([...p.quiet_dates, { from: qf.value, to: qt.value || qf.value, reason: qr.value }], 'Saved')(e); } }, 'Add')));

  // --- brands and backup
  const nb = h('input', { type: 'text', placeholder: 'Gaatly', 'aria-label': 'New brand name' });
  const brands = h('div', { class: 'panel stack' }, h('h2', {}, 'Brands'),
    h('p', { class: 'muted', style: { margin: 0 } }, 'Each brand has its own accounts, voice, quiet days, autopilot and reports. Switch between them at the top of the menu; move an account on the Accounts page.'),
    h('ul', { class: 'plain' }, S.brands.map((b) => { const n = S.allAccounts.filter((a) => a.project_id === b.id).length; return h('li', { class: 'row' }, h('b', {}, b.name), h('span', { class: 'muted' }, `${n} account${n === 1 ? '' : 's'}`), S.brands.length > 1 && !n ? h('button', { class: 'btn ghost danger', onclick: act(async () => { if (!confirm(`Remove ${b.name}?`)) return; await api(`/api/projects/${b.id}`, { method: 'DELETE' }); await refresh(); rerender(); }) }, 'Remove') : null); })),
    h('div', { class: 'row' }, nb, h('button', { class: 'btn', onclick: act(async () => { const b = await api('/api/projects', { body: { name: nb.value, timezone: p.timezone } }); await switchBrand(b.id); }, 'Brand added') }, 'Add brand')));
  const auto = h('input', { type: 'checkbox', checked: backup.auto, onchange: act(async (e) => { await api('/api/settings', { method: 'PATCH', body: { auto_backup: e.target.checked } }); }, 'Saved') });
  const backups = h('div', { class: 'panel stack' }, h('h2', {}, 'Backups'),
    h('p', { style: { margin: 0 } }, backup.last ? [`Last one ${fromNow(backup.last.at)}; ${backup.last.count} kept in `, h('code', {}, backup.last.path.replace(/[\\/][^\\/]+$/, '')), '.'] : 'None yet. They are kept in the backups folder next to your data.'),
    h('label', { class: 'check' }, auto, 'Back up every day and keep the newest 14'),
    h('p', { class: 'small muted', style: { margin: 0 } }, 'A backup holds your posts, results and saved sign-ins, and the key that unlocks them. Copy one to another drive now and then. Photos and videos are not included.'),
    h('button', { class: 'btn', style: { justifySelf: 'start' }, onclick: act(async () => { await api('/api/backup', { body: {} }); rerender(); }, 'Backed up') }, 'Back up now'));
  const log = h('div', { class: 'panel' }, h('h2', {}, 'Publishing activity'), h('table', { class: 'list' }, h('tbody', {}, events.map((e) => h('tr', {}, h('td', { class: 'when' }, fmtWhen(e.at)), h('td', {}, h('span', { class: `pill ${e.level === 'error' ? 'failed' : e.level === 'warn' ? 'pending_approval' : 'queued'}` }, e.kind)), h('td', { class: 'small' }, e.message))))));
  return [head('Settings', S.brands.length > 1 ? `Settings for ${p.name}. AI, alerts, app keys and backups are shared by every brand.` : 'Brand, platform apps, AI and alerts. People and security live on the Team page.'), h('div', { class: 'grid2 tight' }, h('div', { class: 'stack16' }, project, quietBox, feedBox), h('div', { class: 'stack16' }, ai, alerts, brands, backups)), h('div', { style: { marginTop: '16px' } }, creds), h('div', { style: { marginTop: '16px' } }, log)];
}

boot().catch((e) => mount(h('p', { class: 'boot' }, e.message)));
