// Deep Study Worker: serves the app (static assets), a small /api/ai proxy to Claude,
// permanent cloud storage in D1 (binding DB): the live data, plus every day's version of every changed item (kept forever),
// full weekly copies in a second database (binding ARCHIVE) and a weekly copy by email,
// and the automatic runs (cron): before the open, after the close (with the daily email), and the nightly backup.
// Secrets (set in Cloudflare, never in code): ANTHROPIC_API_KEY, APP_PASSWORD, optional RESEND_API_KEY.
// Free-plan limits it is built for: 50 outside requests per run (AI_FETCH_LIMIT), 30 s of computing per Durable Object run,
// 15 minutes per alarm, 500 MB per database.
import { runApp } from './headless.js';
const MODELS = ['claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-opus-5-5']; // first one that the API accepts
const MAX_BODY = 400000;      // characters of prompt we accept
const MAX_TOKENS = 6000;
const CHEAP_MODEL = 'claude-haiku-5-5'; // simple look-ups (news, calendar, prices...); the main models are used if it fails
const CHEAP_MAX_TOKENS = 12000;         // its thinking counts toward this, so it needs more room (its tokens are cheap)
const MAX_SEARCHES = 2;                 // web searches allowed in one call
const DAY_LIMIT_USD = 0.5;              // default daily spend limit (config max_usd_day changes it)
const AI_FETCH_LIMIT = 36;    // a run starts no new AI call after this many requests to Claude (Cloudflare free plan: 50 outside requests per run)
const bytes = t => new TextEncoder().encode(t).length; // D1 limits rows in bytes, not characters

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

/* ---------- money spent on Claude: estimated from the token counts of every answer ----------
   Kept in millionths of a dollar, one row per India day (config spend:YYYY-MM-DD). */
function costMicro(model, u = {}) {
  const input = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0), output = u.output_tokens || 0;
  const searches = (u.server_tool_use && u.server_tool_use.web_search_requests) || 0;
  const [pi, po] = /haiku-5/.test(model) ? (input > 100000 ? [0.5, 2.5] : [0.1, 0.5]) : /haiku/.test(model) ? [1, 5] : /sonnet/.test(model) ? [2, 10] : /opus/.test(model) ? [4, 20] : [10, 50];
  return Math.round(input * pi + output * po + searches * 10000);
}
const usd = micro => '$' + (micro / 1e6).toFixed(2);
async function dayLimit(env) { const v = parseFloat(await cfg(env, 'max_usd_day')); return Math.round((Number.isFinite(v) && v >= 0 ? v : DAY_LIMIT_USD) * 1e6); }
const spentToday = async env => +(await cfg(env, 'spend:' + indiaDay()) || 0);
async function addSpend(env, micro) {
  if (micro > 0) await env.DB.prepare('INSERT INTO config (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = CAST(CAST(v AS INTEGER) + CAST(?2 AS INTEGER) AS TEXT)').bind('spend:' + indiaDay(), String(micro)).run();
}
async function spentMonth(env) {
  const r = (await env.DB.prepare('SELECT v FROM config WHERE k LIKE ?').bind('spend:' + indiaDay().slice(0, 7) + '-%').all()).results || [];
  return r.reduce((t, x) => t + (+x.v || 0), 0);
}
const limitMsg = lim => `Today's Claude spend limit (${usd(lim)}) is used up; the rest waits for tomorrow.`;

let MODEL_OK = null;
const WEB_TOOLS = ['web_search_20250305', 'web_search_20260209'];
// Fetch with a time limit, so one slow answer can never block a whole run.
async function timedFetch(url, opts, ms, ctr) {
  if (ctr) ctr.n++;
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ac.signal }); } finally { clearTimeout(t); }
}
// Models are retired over time: when none of the known names work, ask the API which models exist and use the newest Sonnet.
async function discoverModel(env, ctr) {
  try {
    const r = await timedFetch('https://api.anthropic.com/v1/models?limit=100', { headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' } }, 30000, ctr);
    const ids = ((await r.json()).data || []).map(x => x.id);
    return ids.find(i => /sonnet/.test(i)) || ids.find(i => /opus/.test(i)) || ids[0] || null;
  } catch (e) { return null; }
}
const isBilling = d => !!(d && d.error && (d.error.type === 'billing_error' || /credit balance|billing/i.test(d.error.message || '')));
async function callClaude(env, messages, web, ctr, cheap) {
  let last = null;
  if (!MODEL_OK && env.DB) { try { MODEL_OK = await cfg(env, 'model'); } catch (e) {} }
  const tryModel = async (model, tool) => {
    const body = { model, max_tokens: model === CHEAP_MODEL ? CHEAP_MAX_TOKENS : MAX_TOKENS, messages };
    if (web) body.tools = [{ type: tool, name: 'web_search', max_uses: MAX_SEARCHES, ...(web.domains ? { allowed_domains: web.domains } : {}) }];
    let r;
    try {
      r = await timedFetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify(body),
      }, 240000, ctr);
    } catch (e) { return { r: { ok: false, status: 504 }, data: { error: { message: 'Claude took too long to answer.' } } }; }
    const data = await r.json().catch(() => ({}));
    if (ctr && data.usage) ctr.usd = (ctr.usd || 0) + costMicro(model, data.usage);
    return { r, data };
  };
  const notFound = x => x.r.status === 404 || (x.data && x.data.error && x.data.error.type === 'not_found_error');
  const toolRefused = x => x.r.status === 400 && /tool|web_search/i.test(JSON.stringify(x.data || {}));
  if (cheap) {
    for (const tool of web ? WEB_TOOLS : [null]) {
      last = await tryModel(CHEAP_MODEL, tool);
      if (web && toolRefused(last)) continue;
      break;
    }
    // answered, out of credit, or only busy: done. Refused for another reason: use a main model
    if (last.r.ok) { if (ctr) ctr.cheap = (ctr.cheap || 0) + 1; return last; }
    if (isBilling(last.data) || [401, 429, 500, 502, 503, 504, 529].includes(last.r.status)) return last;
  }
  const list = [...new Set([MODEL_OK, ...MODELS].filter(Boolean))];
  for (const model of list) {
    for (const tool of web ? WEB_TOOLS : [null]) {
      last = await tryModel(model, tool);
      if (isBilling(last.data)) return last; // out of credit: trying other models or tools only wastes requests
      if (web && toolRefused(last)) continue;
      break;
    }
    if (!notFound(last)) { if (last.r.ok && model !== MODEL_OK) { MODEL_OK = model; } return last; }
  }
  const found = await discoverModel(env, ctr);
  if (found && !list.includes(found)) {
    last = await tryModel(found, WEB_TOOLS[0]);
    if (last.r.ok) { MODEL_OK = found; if (env.DB) { try { await setCfg(env, 'model', found); } catch (e) {} } }
  }
  return last;
}

// One full answer from Claude: model fallback, web search (dropped if refused), and continuing a paused turn.
async function askClaude(env, messages, wantWeb, ctr, cheap) {
  let msgs = messages, web = wantWeb, blocks = [];
  const usage = { input: 0, output: 0, searches: 0 };
  for (let turn = 0; turn < 4; turn++) {
    let { r, data } = await callClaude(env, msgs, web, ctr, cheap);
    if (!r.ok && web && web.domains && r.status === 400 && !isBilling(data)) { web = true; ({ r, data } = await callClaude(env, msgs, true, ctr, cheap)); } // official-sites-only search refused: normal search
    if (!r.ok && web && r.status === 400 && !isBilling(data)) { web = false; ({ r, data } = await callClaude(env, msgs, false, ctr, cheap)); }
    if (!r.ok) {
      const msg = (data && data.error && data.error.message) || ('Claude API error ' + r.status);
      const code = isBilling(data) ? 'billing' : r.status === 429 ? 'rate_limited' : r.status === 401 ? 'bad_api_key' : 'upstream';
      return { error: msg, code, status: r.status };
    }
    blocks = blocks.concat(Array.isArray(data.content) ? data.content : []);
    const u = data.usage || {}; usage.input += u.input_tokens || 0; usage.output += u.output_tokens || 0; usage.searches += (u.server_tool_use && u.server_tool_use.web_search_requests) || 0;
    if (data.stop_reason !== 'pause_turn') break;
    msgs = msgs.concat([{ role: 'assistant', content: data.content }]);
  }
  return Object.assign(pack({ content: blocks }, !!web), { usage });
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
const SEG = /^[A-Za-z0-9_.:@~+-]{1,120}$/;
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
    env.DB.prepare('CREATE TABLE IF NOT EXISTS chain (sym TEXT NOT NULL, day TEXT NOT NULL, spot REAL, lot INTEGER, iv REAL, pcr REAL, data TEXT NOT NULL, PRIMARY KEY (sym, day))'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS filings (id TEXT PRIMARY KEY, sym TEXT NOT NULL, at TEXT NOT NULL, title TEXT NOT NULL, link TEXT NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS asks (k TEXT PRIMARY KEY, slot TEXT NOT NULL, at TEXT NOT NULL, prompt TEXT NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS answers (k TEXT PRIMARY KEY, at TEXT NOT NULL, data TEXT NOT NULL, used TEXT)'),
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
    const r = await env.DB.prepare('SELECT path, data, at FROM docs WHERE parent = ?').bind(b.parent).all();
    return json({ docs: (r.results || []).map(x => ({ id: x.path.split('/').pop(), data: JSON.parse(x.data), at: x.at })) });
  }
  if (!validPath(b.path, false)) return json({ error: 'Bad document path.', code: 'invalid_argument' }, 400);
  const parent = segs(b.path).slice(0, -1).join('/');
  if (b.op === 'set') {
    if (!b.data || typeof b.data !== 'object' || Array.isArray(b.data)) return json({ error: 'Data must be an object.', code: 'invalid_argument' }, 400);
    const txt = JSON.stringify(b.data);
    if (bytes(txt) > MAX_DOC) return json({ error: 'This item is too large for cloud storage.', code: 'invalid_argument' }, 413);
    // 'base' = the version the page last saw. If the automatic run changed the item since, refuse, so the page
    // reloads instead of overwriting the run's work with an old copy. (Without 'base' the write always goes through.)
    if (b.base !== undefined) {
      const r = b.base === null
        ? await env.DB.prepare('INSERT INTO docs (path, parent, data, at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(path) DO NOTHING').bind(b.path, parent, txt, now).run()
        : await env.DB.prepare('UPDATE docs SET data = ?1, at = ?2 WHERE path = ?3 AND at = ?4').bind(txt, now, b.path, String(b.base)).run();
      if (!(r && r.meta && r.meta.changes)) return json({ error: 'This item was changed by the automatic run since you opened the app.', code: 'conflict' }, 409);
      return json({ ok: true, at: now });
    }
    await env.DB.prepare('INSERT INTO docs (path, parent, data, at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(path) DO UPDATE SET data = ?3, at = ?4').bind(b.path, parent, txt, now).run();
    return json({ ok: true, at: now });
  }
  if (b.op === 'delete') {
    if (b.base != null) {
      const row = await env.DB.prepare('SELECT at FROM docs WHERE path = ?').bind(b.path).first();
      if (row && row.at !== String(b.base)) return json({ error: 'This item was changed by the automatic run since you opened the app.', code: 'conflict' }, 409);
    }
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
   email: a complete copy is attached to the daily master email every Friday, so a copy also lives outside Cloudflare.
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
  const rows = (await env.DB.prepare('SELECT path, data FROM docs WHERE at >= ?').bind(last).all()).results || [];
  const dels = (await env.DB.prepare('SELECT DISTINCT path FROM trash WHERE deleted >= ?').bind(last).all()).results || [];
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
      if (bytes(txt) > MAX_DOC) throw fail('This item is too large for cloud storage.', 'invalid_argument');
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
      // one transaction, so a run saves all of its work or none of it (very large saves are split)
      for (let i = 0; i < st.length; i += 400) await env.DB.batch(st.slice(i, i + 400));
      const n = ops.size; ops.clear(); return n;
    },
  };
}

// Daily price history (about 5 years) for the stock and its index, so every event gets real 1-day, 1-week and 1-month moves.
const INDEX_SYM = { 'nifty 50': '^NSEI', 'nifty': '^NSEI', 'bse sensex': '^BSESN', 'sensex': '^BSESN', 'nifty bank': '^NSEBANK' };
// Indian market closes at 3:30 pm; Yahoo's row for today is final only some time after that.
const afterClose = (d = new Date()) => { const t = new Date(d.getTime() + 5.5 * 3600e3); return t.getUTCHours() * 60 + t.getUTCMinutes() >= 15 * 60 + 45; };
async function yahooRows(sym, ctr) {
  for (const host of ['query1', 'query2']) {
    try {
      if (ctr) ctr.n++;
      const r = await fetch(`https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=5y&interval=1d`, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; DeepStudy/1.0)', accept: 'application/json' } });
      if (!r.ok) continue;
      const d = await r.json(); const res = d && d.chart && d.chart.result && d.chart.result[0]; if (!res) continue;
      const ts = res.timestamp || [], qt = ((res.indicators || {}).quote || [])[0] || {}, cl = qt.close || [], op = qt.open || [], off = (res.meta && res.meta.gmtoffset) || 19800;
      const map = new Map();
      ts.forEach((t, i) => { const c = cl[i]; if (c != null && c > 0) { const o = +op[i]; map.set(new Date((t + off) * 1000).toISOString().slice(0, 10), [+(+c).toFixed(2), ...(o > 0 ? [+o.toFixed(2)] : [])]); } });
      const today = indiaDay(), done = afterClose(), rows = [...map].map(([d, v]) => [d, ...v]).filter(r => (done ? r[0] <= today : r[0] < today)).sort((a, b) => (a[0] < b[0] ? -1 : 1));
      if (rows.length >= 100) return rows;
    } catch (e) {}
  }
  return null;
}
// the last weekday before today (a holiday only means one extra look)
const lastWorkday = () => { const t = new Date(indiaDay() + 'T12:00:00Z'); do t.setUTCDate(t.getUTCDate() - 1); while (t.getUTCDay() === 0 || t.getUTCDay() === 6); return t.toISOString().slice(0, 10); };
async function importPrices(db, ctr, onlyOld) {
  const out = [], got = new Map(); // the index is the same for every stock: fetch it once
  const stocks = (await db.collection('stocks').get()).docs;
  for (const st of stocks) {
    const m = st.data() || {}, id = st.id;
    const have = Object.fromEntries((await db.collection('stocks/' + id + '/series').get()).docs.map(x => [x.id, x.data()]));
    const fresh = k => have[k] && have[k].at === indiaDay() && have[k].closed === true && (have[k].rows || []).length > 200 || (onlyOld && have[k] && have[k].to >= lastWorkday()); // refreshed once each weekday after the close, for exact closes
    const jobs = [['stock', String(m.symbol || m.ticker || '').toUpperCase() + '.NS'], ['index', INDEX_SYM[String(m.index || 'Nifty 50').toLowerCase()] || '^NSEI']];
    for (const [k, sym] of jobs) {
      if (fresh(k) || sym === '.NS') continue;
      if (!got.has(sym)) got.set(sym, await yahooRows(sym, ctr));
      const rows = got.get(sym);
      if (!rows) { out.push(`price history for ${sym} not available today`); continue; }
      // 'closed' = fetched after today's close, so a missing row for today means the market was shut (holiday)
      await db.doc(`stocks/${id}/series/${k}`).set({ id: k, rows, from: rows[0][0], to: rows[rows.length - 1][0], n: rows.length, at: indiaDay(), closed: afterClose(), src: 'yahoo' });
      out.push(`${rows.length} days of ${k === 'stock' ? m.name || id : sym} prices`);
    }
  }
  return out;
}

/* ---------- real option prices: NSE's own end-of-day file (free, no login) ----------
   One row per stock and day in table chain, kept forever: [expiry, C/P, strike, open, close, settle, open interest, volume]. */
const TRACK = { BSE: /^BSE Limited\b/i, MCX: /^Multi Commodity Exchange/i, CDSL: /^Central Depository Services/i, ANGELONE: /^Angel One (Limited|Ltd)\b/i };
// NSE names each filing after the company's symbol (BSE1_17122026...pdf): a second way to know whose it is, if the title changes
const FILE_SYM = u => { const m = String(u || '').match(/\/(BSE|MCX|CDSL|ANGELONE)1?_\d{8}/); return m ? m[1] : null; };
const NOISE = /net asset value|declaration of nav/i;
const NSE_UA = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36', accept: '*/*', 'accept-language': 'en-US,en;q=0.9' };
async function unzipLines(buf, onLine) {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let e = buf.length - 22; while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error('not a zip file');
  const c = v.getUint32(e + 16, true), size = v.getUint32(c + 20, true), method = v.getUint16(c + 10, true), o = v.getUint32(c + 42, true);
  const start = o + 30 + v.getUint16(o + 26, true) + v.getUint16(o + 28, true), body = new Blob([buf.subarray(start, start + size)]).stream();
  const rd = (method === 8 ? body.pipeThrough(new DecompressionStream('deflate-raw')) : body).getReader(), dec = new TextDecoder(); let rest = '';
  for (;;) { const { done, value } = await rd.read(); if (done) break; const parts = (rest + dec.decode(value, { stream: true })).split('\n'); rest = parts.pop(); for (const l of parts) onLine(l); }
  if (rest) onLine(rest);
}
const cdf = x => { const t = 1 / (1 + 0.2316419 * Math.abs(x)), p = 0.3989423 * Math.exp(-x * x / 2) * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return x > 0 ? 1 - p : p; };
const straddle = (S, K, T, v) => { const r = 0.065, q = v * Math.sqrt(T), d1 = (Math.log(S / K) + (r + v * v / 2) * T) / q, d2 = d1 - q, c = S * cdf(d1) - K * Math.exp(-r * T) * cdf(d2); return 2 * c - S + K * Math.exp(-r * T); };
// implied volatility from the at-the-money call plus put of the expiry nearest to 30 days (at least 8 days away)
function chainIv(rows, spot, day) {
  const exps = [...new Set(rows.map(r => r[0]))].map(x => [x, daysBetweenISO(day, x)]).filter(x => x[1] >= 8).sort((a, b) => Math.abs(a[1] - 30) - Math.abs(b[1] - 30));
  for (const [x, d] of exps) {
    const ks = [...new Set(rows.filter(r => r[0] === x).map(r => r[2]))].sort((a, b) => Math.abs(a - spot) - Math.abs(b - spot)).slice(0, 2);
    for (const k of ks) {
      const g = t => { const r = rows.find(z => z[0] === x && z[1] === t && z[2] === k); return r && r[7] > 0 ? r[4] || r[5] : null; }, c = g('C'), p = g('P');
      if (!c || !p) continue;
      let lo = 0.03, hi = 3; for (let i = 0; i < 50; i++) { const m = (lo + hi) / 2; if (straddle(spot, k, d / 365, m) < c + p) lo = m; else hi = m; }
      const iv = (lo + hi) / 2 * 100; if (iv > 5 && iv < 250) return +iv.toFixed(1);
    }
  }
  return null;
}
async function bhavDay(env, day) {
  const r = await timedFetch(`https://nsearchives.nseindia.com/content/fo/BhavCopy_NSE_FO_0_0_0_${day.replace(/-/g, '')}_F_0000.csv.zip`, { headers: NSE_UA }, 40000);
  if (r.status === 404) return { missing: true };
  if (!r.ok) throw new Error('NSE answered ' + r.status);
  const got = {}; let ix = null;
  await unzipLines(new Uint8Array(await r.arrayBuffer()), l => {
    if (!ix) { const h = l.trim().replace(/^\ufeff/, '').split(','); ix = Object.fromEntries(h.map((k, i) => [k.trim(), i])); if (ix.TckrSymb == null || ix.StrkPric == null) throw new Error('NSE changed the file layout'); return; }
    const c = l.split(','), sym = c[ix.TckrSymb]; if (!TRACK[sym]) return;
    const n = k => { const x = parseFloat(c[ix[k]]); return isFinite(x) ? x : 0; }, g = got[sym] = got[sym] || { spot: 0, lot: 0, rows: [] };
    if (n('UndrlygPric')) g.spot = n('UndrlygPric'); if (n('NewBrdLotQty')) g.lot = n('NewBrdLotQty');
    const t = (c[ix.OptnTp] || '').trim(); if (t !== 'CE' && t !== 'PE') return;
    g.rows.push([c[ix.XpryDt].trim(), t[0], n('StrkPric'), n('OpnPric'), n('ClsPric'), n('SttlmPric'), n('OpnIntrst'), n('TtlTradgVol')]);
  });
  const st = []; let bse = 0;
  for (const [sym, g] of Object.entries(got)) {
    if (!g.spot || !g.rows.length) continue;
    const ex = [...new Set(g.rows.map(x => x[0]))].filter(x => x >= day).sort().slice(0, 3);
    const rows = g.rows.filter(x => ex.includes(x[0]) && Math.abs(x[2] / g.spot - 1) <= 0.25).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[2] - b[2]));
    const oi = t => g.rows.filter(x => x[1] === t).reduce((p, x) => p + x[6], 0), co = oi('C');
    if (sym === 'BSE') bse = rows.length;
    for (const db of new Set([env.DB, archiveDb(env)])) st.push([db, db.prepare('INSERT OR REPLACE INTO chain (sym, day, spot, lot, iv, pcr, data) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(sym, day, g.spot, g.lot, chainIv(rows, g.spot, day), co ? +(oi('P') / co).toFixed(2) : null, JSON.stringify(rows))]);
  }
  for (const db of new Set(st.map(x => x[0]))) await db.batch(st.filter(x => x[0] === db).map(x => x[1]));
  return { bse };
}
const prevDay = d => new Date(Date.parse(d + 'T12:00:00Z') - 864e5).toISOString().slice(0, 10);
const isWeekday = d => { const w = new Date(d + 'T12:00:00Z').getUTCDay(); return w > 0 && w < 6; };
// Every night: today's file, any of the last 7 days still missing, then a few older days until about a year is stored.
async function optionsJob(env) {
  await setup(env);
  const day = indiaDay(), log = { at: new Date().toISOString(), saved: 0, missing: 0, error: null };
  try {
    if (env.ARCHIVE) await env.ARCHIVE.prepare('CREATE TABLE IF NOT EXISTS chain (sym TEXT NOT NULL, day TEXT NOT NULL, spot REAL, lot INTEGER, iv REAL, pcr REAL, data TEXT NOT NULL, PRIMARY KEY (sym, day))').run();
    const have = new Set(((await env.DB.prepare("SELECT day FROM chain WHERE sym = 'BSE'").all()).results || []).map(r => r.day));
    const want = []; let d = day; for (let i = 0; i < 8; i++) { if (isWeekday(d) && !have.has(d)) want.push(d); d = prevDay(d); }
    let back = (await cfg(env, 'opt_back')) || prevDay(d); const recent = want.length;
    if (have.size < 250) while (want.length < 16 && daysBetweenISO(back, day) < 400) { if (isWeekday(back) && !have.has(back)) want.push(back); back = prevDay(back); }
    for (let i = 0; i < want.length; i++) {
      const r = await bhavDay(env, want[i]);
      if (r.missing) log.missing++; else log.saved++;
      if (i >= recent) await setCfg(env, 'opt_back', prevDay(want[i]));
    }
  } catch (e) { log.error = String((e && e.message) || e).slice(0, 200); }
  const c = await env.DB.prepare("SELECT COUNT(*) AS n, MAX(day) AS last FROM chain WHERE sym = 'BSE'").first();
  Object.assign(log, { days: c.n, last: c.last }); await setCfg(env, 'opt_feed', JSON.stringify(log));
  return log;
}
/* ---------- official filings: NSE's announcement feed and SEBI's feed ---------- */
const SEBI_RE = /derivativ|futures|options|expiry|stock exchange|clearing corp|stock broker|algo|margin|depositor|investor protection|trading member|\bBSE\b|\bNSE\b/i;
const unx = t => String(t || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&amp;/g, '&').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
function rssItems(xml) { return [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)].map(m => { const g = t => { const x = m[1].match(new RegExp('<' + t + '\\b[^>]*>([\\s\\S]*?)</' + t + '>', 'i')); return x ? unx(x[1]) : ''; }; return { title: g('title'), link: g('link'), desc: g('description'), date: g('pubDate') }; }); }
const MNUM = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
function feedTime(t) { const m = String(t).match(/(\d{1,2})[- ]([A-Za-z]{3})[a-z]*[-, ]+(\d{4})(?:\s+(\d{2}:\d{2}))?/); return m && MNUM[m[2].toLowerCase()] ? `${m[3]}-${String(MNUM[m[2].toLowerCase()]).padStart(2, '0')}-${m[1].padStart(2, '0')} ${m[4] || ''}`.trim() : ''; }
async function feedsJob(env, ctr) {
  await setup(env); const log = { at: new Date().toISOString(), nse: null, sebi: null, added: 0 }, st = []; let oldest = '';
  const prev = JSON.parse((await cfg(env, 'feed_log')) || 'null') || {};
  const add = (sym, x) => { const at = feedTime(x.date); if (!at) return; const title = (sym === 'SEBI' ? x.title : (x.desc || x.title)).slice(0, 400); st.push(env.DB.prepare('INSERT OR IGNORE INTO filings (id, sym, at, title, link) VALUES (?, ?, ?, ?, ?)').bind((sym + '|' + at.slice(0, 10) + '|' + (x.link || title)).slice(0, 400), sym, at, title, /^https?:/.test(x.link) ? x.link.slice(0, 400) : '')); };
  const read = async (k, url, each) => { try { const r = await timedFetch(url, { headers: NSE_UA }, 30000, ctr); if (!r.ok) throw new Error('answered ' + r.status); const it = rssItems(await r.text()); it.forEach(each); log[k] = it.length; } catch (e) { log[k] = 'error: ' + String((e && e.message) || e).slice(0, 120); } };
  await read('nse', 'https://nsearchives.nseindia.com/content/RSS/Online_announcements.xml', x => { const at = feedTime(x.date); if (at && (!oldest || at < oldest)) oldest = at; const sym = Object.keys(TRACK).find(k => TRACK[k].test(x.title)) || FILE_SYM(x.link); if (sym && !NOISE.test(x.title + ' ' + x.desc)) add(sym, x); });
  await read('sebi', 'https://www.sebi.gov.in/sebirss.xml', x => { if (SEBI_RE.test(x.title)) add('SEBI', x); });
  const before = (await env.DB.prepare('SELECT COUNT(*) AS n FROM filings').first()).n; if (st.length) await env.DB.batch(st);
  // the feed holds only the latest filings: if its oldest one is newer than our last good look, some were missed in between
  const okAt = prev.nseAt || (typeof prev.nse === 'number' ? prev.at : null), ist = okAt ? new Date(Date.parse(okAt) + 5.5 * 3600e3).toISOString().slice(0, 16).replace('T', ' ') : '';
  log.nseAt = typeof log.nse === 'number' && log.nse > 0 ? log.at : okAt; log.gap = typeof log.nse === 'number' && ist && oldest && oldest.slice(0, 16) > ist ? { from: ist, to: oldest.slice(0, 16), day: indiaDay() } : prev.gap || null;
  const lb = await env.DB.prepare("SELECT MAX(at) AS d FROM filings WHERE sym = 'BSE'").first(); log.lastBse = lb && lb.d || null;
  log.added = (await env.DB.prepare('SELECT COUNT(*) AS n FROM filings').first()).n - before; await setCfg(env, 'feed_log', JSON.stringify(log));
  return log;
}
// what the app gets at the start of a run: recent filings, the last weeks of real option prices, and a year of implied volatility
async function officialData(env, ctr) {
  await feedsJob(env, ctr);
  const from = new Date(Date.now() + 5.5 * 3600e3 - 5 * 864e5).toISOString().slice(0, 10), q = async (sql, ...a) => (await env.DB.prepare(sql).bind(...a).all()).results || [];
  const chains = (await q("SELECT day, spot, lot, iv, pcr, data FROM chain WHERE sym = 'BSE' ORDER BY day DESC LIMIT 45")).map(r => ({ day: r.day, spot: r.spot, lot: r.lot, iv: r.iv, pcr: r.pcr, rows: JSON.parse(r.data) })).reverse();
  return { filings: await q("SELECT sym, at, title, link FROM filings WHERE at >= ? AND title NOT LIKE '%Net Asset Value%' ORDER BY at DESC LIMIT 40", from), chains, ivHist: (await q("SELECT day, iv, spot FROM chain WHERE sym = 'BSE' AND iv IS NOT NULL ORDER BY day DESC LIMIT 260")).map(r => [r.day, r.iv, r.spot]).reverse(), feed: JSON.parse((await cfg(env, 'opt_feed')) || 'null') };
}

const sgn = v => (v == null || !isFinite(v) ? '?' : (v > 0 ? '+' : '') + (+v).toFixed(2) + '%');
const fmtDay = d => { if (!d) return ''; const [y, m, dd] = String(d).slice(0, 10).split('-'); return (+dd) + ' ' + ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][+m - 1] + ' ' + y; };
const sitWord = s => (s === 'up' ? 'LONG (expects a rise)' : s === 'down' ? 'SHORT (expects a fall)' : 'STAND ASIDE (move too small to trade)');

// The daily email, in easy English, built only from numbers the app computed.
const pctTxt = v => (v == null ? '-' : v + '%');
const listNews = (L, arr) => arr.forEach(n => { const e = n.expected || {}; L.push(`- ${n.headline}\n  Market reacts on ${fmtDay(n.date)}. AI expects ${e.dir || '?'} ${e.low != null ? sgn(e.low) + ' to ' + sgn(e.high) : ''} over ${e.horizon || '1 week'} (${e.conf || '?'} confidence).${n.threat ? '\n  WARNING (your kill criteria): ' + n.threat : ''}${n.hs ? '\n  Found after the market could react: not used to judge the AI.' : ''}`); });
const listTrades = (L, arr) => arr.forEach(t => L.push(`- ${t.headline}: ${sitWord(t.sit)}${t.learn ? ' (small learning trade)' : ''}, expected ${sgn(t.v)}${t.strat ? ', option idea: ' + t.strat : t.noOpt ? ', no option trade (options cost too much for this move)' : ''}.${t.lateInfo ? ' Late entry: ' + t.lateInfo : ''}${t.known ? ' Known before the news: ' + t.known + '.' : ''}${t.counted ? '' : ' ' + (t.old ? '(Old news: used for learning only.)' : t.same ? '(Not counted: another trade starts at the same market open.)' : '(Not counted.)') + ''}`));
const stepName = { prices: 'closing prices (AI search)', news: 'news search', outcome: 'price reaction looked up', 'what moved the price': 'cause of a big day looked up', lesson: 'mistake studied, lesson written', expectations: 'market expectations and option IV', calendar: 'events calendar', macro: 'macro map', backtest: 'walk-forward backtest' };

// THE daily master email: everything the app did today and everything so far, in one place.
function buildMaster(rep, ctx) {
  const L = [], day = fmtDay(rep.day), dg = ctx.digest || {}, tot = ctx.totals || {};
  const credit = rep.credit || 'ok';
  if (credit === 'out') L.push('!! CLAUDE API CREDIT HAS RUN OUT. News, new paper trades and studying are paused; your data and backups are safe. Fix: add credit at https://console.anthropic.com (Settings, Billing). The app restarts by itself.', '');
  else if (credit === 'back') L.push('Good news: Claude API credit is working again, everything has restarted.', '');
  for (const s of rep.stocks) {
    const v = s.vs || {}, a = v.app || {}, t = s.learnToday || {}, b = s.learnBefore || {};
    // 1. readiness
    if (s.ready) {
      const pv = s.ready.prev, d = pv && pv.score != null ? +(s.ready.score - pv.score).toFixed(1) : null;
      L.push(`READINESS SCORE: ${s.ready.score}/100${d != null ? ` (${d >= 0 ? '+' : ''}${d} since ${fmtDay(pv.date)})` : ''} - ${s.ready.level}`);
      L.push(`Today's measured score: ${s.ready.raw}/100 (the main score moves a quarter of the way toward it each day). Ready for a real trade only at 90+ for 10 trading days${s.ready.streak ? ` (now ${s.ready.streak} day${s.ready.streak > 1 ? 's' : ''})` : ''}.`);
      if (s.ready.moves && s.ready.moves.length) L.push('Why it moved: ' + s.ready.moves.slice(0, 4).map(m => `${m.name} ${m.d > 0 ? '+' : ''}${m.d}`).join(', ') + '.');
      s.ready.parts.forEach(p => L.push(`- ${p.name}: ${p.pts}/${p.max}. ${p.how}`));
      if (s.scoreTrend && s.scoreTrend.length > 1) L.push('Last days: ' + s.scoreTrend.map(x => `${fmtDay(x.date).slice(0, -5)} ${x.score}`).join(' > ') + '.');
      L.push('');
    }
    if (s.lab && s.lab.wins) { L.push('CUMULATIVE WIN RATE (since the start, after costs)'); s.lab.wins.forEach(x => L.push(`- ${x.name}: ${x.rate == null ? 'no finished trade yet' : `${x.rate}% (${x.win} won, ${x.loss} lost)`}.`)); L.push(''); }
    // 2. price
    L.push('PRICE TODAY');
    if (s.close && s.close.date === rep.day) {
      const p = s.close.prev, ch = p && p.close ? (s.close.close / p.close - 1) * 100 : null, ich = p && p.idx && s.close.idx ? (s.close.idx / p.idx - 1) * 100 : null;
      L.push(`- ${s.name} closed at Rs ${s.close.close}${ch != null ? ` (${sgn(ch)})` : ''}${ich != null ? `; ${s.index || 'Nifty 50'} ${sgn(ich)}` : ''}.`);
    } else L.push(`- No closing price for today yet${s.close ? ` (last: Rs ${s.close.close} on ${fmtDay(s.close.date)})` : ''}. On market holidays this is normal.`);
    L.push('');
    // 3. what the cloud did
    L.push('WHAT THE CLOUD DID TODAY (nothing needed from you)');
    if (dg.night) L.push(`- Last night 11:47 pm: backup ${dg.night.ok ? 'saved' : 'had a problem'}${dg.night.history && dg.night.history.changed != null ? ` (${dg.night.history.changed} changed items kept)` : ''}${dg.night.full ? ', plus a full weekly copy' : ''}${dg.night.catchup ? ', and it re-ran a missed after-close run' : ''}.`);
    else L.push('- Last night 11:47 pm: no backup record yet (the first one runs tonight).');
    if (dg.pre) L.push(`- 8:41 am before the open: ${dg.pre.ok ? 'done' : 'stopped: ' + (dg.pre.error || 'unknown')}${dg.pre.ok ? ` - ${dg.pre.news} news item${dg.pre.news === 1 ? '' : 's'}, ${dg.pre.trades} paper trade${dg.pre.trades === 1 ? '' : 's'} (${dg.pre.fair} counted)${dg.pre.studied && dg.pre.studied.length ? ', studied: ' + dg.pre.studied.join('; ') : ''}` : ''}${dg.pre.minutes ? ` (${dg.pre.minutes} min)` : ''}.`);
    else L.push('- 8:41 am before the open: did not run today.');
    const did = (rep.steps || []).map(([n, r]) => stepName[n] ? stepName[n] + (typeof r === 'number' ? ` (${r})` : '') : null).filter(Boolean);
    L.push(`- ${rep.catchup ? '11:47 pm (catch-up for the missed 4:04 pm run)' : '4:04 pm after the close'}: done${rep.minutes ? ` in ${rep.minutes} min` : ''}. ${rep.prices && rep.prices.length ? 'Price history: ' + rep.prices.join('; ') + '. ' : ''}${did.length ? 'Also: ' + [...new Set(did)].join(', ') + '. ' : ''}${s.studied && s.studied.length ? 'Studied: ' + s.studied.join('; ') + '.' : ''}`);
    if (rep.calls) L.push(`- Claude API today: ${(rep.calls.run || 0) + (dg.pre && dg.pre.calls ? dg.pre.calls.run || 0 : 0)} calls, ${rep.calls.searches || 0} web searches in this run; ${rep.calls.month} calls this month (limit ${rep.calls.cap}).`);
    { const n = (rep.calls && rep.calls.plan || 0) + (dg.pre && dg.pre.calls && dg.pre.calls.plan || 0); L.push(n ? `- Your Claude plan answered ${n} question${n === 1 ? '' : 's'} today at no API cost.` : '- No answers came from your Claude plan today, so the Claude API was used.'); }
    if (rep.money) L.push(`- Claude money (estimate): ${usd(rep.money.today)} today of the ${usd(rep.money.limit)} daily limit, ${usd(rep.money.month)} this month.${rep.money.today >= rep.money.limit ? ' The limit was reached, so some work waits for tomorrow.' : ''} The exact bill is in the Claude Console.`);
    L.push('');
    // 4. news and trades (both runs)
    const preNews = (dg.pre && dg.pre.newsList) || [], preTrades = (dg.pre && dg.pre.opened) || [];
    L.push('NEWS FOUND TODAY');
    if (!preNews.length && !s.newNews.length) L.push('- Nothing new that matters for the share price.');
    listNews(L, [...preNews, ...s.newNews]);
    L.push('');
    L.push('PAPER TRADES MADE TODAY');
    if (!preTrades.length && !s.opened.length) L.push('- None.');
    listTrades(L, [...preTrades, ...s.opened]);
    L.push('');
    L.push('TRADES SCORED TODAY');
    if (!s.scored.length) L.push('- None finished today.');
    s.scored.forEach(x => L.push(`- ${x.headline}: ${sitWord(x.sit)} -> moved ${sgn(x.move)}${x.vsIndex ? ' versus Nifty' : ''}; after costs ${sgn(x.pnl)} = ${x.win ? 'WIN' : 'LOSS'}${x.counted ? (x.learn ? ' (learning trade)' : '') : ' (not counted)'}${x.optRet != null ? `; option strategy (simulated) ${sgn(x.optRet)} on risk` : ''}.`));
    L.push('');
    // 5. scorecard
    L.push('SCORECARD (fair trades only, since the start)');
    L.push(`- Scored trades: ${a.n || 0}. Win rate: ${pctTxt(a.rate)}. Average per trade after costs: ${a.avg == null ? '-' : sgn(a.avg)}.`);
    if (v.long && v.long.n) L.push(`- Simple rules on the same days: always buy ${v.long.rate}% wins (${sgn(v.long.avg)}), always sell ${v.short.rate}% wins (${sgn(v.short.avg)}), coin flip 50%.`);
    if (v.bh) L.push(`- Buy and hold since the first trade: ${sgn(v.bh.pct)}.`);
    if (v.verdict) L.push('- ' + v.verdict.text);
    L.push('');
    // 5b. fund desk
    if (s.fund) {
      const f = s.fund, k = f.book;
      L.push(`FUND DESK (paper money, ${f.passed} of ${f.tests.length} fund tests passed)`);
      L.push(`- Paper book: Rs ${k.eq.toLocaleString('en-IN')} (${sgn(k.ret)}), ${k.dd.toFixed(1)}% below its peak.`);
      f.tests.forEach(([t, yes, d]) => L.push(`- ${yes ? 'PASS' : 'not yet'}: ${t} (${d})`));
      if (f.opt) L.push(`- Option prices: implied volatility ${f.opt.iv.toFixed(0)}%, recent real moves ${f.opt.rv.toFixed(0)}%. ${f.opt.text}`);
      f.open.forEach(t => L.push(`- Open bet: ${t.sit === 'up' ? 'long' : 'short'} ${t.size}% of the book, ${t.risk}% at risk, ${Math.round(t.p * 100)}% sure: ${t.headline}${t.red ? `\n  Red team (${Math.round(t.red.p * 100)}% sure): ${t.red.why}` : ''}`));
      L.push('');
    }
    // 5c. real options, filings, playbook, exits, mood, practice, rehearsals
    if (s.lab) {
      const b = s.lab, o = b.opt, rs = n => (n < 0 ? '-' : '') + 'Rs ' + Math.abs(Math.round(n)).toLocaleString('en-IN');
      if (o) { const e = o.ex[0]; L.push('REAL OPTION PRICES (NSE, ' + fmtDay(o.day) + ')'); L.push(`- Implied volatility ${o.iv == null ? '?' : o.iv + '%'}${o.rank != null ? `, higher than on ${o.rank}% of past days` : ''}. Put/call open interest ${o.pcr ?? '?'}.${e && e.move ? ` Expiry ${fmtDay(e.exp)} prices in a move of about ${e.move}%.` : ''}`); L.push(b.real.n ? `- Paper trades at real prices: ${b.real.n} finished, ${b.real.win}% won, average ${sgn(b.real.avg)} on the premium.` : '- No paper trade has finished at real option prices yet.'); }
      else L.push('REAL OPTION PRICES', '- Not received yet from NSE.' + (ctx.optErr ? ' Problem: ' + ctx.optErr : ''));
      if (b.reh.n || b.reh.open) L.push(`- Big trade rehearsals: ${b.reh.n} finished, ${b.reh.wins} won, total ${rs(b.reh.sum)}; ${b.reh.open} open.`);
      L.push('');
      if (ctx.gap && ctx.gap.day === indiaDay() && (Date.parse(ctx.gap.to.replace(' ', 'T') + ':00Z') - Date.parse(ctx.gap.from.replace(' ', 'T') + ':00Z')) >= 3 * 3600e3) L.push('OFFICIAL FILINGS: NOTE', `- NSE's feed could not be read between ${ctx.gap.from} and ${ctx.gap.to}, so a filing from that time may be missing.`, '');
      if (b.filings.length) { L.push('OFFICIAL FILINGS (NSE and SEBI)'); b.filings.forEach(f => L.push(`- ${f.at} ${f.sym}: ${f.title.slice(0, 180)}`)); L.push(''); }
      if (b.play) { L.push('RESULTS-DAY PLAYBOOK'); L.push(`- ${b.play.name}, ${fmtDay(b.play.date)}. ${b.play.expected}`); if (b.play.result) L.push(`- What happened: next day ${sgn(b.play.result.m1)}${b.play.result.k ? ', the ' + b.play.result.k + ' case' : ', outside all three cases'}.`); else b.play.cases.forEach(c => L.push(`- ${c.k} (${sgn(c.low)} to ${sgn(c.high)}): ${c.plan}`)); L.push(''); }
      const q = b.practice; L.push('PRACTICE STOCKS, EXITS AND MARKET MOOD');
      L.push(`- Practice (${q.list.map(x => x.name).join(', ') || 'added at the next run'}): ${q.n} trades scored${q.n ? `, ${q.win}% won, average ${sgn(q.avg)}` : ''}; ${q.list.reduce((a, x) => a + x.open, 0)} open.`);
      (rep.peersOpened || []).forEach(t => L.push(`- New practice trade ${t.sym}: ${t.sit === 'up' ? 'long' : 'short'}, expected ${sgn(t.v)}: ${t.headline}`));
      L.push(b.exits && b.exits.n ? `- Exit rules tested on ${b.exits.n} past trades: ${b.exits.best ? `best is hold ${b.exits.best.d} days${b.exits.best.s ? `, stop at -${b.exits.best.s}%` : ''}${b.exits.best.g ? `, take profit at +${b.exits.best.g}%` : ''}` : 'no rule is clearly better yet'}.` : '- Exit rules: not enough past trades to test yet.');
      if (b.mood) L.push(`- Market now: ${b.mood.trend} and ${b.mood.vol}.`);
      L.push('');
    }
    // 6. learning
    L.push('WHAT IT LEARNED TODAY');
    const dE = (t.events || 0) - (b.events || 0);
    L.push(`- Memory: ${t.events || 0} events with known price reactions${s.learnBefore ? ` (${dE >= 0 ? '+' : ''}${dE} since ${fmtDay(b.date)})` : ''}.`);
    if (t.err5 != null) L.push(`- Average miss of its 1-week forecasts: ${t.err5}%${b.err5 != null ? (t.err5 < b.err5 ? ` (better than ${b.err5}%)` : t.err5 > b.err5 ? ` (worse than ${b.err5}%: new events surprised it)` : ' (same)') : ''}.`);
    if (t.aiN >= 3) L.push(`- AI forecasts were ${t.aiScale < 0.95 ? 'too big' : t.aiScale > 1.05 ? 'too small' : 'about right'}: now scaled by ${t.aiScale}. AI direction right ${t.aiHit}% (${t.aiN} fair forecasts).`);
    else L.push(`- Needs 3 fair AI forecasts with known results to correct the AI's size (has ${t.aiN || 0}).`);
    s.newLessons.forEach(x => L.push(`- New lesson from a miss ("${x.headline}"): ${x.lesson}`));
    if (!s.newLessons.length) L.push('- No new lesson today.');
    L.push('');
    L.push('HOW IT WILL DO BETTER TOMORROW');
    if (s.lab && s.lab.links) L.push('- Learning links working: ' + s.lab.links.filter(x => x[1]).length + ' of ' + s.lab.links.length + '. ' + s.lab.links.map(x => `${x[0]}: ${x[2]}`).join('; ') + '.');
    if (s.allLessons.length) L.push('- Lessons it applies to new news:\n' + s.allLessons.map(x => '    * ' + x).join('\n'));
    if (t.top && t.top.length) L.push('- Signals it trusts most: ' + t.top.map(([n, w]) => `${n} (${sgn(w)})`).join(', ') + '.');
    const need = Math.max(0, (v.need || 20) - (a.n || 0));
    L.push(need ? `- Needs ${need} more fair scored trades before anyone can judge it against simple rules.` : '- Enough trades to judge it; the verdict above updates daily.');
    if (s.next && s.next.length) L.push('- Coming up: ' + s.next.map(e => `${fmtDay(e.date)} ${e.name}`).join('; ') + '.');
    L.push('');
    if (rep.tuned && rep.tuned.to != null) { L.push('SETTING CHANGED BY ITSELF'); L.push(`- Trade bar changed from ${rep.tuned.from}% to ${rep.tuned.to}%. ${rep.tuned.why}`); L.push(''); }
    // 7. everything so far
    const at = s.allTime || {};
    L.push('EVERYTHING SO FAR');
    L.push(`- Running since ${fmtDay(at.since || tot.since)} (${tot.days || '?'} days). Automatic runs: ${tot.ok || 0} finished, ${tot.failed || 0} stopped.`);
    L.push(`- News studied: ${at.news || 0}. Events in memory: ${at.events || 0}. Paper trades made: ${at.made || 0} (${at.fair || 0} counted as fair), ${at.scored || 0} scored, ${at.wins || 0} wins.`);
    L.push(`- Study tasks done: ${s.mastery ? s.mastery.d + ' of ' + s.mastery.t : '?'}. Lessons from mistakes: ${at.lessons || 0}. Self-test quizzes: ${at.quizzes || 0}.`);
    L.push(`- Backups: ${ctx.days || 0} day${ctx.days === 1 ? '' : 's'} can be restored; every day's changes are kept forever plus a full copy each week${ctx.storage ? ` (storage: live ${ctx.storage.live} MB, archive ${ctx.storage.archive} MB of 500 MB each)` : ''}.`);
    if (tot.calls != null) L.push(`- Claude API calls: ${tot.calls} in total.`);
    L.push('');
  }
  const errs = [...((ctx.digest && ctx.digest.pre && ctx.digest.pre.errors) || []).map(e => '8:41 am: ' + e), ...(rep.errors || []).map(e => '4:04 pm: ' + e)];
  if (errs.length) { L.push('PROBLEMS TODAY'); errs.forEach(e => L.push('- ' + e)); if (errs.some(e => /credit balance|billing/i.test(e))) L.push('- FIX: add Claude API credit at console.anthropic.com (Billing).'); L.push(''); }
  if (ctx.attached) L.push('A full copy of all your data is attached (.json.gz). Keep it: Setup, Backup can rebuild the app from it.', '');
  L.push('Paper trades only, not investment advice.');
  if (ctx.appUrl) L.push('Open Deep Study: ' + ctx.appUrl);
  return { subject: `Deep Study daily report - ${day}${credit === 'out' ? ' - Claude credit has run out' : ''}`, text: L.join('\n') };
}
// When the after-close run could not finish at all: the day's master email still goes out, from the night job.
function buildFallback(ctx) {
  const L = ['TODAY\'S AFTER-CLOSE RUN DID NOT FINISH', 'Your data is safe: a run that stops early changes nothing, and tonight\'s backup was saved. The next run tries again by itself.', ''];
  const dg = ctx.digest || {};
  if (dg.pre) L.push(`- 8:41 am: ${dg.pre.ok ? `done (${dg.pre.news} news, ${dg.pre.trades} paper trades)` : 'stopped: ' + (dg.pre.error || 'unknown')}.`);
  if (ctx.closeError) L.push(`- 4:04 pm: stopped: ${ctx.closeError}.`);
  if (ctx.credit === 'out' || /credit balance|billing/i.test(ctx.closeError || '')) L.push('- Cause: Claude API credit has run out. Fix: add credit at https://console.anthropic.com (Settings, Billing).');
  else L.push('- Common causes: Claude API busy or out of credit, or a network problem. Details: app, Setup, Automatic runs.');
  L.push('', `Backups: ${ctx.days || 0} days can be restored.`);
  if (ctx.appUrl) L.push('Open Deep Study: ' + ctx.appUrl);
  return { subject: `Deep Study daily report - ${fmtDay(indiaDay())} - run did not finish`, text: L.join('\n') };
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

// Claude API credit status, shown at the top of the daily master email ('out' when it has run out, 'back' the day it works again).
async function creditCheck(env, billing, okCalls) {
  const out = (await cfg(env, 'credit_out')) === '1', day = indiaDay();
  if (billing) { await setCfg(env, 'credit_out', '1'); return 'out'; }
  if (out && okCalls > 0) { await setCfg(env, 'credit_out', '0'); await setCfg(env, 'credit_back', day); return 'back'; }
  if (out) return 'out';
  // credit may have come back in the 8:41 am run: the day's email still says so
  return (await cfg(env, 'credit_back')) === day ? 'back' : 'ok';
}
// What the cloud did today: the 8:41 am run, this run, and last night's backup (for the daily email).
async function dayDigest(env, at) {
  const day = indiaDay(), from = new Date(Date.parse(day + 'T00:00:00+05:30')).toISOString();
  const rows = (await env.DB.prepare('SELECT at, mode, ok, report FROM runs WHERE at >= ? ORDER BY id').bind(new Date(Date.parse(from) - 864e5).toISOString()).all()).results || [];
  const parse = x => { try { return JSON.parse(x.report) || {}; } catch (e) { return {}; } };
  const pre = rows.filter(r => r.mode === 'pre' && r.at >= from).pop(), night = rows.filter(r => r.mode === 'nightly' && r.at < from).pop();
  const out = { pre: null, night: null };
  if (pre) { const p = parse(pre), s = (p.stocks || [])[0] || {}; out.pre = { ok: !!pre.ok, error: p.error || null, errors: p.errors || [], news: (s.newNews || []).length, trades: (s.opened || []).length, fair: (s.opened || []).filter(t => t.counted).length, studied: s.studied || [], calls: p.calls || null, minutes: p.minutes || null, newsList: s.newNews || [], opened: s.opened || [] }; }
  if (night) { const n = parse(night); out.night = { ok: !!night.ok, ...n }; }
  return out;
}

async function totals(env) {
  const r = (await env.DB.prepare('SELECT ok, COUNT(*) AS n, MIN(at) AS first FROM runs WHERE mode != ? GROUP BY ok').bind('nightly').all()).results || [];
  const c = (await env.DB.prepare("SELECT v FROM config WHERE k LIKE 'calls:%'").all()).results || [];
  const first = r.map(x => x.first).filter(Boolean).sort()[0];
  const since = first ? new Date(Date.parse(first) + 5.5 * 3600e3).toISOString().slice(0, 10) : indiaDay();
  return { ok: (r.find(x => x.ok === 1) || {}).n || 0, failed: (r.find(x => x.ok === 0) || {}).n || 0, calls: c.reduce((t, x) => t + (+x.v || 0), 0), since, days: daysBetweenISO(since, indiaDay()) + 1 };
}
async function storageMB(env) { const mb = b => (b == null ? '?' : (b / 1048576).toFixed(1)); return { live: mb(await dbSize(env.DB)), archive: env.ARCHIVE ? mb(await dbSize(env.ARCHIVE)) : '-' }; }
async function sendMaster(env, rep, origin) {
  const day = indiaDay(), wd = new Date(day + 'T12:00:00Z').getUTCDay();
  const ctx = { days: (await backupDays(env)).length, appUrl: (await cfg(env, 'app_url')) || origin || '', digest: await dayDigest(env, rep.at), totals: await totals(env), storage: await storageMB(env), optErr: (JSON.parse((await cfg(env, 'opt_feed')) || '{}') || {}).error || null, gap: ((JSON.parse((await cfg(env, 'feed_log')) || '{}') || {}).gap) || null };
  let att = null;
  if (wd === 5 || daysBetweenISO((await cfg(env, 'attach_day')) || '2000-01-01', day) >= 7) {
    try { const f = await fullBackup(env); if (f.gz && f.gz.length < 9e6) { att = [{ filename: `deep-study-backup-${day}.json.gz`, content: f.gz }]; ctx.attached = true; } } catch (e) {}
  }
  const m = buildMaster(rep, ctx);
  const email = await sendEmail(env, m.subject, m.text, att);
  await setCfg(env, 'master_day', day);
  if (att && email.sent) await setCfg(env, 'attach_day', day);
  rep.email = { subject: m.subject, text: m.text };
  return email;
}

// The run report is kept in the runs table: keep it valid JSON and well under D1's 2 MB row limit.
function reportText(rep) {
  let t = JSON.stringify(rep);
  if (t.length > 800000 && rep) { const r = { ...rep }; delete r.email; delete r.log; t = JSON.stringify(r); }
  if (t.length > 800000) t = JSON.stringify({ mode: rep && rep.mode, error: rep && rep.error, truncated: true });
  return t;
}
/* ---------- answers from the owner's Claude plan ----------
   A scheduled Claude task (paid by the plan, not the API) reads the open questions in 'asks', and writes its replies to 'answers'.
   A run uses a fresh reply when there is one, and asks the API only when there is none. So when the plan ends, nothing breaks. */
const ASK_SLOT = k => (k === 'news' || k === 'peers' || k.startsWith('red:') ? 'pre' : 'close'); // 'pre' questions are for both runs
const parsePlan = t => { const a = String(t).indexOf('{'), b = String(t).lastIndexOf('}'); if (a < 0 || b <= a) return null; try { const o = JSON.parse(String(t).slice(a, b + 1)); return o && typeof o === 'object' ? o : null; } catch (e) { return null; } };
async function planAnswers(env, newsHours) {
  const out = new Map(), now = Date.now();
  for (const x of (await env.DB.prepare('SELECT k, at, data FROM answers WHERE used IS NULL').all()).results || []) {
    const age = (now - Date.parse(x.at)) / 3600e3, max = x.k === 'news' || x.k === 'peers' ? newsHours : x.k.startsWith('study:') ? 30 * 24 : 7 * 24; // old news replies are not used; research on one fixed question stays good
    if (!(age >= -0.1 && age <= max)) continue;
    const o = parsePlan(x.data); if (o) out.set(x.k, { text: JSON.stringify(o), sources: [] });
  }
  return out;
}
// Works out what the next runs will ask, without calling Claude and without saving anything to the app's data.
async function asksJob(env) {
  await setup(env);
  if ((await lockState(env)).busy) return { skipped: 'a run is going' };
  const list = new Map(), db = await d1Db(env); let official = null;
  try { official = await officialData(env, { n: 0 }); } catch (e) {}
  const sample = async (prompt, opts = {}) => {
    if (opts.key && typeof prompt === 'string') list.set(opts.key, prompt + (opts.domains ? `\n(Search only these sites: ${opts.domains.join(', ')})` : ''));
    const e = new Error('question noted'); e.code = 'record'; throw e;
  };
  await runApp({ db, sample, mode: 'close', flags: { official, minutes: 2, asking: true } });
  const at = new Date().toISOString();
  await env.DB.batch([env.DB.prepare('DELETE FROM asks'), ...[...list].map(([k, p]) => env.DB.prepare('INSERT INTO asks (k, slot, at, prompt) VALUES (?, ?, ?, ?)').bind(k, ASK_SLOT(k), at, p))]);
  await setCfg(env, 'asks_log', JSON.stringify({ at, n: list.size }));
  return { asks: list.size };
}
const LOCK_MIN = 25; // a run can take 10 minutes plus one slow AI answer; a stale lock older than this is ignored
async function lockState(env) { const v = (await cfg(env, 'lock')) || ''; const [t, owner] = v.split('|'); return { busy: !!t && Date.now() - Date.parse(t) < LOCK_MIN * 60e3, owner: owner || '' }; }

// One automatic run: load all data, let the app do the work, save, then (after the close) send the daily master email.
// job.token: the Durable Object job this run belongs to (a retry of the same job may take over its own lock).
async function autoRun(env, mode, origin, job = {}) {
  await setup(env);
  const token = job.token || ('t' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
  const lk = await lockState(env);
  if (lk.busy && lk.owner !== token) return { skipped: 'another run is still going' };
  await setCfg(env, 'lock', new Date().toISOString() + '|' + token);
  const at = new Date().toISOString(); let rep = null, ok = 0, email = null;
  try {
    if (!env.ANTHROPIC_API_KEY) throw new Error('The ANTHROPIC_API_KEY secret is missing in Cloudflare.');
    const db = await d1Db(env);
    const month = indiaDay().slice(0, 7), used = +(await cfg(env, 'calls:' + month) || 0), cap = +(await cfg(env, 'max_calls_month') || 1200);
    let calls = 0, okCalls = 0, billing = null;
    const tok = { input: 0, output: 0, searches: 0 }, ctr = { n: 0 };
    const stop = (m, code) => { const e = new Error(m); e.code = code; return e; };
    const limit = await dayLimit(env), spentBefore = await spentToday(env);
    const overLimit = () => spentBefore + (ctr.usd || 0) >= limit;
    const plan = await planAnswers(env, job.catchup ? 10 : 4).catch(() => new Map()), usedPlan = [];
    // is the owner's Claude plan answering these days? Then an empty API account is no problem of the day
    const la = await env.DB.prepare('SELECT MAX(at) AS d FROM answers').first().catch(() => null), planOn = !!(la && la.d && Date.now() - Date.parse(la.d) < 5 * 864e5);
    const noCredit = o => (planOn && o.key !== 'news' ? 'budget' : 'billing');
    const sample = async (prompt, opts = {}) => {
      // a fresh reply from the owner's Claude plan comes first: no API call, no cost
      if (opts.key && plan.has(opts.key)) { const a = plan.get(opts.key); plan.delete(opts.key); usedPlan.push(opts.key); return a; }
      // once the credit has run out, the rest of the run does not keep calling (and failing)
      if (billing) throw stop(billing, usedPlan.length || plan.size ? 'budget' : noCredit(opts));
      if (ctr.n >= AI_FETCH_LIMIT) throw stop(`This run reached its limit of ${AI_FETCH_LIMIT} requests to Claude; the rest waits for the next run.`, 'budget');
      if (overLimit()) throw stop(limitMsg(limit), 'budget');
      calls++;
      const messages = toMessages(prompt);
      const web = opts.webSearch ? (Array.isArray(opts.domains) && opts.domains.length ? { domains: opts.domains } : true) : false;
      let out = await askClaude(env, messages, web, ctr, !!opts.cheap);
      // Claude busy for a moment: wait and ask once more
      if (out.error && [429, 500, 502, 503, 529].includes(out.status) && ctr.n < AI_FETCH_LIMIT) { await new Promise(z => setTimeout(z, env.RETRY_MS ?? 20000)); out = await askClaude(env, messages, web, ctr, !!opts.cheap); }
      if (out.error) { if (out.code === 'billing') { billing = out.error; throw stop(out.error, noCredit(opts)); } throw stop(out.error, out.code); }
      okCalls++; if (out.usage) { tok.input += out.usage.input; tok.output += out.usage.output; tok.searches += out.usage.searches; }
      return out;
    };
    let prices = [];
    { /* before the open only if yesterday's close is missing: the run-up before the news needs it */ try { prices = await importPrices(db, ctr, mode !== 'close'); } catch (e) { prices = ['price history import failed']; } }
    let official = null; try { official = await officialData(env, ctr); } catch (e) {}
    const callsLeft = () => plan.size + (billing || overLimit() ? 0 : Math.max(0, AI_FETCH_LIMIT - ctr.n));
    try { rep = await runApp({ db, sample, mode, flags: { lowBudget: used >= cap, callsLeft, official, minutes: job.minutes || 0, planOn, planned: k => plan.has(k) } }); }
    finally {
      try { await setCfg(env, 'calls:' + month, used + calls); } catch (e) {}
      try { await addSpend(env, ctr.usd || 0); } catch (e) {}
    }
    rep.prices = prices; rep.calls = { run: calls, ok: okCalls, month: used + calls, cap, requests: ctr.n, cheap: ctr.cheap || 0, plan: usedPlan.length, ...tok };
    try { rep.money = { today: await spentToday(env), month: await spentMonth(env), limit, run: ctr.usd || 0 }; } catch (e) {} rep.minutes = +((Date.now() - Date.parse(at)) / 60000).toFixed(1);
    if (job.catchup) rep.catchup = true;
    rep.saved = await db.commit();
    for (const k of usedPlan) await env.DB.prepare('UPDATE answers SET used = ? WHERE k = ?').bind(new Date().toISOString(), k).run();
    ok = 1;
    rep.credit = await creditCheck(env, billing, okCalls);
    if (mode === 'close') {
      try { email = await sendMaster(env, rep, origin); }
      catch (e) {
        // the work is saved; if the full report cannot be built, still send a short one
        const why = String((e && e.message) || e).slice(0, 200);
        (rep.errors = rep.errors || []).push('daily email: ' + why);
        try { email = await sendEmail(env, `Deep Study daily report - ${fmtDay(indiaDay())}`, `Today's run finished and your data is saved, but the full report could not be built (${why}). Open the app for the details: Setup, Automatic runs.\n\nPaper trades only, not investment advice.`); await setCfg(env, 'master_day', indiaDay()); } catch (_) {}
      }
    }
  } catch (e) {
    rep = Object.assign(rep || {}, { mode, error: String((e && e.message) || e) });
  } finally {
    await env.DB.prepare('INSERT INTO runs (at, mode, ok, email, report) VALUES (?, ?, ?, ?, ?)').bind(at, mode, ok, JSON.stringify(email), reportText(rep)).run();
    await env.DB.prepare('DELETE FROM config WHERE k = ?').bind('lock').run();
  }
  return { ok: !!ok, email, report: rep };
}

// 11:47 pm: save the day's backup, then check that today's automatic runs finished; if not, start a catch-up run or send a short email.
async function nightly(env) {
  const at = new Date().toISOString(), log = { history: null, full: false, catchup: null, storage: null };
  try { log.history = await recordHistory(env); } catch (e) { log.history = { error: String(e && e.message || e) }; }
  try {
    await setupArchive(env);
    const lastFull = await archiveDb(env).prepare('SELECT MAX(day) AS d FROM full').first();
    if (!lastFull || !lastFull.d || daysBetweenISO(lastFull.d, indiaDay()) >= 7) { await fullBackup(env); log.full = true; }
  } catch (e) {}
  try { log.days = (await backupDays(env)).length; log.storage = { live: await dbSize(env.DB), archive: env.ARCHIVE ? await dbSize(env.ARCHIVE) : null }; } catch (e) {}
  try { await nightlyChecks(env, log); } catch (e) {}
  try { await env.DB.prepare('INSERT INTO runs (at, mode, ok, email, report) VALUES (?, ?, ?, ?, ?)').bind(at, 'nightly', log.history && !log.history.error ? 1 : 0, null, JSON.stringify(log)).run(); } catch (e) {}
  return log;
}
async function nightlyChecks(env, log) {
  try {
    await setup(env);
    const day = indiaDay(), wd = new Date(day + 'T12:00:00Z').getUTCDay();
    if (wd === 0 || wd === 6) return;
    const from = new Date(Date.parse(day + 'T00:00:00+05:30')).toISOString();
    const r = await env.DB.prepare('SELECT mode, ok FROM runs WHERE at >= ?').bind(from).all();
    const done = new Set((r.results || []).filter(x => x.ok).map(x => x.mode));
    const missing = ['pre', 'close'].filter(m => !done.has(m));
    // self-healing: if the after-close run did not finish today, start it again as its own job (its own 15 minutes),
    // so prices, scoring and learning catch up (its trades count as late). That job sends the day's email.
    if (missing.includes('close') && (await cfg(env, 'catchup')) !== day) {
      await setCfg(env, 'catchup', day);
      const r2 = await startJob(env, 'catchup', (await cfg(env, 'app_url')) || '');
      log.catchup = r2 && r2.started ? 'started' : !!(r2 && r2.ok);
      if (r2 && r2.started) return;
    }
    await fallbackEmail(env);
  } catch (e) {}
}
// exactly one master email per weekday: if the after-close run never sent it, send a short one
async function fallbackEmail(env) {
  const day = indiaDay(), from = new Date(Date.parse(day + 'T00:00:00+05:30')).toISOString();
  if ((await cfg(env, 'master_day')) === day) return;
  const last = await env.DB.prepare("SELECT report FROM runs WHERE mode = 'close' AND at >= ? ORDER BY id DESC LIMIT 1").bind(from).first();
  let closeError = null; try { closeError = last ? (JSON.parse(last.report) || {}).error : 'it did not start'; } catch (e) {}
  const m = buildFallback({ digest: await dayDigest(env, new Date().toISOString()), closeError, credit: (await cfg(env, 'credit_out')) === '1' ? 'out' : 'ok', days: (await backupDays(env)).length, appUrl: await cfg(env, 'app_url') });
  await sendEmail(env, m.subject, m.text);
  await setCfg(env, 'master_day', day);
}
// 11:47 pm catch-up for a missed after-close run: a shorter time budget so it ends before midnight, then today's history again.
async function catchupRun(env, origin, job = {}) {
  const r = await autoRun(env, 'close', origin, { ...job, catchup: true, minutes: 7 });
  try { await recordHistory(env); } catch (e) {}
  try { await fallbackEmail(env); } catch (e) {}
  return r;
}

// The automatic runs happen inside a Durable Object, which gets 30 seconds of computing per run even on the free plan
// (a plain scheduled Worker gets only 10 ms there). Each run is started with an alarm, so Cloudflare retries it if it crashes.
async function jobFor(env, mode, origin, job) { return mode === 'nightly' ? nightly(env) : mode === 'options' ? optionsJob(env) : mode === 'feeds' ? asksJob(env).then(r => (r && r.skipped ? feedsJob(env) : r)).catch(e => setCfg(env, 'asks_log', JSON.stringify({ at: new Date().toISOString(), error: String((e && e.message) || e).slice(0, 200) }))) : mode === 'catchup' ? catchupRun(env, origin, job) : autoRun(env, mode, origin, job); }
const MODES = ['pre', 'close', 'nightly', 'catchup', 'options', 'feeds'];
export class Runner {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
  async fetch(request) {
    const url = new URL(request.url), q = url.searchParams.get('mode'), mode = MODES.includes(q) ? q : 'close', origin = url.searchParams.get('origin') || '';
    if (url.pathname === '/start') {
      await this.ctx.storage.put('job', { mode, origin, at: Date.now(), tries: 0, token: 'j' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6) });
      await this.ctx.storage.setAlarm(Date.now() + 200);
      return new Response('started');
    }
    if (url.pathname === '/run') return new Response(JSON.stringify(await jobFor(this.env, mode, origin, {})), { headers: { 'content-type': 'application/json' } });
    if (url.pathname.startsWith('/api/backups')) { try { return await handleBackups(request, this.env, url); } catch (e) { return json({ error: 'Storage error: ' + String(e && e.message || e).slice(0, 200) }, 500); } }
    return new Response('not found', { status: 404 });
  }
  // The job stays stored until it has run. If Cloudflare stops the object in the middle (an update, a crash), it runs the
  // alarm again and the same job tries once more, taking over its own lock. Never more than 2 tries, never hours late.
  async alarm() {
    const job = await this.ctx.storage.get('job');
    if (!job) return;
    if (Date.now() - job.at > 6 * 3600e3 || (job.tries || 0) >= 2) { await this.ctx.storage.delete('job'); return; }
    job.tries = (job.tries || 0) + 1;
    await this.ctx.storage.put('job', job);
    try { await jobFor(this.env, job.mode, job.origin, job); }
    finally {
      await this.ctx.storage.delete('job');
      // the filings feed only holds the last few hours, so this job sets its own alarm again every 2 hours
      if (job.mode === 'feeds') { await this.ctx.storage.put('job', { ...job, at: Date.now() + 2 * 3600e3, tries: 0 }); await this.ctx.storage.setAlarm(Date.now() + 2 * 3600e3); }
    }
  }
}
function runner(env, name) { return env.RUNNER ? env.RUNNER.get(env.RUNNER.idFromName(name)) : null; }
async function startJob(env, mode, origin = '', name) {
  const stub = runner(env, name || mode);
  if (stub) { await stub.fetch(`https://runner/start?mode=${mode}&origin=${encodeURIComponent(origin)}`); return { started: true }; }
  return jobFor(env, mode, origin, {});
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
  if (env.DB) {
    await setup(env);
    const limit = await dayLimit(env);
    if ((await spentToday(env)) >= limit) return json({ error: limitMsg(limit), code: 'budget' }, 429);
  }

  // Keep the connection alive with spaces while Claude works (JSON ignores leading spaces).
  const { readable, writable } = new TransformStream();
  const w = writable.getWriter();
  const enc = new TextEncoder();
  const beat = setInterval(() => { w.write(enc.encode(' ')).catch(() => {}); }, 8000);
  (async () => {
    let out; const ctr = { n: 0 };
    try { out = await askClaude(env, messages, wantWeb, ctr, !!req.cheap); }
    catch (e) { out = { error: 'Could not reach the Claude API.', code: 'network' }; }
    // calls made from the app count toward the month's total too (shown in the daily email)
    if (env.DB) { try { await setup(env); await env.DB.prepare("INSERT INTO config (k, v) VALUES (?1, '1') ON CONFLICT(k) DO UPDATE SET v = CAST(CAST(v AS INTEGER) + 1 AS TEXT)").bind('calls:' + indiaDay().slice(0, 7)).run(); } catch (e) {} }
    if (env.DB) { try { await addSpend(env, ctr.usd || 0); } catch (e) {} }
    clearInterval(beat);
    await w.write(enc.encode(JSON.stringify(out))).catch(() => {});
    await w.close().catch(() => {});
  })();
  return new Response(readable, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/status') { const v = env.CF_VERSION_METADATA; let feeds = null;
      if (env.DB) { try { await setup(env); const g = async k => { const x = JSON.parse((await cfg(env, k)) || 'null'); return x; };
        // a data job (never a trading run) can be requested by writing config 'job_request' in the database, which only the owner can do
        const jr = await cfg(env, 'job_request'); if (['options', 'feeds'].includes(jr)) { await env.DB.prepare("DELETE FROM config WHERE k = 'job_request'").run(); await startJob(env, jr); }
        feeds = { options: await g('opt_feed'), filings: await g('feed_log'), asks: await g('asks_log') }; } catch (e) {} }
      return json({ feeds, ok: true, ai: !!env.ANTHROPIC_API_KEY && !!env.APP_PASSWORD, web: true, key: !!env.ANTHROPIC_API_KEY, password: !!env.APP_PASSWORD, store: !!env.DB, auto: !!env.ANTHROPIC_API_KEY && !!env.DB, runner: !!env.RUNNER, archive: !!env.ARCHIVE, version: v ? { id: String(v.id || '').slice(0, 8), at: v.timestamp || '' } : null }); }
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
      if (!env.APP_PASSWORD) return json({ error: 'The APP_PASSWORD secret is not set in Cloudflare.', code: 'no_password' }, 503);
      if (!authed(request, env)) return json({ error: 'Wrong or missing app password.', code: 'bad_password' }, 401);
      await setup(env);
      if (url.pathname === '/api/runs') {
        const r = await env.DB.prepare('SELECT id, at, mode, ok, email, report FROM runs ORDER BY id DESC LIMIT 15').all();
        return json({ running: (await lockState(env)).busy, runs: (r.results || []).map(x => { let rp = null, em = null; try { rp = JSON.parse(x.report); } catch (e) {} try { em = JSON.parse(x.email); } catch (e) {} return { id: x.id, at: x.at, mode: x.mode, ok: !!x.ok, email: em, error: rp && rp.error || null, errors: rp && rp.errors || [], catchup: !!(rp && rp.catchup), text: rp && rp.email && rp.email.text || '' }; }) });
      }
      if (request.method !== 'POST') return json({ error: 'Use POST.' }, 405);
      const mode = url.searchParams.get('mode') === 'pre' ? 'pre' : 'close';
      if ((await lockState(env)).busy) return json({ skipped: 'another run is still going' });
      // "Run now" starts the job in the background (a run takes minutes; the page checks /api/runs for the result).
      // ?wait=1 waits for the result instead (used by tests and when there is no Durable Object).
      const stub = runner(env, 'manual-' + mode);
      if (stub && url.searchParams.get('wait') !== '1') { await startJob(env, mode, url.origin, 'manual-' + mode); return json({ started: true }); }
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
    // which job: by the cron line itself (a late start could fall in the next hour); the hour is only the fallback
    const c = String(event.cron || ''), h = new Date(event.scheduledTime || Date.now()).getUTCHours();
    const mode = c.startsWith('11 3 ') ? 'pre' : c.startsWith('34 10 ') ? 'close' : c.startsWith('17 18 ') ? 'nightly' : h === 3 ? 'pre' : h === 10 ? 'close' : 'nightly';
    ctx.waitUntil((async () => {
      await startJob(env, mode);
      if (env.RUNNER) { await startJob(env, 'feeds'); if (mode === 'nightly') await startJob(env, 'options'); }
    })());
  },
};
