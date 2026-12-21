// Deep Study Worker: serves the app (static assets), a small /api/ai proxy to Claude,
// and permanent cloud storage in D1 (binding DB): the live data plus one backup per day, never deleted.
// Secrets (set in Cloudflare, never in code): ANTHROPIC_API_KEY, APP_PASSWORD.
const MODEL = 'claude-sonnet-5-5';
const MAX_BODY = 400000;      // characters of prompt we accept
const MAX_TOKENS = 4096;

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

async function callClaude(env, messages, web) {
  const body = { model: MODEL, max_tokens: MAX_TOKENS, messages };
  if (web) body.tools = [{ type: 'web_search_20250305', name: 'web_search', max_uses: 6 }];
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  return { r, data };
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
   snaps: one full backup per day (India date), gzip + base64, split into parts. Never deleted. */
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
  ]).catch(e => { READY.delete(env.DB); throw e; }); READY.set(env.DB, ready); }
  return ready;
}
const segs = p => (typeof p === 'string' ? p.split('/') : []);
const validPath = (p, odd) => { const a = segs(p); return a.length >= 1 && a.length <= 5 && a[0] === 'stocks' && a.every(x => SEG.test(x)) && (a.length % 2 === 1) === odd; };
const indiaDay = (d = new Date()) => new Date(d.getTime() + 5.5 * 3600e3).toISOString().slice(0, 10);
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
async function buildBackup(env) {
  const r = await env.DB.prepare('SELECT path, data FROM docs').all();
  const stocks = {};
  const get = id => (stocks[id] = stocks[id] || { main: null, events: [], news: [], snaps: [], notes: [], trades: [], quotes: [], series: {} });
  for (const row of r.results || []) {
    const a = row.path.split('/'), d = JSON.parse(row.data);
    if (a.length === 2) get(a[1]).main = { ...d, id: a[1] };
    else if (a.length === 4) {
      const s = get(a[1]);
      if (a[2] === 'series') s.series[a[3]] = { ...d, id: a[3] };
      else (s[a[2]] = s[a[2]] || []).push({ ...d, id: a[3] });
    }
  }
  for (const id of Object.keys(stocks)) if (!stocks[id].main) delete stocks[id];
  return { app: 'deep-study', v: 1, at: new Date().toISOString(), stocks };
}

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

// Saves today's backup (replacing only today's, if one was already taken today). Older days are never touched.
async function snapshot(env) {
  await setup(env);
  const o = await buildBackup(env);
  if (!Object.keys(o.stocks).length) return { skipped: 'no data yet' };
  const txt = JSON.stringify(o), z = await gzipB64(txt), day = indiaDay(), at = o.at;
  const parts = []; for (let i = 0; i < z.length; i += PART) parts.push(z.slice(i, i + PART));
  await env.DB.batch([
    env.DB.prepare('DELETE FROM snaps WHERE day = ?').bind(day),
    ...parts.map((p, i) => env.DB.prepare('INSERT INTO snaps (day, part, parts, size, at, data) VALUES (?, ?, ?, ?, ?, ?)').bind(day, i, parts.length, txt.length, at, p)),
  ]);
  return { day, size: txt.length, parts: parts.length };
}

async function handleBackups(request, env, url) {
  await setup(env);
  const rest = url.pathname.slice('/api/backups'.length).replace(/^\//, '');
  if (rest === 'now' && request.method === 'POST') return json(await snapshot(env));
  if (!rest) {
    const r = await env.DB.prepare('SELECT day, size, at FROM snaps WHERE part = 0 ORDER BY day DESC').all();
    return json({ days: r.results || [] });
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(rest)) {
    const r = await env.DB.prepare('SELECT data FROM snaps WHERE day = ? ORDER BY part').bind(rest).all();
    if (!r.results || !r.results.length) return json({ error: 'No backup for that day.' }, 404);
    const txt = await gunzipB64(r.results.map(x => x.data).join(''));
    return new Response(txt, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-disposition': 'attachment; filename="deep-study-backup-' + rest + '.json"' } });
  }
  return json({ error: 'Not found.' }, 404);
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
    try {
      let { r, data } = await callClaude(env, messages, wantWeb);
      let web = wantWeb;
      if (!r.ok && wantWeb && r.status === 400) { ({ r, data } = await callClaude(env, messages, false)); web = false; }
      if (!r.ok) {
        const code = r.status === 429 ? 'rate_limited' : r.status === 401 ? 'bad_api_key' : 'upstream';
        out = { error: (data && data.error && data.error.message) || ('Claude API error ' + r.status), code };
      } else out = pack(data, web);
    } catch (e) { out = { error: 'Could not reach the Claude API.', code: 'network' }; }
    clearInterval(beat);
    await w.write(enc.encode(JSON.stringify(out))).catch(() => {});
    await w.close().catch(() => {});
  })();
  return new Response(readable, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/status') return json({ ok: true, ai: !!env.ANTHROPIC_API_KEY && !!env.APP_PASSWORD, web: true, key: !!env.ANTHROPIC_API_KEY, password: !!env.APP_PASSWORD, store: !!env.DB });
    if (url.pathname === '/api/ai' && request.method === 'POST') return handleAi(request, env);
    if (url.pathname === '/api/db' || url.pathname.startsWith('/api/backups')) {
      if (!env.DB) return json({ error: 'Cloud storage (D1 binding DB) is not set up.', code: 'no_store' }, 503);
      if (!env.APP_PASSWORD) return json({ error: 'The APP_PASSWORD secret is not set in Cloudflare.', code: 'no_password' }, 503);
      if (!authed(request, env)) return json({ error: 'Wrong or missing app password.', code: 'bad_password' }, 401);
      try {
        if (url.pathname === '/api/db' && request.method === 'POST') { await setup(env); return await handleDb(request, env); }
        if (url.pathname.startsWith('/api/backups')) return await handleBackups(request, env, url);
      } catch (e) { return json({ error: 'Storage error: ' + String(e && e.message || e).slice(0, 200), code: 'storage' }, 500); }
      return json({ error: 'Not found.' }, 404);
    }
    if (url.pathname.startsWith('/api/')) return json({ error: 'Not found.' }, 404);
    return env.ASSETS.fetch(request);
  },
  // Daily backup at 23:47 India time (cron in wrangler.jsonc), whether or not anyone opens the app.
  async scheduled(event, env, ctx) {
    if (env.DB) ctx.waitUntil(snapshot(env).catch(() => {}));
  },
};
