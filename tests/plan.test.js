// The work that the owner's Claude plan does for the app: past events (5 years, half a year at a time), prepared answers used first and
// every day, the argue-against check that comes with the news, no false alarms when only the API is empty, and the filings feed.
const fs = require('fs'), path = require('path'), os = require('os');
const { DatabaseSync } = require('node:sqlite');
let errors = []; const ok = (c, m) => { if (!c) { errors.push(m); console.log('FAIL', m); } else console.log('ok  ', m); };
function fakeD1() {
  const db = new DatabaseSync(':memory:');
  const stmt = (sql, args = []) => ({ bind: (...a) => stmt(sql, a), run: async () => { const r = db.prepare(sql).run(...args); return { success: true, meta: { changes: Number(r.changes) } }; }, all: async () => ({ results: db.prepare(sql).all(...args).map(r => ({ ...r })) }), first: async () => { const r = db.prepare(sql).get(...args); return r ? { ...r } : null; }, _x: () => db.prepare(sql).run(...args) });
  return { prepare: sql => stmt(sql), batch: async list => { db.exec('BEGIN'); try { list.forEach(s => s._x()); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; } return list.map(() => ({ success: true })); }, raw: db };
}
const RD = Date; let OFF = 0; const at = iso => { OFF = RD.parse(iso) - RD.now(); };
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-'));
  for (const f of ['worker', 'headless', 'app.gen']) {
    let t = fs.readFileSync(path.join(__dirname, '..', 'src', f + '.js'), 'utf8').replace(/from '\.\/(headless|app\.gen)\.js'/g, "from './$1.mjs'");
    if (f === 'app.gen') t = t.replace('const H=self.claude&&self.claude.hot;', 'globalThis.__X=c=>eval(c);const H=self.claude&&self.claude.hot;');
    fs.writeFileSync(path.join(dir, f + '.mjs'), t);
  }
  global.Date = class extends RD { constructor(...a) { if (a.length) super(...a); else super(RD.now() + OFF); } static now() { return RD.now() + OFF; } };
  const M = await import(path.join(dir, 'worker.mjs')), W = M.default, D1 = fakeD1();
  const env = { RETRY_MS: 1, ANTHROPIC_API_KEY: 'k', APP_PASSWORD: 'pw', DB: D1, ASSETS: { fetch: async () => new Response('x') } };
  const set = (p, data) => W.fetch(new Request('https://x.example/api/db', { method: 'POST', headers: { 'x-app-key': 'pw' }, body: JSON.stringify({ op: 'set', path: p, data }) }), env);
  const px = {}; { let p = 1000, i = 0; for (let t = RD.UTC(2021, 11, 24); t <= RD.UTC(2027, 1, 26); t += 864e5) { const w = new RD(t).getUTCDay(), d = new RD(t).toISOString().slice(0, 10); if (!w || w === 6) continue; p *= 1 + 0.02 * Math.sin(i++ * 1.7); px[d] = +p.toFixed(2); } }
  const DAYS = Object.keys(px); let feed = '', apiNews = null, api = 0; const prompts = [];
  global.fetch = async (u, o) => {
    u = String(u);
    if (u.includes('finance.yahoo')) { const dd = DAYS.filter(d => d <= new Date().toISOString().slice(0, 10)), I = u.includes('NSEI'), v = dd.map(d => (I ? 25000 : px[d])); return new Response(JSON.stringify({ chart: { result: [{ meta: { gmtoffset: 19800 }, timestamp: dd.map(d => RD.parse(d + 'T03:45:00Z') / 1000), indicators: { quote: [{ open: v, close: v }] } }] } })); }
    if (u.includes('Online_announcements')) return feed ? new Response(feed) : new Response('', { status: 503 });
    if (!u.includes('anthropic')) return new Response('', { status: 404 });
    api++; prompts.push(JSON.stringify(JSON.parse(o.body).messages));
    return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.' } }), { status: 400 });
  };
  const run = async m => (await W.fetch(new Request('https://x.example/api/run?mode=' + m, { method: 'POST', headers: { 'x-app-key': 'pw' } }), env)).json();
  const st = new Map(), R = new M.Runner({ storage: { get: async k => st.get(k), put: async (k, v) => { st.set(k, v); }, delete: async k => { st.delete(k); }, setAlarm: async () => {} } }, env);
  const asks = async () => { await R.fetch(new Request('https://r/run?mode=feeds')); return D1.raw.prepare('SELECT k, slot, prompt FROM asks').all(); };
  const say = (k, o, h = 0.2) => D1.raw.prepare('INSERT OR REPLACE INTO answers (k, at, data, used) VALUES (?, ?, ?, NULL)').run(k, new Date(Date.now() - h * 3600e3).toISOString(), JSON.stringify(o));
  const docs = p => D1.raw.prepare('SELECT data FROM docs WHERE parent = ?').all(p).map(r => JSON.parse(r.data)), doc = p => JSON.parse(D1.raw.prepare('SELECT data FROM docs WHERE path = ?').get(p).data);
  const used = k => D1.raw.prepare('SELECT used FROM answers WHERE k = ?').get(k).used;

  at('2026-12-28T02:00:00Z');
  await set('stocks/BSE', { name: 'BSE Ltd', ticker: 'BSE', symbol: 'BSE', index: 'Nifty 50', created: '2026-12-20', studyWeek: '2026-12-22', newsAt: '', auto: { on: true, thr: '1.5', hz: '1w', iv: '35', crush: '30', cost: '0.1' } });
  for (let i = 0; i < 90; i++) await set('stocks/BSE/news/a' + String(i).padStart(3, '0'), { id: 'a' + String(i).padStart(3, '0'), headline: `Saved story number ${i} zq${i}`, date: DAYS[DAYS.indexOf('2026-08-03') + i], fetched: DAYS[DAYS.indexOf('2026-08-03') + i], fetchedAt: DAYS[DAYS.indexOf('2026-08-03') + i] + 'T03:11:00Z', hs: false, category: 'other', surprise: 'neutral', status: 'new', expected: { dir: 'flat', low: -1, high: 1, horizon: '1 week' } });
  say('peers', { items: [] }); say('news', { items: [] }); await run('pre'); // loads the price history

  // 1. the questions for the plan
  let q = await asks(); const hist = q.filter(x => x.k.startsWith('study:hist:'));
  ok(hist.length === 10 && hist.some(x => x.k === 'study:hist:2022H1') && hist.some(x => x.k === 'study:hist:2026H2'), 'five years of past events are asked, half a year at a time (' + hist.length + ' questions)');
  ok(hist.every(x => x.slot === 'close' && /NOT by how the share price moved/.test(x.prompt) && /bad news as carefully/.test(x.prompt)), 'they are chosen without looking at the price, bad news too');
  const nq = q.find(x => x.k === 'news').prompt; ok(/zq89\b/.test(nq) && /zq31\b/.test(nq) && !/zq1\n/.test(nq), 'Claude is told the newest saved news, not the oldest');
  ok(/risk officer/.test(nq) && /"against"/.test(nq), 'the news question also asks for the case against');

  // 2. the answers are used in the next run, whatever its kind, with no API call
  say('study:hist:2024H2', { events: [{ date: '2024-10-01', title: 'SEBI limits weekly expiries to one per exchange', category: 'sebi', surprise: 'negative', surpriseSize: 2, numbers: null, summary: 's', source: 'https://x.in/1' }, { date: '2024-11-12', title: 'Quarter profit nearly triples', category: 'results', surprise: 'positive', numbers: { what: 'profit', actual: 346, expected: 300 }, summary: 's', source: 'https://x.in/2' }, { date: '2023-01-02', title: 'Wrong year item', category: 'other', surprise: 'neutral' }] }, 24 * 10);
  say('news', { items: [{ published: '2026-12-28', time: '07:00', headline: 'SEBI plans tighter margin rule for index options', category: 'sebi', summary: 's', surprise: 'negative', expected: { dir: 'down', low: -8, high: -4, horizon: '1 week', conf: 'high', why: '' }, against: { p: 0.4, why: 'A consultation paper often changes.' }, source: 'https://x.in/3' }] });
  const n0 = api; let r = await run('pre'); const ev = docs('stocks/BSE/events');
  ok(r.ok && ev.some(e => /weekly expiries/.test(e.title) && e.a5 != null && e.hist) && ev.some(e => /triples/.test(e.title) && e.sp && e.sp.pct === 15.3) && !ev.some(e => /Wrong year/.test(e.title)), 'past events are saved with their real price moves, items outside the half-year are refused');
  ok(doc('stocks/BSE').histP['2024H2'].n === 2 && used('study:hist:2024H2') && !(await asks()).some(x => x.k === 'study:hist:2024H2'), 'that half-year is done and not asked again');
  const t = docs('stocks/BSE/trades').find(z => /tighter margin/.test(z.headline));
  ok(t && t.sit === 'down' && t.red && t.red.p === 0.4 && /consultation/.test(t.red.why), 'the trade carries the case against it, before the market opens');
  ok(!(r.report.errors || []).some(e => /credit/i.test(e)) && api - n0 === 0, 'no API call and no false alarm in a run that the plan covered');

  // 3. a prepared lesson is used even when it is not the first in line; an empty API is a note, not a problem, while the plan answers
  for (const [id, d] of [['m1', '2026-12-01'], ['m2', '2026-12-02'], ['m3', '2026-12-03'], ['m4', '2026-12-04']]) await set('stocks/BSE/news/' + id, { id, headline: 'Mistake ' + id, date: d, fetched: d, fetchedAt: d + 'T03:00:00Z', hs: true, category: 'other', surprise: 'neutral', status: 'saved', mistake: true, lesson: '', expected: { dir: 'down', low: -9, high: -8, horizon: '1 week' }, actual: { m1: 5, m5: 9, m20: 9, a1: 5, a5: 9, a20: 9, src: 'manual' } });
  at('2026-12-28T10:34:00Z'); say('news', { items: [] }); say('lesson:m1', { why: 'It was already known.', lesson: 'Check the date first' }, 72); r = await run('close');
  ok(docs('stocks/BSE/news').find(z => z.id === 'm1').lesson === 'Check the date first', 'a prepared lesson from three days ago is used, also when newer mistakes wait');
  ok(r.ok && !(r.report.errors || []).some(e => /credit/i.test(e)) && (r.report.notes || []).some(e => /credit/i.test(e)), 'an empty API account is only a note while the plan answers');
  at('2026-12-29T10:34:00Z'); r = await run('close'); ok((r.report.errors || []).some(e => /^news:.*credit/i.test(e)), 'but missing news is still a problem of the day');
  at('2027-01-08T10:34:00Z'); D1.raw.exec("UPDATE answers SET at = '2026-12-28T00:00:00Z'"); r = await run('close'); ok((r.report.errors || []).length >= 1, 'and when the plan stops answering, the credit warning comes back');

  // 4. the quiz works in two steps with the plan
  await set('stocks/BSE', { ...doc('stocks/BSE'), dossier: Object.fromEntries(globalThis.__X('DOS').map(([k]) => [k, { text: 'x'.repeat(200), at: '2027-01-01' }])), studyNotes: Object.fromEntries(globalThis.__X('manualTasks()').map(z => [z.id, { text: 'y'.repeat(150), at: '2027-01-01' }])) });
  at('2027-01-11T10:34:00Z'); const qs = [0, 1, 2, 3, 0].map((a, i) => ({ q: 'Q' + i, options: ['a', 'b', 'c', 'd'], answer: a }));
  q = await asks(); ok(q.some(x => x.k === 'study:quiz:'), 'the quiz questions are asked first');
  say('news', { items: [] }); say('study:quiz:', { questions: qs }); await run('close'); ok(doc('stocks/BSE').quizQ && !(doc('stocks/BSE').quiz || []).length, 'the questions are kept until the answers can come');
  q = await asks(); ok(q.some(x => x.k === 'study:quizans:' && /Q3/.test(x.prompt)) && !q.some(x => x.k === 'study:quiz:'), 'then the answers are asked, from the notes only');
  say('news', { items: [] }); say('study:quizans:', { answers: [0, 1, 2, 3, 1] }); await run('close'); const m = doc('stocks/BSE'); ok(m.quiz.length === 1 && m.quiz[0].score === 4 && !m.quizQ, 'and the score is saved (4 of 5)');

  // 5. filings: found by title or by file name, fund price notices left out, a hole in the feed is noticed
  const it = (title, desc, date, link) => `<item><title>${title}</title><link>${link}</link><description>${desc}</description><pubDate>${date}</pubDate></item>`;
  at('2027-01-12T05:00:00Z'); feed = '<rss>' + it('BSE Limited', 'BSE Limited has informed the Exchange about Board Meeting', '12-Jan-2027 10:01:00', 'https://nsearchives.nseindia.com/corporate/xyz.pdf') + it('Bombay Stock Exchange', 'Monthly business update', '12-Jan-2027 09:30:00', 'https://nsearchives.nseindia.in/corporate/BSE1_12012027093000_NSEIntimation.pdf') + it('Angel One Asset Management Company Limited', 'Net Asset Value of Angel One Nifty 50 ETF', '12-Jan-2027 09:00:00', 'https://nsearchives.nseindia.com/corporate/a.pdf') + it('Other Limited', 'About BSE Limited listing', '12-Jan-2027 00:20:00', 'https://nsearchives.nseindia.com/corporate/OTHER_12012027.pdf') + '</rss>';
  await R.fetch(new Request('https://r/run?mode=feeds')); const F = D1.raw.prepare('SELECT sym, title FROM filings').all(), log = () => JSON.parse(D1.raw.prepare("SELECT v FROM config WHERE k = 'feed_log'").get().v);
  ok(F.length === 2 && F.every(x => x.sym === 'BSE'), 'BSE filings are found by company name and by file name; fund price notices and other companies are left out');
  ok(!log().gap && /2027-01-12/.test(log().lastBse), 'the log shows the last BSE filing');
  at('2027-01-13T05:00:00Z'); feed = '<rss>' + it('Other Limited', 'x', '13-Jan-2027 10:00:00', 'https://nsearchives.nseindia.com/corporate/b.pdf') + '</rss>'; await R.fetch(new Request('https://r/run?mode=feeds'));
  ok(log().gap && log().gap.from.startsWith('2027-01-12') && log().gap.to === '2027-01-13 10:00', 'a hole in the feed is noticed');
  console.log('ERRORS:', errors.length); if (errors.length) { console.log(errors.join('\n')); process.exit(1); } process.exit(0);
})().catch(e => { console.log('CRASH', e); process.exit(1); });
