// Tests what the app knows BEFORE the news: the price run-up (no look-ahead, against the index), the size of the surprise
// in numbers, the saved analyst numbers in the question to Claude, and whether options are worth their price.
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-'));
  for (const f of ['worker', 'headless', 'app.gen']) {
    let t = fs.readFileSync(path.join(__dirname, '..', 'src', f + '.js'), 'utf8').replace(/from '\.\/(headless|app\.gen)\.js'/g, "from './$1.mjs'");
    if (f === 'app.gen') t = t.replace('const H=self.claude&&self.claude.hot;', 'globalThis.__t={runUp,fillBefore,readSp,surpSize,cuesOf,analystText,checkDeal,beforeText,rowsFor,ST,normStock,predict,bump:()=>{EVV++}};const H=self.claude&&self.claude.hot;');
    fs.writeFileSync(path.join(dir, f + '.mjs'), t);
  }
  global.Date = class extends RD { constructor(...a) { if (a.length) super(...a); else super(RD.now() + OFF); } static now() { return RD.now() + OFF; } };
  const W = (await import(path.join(dir, 'worker.mjs'))).default, D1 = fakeD1();
  const env = { RETRY_MS: 1, ANTHROPIC_API_KEY: 'k', APP_PASSWORD: 'pw', DB: D1, ASSETS: { fetch: async () => new Response('x') } };
  const set = (p, data) => W.fetch(new Request('https://x.example/api/db', { method: 'POST', headers: { 'x-app-key': 'pw' }, body: JSON.stringify({ op: 'set', path: p, data }) }), env);
  // stock +0.6% a day for the last 40 days before 22 Dec 2026, index flat
  const px = {}; { let p = 3000; for (let t = RD.UTC(2025, 0, 1); t <= RD.UTC(2026, 11, 31); t += 864e5) { const w = new RD(t).getUTCDay(), d = new RD(t).toISOString().slice(0, 10); if (!w || w === 6) continue; p *= d >= '2026-10-26' ? 1.006 : 1; px[d] = +p.toFixed(2); } }
  let yahoo = 0, news = []; const prompts = [];
  global.fetch = async (u, o) => {
    u = String(u);
    if (u.includes('finance.yahoo')) { yahoo++; const dd = Object.keys(px).filter(d => d <= new Date().toISOString().slice(0, 10)); return new Response(JSON.stringify({ chart: { result: [{ meta: { gmtoffset: 19800 }, timestamp: dd.map(d => RD.parse(d + 'T03:45:00Z') / 1000), indicators: { quote: [{ close: dd.map(d => (u.includes('NSEI') ? 25000 : px[d])) }] } }] } })); }
    if (!u.includes('anthropic')) return new Response('', { status: 404 });
    const p = JSON.stringify(JSON.parse(o.body).messages); prompts.push(p);
    let out = {}; if (p.includes('sharp equity research analyst') && p.includes('about BSE Ltd')) out = { items: news }; if (p.includes('beat or missed what analysts')) out = { items: [{ i: 1, surpriseSize: 2, numbers: { what: 'profit', actual: 90, expected: 100 } }] };
    return new Response(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(out) }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
  };
  const run = async m => (await W.fetch(new Request('https://x.example/api/run?mode=' + m, { method: 'POST', headers: { 'x-app-key': 'pw' } }), env)).json();
  const docs = p => D1.raw.prepare('SELECT data FROM docs WHERE parent = ?').all(p).map(r => JSON.parse(r.data));

  at('2026-12-22T03:11:00Z'); // 8:41 am, before the open
  await set('stocks/BSE', { name: 'BSE Ltd', ticker: 'BSE', symbol: 'BSE', index: 'Nifty 50', studyWeek: '' });
  await set('stocks/BSE/snaps/a', { id: 'a', at: '2026-12-10T10:00:00Z', asOf: '2026-12-10', atmIv: 34, consensus: { period: 'Q3 FY27', pat: '₹820 cr' } });
  await set('stocks/BSE/snaps/b', { id: 'b', at: '2026-12-21T10:00:00Z', asOf: '2026-12-21', atmIv: 34, consensus: { period: 'Q3 FY27', pat: '', revenue: '' } });
  await set('stocks/BSE/events/r1', { id: 'r1', date: '2026-11-05', title: 'Q2 result', category: 'results', surprise: 'negative' });
  news = [{ published: '2026-12-22', time: '07:30', headline: 'BSE profit jumps far above estimates', category: 'results', summary: 's', surprise: 'positive', surpriseSize: '3', numbers: { what: 'net profit, ₹ crore', actual: 1000, expected: 800 }, expected: { dir: 'up', low: 2, high: 5, horizon: '1 week', conf: 'high', why: '' }, source: 'https://x.in/1' },
    { published: '2026-12-22', time: '07:40', headline: 'SEBI eases rule for exchanges today', category: 'sebi', summary: 's', surprise: 'positive', surpriseSize: 1, numbers: { what: 'x', actual: null, expected: null }, expected: { dir: 'up', low: 0, high: 2, horizon: '1 week', conf: 'low', why: '' }, source: 'https://x.in/2' }];
  let r = await run('pre'); ok(r.ok, 'the morning run finished');
  ok(yahoo >= 2, 'the morning run fetches the price history when it is missing');
  const N = docs('stocks/BSE/news'), a = N.find(n => /profit/.test(n.headline)), b = N.find(n => /SEBI/.test(n.headline));
  const days = Object.keys(px).filter(d => d < '2026-12-22'), want = (px[days.at(-1)] / px[days.at(-21)] - 1) * 100;
  ok(a && Math.abs(a.pre20 - want) < 0.05 && a.preDay === '2026-12-21', 'a new item gets the run-up up to the last close before it (' + (a && a.pre20) + '%)');
  ok(a && Math.abs(a.pre20x - want) < 0.05, 'the run-up is measured against the index');
  ok(a && a.sp && a.sp.pct === 25 && b && !b.sp && b.sz === 1, 'surprise in numbers is worked out by the app (+25%), and left empty when no number exists');
  const T = docs('stocks/BSE/trades').find(t => t.newsId === a.id);
  ok(T && T.pre20x === a.pre20x && T.sp.pct === 25 && T.deal && T.deal.imp > 4 && T.deal.imp < 6, 'the paper trade keeps what was known and the move options price in (±' + (T && T.deal && T.deal.imp) + '%)');
  const q = prompts.find(p => p.includes('about BSE Ltd'));
  ok(q.includes('₹820 cr') && q.includes('Price before the news'), 'the news question carries the last good analyst numbers, even after an empty look-up, and the run-up');
  await run('pre'); const y0 = yahoo; await run('pre'); ok(yahoo === y0, 'the price history is not fetched again when it is up to date (practice stocks included)');

  const X = globalThis.__t, s = X.ST.stocks.BSE;
  const c = X.cuesOf(a); ok(['rs:hot|positive', 'size:big|positive'].every(k => c.includes(k)) && !c.includes('run:hot'), 'a live item carries the same cues as past events, and a price rise alone is no cue: ' + c.filter(k => /^(run|rs|size)/.test(k)).join(', '));
  ok(X.cuesOf(b).includes('size:small|positive'), 'a rule change without numbers uses the AI\'s mark');
  // no look-ahead: changing every price from the reaction day on must change nothing
  const u1 = JSON.stringify(X.runUp(s, '2026-12-01')); s.series.stock.rows.forEach(z => { if (z[0] >= '2026-12-01') z[1] *= 3; }); X.bump(); ok(JSON.stringify(X.runUp(s, '2026-12-01')) === u1 && u1 !== 'null', 'prices from the reaction day on do not touch the run-up');
  // NSE's closing prices stand in when there is no long history
  s.series.iv = { id: 'iv', rows: days.slice(-60).map(d => [d, 34, px[d]]) }; delete s.series.stock; X.bump();
  const u2 = X.runUp(s, '2026-12-22'); ok(u2 && Math.abs(u2.r - want) < 0.05, 'NSE option-file closes fill in when the price history is missing');
  ok(X.readSp({ actual: 1000, expected: 80 }) === null && X.readSp({ actual: 5, expected: 0 }) === null, 'a unit mix-up or a zero expectation is dropped');
  ok(X.surpSize({ surprise: 'negative', sp: { pct: 12 }, sz: 1 }) === 'small', 'numbers that disagree with the label are not used for the size');
  const deal = (v, iv, k) => { const t = { sit: v > 0 ? 'up' : 'down', v, hz: '1w', iv, ivSrc: 'nse', crush: 30, strat: { k, src: 'rules' } }; X.checkDeal(t); return t; };
  let t = deal(1.6, 34, 'lco'); ok(t.strat && t.strat.k === 'bcs' && t.strat.src === 'price', 'an overpriced option is swapped for the best-priced one');
  t = deal(1.5, 60, 'bcs'); ok(!t.strat && t.deal.none, 'no option trade when every choice costs too much');
  t = deal(5, 34, 'bcs'); ok(t.strat.src === 'rules', 'a good price leaves the choice alone');
  t = deal(-5, 34, 'bps'); ok(t.strat && t.deal.ev.bps > 0, 'it works for falls too');

  at('2026-12-22T10:34:00Z'); r = await run('close');
  const e = docs('stocks/BSE/events').find(x => x.id === 'r1'); ok(r.ok && e.sp && e.sp.pct === -10 && e.spAt, 'past results get their real size of surprise in the weekly study');
  ok(e.pre20x != null, 'past events get the run-up against the index');
  console.log('ERRORS:', errors.length); process.exit(errors.length ? 1 : 0);
})().catch(e => { console.log('ERRORS: 1', e); process.exit(1); });
