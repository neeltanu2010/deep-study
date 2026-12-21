// Deep Study Worker: serves the app (static assets), a small /api/ai proxy to Claude,
// permanent cloud storage in D1 (binding DB): the live data, plus every day's version of every changed item (kept forever),
// full weekly copies in a second database (binding ARCHIVE) and a weekly copy by email,
// and the automatic runs (cron): before the open, after the close (with the daily email), and the nightly backup.
// Secrets (set in Cloudflare, never in code): ANTHROPIC_API_KEY, APP_PASSWORD, optional RESEND_API_KEY.
import { runApp } from './headless.js';
const MODELS = ['claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-opus-5-5']; // first one that the API accepts
const MAX_BODY = 400000;      // characters of prompt we accept
const MAX_TOKENS = 6000;

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

function toMessages(prompt) {
  if (typeof prompt === 'string') return prompt.trim() ? [{ role: 'user', content: prompt }] : [];
  if (Array.isArray(prompt)) {
    const out = [];
    for (const m of prompt) {
      const role = m && m.role === 'assistant' ? 'assistant' : 'user';
      const text = String((m && (m.content ?? m.text)) ?? '');
      if (!text) continue;
      if (out.length && out[out.length - 1].role === role) out[out.length - 1].content += '\n\n' + text;
      else out.push({ role, content: text });
    }
    if (out.length && out[0].role !== 'user') out.unshift({ role: 'user', content: '(start)' });
    return out;
  }
  return [];
}

let MODEL_OK = null;
const WEB_TOOLS = ['web_search_20250305', 'web_search_20260209'];
// Fetch with a time limit, so one slow answer can never block a whole run.
async function timedFetch(url, opts, ms) {
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ac.signal }); } finally { clearTimeout(t); }
}
// Models are retired over time: when none of the known names work, ask the API which models exist and use the newest Sonnet.
async function discoverModel(env) {
  try {
    const r = await timedFetch('https://api.anthropic.com/v1/models?limit=100', { headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' } }, 30000);
    const ids = ((await r.json()).data || []).map(x => x.id);
    return ids.find(i => /sonnet/.test(i)) || ids.find(i => /opus/.test(i)) || ids[0] || null;
  } catch (e) { return null; }
}
async function callClaude(env, messages, web) {
  let last = null;
  if (!MODEL_OK && env.DB) { try { MODEL_OK = await cfg(env, 'model'); } catch (e) {} }
  const tryModel = async (model, tool) => {
    const body = { model, max_tokens: MAX_TOKENS, messages };
    if (web) body.tools = [{ type: tool, name: 'web_search', max_uses: 6 }];
    let r;
    try {
      r = await timedFetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify(body),
      }, 240000);
    } catch (e) { return { r: { ok: false, status: 504 }, data: { error: { message: 'Claude took too long to answer.' } } }; }
    const data = await r.json().catch(() => ({}));
    return { r, data };
  };
  const notFound = x => x.r.status === 404 || (x.data && x.data.error && x.data.error.type === 'not_found_error');
  const toolRefused = x => x.r.status === 400 && /tool|web_search/i.test(JSON.stringify(x.data || {}));
  const list = [...new Set([MODEL_OK, ...MODELS].filter(Boolean))];
  for (const model of list) {
    for (const tool of web ? WEB_TOOLS : [null]) {
      last = await tryModel(model, tool);
      if (web && toolRefused(last)) continue;
      break;
    }
    if (!notFound(last)) { if (last.r.ok && model !== MODEL_OK) { MODEL_OK = model; } return last; }
  }
  const found = await discoverModel(env);
  if (found && !list.includes(found)) {
    last = await tryModel(found, WEB_TOOLS[0]);
    if (last.r.ok) { MODEL_OK = found; if (env.DB) { try { await setCfg(env, 'model', found); } catch (e) {} } }
  }
  return last;
}

// One full answer from Claude: model fallback, web search (dropped if refused), and continuing a paused turn.
async function askClaude(env, messages, wantWeb) {
  let msgs = messages, web = wantWeb, blocks = [];
  for (let turn = 0; turn < 4; turn++) {
    let { r, data } = await callClaude(env, msgs, web);
    if (!r.ok && web && r.status === 400) { web = false; ({ r, data } = await callClaude(env, msgs, false)); }
    if (!r.ok) {
      const msg = (data && data.error && data.error.message) || ('Claude API error ' + r.status);
      const code = /credit balance|billing/i.test(msg) || (data && data.error && data.error.type === 'billing_error') ? 'billing' : r.status === 429 ? 'rate_limited' : r.status === 401 ? 'bad_api_key' : 'upstream';
      return { error: msg, code };
    }
    blocks = blocks.concat(Array.isArray(data.content) ? data.content : []);
    if (data.stop_reason !== 'pause_turn') break;
    msgs = msgs.concat([{ role: 'assistant', content: data.content }]);
  }
  return pack({ content: blocks }, web);
}

function pack(data, web) {
  const blocks = Array.isArray(data.content) ? data.content : [];
  const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('');
  const sources = [], seen = new Set();
  const add = (u, t) => { if (u && !seen.has(u)) { seen.add(u); sources.push({ url: u, title: t || '' }); } };
  for (const b of blocks) {
    if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) b.content.forEach(x => add(x.url, x.title));
    if (b.type === 'text' && Array.isArray(b.citations)) b.citations.forEach(c => add(c.url, c.title));
  }
  return { text, sources: sources.slice(0, 10), web };
}


/* ---------- permanent storage (D1) ----------
   docs:  the live data, one row per document (same paths as the Claude app's database).
   trash: every document the app deletes is moved here, never thrown away.
   snaps: the first daily full backups (kept); newer backups use history + the archive database (see below). */
const SEG = /^[A-Za-z0-9_.:@-]{1,120}$/;
const MAX_DOC = 1900000;        // characters per document (D1 row limit is about 2 MB)
const PART = 1500000;           // characters per backup part
const READY = new WeakMap();
function setup(env) {
  let ready = READY.get(env.DB);
  if (!ready) { ready = env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS docs (path TEXT PRIMARY KEY, parent TEXT NOT NULL, data TEXT NOT NULL, at TEXT NOT NULL)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS docs_parent ON docs(parent)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS trash (path TEXT NOT NULL, data TEXT NOT NULL, deleted TEXT NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS snaps (day TEXT NOT NULL, part INTEGER NOT NULL, parts INTEGER NOT NULL, size INTEGER NOT NULL, at TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (day, part))'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS config (k TEXT PRIMARY KEY, v TEXT NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS history (path TEXT NOT NULL, day TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL, PRIMARY KEY (path, day))'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS runs (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, mode TEXT NOT NULL, ok INTEGER NOT NULL, email TEXT, report TEXT)'),
  ]).catch(e => { READY.delete(env.DB); throw e; }); READY.set(env.DB, ready); }
  return ready;
}
const segs = p => (typeof p === 'string' ? p.split('/') : []);
const validPath = (p, odd) => { const a = segs(p); return a.length >= 1 && a.length <= 5 && a[0] === 'stocks' && a.every(x => SEG.test(x)) && (a.length % 2 === 1) === odd; };
const indiaDay = (d = new Date()) => new Date(d.getTime() + 5.5 * 3600e3).toISOString().slice(0, 10);
const daysBetweenISO = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 864e5);
const authed = (request, env) => !!env.APP_PASSWORD && request.headers.get('x-app-key') === env.APP_PASSWORD;

async function handleDb(request, env) {
  let b; try { b = await request.json(); } catch (e) { return json({ error: 'Bad request.' }, 400); }
  const now = new Date().toISOString();
  if (b.op === 'list') {
    if (!validPath(b.parent, true)) return json({ error: 'Bad collection path.', code: 'invalid_argument' }, 400);
    const r = await env.DB.prepare('SELECT path, data FROM docs WHERE parent = ?').bind(b.parent).all();
    return json({ docs: (r.results || []).map(x => ({ id: x.path.split('/').pop(), data: JSON.parse(x.data) })) });
  }
  if (!validPath(b.path, false)) return json({ error: 'Bad document path.', code: 'invalid_argument' }, 400);
  const parent = segs(b.path).slice(0, -1).join('/');
  if (b.op === 'set') {
    if (!b.data || typeof b.data !== 'object' || Array.isArray(b.data)) return json({ error: 'Data must be an object.', code: 'invalid_argument' }, 400);
    const txt = JSON.stringify(b.data);
    if (txt.length > MAX_DOC) return json({ error: 'This item is too large for cloud storage.', code: 'invalid_argument' }, 413);
    await env.DB.prepare('INSERT INTO docs (path, parent, data, at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(path) DO UPDATE SET data = ?3, at = ?4').bind(b.path, parent, txt, now).run();
    return json({ ok: true });
  }
  if (b.op === 'delete') {
    await env.DB.batch([
      env.DB.prepare('INSERT INTO trash (path, data, deleted) SELECT path, data, ?2 FROM docs WHERE path = ?1').bind(b.path, now),
      env.DB.prepare('DELETE FROM docs WHERE path = ?').bind(b.path),
    ]);
    return json({ ok: true });
  }
  return json({ error: 'Unknown operation.' }, 400);
}

// The whole app's data in the same backup format the app uses ({app, v, at, stocks}).
// Turn stored documents into the app's backup format ({app, v, at, stocks}).
function fromRows(rows, at) {
  const stocks = {};
  const get = id => (stocks[id] = stocks[id] || { main: null, events: [], news: [], snaps: [], notes: [], trades: [], quotes: [], series: {} });
  for (const row of rows) {
    const a = row.path.split('/'), d = row.obj || JSON.parse(row.data);
    if (a.length === 2) get(a[1]).main = { ...d, id: a[1] };
    else if (a.length === 4) {
      const s = get(a[1]);
      if (a[2] === 'series') s.series[a[3]] = { ...d, id: a[3] };
      else (s[a[2]] = s[a[2]] || []).push({ ...d, id: a[3] });
    }
  }
  for (const id of Object.keys(stocks)) if (!stocks[id].main) delete stocks[id];
  return { app: 'deep-study', v: 1, at: at || new Date().toISOString(), stocks };
}
async function buildBackup(env) { return fromRows((await env.DB.prepare('SELECT path, data FROM docs').all()).results || []); }

async function gzipB64(txt) {
  const buf = new Uint8Array(await new Response(new Blob([txt]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
  let s = ''; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  return btoa(s);
}
async function gunzipB64(b64) {
  const bin = atob(b64), buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
}

/* ---------- backups that last for years ----------
   history (live database): the end-of-day version of every item that changed that day, compressed. Never deleted,
     so the data as it was on ANY past day can be rebuilt.
   full (archive database): a complete compressed copy every week. Never deleted.
   email: a complete copy is attached to the Saturday summary, so a copy also lives outside Cloudflare.
   This grows by roughly 100-150 MB a year at most, well inside the free 500 MB per database for 3+ years. */
const archiveDb = env => env.ARCHIVE || env.DB;
const READY_A = new WeakMap();
function setupArchive(env) {
  const db = archiveDb(env); let p = READY_A.get(db);
  if (!p) { p = db.batch([db.prepare('CREATE TABLE IF NOT EXISTS full (day TEXT NOT NULL, part INTEGER NOT NULL, parts INTEGER NOT NULL, size INTEGER NOT NULL, at TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (day, part))')]).catch(e => { READY_A.delete(db); throw e; }); READY_A.set(db, p); }
  return p;
}
async function recordHistory(env) {
  await setup(env);
  const t0 = new Date().toISOString(), last = (await cfg(env, 'hist_at')) || '', day = indiaDay();
  const rows = (await env.DB.prepare('SELECT path, data FROM docs WHERE at > ?').bind(last).all()).results || [];
  const dels = (await env.DB.prepare('SELECT DISTINCT path FROM trash WHERE deleted > ?').bind(last).all()).results || [];
  const live = new Set(rows.map(r => r.path)), still = new Set(((await env.DB.prepare('SELECT path FROM docs').all()).results || []).map(r => r.path));
  const st = [];
  for (const d of dels) if (!live.has(d.path) && !still.has(d.path)) st.push(env.DB.prepare("INSERT OR REPLACE INTO history (path, day, deleted, data) VALUES (?, ?, 1, '')").bind(d.path, day));
  for (const r of rows) st.push(env.DB.prepare('INSERT OR REPLACE INTO history (path, day, deleted, data) VALUES (?, ?, 0, ?)').bind(r.path, day, await gzipB64(r.data)));
  for (let i = 0; i < st.length; i += 40) await env.DB.batch(st.slice(i, i + 40));
  await setCfg(env, 'hist_at', t0);
  return { changed: rows.length, deleted: st.length - rows.length };
}
async function fullBackup(env) {
  await setup(env); await setupArchive(env);
  const o = await buildBackup(env);
  if (!Object.keys(o.stocks).length) return { skipped: 'no data yet' };
  const A = archiveDb(env), txt = JSON.stringify(o), z = await gzipB64(txt), day = indiaDay();
  const parts = []; for (let i = 0; i < z.length; i += PART) parts.push(z.slice(i, i + PART));
  await A.batch([A.prepare('DELETE FROM full WHERE day = ?').bind(day), ...parts.map((p, i) => A.prepare('INSERT INTO full (day, part, parts, size, at, data) VALUES (?, ?, ?, ?, ?, ?)').bind(day, i, parts.length, txt.length, o.at, p))]);
  return { day, size: txt.length, parts: parts.length, gz: z };
}
// "Back up now" and the first backup: today's history plus a full copy.
async function snapshot(env) {
  const h = await recordHistory(env), f = await fullBackup(env);
  if (f.skipped) return f;
  return { day: f.day, size: f.size, parts: f.parts, changed: h.changed };
}
async function backupDays(env) {
  await setup(env); await setupArchive(env);
  const h = (await env.DB.prepare('SELECT day, COUNT(*) AS n FROM history GROUP BY day').all()).results || [];
  const f = (await archiveDb(env).prepare('SELECT day, size, at FROM full WHERE part = 0').all()).results || [];
  let o = []; try { o = (await env.DB.prepare('SELECT day, size, at FROM snaps WHERE part = 0').all()).results || []; } catch (e) {}
  const m = new Map();
  for (const x of [...o, ...f]) m.set(x.day, { day: x.day, size: x.size, at: x.at, full: true });
  for (const x of h) m.set(x.day, Object.assign(m.get(x.day) || { day: x.day }, { changed: x.n }));
  return [...m.values()].sort((a, b) => (a.day < b.day ? 1 : -1));
}
// The data as it was at the end of a given day.
async function backupFor(env, day) {
  await setup(env); await setupArchive(env);
  const r = (await env.DB.prepare('SELECT h.path AS path, h.deleted AS deleted, h.data AS data FROM history h JOIN (SELECT path, MAX(day) AS d FROM history WHERE day <= ?1 GROUP BY path) x ON h.path = x.path AND h.day = x.d').bind(day).all()).results || [];
  if (r.length) {
    const rows = [];
    for (const x of r) if (!x.deleted) rows.push({ path: x.path, obj: JSON.parse(await gunzipB64(x.data)) });
    const o = fromRows(rows, day + 'T23:59:59+05:30');
    if (Object.keys(o.stocks).length) return JSON.stringify(o);
  }
  for (const [db, t] of [[archiveDb(env), 'full'], [env.DB, 'snaps']]) {
    try {
      const d = await db.prepare(`SELECT day FROM ${t} WHERE day <= ? AND part = 0 ORDER BY day DESC LIMIT 1`).bind(day).first();
      if (!d) continue;
      const parts = (await db.prepare(`SELECT data FROM ${t} WHERE day = ? ORDER BY part`).bind(d.day).all()).results || [];
      if (parts.length) return gunzipB64(parts.map(x => x.data).join(''));
    } catch (e) {}
  }
  return null;
}
async function dbSize(db) { try { const r = await db.prepare('SELECT 1').all(); return (r.meta && r.meta.size_after) || null; } catch (e) { return null; } }

async function handleBackups(request, env, url) {
  await setup(env);
  const rest = url.pathname.slice('/api/backups'.length).replace(/^\//, '');
  if (rest === 'now' && request.method === 'POST') return json(await snapshot(env));
  if (!rest) return json({ days: await backupDays(env) });
  if (/^\d{4}-\d{2}-\d{2}$/.test(rest)) {
    const txt = await backupFor(env, rest);
    if (!txt) return json({ error: 'No backup for that day.' }, 404);
    return new Response(txt, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-disposition': 'attachment; filename="deep-study-backup-' + rest + '.json"' } });
  }
  return json({ error: 'Not found.' }, 404);
}

/* ---------- automatic runs ---------- */
async function cfg(env, k) { const r = await env.DB.prepare('SELECT v FROM config WHERE k = ?').bind(k).first(); return r ? r.v : null; }
async function setCfg(env, k, v) { await env.DB.prepare('INSERT INTO config (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = ?2').bind(k, String(v)).run(); }

// The page's database shape, served from memory: one read at the start, all writes in a few batches at the end.
async function d1Db(env) {
  const rows = (await env.DB.prepare('SELECT path, data FROM docs').all()).results || [];
  const mem = new Map(rows.map(r => [r.path, JSON.parse(r.data)]));
  const ops = new Map();
  const parentOf = p => p.slice(0, p.lastIndexOf('/'));
  const col = parent => ({ get: async () => ({ docs: [...mem].filter(([p]) => parentOf(p) === parent).map(([p, d]) => ({ id: p.split('/').pop(), data: () => d })), metadata: { fromCache: false } }) });
  const fail = (m, code) => { const e = new Error(m); e.code = code; return e; };
  const doc = path => ({
    set: async v => {
      if (!validPath(path, false)) throw fail('Bad document path.', 'invalid_argument');
      const txt = JSON.stringify(v);
      if (txt.length > MAX_DOC) throw fail('This item is too large for cloud storage.', 'invalid_argument');
      mem.set(path, JSON.parse(txt)); ops.set(path, txt);
    },
    delete: async () => { mem.delete(path); ops.set(path, null); },
    collection: c => col(path + '/' + c),
  });
  return {
    collection: col, doc, cloudflare: true, headless: true, pw: () => '',
    commit: async () => {
      const now = new Date().toISOString(), st = [];
      for (const [p, txt] of ops) {
        if (txt == null) {
          st.push(env.DB.prepare('INSERT INTO trash (path, data, deleted) SELECT path, data, ?2 FROM docs WHERE path = ?1').bind(p, now));
          st.push(env.DB.prepare('DELETE FROM docs WHERE path = ?').bind(p));
        } else st.push(env.DB.prepare('INSERT INTO docs (path, parent, data, at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(path) DO UPDATE SET data = ?3, at = ?4').bind(p, parentOf(p), txt, now));
      }
      for (let i = 0; i < st.length; i += 50) await env.DB.batch(st.slice(i, i + 50));
      const n = ops.size; ops.clear(); return n;
    },
  };
}

// Daily price history (about 5 years) for the stock and its index, so every event gets real 1-day, 1-week and 1-month moves.
const INDEX_SYM = { 'nifty 50': '^NSEI', 'nifty': '^NSEI', 'bse sensex': '^BSESN', 'sensex': '^BSESN', 'nifty bank': '^NSEBANK' };
async function yahooRows(sym) {
  for (const host of ['query1', 'query2']) {
    try {
      const r = await fetch(`https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=5y&interval=1d`, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; DeepStudy/1.0)', accept: 'application/json' } });
      if (!r.ok) continue;
      const d = await r.json(); const res = d && d.chart && d.chart.result && d.chart.result[0]; if (!res) continue;
      const ts = res.timestamp || [], cl = (((res.indicators || {}).quote || [])[0] || {}).close || [], off = (res.meta && res.meta.gmtoffset) || 19800;
      const map = new Map();
      ts.forEach((t, i) => { const c = cl[i]; if (c != null && c > 0) map.set(new Date((t + off) * 1000).toISOString().slice(0, 10), +(+c).toFixed(2)); });
      const today = indiaDay(), rows = [...map].filter(r => r[0] <= today).sort((a, b) => (a[0] < b[0] ? -1 : 1));
      if (rows.length >= 100) return rows;
    } catch (e) {}
  }
  return null;
}
async function importPrices(db) {
  const out = [];
  const stocks = (await db.collection('stocks').get()).docs;
  for (const st of stocks) {
    const m = st.data() || {}, id = st.id;
    const have = Object.fromEntries((await db.collection('stocks/' + id + '/series').get()).docs.map(x => [x.id, x.data()]));
    const fresh = k => have[k] && have[k].at === indiaDay() && (have[k].rows || []).length > 200; // refreshed once each weekday, for exact closes
    const jobs = [['stock', String(m.symbol || m.ticker || '').toUpperCase() + '.NS'], ['index', INDEX_SYM[String(m.index || 'Nifty 50').toLowerCase()] || '^NSEI']];
    for (const [k, sym] of jobs) {
      if (fresh(k) || sym === '.NS') continue;
      const rows = await yahooRows(sym);
      if (!rows) { out.push(`price history for ${sym} not available today`); continue; }
      await db.doc(`stocks/${id}/series/${k}`).set({ id: k, rows, from: rows[0][0], to: rows[rows.length - 1][0], n: rows.length, at: indiaDay(), src: 'yahoo' });
      out.push(`${rows.length} days of ${k === 'stock' ? m.name || id : sym} prices`);
    }
  }
  return out;
}

const sgn = v => (v == null || !isFinite(v) ? '?' : (v > 0 ? '+' : '') + (+v).toFixed(2) + '%');
const fmtDay = d => { if (!d) return ''; const [y, m, dd] = String(d).slice(0, 10).split('-'); return (+dd) + ' ' + ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][+m - 1] + ' ' + y; };
const sitWord = s => (s === 'up' ? 'LONG (expects a rise)' : s === 'down' ? 'SHORT (expects a fall)' : 'STAND ASIDE (move too small to trade)');

// The daily email, in easy English, built only from numbers the app computed.
function buildReport(rep, snapDays, appUrl) {
  const L = [];
  const day = fmtDay(rep.day);
  for (const s of rep.stocks) {
    if (rep.mode === 'close') {
      L.push('PRICE TODAY');
      if (s.close && s.close.date === rep.day) {
        const p = s.close.prev; const ch = p && p.close ? (s.close.close / p.close - 1) * 100 : null; const ich = p && p.idx && s.close.idx ? (s.close.idx / p.idx - 1) * 100 : null;
        L.push(`- ${s.name} closed at Rs ${s.close.close}${ch != null ? ` (${sgn(ch)})` : ''}${ich != null ? `; Nifty 50 ${sgn(ich)}` : ''}.`);
      } else L.push(`- No confirmed closing price for today yet${s.close ? ` (last stored: Rs ${s.close.close} on ${fmtDay(s.close.date)})` : ''}.`);
      L.push('');
    }
    L.push('NEWS FOUND' + (rep.mode === 'pre' ? ' BEFORE THE OPEN' : ' TODAY'));
    if (!s.newNews.length) L.push('- Nothing new that matters for the share price.');
    s.newNews.forEach(n => { const e = n.expected || {}; L.push(`- ${n.headline}\n  Market reacts on: ${fmtDay(n.date)}. AI expects ${e.dir || '?'} ${e.low != null ? sgn(e.low) + ' to ' + sgn(e.high) : ''} over ${e.horizon || '1 week'} (${e.conf || '?'} confidence).${n.threat ? '\n  WARNING (your kill criteria): ' + n.threat : ''}${n.hs ? '\n  Found after the market could react, so it is not used to judge the AI.' : ''}`); });
    L.push('');
    L.push('PAPER TRADES MADE');
    if (!s.opened.length) L.push('- None.');
    s.opened.forEach(t => L.push(`- ${t.headline}: ${sitWord(t.sit)}, expected ${sgn(t.v)}${t.strat ? ', option idea: ' + t.strat : ''}.${t.counted ? '' : ' (Not counted in the score: made after the market could react, or a second trade for the same day.)'}`));
    L.push('');
    if (rep.mode === 'close') {
      L.push('TRADES SCORED TODAY');
      if (!s.scored.length) L.push('- None finished today.');
      s.scored.forEach(t => L.push(`- ${t.headline}: ${sitWord(t.sit)} -> stock moved ${sgn(t.move)}${t.vsIndex ? ' versus Nifty' : ''}; result after costs ${sgn(t.pnl)} = ${t.win ? 'WIN' : 'LOSS'}${t.counted ? '' : ' (not counted)'}.`));
      L.push('');
      const v = s.vs || {}, a = v.app || {};
      L.push('SCORECARD (fair trades only)');
      L.push(`- Scored trades: ${a.n || 0}. Win rate: ${a.rate == null ? '-' : a.rate + '%'}. Average per trade: ${a.avg == null ? '-' : sgn(a.avg)}.`);
      if (v.long && v.long.n) L.push(`- Simple rules on the same days: always buy ${v.long.rate}% wins (${sgn(v.long.avg)}), always sell ${v.short.rate}% wins (${sgn(v.short.avg)}).`);
      if (v.verdict) L.push('- ' + v.verdict.text);
      L.push('');
      const t = s.learnToday || {}, b = s.learnBefore || {};
      if (s.ready) {
        const pv = s.ready.prev, d = pv && pv.score != null ? +(s.ready.score - pv.score).toFixed(1) : null;
        L.push(`READINESS SCORE (cumulative): ${s.ready.score}/100${d != null ? ` (${d >= 0 ? '+' : ''}${d} since ${fmtDay(pv.date)})` : ''} - ${s.ready.level}`);
        L.push(`Today's measured score: ${s.ready.raw}/100. Each day the cumulative score moves a quarter of the way toward it, so it builds up over time and falls when results get worse.`);
        if (s.ready.moves && s.ready.moves.length) L.push('Why it moved: ' + s.ready.moves.slice(0, 4).map(m => `${m.name} ${m.d > 0 ? '+' : ''}${m.d}`).join(', ') + '.');
        L.push('You are ready for a real trade only when it stays at 90+ for 10 trading days' + (s.ready.streak ? ` (now ${s.ready.streak} day${s.ready.streak > 1 ? 's' : ''} at 90+)` : '') + '.');
        L.push("Today's measured score, part by part:");
        s.ready.parts.forEach(p => L.push(`- ${p.name}: ${p.pts}/${p.max}. ${p.how}`));
        L.push('');
      }
      L.push('WHAT IT LEARNED TODAY');
      const dE = (t.events || 0) - (b.events || 0);
      L.push(`- Its memory now holds ${t.events || 0} events with known price reactions${s.learnBefore ? ` (${dE >= 0 ? '+' : ''}${dE} since ${fmtDay(b.date)})` : ''}.`);
      if (t.err5 != null) L.push(`- Average miss of its 1-week forecasts: ${t.err5}%${b.err5 != null ? (t.err5 < b.err5 ? ` (better than ${b.err5}%)` : t.err5 > b.err5 ? ` (worse than ${b.err5}%; new events surprised it)` : ' (same as before)') : ''}.`);
      if (t.aiN >= 3) L.push(`- The AI's past forecasts were ${t.aiScale < 0.95 ? 'too big' : t.aiScale > 1.05 ? 'too small' : 'about right'}: it now multiplies them by ${t.aiScale}. AI got the direction right ${t.aiHit}% of the time (${t.aiN} fair forecasts).`);
      else L.push(`- It needs at least 3 fair AI forecasts with known results before it can correct the AI's size (has ${t.aiN || 0}).`);
      if (s.studied && s.studied.length) L.push('- Studied by itself today: ' + s.studied.join('; ') + `. Study tasks done: ${s.mastery ? s.mastery.d + ' of ' + s.mastery.t : '?'}.`);
      if (rep.prices && rep.prices.length) L.push('- Price history: ' + rep.prices.join('; ') + '.');
      s.newLessons.forEach(x => L.push(`- New lesson from a miss ("${x.headline}"): ${x.lesson}`));
      if (!s.newLessons.length) L.push('- No new lesson today (no new mistakes to study).');
      L.push('');
      L.push('HOW IT WILL DO BETTER TOMORROW');
      if (s.allLessons.length) L.push('- It will apply these lessons when it judges new news:\n' + s.allLessons.map(x => '    * ' + x).join('\n'));
      if (t.top && t.top.length) L.push('- Signals it trusts most for the 1-week move: ' + t.top.map(([n, w]) => `${n} (${sgn(w)})`).join(', ') + '.');
      if (t.aiN >= 3) L.push(`- New AI forecasts will be scaled by ${t.aiScale} so their size matches real moves.`);
      const need = Math.max(0, (v.need || 20) - (a.n || 0));
      L.push(need ? `- It needs ${need} more fair scored trades before anyone can say whether it beats simple rules.` : '- It has enough trades to compare with simple rules; the verdict above is updated every day.');
      L.push(`- Tomorrow 8:41 am it looks for overnight news so it can decide before the market opens.`);
      if (s.next && s.next.length) L.push('- Coming up: ' + s.next.map(e => `${fmtDay(e.date)} ${e.name}`).join('; ') + '.');
      L.push('');
    }
  }
  if (rep.tuned && rep.tuned.to != null) { L.push('SETTING CHANGED BY ITSELF'); L.push(`- Trade bar changed from ${rep.tuned.from}% to ${rep.tuned.to}%. ${rep.tuned.why}`); L.push(''); }
  if (rep.errors && rep.errors.length) {
    L.push('PROBLEMS IN THIS RUN'); rep.errors.forEach(e => L.push('- ' + e));
    if (rep.errors.some(e => /credit balance|billing/i.test(e))) L.push('- FIX: your Claude API credit is used up. Add credit at console.anthropic.com (Billing). The app waits and carries on by itself once there is credit.');
    L.push('');
  }
  if (rep.calls) L.push(`Claude API calls: ${rep.calls.run} in this run, ${rep.calls.month} this month (limit ${rep.calls.cap}; above it the app skips extra research but keeps trading and learning).`);
  L.push('BACKUP');
  L.push(`- All data is saved in Cloudflare cloud storage. ${snapDays} day${snapDays === 1 ? '' : 's'} can be restored so far. Every night at 11:47 pm it keeps that day's version of everything that changed (never deleted), a full copy goes to a separate archive every week, and a full copy is attached to the Saturday email.`);
  L.push('');
  L.push('Paper trades only, not investment advice.');
  if (appUrl) L.push('Open Deep Study: ' + appUrl);
  const subject = rep.mode === 'pre' ? `Deep Study: pre-market decisions - ${day}` : `Deep Study: BSE Ltd daily update - ${day}`;
  return { subject, text: L.join('\n') };
}

async function sendEmail(env, subject, text, attachments) {
  const key = env.RESEND_API_KEY || await cfg(env, 'resend_key');
  const to = env.MAIL_TO || await cfg(env, 'mail_to');
  const from = env.MAIL_FROM || await cfg(env, 'mail_from');
  if (!key || !to || !from) return { sent: false, why: 'email is not set up yet' };
  try {
    const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key }, body: JSON.stringify({ from, to: [to], subject, text, ...(attachments ? { attachments } : {}) }) });
    const d = await r.json().catch(() => ({}));
    return r.ok ? { sent: true, id: d.id || '' } : { sent: false, why: (d && d.message) || ('email error ' + r.status) };
  } catch (e) { return { sent: false, why: 'could not reach the email service' }; }
}

// One automatic run: load all data, let the app do the work, save, then email.
async function autoRun(env, mode, origin) {
  await setup(env);
  const lock = await cfg(env, 'lock');
  if (lock && Date.now() - Date.parse(lock) < 14 * 60e3) return { skipped: 'another run is still going' };
  await setCfg(env, 'lock', new Date().toISOString());
  const at = new Date().toISOString(); let rep = null, ok = 0, email = null;
  try {
    if (!env.ANTHROPIC_API_KEY) throw new Error('The ANTHROPIC_API_KEY secret is missing in Cloudflare.');
    const db = await d1Db(env);
    const month = indiaDay().slice(0, 7), used = +(await cfg(env, 'calls:' + month) || 0), cap = +(await cfg(env, 'max_calls_month') || 1200);
    let calls = 0;
    const sample = async (prompt, opts = {}) => {
      calls++;
      const messages = toMessages(prompt);
      const out = await askClaude(env, messages, !!opts.webSearch);
      if (out.error) { const e = new Error(out.error); e.code = out.code; throw e; }
      return out;
    };
    let prices = [];
    if (mode === 'close') { try { prices = await importPrices(db); } catch (e) { prices = ['price history import failed']; } }
    try { rep = await runApp({ db, sample, mode, flags: { lowBudget: used >= cap } }); }
    finally { try { await setCfg(env, 'calls:' + month, used + calls); } catch (e) {} }
    rep.prices = prices; rep.calls = { run: calls, month: used + calls, cap };
    rep.saved = await db.commit();
    ok = 1;
    const opened = rep.stocks.reduce((n, s) => n + s.opened.length, 0);
    if (mode === 'close' || opened) {
      const days = (await backupDays(env)).length;
      const appUrl = (await cfg(env, 'app_url')) || origin || '';
      const m = buildReport(rep, days, appUrl);
      email = await sendEmail(env, m.subject, m.text);
      rep.email = { subject: m.subject, text: m.text };
    }
  } catch (e) {
    rep = Object.assign(rep || {}, { mode, error: String((e && e.message) || e) });
    email = await sendEmail(env, 'Deep Study: automatic run had a problem', `The ${mode === 'pre' ? 'pre-market' : 'after-close'} run on ${fmtDay(at)} stopped: ${rep.error}\nNo data was lost: nothing is changed when a run stops early. The next run will try again.`);
  } finally {
    await env.DB.prepare('INSERT INTO runs (at, mode, ok, email, report) VALUES (?, ?, ?, ?, ?)').bind(at, mode, ok, JSON.stringify(email), JSON.stringify(rep).slice(0, 900000)).run();
    await env.DB.prepare('DELETE FROM config WHERE k = ?').bind('lock').run();
  }
  return { ok: !!ok, email, report: rep };
}

// 11:47 pm: save the day's backup, then check that today's automatic runs finished; if not, say so by email.
async function nightly(env) {
  try { await recordHistory(env); } catch (e) {}
  try {
    await setupArchive(env);
    const lastFull = await archiveDb(env).prepare('SELECT MAX(day) AS d FROM full').first();
    if (!lastFull || !lastFull.d || daysBetweenISO(lastFull.d, indiaDay()) >= 7) await fullBackup(env);
  } catch (e) {}
  try {
    await setup(env);
    const day = indiaDay(), wd = new Date(day + 'T12:00:00Z').getUTCDay();
    if (wd === 6) await weeklyEmail(env);
    if (wd === 0 || wd === 6) return;
    const from = new Date(Date.parse(day + 'T00:00:00+05:30')).toISOString();
    const r = await env.DB.prepare('SELECT mode, ok FROM runs WHERE at >= ?').bind(from).all();
    const done = new Set((r.results || []).filter(x => x.ok).map(x => x.mode));
    const missing = ['pre', 'close'].filter(m => !done.has(m));
    // self-healing: if the after-close run did not finish today, run it now (its trades count as late, but prices, scoring and learning catch up)
    if (missing.includes('close') && (await cfg(env, 'catchup')) !== day) {
      await setCfg(env, 'catchup', day);
      const r2 = await autoRun(env, 'close');
      if (r2 && r2.ok) { missing.splice(missing.indexOf('close'), 1); try { await recordHistory(env); } catch (e) {} }
    }
    if (!missing.length || (await cfg(env, 'warned')) === day) return;
    await setCfg(env, 'warned', day);
    await sendEmail(env, 'Deep Study: a run did not finish today', `Today's ${missing.map(m => m === 'pre' ? '8:41 am pre-market' : '4:04 pm after-close').join(' and ')} run did not finish.\nYour data is safe: a run that stops early changes nothing, and tonight's backup was saved. The app tries again at the next run by itself.\nCommon causes: the Claude API was busy, out of credit (add credit at console.anthropic.com), or a network problem. The details are in the app: Setup, Automatic runs.`);
  } catch (e) {}
}

// Saturday night: one short email on how the week went, so you can see the trend without opening the app.
async function weeklyEmail(env) {
  const day = indiaDay();
  if ((await cfg(env, 'weekly')) === day) return;
  await setCfg(env, 'weekly', day);
  const from = new Date(Date.parse(day + 'T00:00:00+05:30') - 7 * 864e5).toISOString();
  const runs = (await env.DB.prepare('SELECT mode, ok FROM runs WHERE at >= ?').bind(from).all()).results || [];
  const stocks = (await env.DB.prepare("SELECT path, data FROM docs WHERE parent = 'stocks'").all()).results || [];
  const days = (await backupDays(env)).length;
  let att = null; try { const f = await fullBackup(env); if (f.gz && f.gz.length < 9e6) att = [{ filename: `deep-study-backup-${day}.json.gz`, content: f.gz }]; } catch (e) {}
  const mb = b => (b == null ? '?' : (b / 1048576).toFixed(1)); const s1 = await dbSize(env.DB), s2 = env.ARCHIVE ? await dbSize(env.ARCHIVE) : null;
  const month = day.slice(0, 7), calls = +(await cfg(env, 'calls:' + month) || 0);
  const L = [`WEEK ENDING ${fmtDay(day).toUpperCase()}`, ''];
  for (const st of stocks) {
    const m = JSON.parse(st.data), log = (m.learnLog || []).filter(x => x.date > from.slice(0, 10));
    const first = log[0], last = log[log.length - 1];
    L.push(`${m.name || st.path}`);
    if (last) {
      L.push(`- Readiness score: ${first && first !== last ? first.score + ' -> ' : ''}${last.score}/100 (day by day: ${log.map(x => x.score).join(', ')}).`);
      L.push(`- Fair scored trades so far: ${last.closed || 0}${last.winRate != null ? `, win rate ${last.winRate}%` : ''}. Events in memory: ${last.events}. Lessons: ${last.lessons}.`);
      if (last.parts) { const weak = [...last.parts].sort((a, b) => (a[1] / a[2]) - (b[1] / b[2]))[0]; if (weak) L.push(`- Weakest part now: ${weak[0]} (${weak[1]}/${weak[2]}).`); }
    } else L.push('- No learning-diary entries this week.');
    if (m.auto && m.auto.tuned && m.auto.tuned.at > from.slice(0, 10)) L.push(`- Changed its trade bar to ${m.auto.tuned.to}%: ${m.auto.tuned.why}`);
    L.push('');
  }
  const ok = runs.filter(r => r.ok).length;
  L.push(`HEALTH: ${ok} of ${runs.length} automatic runs finished this week. ${calls} Claude API calls this month.`);
  L.push(`BACKUPS: ${days} days can be restored (every day's changes are kept forever, plus a full copy each week). Storage used: live ${mb(s1)} MB${s2 != null ? `, archive ${mb(s2)} MB` : ''} of 500 MB each.${(s1 || 0) > 400 * 1048576 || (s2 || 0) > 400 * 1048576 ? ' WARNING: a database is above 400 MB; ask Claude to add a new archive database, or upgrade to Workers Paid (10 GB).' : ''}`);
  if (att) L.push('A full copy of all your data is attached to this email (a .json.gz file). Keep these emails: each one can rebuild the app in Setup, Backup.');
  L.push('Paper trades only, not investment advice.');
  const url = await cfg(env, 'app_url'); if (url) L.push('Open Deep Study: ' + url);
  await sendEmail(env, `Deep Study: weekly summary - ${fmtDay(day)}`, L.join('\n'), att);
}

// The automatic runs happen inside a Durable Object, which gets 30 seconds of computing per run even on the free plan
// (a plain scheduled Worker gets only 10 ms there). Each run is started with an alarm, so Cloudflare retries it if it crashes.
async function jobFor(env, mode, origin) { return mode === 'nightly' ? nightly(env) : autoRun(env, mode, origin); }
export class Runner {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
  async fetch(request) {
    const url = new URL(request.url), mode = url.searchParams.get('mode') || 'close', origin = url.searchParams.get('origin') || '';
    if (url.pathname === '/start') {
      await this.ctx.storage.put('job', { mode, origin, at: Date.now() });
      await this.ctx.storage.setAlarm(Date.now() + 200);
      return new Response('started');
    }
    if (url.pathname === '/run') return new Response(JSON.stringify(await jobFor(this.env, mode, origin)), { headers: { 'content-type': 'application/json' } });
    if (url.pathname.startsWith('/api/backups')) { try { return await handleBackups(request, this.env, url); } catch (e) { return json({ error: 'Storage error: ' + String(e && e.message || e).slice(0, 200) }, 500); } }
    return new Response('not found', { status: 404 });
  }
  async alarm() {
    const job = await this.ctx.storage.get('job');
    if (!job) return;
    await this.ctx.storage.delete('job');
    if (Date.now() - job.at > 6 * 3600e3) return; // stale: never run an old job hours late
    await jobFor(this.env, job.mode, job.origin);
  }
}
function runner(env, name) { return env.RUNNER ? env.RUNNER.get(env.RUNNER.idFromName(name)) : null; }
async function startJob(env, mode, origin = '') {
  const stub = runner(env, mode);
  if (stub) { await stub.fetch(`https://runner/start?mode=${mode}&origin=${encodeURIComponent(origin)}`); return { started: true }; }
  return jobFor(env, mode, origin);
}

async function handleAi(request, env) {
  if (!env.ANTHROPIC_API_KEY) return json({ error: 'The ANTHROPIC_API_KEY secret is not set in Cloudflare.', code: 'no_key' }, 503);
  if (!env.APP_PASSWORD) return json({ error: 'The APP_PASSWORD secret is not set in Cloudflare. Set it so only you can use your key.', code: 'no_password' }, 503);
  if (request.headers.get('x-app-key') !== env.APP_PASSWORD) return json({ error: 'Wrong or missing app password.', code: 'bad_password' }, 401);
  let req;
  try { req = await request.json(); } catch (e) { return json({ error: 'Bad request.' }, 400); }
  const messages = toMessages(req.prompt);
  if (!messages.length) return json({ error: 'Empty prompt.' }, 400);
  if (JSON.stringify(messages).length > MAX_BODY) return json({ error: 'Prompt is too large.' }, 413);
  const wantWeb = !!req.webSearch;

  // Keep the connection alive with spaces while Claude works (JSON ignores leading spaces).
  const { readable, writable } = new TransformStream();
  const w = writable.getWriter();
  const enc = new TextEncoder();
  const beat = setInterval(() => { w.write(enc.encode(' ')).catch(() => {}); }, 8000);
  (async () => {
    let out;
    try { out = await askClaude(env, messages, wantWeb); }
    catch (e) { out = { error: 'Could not reach the Claude API.', code: 'network' }; }
    clearInterval(beat);
    await w.write(enc.encode(JSON.stringify(out))).catch(() => {});
    await w.close().catch(() => {});
  })();
  return new Response(readable, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/status') return json({ ok: true, ai: !!env.ANTHROPIC_API_KEY && !!env.APP_PASSWORD, web: true, key: !!env.ANTHROPIC_API_KEY, password: !!env.APP_PASSWORD, store: !!env.DB, auto: !!env.ANTHROPIC_API_KEY && !!env.DB, runner: !!env.RUNNER, archive: !!env.ARCHIVE });
    if (url.pathname === '/api/ai' && request.method === 'POST') return handleAi(request, env);
    if (url.pathname === '/api/db' || url.pathname.startsWith('/api/backups')) {
      if (!env.DB) return json({ error: 'Cloud storage (D1 binding DB) is not set up.', code: 'no_store' }, 503);
      if (!env.APP_PASSWORD) return json({ error: 'The APP_PASSWORD secret is not set in Cloudflare.', code: 'no_password' }, 503);
      if (!authed(request, env)) return json({ error: 'Wrong or missing app password.', code: 'bad_password' }, 401);
      try {
        if (url.pathname === '/api/db' && request.method === 'POST') { await setup(env); return await handleDb(request, env); }
        if (url.pathname.startsWith('/api/backups')) {
          const stub = runner(env, 'backups'); // restoring a past day is heavy work: do it in the Durable Object
          if (stub) { const r = await stub.fetch(new Request('https://runner' + url.pathname + url.search, { method: request.method })); return new Response(r.body, { status: r.status, headers: r.headers }); }
          return await handleBackups(request, env, url);
        }
      } catch (e) { return json({ error: 'Storage error: ' + String(e && e.message || e).slice(0, 200), code: 'storage' }, 500); }
      return json({ error: 'Not found.' }, 404);
    }
    if (url.pathname === '/api/run' || url.pathname === '/api/runs') {
      if (!env.DB) return json({ error: 'Cloud storage (D1 binding DB) is not set up.', code: 'no_store' }, 503);
      if (!authed(request, env)) return json({ error: 'Wrong or missing app password.', code: 'bad_password' }, 401);
      await setup(env);
      if (url.pathname === '/api/runs') {
        const r = await env.DB.prepare('SELECT id, at, mode, ok, email, report FROM runs ORDER BY id DESC LIMIT 15').all();
        return json({ runs: (r.results || []).map(x => { let rp = null, em = null; try { rp = JSON.parse(x.report); } catch (e) {} try { em = JSON.parse(x.email); } catch (e) {} return { id: x.id, at: x.at, mode: x.mode, ok: !!x.ok, email: em, error: rp && rp.error || null, errors: rp && rp.errors || [], text: rp && rp.email && rp.email.text || '' }; }) });
      }
      if (request.method !== 'POST') return json({ error: 'Use POST.' }, 405);
      const mode = url.searchParams.get('mode') === 'pre' ? 'pre' : 'close';
      const stub = runner(env, 'manual-' + mode);
      if (stub) { const r = await stub.fetch(`https://runner/run?mode=${mode}&origin=${encodeURIComponent(url.origin)}`); return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } }); }
      return json(await autoRun(env, mode, url.origin));
    }
    if (url.pathname.startsWith('/api/')) return json({ error: 'Not found.' }, 404);
    return env.ASSETS.fetch(request);
  },
  // Daily backup at 23:47 India time (cron in wrangler.jsonc), whether or not anyone opens the app.
  // 03:11 UTC = 8:41 am India (before the open), 10:34 UTC = 4:04 pm (after the close), 18:17 UTC = 11:47 pm (backup).
  async scheduled(event, env, ctx) {
    if (!env.DB) return;
    const h = new Date(event.scheduledTime || Date.now()).getUTCHours();
    ctx.waitUntil(startJob(env, h === 3 ? 'pre' : h === 10 ? 'close' : 'nightly'));
  },
};
