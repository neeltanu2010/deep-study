// "One price move counts once": a jump is given to the news that caused it and not to every item around it, trades start fresh at the
// next market open, late news can still be traded, overlapping trades do not count as separate proof, learning trades stay apart.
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'once-'));
  for (const f of ['worker', 'headless', 'app.gen']) {
    let t = fs.readFileSync(path.join(__dirname, '..', 'src', f + '.js'), 'utf8').replace(/from '\.\/(headless|app\.gen)\.js'/g, "from './$1.mjs'");
    if (f === 'app.gen') t = t.replace('const H=self.claude&&self.claude.hot;', 'globalThis.__X=c=>eval(c);const H=self.claude&&self.claude.hot;');
    fs.writeFileSync(path.join(dir, f + '.mjs'), t);
  }
  global.Date = class extends RD { constructor(...a) { if (a.length) super(...a); else super(RD.now() + OFF); } static now() { return RD.now() + OFF; } };
  const W = (await import(path.join(dir, 'worker.mjs'))).default, D1 = fakeD1();
  const env = { RETRY_MS: 1, ANTHROPIC_API_KEY: 'k', APP_PASSWORD: 'pw', DB: D1, ASSETS: { fetch: async () => new Response('x') } };
  const set = (p, data) => W.fetch(new Request('https://x.example/api/db', { method: 'POST', headers: { 'x-app-key': 'pw' }, body: JSON.stringify({ op: 'set', path: p, data }) }), env);
  // a stock that rises 0.2% every day with or without news, jumps 8% on 18 Dec 2026, and is shut on 25 Dec; index flat
  const HOL = ['2026-12-25'], px = {}, op = {}; { let p = 1000; for (let t = RD.UTC(2023, 0, 2); t <= RD.UTC(2027, 1, 26); t += 864e5) { const w = new RD(t).getUTCDay(), d = new RD(t).toISOString().slice(0, 10); if (!w || w === 6 || HOL.includes(d)) continue; op[d] = +(p * (d === '2026-12-18' ? 1.05 : 1.001)).toFixed(4); p *= d === '2026-12-18' ? 1.08 : 1.002; px[d] = +p.toFixed(4); } }
  const DAYS = Object.keys(px); let news = [], bump = {};
  global.fetch = async (u, o) => {
    u = String(u);
    if (u.includes('finance.yahoo')) { const dd = DAYS.filter(d => d <= new Date().toISOString().slice(0, 10)), I = u.includes('NSEI'); return new Response(JSON.stringify({ chart: { result: [{ meta: { gmtoffset: 19800 }, timestamp: dd.map(d => RD.parse(d + 'T03:45:00Z') / 1000), indicators: { quote: [{ open: dd.map(d => (I ? 25000 : op[d])), close: dd.map(d => (I ? 25000 : (bump[d] || px[d]))) }] } }] } })); }
    if (!u.includes('anthropic')) return new Response('', { status: 404 });
    const p = JSON.stringify(JSON.parse(o.body).messages);
    return new Response(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(p.includes('sharp equity research analyst') && p.includes('about BSE Ltd') ? { items: news } : {}) }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
  };
  const run = async m => { const r = await (await W.fetch(new Request('https://x.example/api/run?mode=' + m, { method: 'POST', headers: { 'x-app-key': 'pw' } }), env)).json(); if (r.error) errors.push('run: ' + r.error); return r; };
  const docs = p => D1.raw.prepare('SELECT data FROM docs WHERE parent = ?').all(p).map(r => JSON.parse(r.data));
  const T = h => docs('stocks/BSE/trades').find(t => t.headline.startsWith(h));
  const item = (published, time, headline, category, low, high, surprise = 'positive') => ({ published, time, headline, category, summary: 's', surprise, expected: { dir: low + high > 0 ? 'up' : low + high < 0 ? 'down' : 'flat', low, high, horizon: '1 week', conf: 'high', why: '' }, source: 'https://x.in/1' });
  const ev = (id, date, title, category, surprise) => set('stocks/BSE/events/' + id, { id, date, title, category, surprise });

  // ---------- 1. learning: one jump, many items around it ----------
  at('2027-02-10T10:34:00Z');
  await set('stocks/BSE', { name: 'BSE Ltd', ticker: 'BSE', symbol: 'BSE', index: 'Nifty 50', studyWeek: '2027-02-10', auto: { on: true, thr: '1.5', hz: '1w', iv: '35', crush: '30', cost: '0.1' } });
  await ev('a', '2026-12-14', 'Broker keeps its rating on the exchange', 'rating', 'neutral');
  await ev('b', '2026-12-15', 'Inflation eases a little in November', 'inflation', 'neutral');
  await ev('c', '2026-12-17', 'Court hears a plea about derivatives', 'regulatory', 'neutral');
  await ev('fee', '2026-12-18', 'BSE raises options fees by nine percent', 'guidance', 'positive');
  await ev('fee2', '2026-12-18', 'BSE raises its options fees by nine percent from January', 'guidance', 'positive');
  await ev('d', '2026-12-21', 'New director takes charge at the exchange', 'mgmt', 'neutral');
  await run('close');
  const val = c => globalThis.__X(`(()=>{const s=ST.stocks.BSE;return ${c}})()`), c5 = id => val(`mvS(s,s.events.find(e=>e.id==='${id}'),5)`);
  const rows = docs('stocks/BSE/series').find(x => x.id === 'stock').rows; ok(rows.at(-1).length === 3 && rows.at(-1)[2] === +op[rows.at(-1)[0]].toFixed(2), 'the price history now keeps opening prices too');
  const all = ['a', 'b', 'c', 'fee', 'fee2', 'd'].map(c5), i0 = DAYS.indexOf('2026-12-14'), i1 = DAYS.indexOf('2026-12-28'); // last day any of them is still fresh
  const real = (px[DAYS[i1]] / px[DAYS[i0 - 1]] - 1) * 100; console.log('     credits', all.map(v => v.toFixed(2)).join(' '), '| real move', real.toFixed(2));
  ok(all.reduce((a, b) => a + b, 0) <= real + 0.01, 'all items together never get more than the price really moved');
  ok(c5('fee') > 6 && ['a', 'b', 'c', 'd'].every(k => Math.abs(c5(k)) < 1.2), 'the jump goes to the news of that day, the items around it get almost nothing');
  ok(Math.min(c5('fee'), c5('fee2')) === 0, 'a repeat of the same story gets nothing');
  await ev('quiet', '2026-10-05', 'A quiet day with a small notice', 'other', 'neutral'); await run('close');
  ok(Math.abs(c5('quiet')) < 0.4 && val(`s.events.find(e=>e.id==='quiet').a5`) > 0.9, 'a price that just drifts up without news teaches almost nothing (' + c5('quiet').toFixed(2) + '% instead of ' + val(`s.events.find(e=>e.id==='quiet').a5`).toFixed(2) + '%)');
  ok(val(`dayShares(s).sh.size`) >= 7 && val(`Object.keys(brain(s).N).some(k=>k.startsWith('run:'))`) === false, 'a price rise before the news is no cue of its own');

  // ---------- 2. late news: a fresh entry at the next open ----------
  D1.raw.exec('DELETE FROM docs'); D1.raw.exec("DELETE FROM config WHERE k='lock'");
  at('2026-12-08T10:34:00Z'); // Tuesday 4:04 pm
  await set('stocks/BSE', { name: 'BSE Ltd', ticker: 'BSE', symbol: 'BSE', index: 'Nifty 50', studyWeek: '2026-12-08', auto: { on: true, thr: '1.5', hz: '1w', iv: '35', crush: '30', cost: '0.1' } });
  news = [item('2026-12-08', '10:00', 'SEBI allows weekly contracts for exchanges', 'sebi', 4, 8), item('2026-11-20', '10:00', 'Old circular about margins found again', 'regulatory', 5, 9)];
  await run('close'); let t = T('SEBI allows');
  ok(t && t.le && !t.late && t.lateN === 1 && t.ent === '2026-12-09' && t.sit === 'up', 'news found late still gets a trade, at the next market open');
  ok(t && t.full > 5 && t.v < t.full && t.v > 3 && Math.abs(t.own) < 0.5, `only what is left counts: expected ${t && t.full}%, own move so far ${t && t.own}%, left ${t && (+t.v).toFixed(2)}%`);
  const o = T('Old circular'); ok(o && o.old && o.late && o.sit === 'skip', 'news the market already had for weeks is used for learning only');
  at('2026-12-15T10:34:00Z'); news = []; await run('close'); t = T('SEBI allows');
  const want = (px['2026-12-15'] / op['2026-12-09'] - 1) * 100;
  ok(t.status === 'closed' && t.from === '2026-12-09' && t.to === '2026-12-15' && t.how === 'open' && Math.abs(t.move - want) < 0.02, 'the result runs from the opening price after the decision to the close of the 5th day (' + (t.move && t.move.toFixed(2)) + '%)');
  ok(Math.abs(t.pnl - (t.move - 0.1)) < 0.01, 'after costs');

  // the same news, but the price has already made the move by itself: nothing left, no trade
  at('2026-12-18T10:34:00Z'); news = [item('2026-12-18', '09:30', 'BSE lifts options fees for next year', 'guidance', 5, 7)]; await run('close'); t = T('BSE lifts');
  ok(t && t.le && t.own > 6 && (t.sit === 'skip' || t.learn), 'when the news has already used up its move there is no normal trade (own move ' + (t && t.own) + '%)');
  // the next item is NOT punished for that jump: the jump belongs to the other news
  at('2026-12-21T03:11:00Z'); news = [item('2026-12-21', '07:30', 'Exchange wins approval for a new index product', 'sebi', 4, 8)]; await run('pre'); t = T('Exchange wins');
  ok(t && !t.le && t.sit === 'up' && t.ent === '2026-12-21' && t.v > 3 && !/priced in|already ran/.test(val(`beforeText(s.trades.find(z=>z.id==='${t.id}'))`)), 'a new item after a big jump is judged on its own news and still traded');
  ok(t.parts.find(p => /AI/.test(p.name)).w > 0.5, 'its memory does not outvote the news estimate on a kind of news it has hardly seen');
  // market shut on 25 Dec: news of that day is not late on the 26th
  at('2026-12-24T15:00:00Z'); await run('close'); at('2026-12-25T10:34:00Z'); news = [item('2026-12-24', '20:00', 'Parliament panel backs longer trading hours', 'policy', 4, 8)]; await run('close'); t = T('Parliament');
  ok(t && !t.late && !t.le && t.ent === '2026-12-28', 'a market holiday does not make news late (entry ' + (t && t.ent) + ')');

  // ---------- 3. small learning trades ----------
  at('2027-01-05T03:11:00Z'); news = [item('2027-01-05', '07:00', 'Broker slightly raises its volume forecast', 'rating', 0.4, 2.2, 'neutral'), item('2027-01-05', '07:10', 'Minor change in the settlement calendar', 'other', 0.3, 2.1, 'neutral')];
  await run('pre'); const L = docs('stocks/BSE/trades').filter(z => z.ent === '2027-01-05');
  console.log('     ' + L.map(z => `${z.headline.slice(0, 20)} v ${(+z.v).toFixed(2)} ${z.sit} learn:${!!z.learn}`).join(' | '));
  ok(L.length === 2 && L.filter(z => z.learn).length === 1 && L.filter(z => z.sit !== 'skip').length === 1, 'a day with only weak signals gives one small learning trade, not two');
  const l = L.find(z => z.learn); ok(l && l.hz === '1w' && l.size === 0 && Math.abs(l.v) >= 0.5 && Math.abs(l.v) < 1.5, 'it is held for one week and takes no money from the paper book');
  at('2027-01-12T10:34:00Z'); news = []; await run('close'); const l2 = docs('stocks/BSE/trades').find(z => z.id === l.id);
  ok(l2.status === 'closed' && l2.cf, 'it is scored like the others');
  ok(val(`fairClosed(s,true).some(z=>z.id==='${l.id}')`) && !val(`fairClosed(s).some(z=>z.id==='${l.id}')`) && val(`readyScore(s).trades`) === val(`fairClosed(s).length`), 'it teaches, but is kept out of the win rate, the tests and the readiness score');
  ok(val(`winRates(s).find(z=>/learning/.test(z.name)).n`) >= 1 && val(`winRates(s).find(z=>/Late/.test(z.name)).n`) >= 1, 'learning trades and late entries have their own win rates');

  // ---------- 4. overlapping trades are not separate proof ----------
  const mk = (n, step, hz) => JSON.stringify(Array.from({ length: n }, (_, i) => ({ hz, ent: DAYS[600 + i * step] })));
  const n1 = val(`sepCount(s,${mk(20, 1, '1w')})`), n2 = val(`sepCount(s,${mk(20, 6, '1w')})`), n3 = val(`sepCount(s,${mk(20, 1, '1m')})`);
  ok(n1 >= 4 && n1 <= 6 && n2 === 20 && n3 < 3.5, `20 trades on 20 days in a row are worth ${n1} separate ones (${n3} when held for a month); 20 trades that do not overlap are worth ${n2}`);
  console.log('ERRORS:', errors.length); if (errors.length) { console.log(errors.join('\n')); process.exit(1); } process.exit(0);
})().catch(e => { console.log('CRASH', e); process.exit(1); });
