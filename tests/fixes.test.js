// Tests for the bug fixes of 22 Dec 2026:
// Worker: safe writes from the app (no old copy overwrites the run's work), no mid-day "close" from the price feed,
// the run's limit of requests to Claude, no repeated calls once the credit has run out.
// App: an AI-found outcome is replaced by exact prices, trades wait for exact prices, AI calibration versus the index,
// forecasts judged on their own horizon, backtest without look-ahead.
const fs = require('fs'), path = require('path'), os = require('os'), { execFileSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
let errors = []; const ok = (c, m) => { if (!c) { errors.push(m); console.log('FAIL', m); } else console.log('ok  ', m); };
function fakeD1() {
  const db = new DatabaseSync(':memory:');
  const stmt = (sql, args = []) => ({ bind: (...a) => stmt(sql, a), run: async () => { const r = db.prepare(sql).run(...args); return { success: true, meta: { changes: r.changes } }; }, all: async () => ({ results: db.prepare(sql).all(...args).map(r => ({ ...r })) }), first: async () => { const r = db.prepare(sql).get(...args); return r ? { ...r } : null; }, _x: () => db.prepare(sql).run(...args) });
  return { prepare: sql => stmt(sql), batch: async list => { db.exec('BEGIN'); try { list.forEach(s => s._x()); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; } return list.map(() => ({ success: true })); }, raw: db };
}
const RD = Date; let OFF = 0;
const at = iso => { OFF = RD.parse(iso) - RD.now(); };

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-'));
  for (const f of ['worker', 'headless', 'app.gen']) fs.writeFileSync(path.join(dir, f + '.mjs'), fs.readFileSync(path.join(__dirname, '..', 'src', f + '.js'), 'utf8').replace(/from '\.\/(headless|app\.gen)\.js'/g, "from './$1.mjs'"));
  global.Date = class extends RD { constructor(...a) { if (a.length) super(...a); else super(RD.now() + OFF); } static now() { return RD.now() + OFF; } };
  const W = (await import(path.join(dir, 'worker.mjs'))).default;
  const D1 = fakeD1(), env = { RETRY_MS: 1, ANTHROPIC_API_KEY: 'k', APP_PASSWORD: 'pw', DB: D1, ASSETS: { fetch: async () => new Response('x') } };
  const api = async body => { const r = await W.fetch(new Request('https://x.example/api/db', { method: 'POST', headers: { 'x-app-key': 'pw' }, body: JSON.stringify(body) }), env); return { status: r.status, d: await r.json() }; };
  at('2026-12-22T05:30:00Z'); // 11:00 am India

  // 1. safe writes from the app
  let r = await api({ op: 'set', path: 'stocks/BSE', data: { name: 'BSE Ltd', ticker: 'BSE', symbol: 'BSE', index: 'Nifty 50' } });
  ok(r.status === 200 && r.d.at, 'a write returns the new version');
  const v1 = r.d.at;
  r = await api({ op: 'list', parent: 'stocks' });
  ok(r.d.docs[0].at === v1, 'the list gives each item its version');
  OFF += 5;
  D1.raw.prepare("UPDATE docs SET data = json_set(data, '$.learnLog', json('[1]')), at = ? WHERE path = 'stocks/BSE'").run(new Date().toISOString()); // the automatic run saves
  r = await api({ op: 'set', path: 'stocks/BSE', data: { name: 'old copy' }, base: v1 });
  ok(r.status === 409 && r.d.code === 'conflict', 'an old copy from the app is refused after the run changed the item');
  ok(JSON.parse(D1.raw.prepare("SELECT data FROM docs WHERE path='stocks/BSE'").get().data).learnLog, 'the run\'s work is kept');
  const v2 = D1.raw.prepare("SELECT at FROM docs WHERE path='stocks/BSE'").get().at;
  r = await api({ op: 'set', path: 'stocks/BSE', data: { name: 'BSE Ltd', ticker: 'BSE', symbol: 'BSE', index: 'Nifty 50' }, base: v2 });
  ok(r.status === 200 && r.d.at, 'a write with the latest version goes through');
  r = await api({ op: 'set', path: 'stocks/BSE/news/n1', data: { headline: 'x' }, base: null });
  ok(r.status === 200, 'a new item is saved');
  r = await api({ op: 'set', path: 'stocks/BSE/news/n1', data: { headline: 'y' }, base: null });
  ok(r.status === 409, 'a "new" item that already exists is refused');
  r = await api({ op: 'delete', path: 'stocks/BSE/news/n1', base: 'old' });
  ok(r.status === 409, 'deleting an item the run changed is refused');
  r = await api({ op: 'set', path: 'stocks/BSE/news/n2', data: { headline: '₹'.repeat(700000) } });
  ok(r.status === 413, 'size is checked in bytes (D1\'s 2 MB row limit), not characters');

  // 2. the price feed never stores a mid-day price as the close
  const D = '2026-12-22';
  const yahoo = sym => { const ts = [], close = []; const base = Date.UTC(2021, 11, 1) / 1000; for (let i = 0; i < 2000; i++) { const t = base + i * 86400; const wd = new RD(t * 1000).getUTCDay(); if (wd === 0 || wd === 6) continue; if (new RD(t * 1000).toISOString().slice(0, 10) > D) break; ts.push(t + 3 * 3600 + 45 * 60); close.push(1000 + i); } return { chart: { result: [{ meta: { gmtoffset: 19800 }, timestamp: ts, indicators: { quote: [{ close }] } }] } }; };
  let claudeCalls = 0, mode = 'ok';
  global.fetch = async (u, o) => {
    u = String(u);
    if (u.includes('finance.yahoo.com')) return new Response(JSON.stringify(yahoo(u)), { status: 200 });
    if (u.includes('api.resend.com')) return new Response('{"id":"1"}', { status: 200 });
    if (/nseindia|sebi\.gov/.test(u)) return new Response('', { status: 404 });
    claudeCalls++;
    if (mode === 'billing') return new Response(JSON.stringify({ error: { type: 'billing_error', message: 'Your credit balance is too low to access the Anthropic API.' } }), { status: 400 });
    if (mode === 'pause') return new Response(JSON.stringify({ content: [{ type: 'text', text: '' }], stop_reason: 'pause_turn' }), { status: 200 });
    return new Response(JSON.stringify({ content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn' }), { status: 200 });
  };
  const run = async m => (await W.fetch(new Request('https://x.example/api/run?mode=' + m, { method: 'POST', headers: { 'x-app-key': 'pw' } }), env)).json();
  let x = await run('close');
  let ser = JSON.parse(D1.raw.prepare("SELECT data FROM docs WHERE path='stocks/BSE/series/stock'").get().data);
  ok(x.ok && ser.to < D && ser.closed === false, 'a run before the close keeps only finished days (last ' + ser.to + ')');
  at('2026-12-22T10:34:00Z'); // 4:04 pm
  x = await run('close');
  ser = JSON.parse(D1.raw.prepare("SELECT data FROM docs WHERE path='stocks/BSE/series/stock'").get().data);
  ok(x.ok && ser.to === D && ser.closed === true, 'after the close the same day is fetched again, with today\'s close');

  // 3. a run never goes past its limit of requests to Claude (Cloudflare free plan: 50 outside requests)
  at('2026-12-23T10:34:00Z'); mode = 'pause'; claudeCalls = 0;
  x = await run('close');
  ok(x.ok && claudeCalls <= 40 && x.report.calls.requests <= 45, 'a run stops asking Claude at its limit (' + claudeCalls + ' requests to Claude, ' + x.report.calls.requests + ' outside requests)');

  // 4. once the credit has run out, the run does not keep calling
  at('2026-12-24T10:34:00Z'); mode = 'billing'; claudeCalls = 0;
  x = await run('close');
  ok(x.ok && claudeCalls === 1, 'out of credit: one failed call, then the run stops asking (' + claudeCalls + ' calls)');
  ok(x.report.credit === 'out' && /run out/.test(x.report.email.subject), 'and the daily email says the credit has run out');
  // credit back in the morning run: the day's email still says so
  at('2026-12-25T03:11:00Z'); mode = 'ok';
  x = await run('pre');
  at('2026-12-25T10:34:00Z');
  x = await run('close');
  ok(x.report.credit === 'back' && /working again/.test(x.report.email.text), 'credit back in the 8:41 run: the evening email still says it works again');
  ok(x.report.calls.requests != null, 'the report counts outside requests');
  ok(/FUND DESK/.test(x.report.email.text) && /SCORECARD/.test(x.report.email.text) && /READINESS SCORE/.test(x.report.email.text), 'the daily email has the fund desk and keeps its other sections');

  // ---------- the app's own rules, through the headless engine ----------
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fx2-')), ENGINE = path.join(__dirname, '..', 'tools', 'engine.js');
  const wr = (name, rows) => { const f = path.join(tmp, name + '.jsonl'); fs.writeFileSync(f, rows.map(([id, d]) => JSON.stringify({ id, data: d, version: 1 })).join('\n')); return f; };
  const eng = (now, files, out) => JSON.parse(execFileSync('node', [ENGINE, '--out', path.join(tmp, out), ...Object.entries(files).map(([c, f]) => c + '=' + f)], { env: { ...process.env, DEEPSTUDY_NOW: now }, encoding: 'utf8' }));
  const days = []; { const d = new RD('2026-10-01T06:00:00Z'); while (days.length < 60) { if (d.getUTCDay() % 6) days.push(d.toISOString().slice(0, 10)); d.setUTCDate(d.getUTCDate() + 1); } }
  const main = { name: 'BSE Ltd', ticker: 'BSE', symbol: 'BSE', exchange: 'NSE', index: 'Nifty 50', auto: { on: true, thr: '0.5', hz: '1w', iv: '35', crush: '30', cost: '0.1' } };
  // stock +1%/day, index +0.5%/day
  const quotes = days.map((d, i) => [d, { id: d, date: d, close: +(4000 * Math.pow(1.01, i)).toFixed(2), idx: +(25000 * Math.pow(1.005, i)).toFixed(2), src: 'task' }]);
  const N = (id, o) => [id, { headline: 'Headline ' + id + ' ' + Math.random().toString(36).slice(2, 8), category: 'volumes', summary: 'x', surprise: 'positive', expected: { dir: 'up', low: 3, high: 5, horizon: '1 week', conf: 'medium', why: 'x' }, status: 'new', hs: false, ...o }];
  const T = (id, newsId, date) => [id, { auto: true, newsId, date, at: days[0], made: days[0] + 'T00:00:00Z', status: 'open', sit: 'up', hz: '1w', thr: 0.5, late: false, cost: 0.1 }];
  const news = [
    N('aiOut', { date: days[30], fetched: days[29], actual: { m1: 9, m5: 9, m20: null, src: 'ai', confirmed: true } }), // AI-found, prices cover it
    N('aiNew', { date: days[59], fetched: days[58], actual: { m1: 9, m5: 9, m20: null, src: 'ai', confirmed: true } }), // AI-found, too recent for prices
    N('c1', { date: days[10], fetched: days[9] }), N('c2', { date: days[15], fetched: days[14] }), N('c3', { date: days[20], fetched: days[19] }),
    N('wk', { date: days[58], fetched: days[57], expected: { dir: 'down', low: -5, high: -2, horizon: '1 week', conf: 'low', why: 'x' } }), // only the next day is known
  ];
  const files = { 'stocks': wr('s', [['BSE', main]]), 'stocks/BSE/news': wr('n', news), 'stocks/BSE/quotes': wr('q', quotes), 'stocks/BSE/trades': wr('t', [T('ta', 'aiOut', days[30]), T('tn', 'aiNew', days[59])]) };
  const s1 = eng(days[59] + 'T11:00:00Z', files, 'o1');
  ok(!s1.pageErrors.length, 'no page errors ' + JSON.stringify(s1.pageErrors).slice(0, 200));
  const b = JSON.parse(fs.readFileSync(path.join(tmp, 'o1', 'backup-after.json'))).stocks.BSE;
  const n = id => b.news.find(z => z.id === id), t = id => b.trades.find(z => z.id === id);
  ok(n('aiOut').actual.src === 'csv' && Math.abs(n('aiOut').actual.m1 - 1) < 0.01, 'an AI-found outcome is replaced by exact prices once they cover the day');
  ok(t('ta').status === 'closed' && t('ta').vsIndex === true, 'that trade is scored on exact prices, versus the index');
  ok(t('tn').status === 'open', 'an AI-found outcome alone does not score a trade while exact prices can still come');
  ok(n('wk').mistake !== true, 'a 1-week forecast is not judged on the next-day move alone');
  const lg = b.main.learnLog[b.main.learnLog.length - 1];
  ok(lg && lg.aiN >= 3 && lg.aiScale < 0.8, 'AI size calibrated on the move versus the index (scale ' + (lg && lg.aiScale) + '; on plain moves it would be about 1.5)');

  // fund desk: size and probability are fixed when a fair trade is made; the tests are strict with a short record
  const wig = quotes.map(([d, q], i) => [d, { ...q, close: +(q.close * (1 + 0.02 * Math.sin(i * 2))).toFixed(2) }]);
  const win = (n, f) => Array.from({ length: n }, (_, i) => ['w' + i, { auto: true, newsId: 'z' + i, headline: 'h', date: days[i % 50], at: days[0], made: '2026-01-01T00:00:00Z', closed: days[Math.min(59, i % 50 + 5)], status: 'closed', sit: 'up', hz: '1w', thr: 0.5, v: 2 + (i % 3), move: f(i) + 0.1, pnl: f(i), win: f(i) > 0, p: 0.6, size: 5, risk: 0.25, late: false }]);
  const evs = [0, 6, 12, 18].map(i => ['v' + i, { date: days[i], title: 'Volumes ' + i, category: 'volumes', surprise: 'positive', m1: 3, m5: 6, m20: 8, src: 'manual' }]);
  const fnd = (name, trades) => { const o = eng(days[58] + 'T11:00:00Z', { 'stocks': wr(name + 's', [['BSE', main]]), 'stocks/BSE/news': wr(name + 'n', [N('fresh', { date: days[59], fetched: days[58] })]), 'stocks/BSE/quotes': wr(name + 'q', wig.slice(0, 59)), 'stocks/BSE/events': wr(name + 'e', evs), 'stocks/BSE/trades': wr(name + 't', trades) }, name); ok(!o.pageErrors.length, 'fund desk: no page errors ' + JSON.stringify(o.pageErrors).slice(0, 200)); return JSON.parse(fs.readFileSync(path.join(tmp, name, 'backup-after.json'))).stocks.BSE.trades.find(t => t.newsId === 'fresh'); };
  const f0 = fnd('f0', []), f1 = fnd('f1', win(40, i => (i % 5 < 3 ? 2 : -2.2))), f2 = fnd('f2', win(40, i => (i % 5 < 2 ? 2 : -2.2))), f3 = fnd('f3', win(25, () => -12));
  console.log('     sizes:', [f0, f1, f2, f3].map(t => JSON.stringify({ sit: t.sit, p: t.p, size: t.size, risk: t.risk })).join(' '));
  ok(f0.risk === 0.25 && f0.p >= 0.5 && f0.p <= 0.9 && f0.size > 0 && f0.size <= 20, 'learning size: 0.25% of the book at risk, with a probability');
  ok(f1.risk > 0.1 && f1.risk <= 1, 'a good record earns a quarter-Kelly size, never above 1%');
  ok(f2.risk === 0.1, 'a losing record gets the smallest size');
  ok(f3.risk === 0.1 || f3.risk === 0.125, 'a falling book cuts the size');

  // backtest: events one day apart, next day always -1% but the week always +5% (versus the index): trading the week,
  // it must learn the week (and only from weeks already over)
  const ev = days.slice(0, 40).map((d, i) => ['e' + i, { date: d, title: 'Event ' + i, category: 'volumes', surprise: 'positive', m1: -1, m5: 5, m20: 6, src: 'manual' }]);
  const fb = { 'stocks': wr('s2', [['BSE', main]]), 'stocks/BSE/events': wr('e2', ev) };
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const { JSDOM, VirtualConsole } = require('jsdom');
  const vc = new VirtualConsole();
  const dom = new JSDOM(html, { runScripts: 'dangerously', pretendToBeVisual: true, url: 'https://t.local/#brain', virtualConsole: vc, beforeParse(w) {
    const STORE = new Map(); STORE.set('stocks/BSE', main); ev.forEach(([id, d]) => STORE.set('stocks/BSE/events/' + id, d));
    const snap = (id, data) => ({ id, data: () => JSON.parse(JSON.stringify(data)), metadata: { fromCache: false } });
    const coll = p => ({ get: async () => ({ docs: [...STORE].filter(([k]) => k.startsWith(p + '/') && !k.slice(p.length + 1).includes('/')).map(([k, v]) => snap(k.slice(p.length + 1), v)), metadata: { fromCache: false } }) });
    w.claude = { use: async nm => nm === 'db' ? { collection: coll, doc: p => ({ set: async v => STORE.set(p, v), delete: async () => STORE.delete(p), collection: c => coll(p + '/' + c) }) } : null };
    w.confirm = () => true; w.alert = () => {}; w.scrollTo = () => {}; } });
  const w = dom.window; for (let i = 0; i < 80 && !(w.__deepstudy && w.__deepstudy.loaded()); i++) await new Promise(r => setTimeout(r, 50));
  w.document.querySelector('[data-act="bt"]').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise(r => setTimeout(r, 100));
  const bt = w.__deepstudy.state().stocks.BSE.main.bt;
  ok(bt && bt.rows.length && bt.rows.every(z => z.v > 0), 'backtest forecasts the week it trades (all ' + (bt && bt.rows.length) + ' forecasts positive)');
  ok(bt && bt.rows[0].date >= '2026-10-10', 'backtest learns only from weeks already over (first event 1 Oct, first forecast ' + (bt && bt.rows[0].date) + ')');
  w.location.hash = 'brain'; await new Promise(r => setTimeout(r, 50));
  ok(/Fund desk/.test(w.document.querySelector('#v-brain').textContent) && /Is it better than simple rules/.test(w.document.querySelector('#v-brain').textContent) && /Learning diary|How the app learns/.test(w.document.querySelector('#v-brain').textContent), 'the Fund desk is added and the older sections are still there');
  dom.window.close();

  console.log('\nERRORS:', errors.length); process.exit(errors.length ? 1 : 0);
})().catch(e => { console.log('CRASH', e); process.exit(1); });
