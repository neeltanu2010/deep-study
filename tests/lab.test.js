// Tests the 7 additions: real option prices (NSE file), practice stocks, official filings, results-day playbook,
// exit rules, market mood, and big trade rehearsals. All outside services are faked; the clock is moved day by day.
const fs = require('fs'), path = require('path'), os = require('os'), { execFileSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
let errors = []; const ok = (c, m) => { if (!c) { errors.push(m); console.log('FAIL', m); } else console.log('ok  ', m); };
function fakeD1() {
  const db = new DatabaseSync(':memory:');
  const stmt = (sql, args = []) => ({ bind: (...a) => stmt(sql, a), run: async () => { const r = db.prepare(sql).run(...args); return { success: true, meta: { changes: r.changes } }; }, all: async () => ({ results: db.prepare(sql).all(...args).map(r => ({ ...r })) }), first: async () => { const r = db.prepare(sql).get(...args); return r ? { ...r } : null; }, _x: () => db.prepare(sql).run(...args) });
  return { prepare: sql => stmt(sql), batch: async list => { db.exec('BEGIN'); try { list.forEach(s => s._x()); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; } return list.map(() => ({ success: true })); }, raw: db };
}
const RD = Date; let OFF = 0; const at = iso => { OFF = RD.parse(iso) - RD.now(); };
const iso = t => new RD(t).toISOString().slice(0, 10);
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-'));
  for (const f of ['worker', 'headless', 'app.gen']) fs.writeFileSync(path.join(dir, f + '.mjs'), fs.readFileSync(path.join(__dirname, '..', 'src', f + '.js'), 'utf8').replace(/from '\.\/(headless|app\.gen)\.js'/g, "from './$1.mjs'"));
  global.Date = class extends RD { constructor(...a) { if (a.length) super(...a); else super(RD.now() + OFF); } static now() { return RD.now() + OFF; } };
  const mod = await import(path.join(dir, 'worker.mjs')), W = mod.default;
  const objs = {}, D1 = fakeD1(), AR = fakeD1();
  const env = { RETRY_MS: 1, ANTHROPIC_API_KEY: 'k', APP_PASSWORD: 'pw', DB: D1, ARCHIVE: AR, ASSETS: { fetch: async () => new Response('x') } };
  env.RUNNER = { idFromName: n => n, get: id => { if (!objs[id]) { const m = new Map(); let al = null; objs[id] = { al: () => al, job: () => m.get('job'), r: new mod.Runner({ storage: { put: async (k, v) => m.set(k, v), get: async k => m.get(k), delete: async k => m.delete(k), setAlarm: async t => { al = t; } } }, env) }; } return { fetch: u => objs[id].r.fetch(new Request(u)) }; } };
  // market days and prices: 2025-01 to 2027-01; the stock rises 0.6% a day from 4 Jan 2027, wiggles before
  const days = [], px = {}, ix = {}; { let p = 4000, q = 25000; for (let t = RD.UTC(2025, 0, 1); t < RD.UTC(2027, 1, 1); t += 864e5) { const w = new RD(t).getUTCDay(), d = iso(t); if (w === 0 || w === 6) continue; p *= d >= '2027-01-04' ? 1.006 : 1 + 0.012 * Math.sin(days.length * 1.7); q *= 1 + 0.004 * Math.sin(days.length) + 0.0008; days.push(d); px[d] = +p.toFixed(2); ix[d] = +q.toFixed(2); } }
  const opt = (S, K, T, c) => Math.max(1, (c ? S - K : K - S) > 0 ? Math.abs(S - K) + S * 0.02 : S * 0.045 * Math.exp(-Math.abs(S - K) / (S * 0.05)));
  let nseMode = 'ok', asked = [];
  const bhav = d => {
    const h = 'TradDt,BizDt,Sgmt,Src,FinInstrmTp,FinInstrmId,ISIN,TckrSymb,SctySrs,XpryDt,FininstrmActlXpryDt,StrkPric,OptnTp,FinInstrmNm,OpnPric,HghPric,LwPric,ClsPric,LastPric,PrvsClsgPric,UndrlygPric,SttlmPric,OpnIntrst,ChngInOpnIntrst,TtlTradgVol,TtlTrfVal,TtlNbOfTxsExctd,SsnId,NewBrdLotQty,Rmks';
    const L = [h], S = px[d], i = days.indexOf(d), O = px[days[i - 1]] * 1.001;
    for (const sym of ['BSE', 'RELIANCE', 'MCX']) for (const x of ['2026-12-29', '2027-01-25', '2027-02-23', '2027-03-30'].filter(x => x >= d)) for (let k = Math.round(S * 0.6 / 100) * 100; k <= S * 1.4; k += 100) for (const t of ['CE', 'PE']) L.push([d, d, 'FO', 'NSE', 'STO', 1, '', sym, '', x, x, k + '.00', t, 'n', opt(O, k, 1, t === 'CE').toFixed(2), 0, 0, opt(S, k, 1, t === 'CE').toFixed(2), 0, 0, S, opt(S, k, 1, t === 'CE').toFixed(2), 100000 - Math.abs(k - S), 0, Math.abs(k / S - 1) < 0.15 ? 50 : 0, 0, 0, 'F1', 200, ''].join(','));
    const f = path.join(dir, 'b.csv'), z = path.join(dir, 'b.zip'); fs.writeFileSync(f, L.join('\r\n')); try { fs.unlinkSync(z); } catch (e) {} execFileSync('zip', ['-qj', z, f]); return fs.readFileSync(z);
  };
  let ask = {}; const prompts = [], tools = [], mails = [];
  global.fetch = async (u, o) => {
    u = String(u);
    if (u.includes('api.resend.com')) { mails.push(JSON.parse(o.body)); return new Response('{"id":"1"}'); }
    if (u.includes('BhavCopy')) { const m = u.match(/_(\d{4})(\d\d)(\d\d)_F/), d = `${m[1]}-${m[2]}-${m[3]}`; asked.push(d); if (nseMode === 'blocked') return new Response('no', { status: 403 }); return px[d] && d !== '2026-12-25' ? new Response(bhav(d)) : new Response('', { status: 404 }); }
    if (u.includes('Online_announcements')) return new Response('<rss><channel><item><title>BSE Limited</title><link>https://nsearchives.nseindia.com/a.pdf</link><description>BSE Limited has informed the Exchange about monthly business update &amp; volumes |SUBJECT: Updates</description><pubDate>04-Jan-2027 18:05:00</pubDate></item><item><title>Other Limited</title><link/><description>x</description><pubDate>04-Jan-2027 18:05:00</pubDate></item></channel></rss>');
    if (u.includes('sebirss')) return new Response('<rss><channel><item><title><![CDATA[Circular on index derivatives expiry]]></title><link>https://www.sebi.gov.in/c.html</link><pubDate>04 Jan, 2027 +0530</pubDate></item><item><title>Order in the matter of X</title><link>https://www.sebi.gov.in/o.html</link><pubDate>04 Jan, 2027 +0530</pubDate></item></channel></rss>');
    if (u.includes('finance.yahoo')) { const s = u.includes('NSEI') ? ix : px, now = iso(Date.now() + 5.5 * 3600e3), dd = days.filter(d => d <= now); return new Response(JSON.stringify({ chart: { result: [{ meta: { gmtoffset: 19800 }, timestamp: dd.map(d => RD.parse(d + 'T03:45:00Z') / 1000), indicators: { quote: [{ close: dd.map(d => s[d]) }] } }] } })); }
    const b = JSON.parse(o.body), p = JSON.stringify(b.messages); prompts.push(p); tools.push([p.slice(0, 60), b.tools]); let out = {};
    for (const [re, v] of Object.entries(ask)) if (p.includes(re)) out = v;
    return new Response(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(out) }], stop_reason: 'end_turn' }));
  };
  const run = async m => (await W.fetch(new Request('https://x.example/api/run?wait=1&mode=' + m, { method: 'POST', headers: { 'x-app-key': 'pw' } }), env)).json();
  const doc = p => { const r = D1.raw.prepare('SELECT data FROM docs WHERE path = ?').get(p); return r ? JSON.parse(r.data) : null; };
  const all = p => D1.raw.prepare('SELECT data FROM docs WHERE parent = ?').all(p).map(r => JSON.parse(r.data));
  at('2027-01-01T18:17:00Z');
  await W.fetch(new Request('https://x.example/api/db', { method: 'POST', headers: { 'x-app-key': 'pw' }, body: JSON.stringify({ op: 'list', parent: 'stocks' }) }), env);
  const put = (p, d) => D1.raw.prepare('INSERT INTO docs (path,parent,data,at) VALUES (?,?,?,?)').run(p, p.slice(0, p.lastIndexOf('/')), JSON.stringify(d), 'x');
  put('stocks/BSE', { name: 'BSE Ltd', ticker: 'BSE', symbol: 'BSE', index: 'Nifty 50', auto: { on: true, thr: '0.1', hz: '1w' }, plan: { maxLoss: '60000' } });
  days.filter((d, i) => i > 60 && i % 9 === 0 && d < '2026-11-20').forEach((d, i) => put('stocks/BSE/events/e' + i, { date: d, title: 'Event number ' + i, category: 'volumes', surprise: 'positive', src: '' }));
  D1.raw.prepare("INSERT INTO config (k,v) VALUES ('resend_key','rk'),('mail_to','me@example.com'),('mail_from','DS <d@example.com>')").run();

  // 1. nightly: starts the options job and the filings job by themselves
  let w = null; await W.scheduled({ cron: '17 18 * * *', scheduledTime: Date.now() }, env, { waitUntil: x => { w = x; } }); await w;
  ok(objs.options && objs.options.al() && objs.feeds && objs.feeds.al(), 'the night job starts the option-price job and the filings job');
  await objs.options.r.alarm();
  let ch = D1.raw.prepare("SELECT * FROM chain WHERE sym='BSE' ORDER BY day").all(), last = ch[ch.length - 1];
  ok(ch.length >= 13 && last.day === '2027-01-01' && last.spot === px['2027-01-01'] && last.lot === 200, 'real option prices saved: ' + ch.length + ' days, newest ' + last.day);
  ok(last.iv > 20 && last.iv < 90 && last.pcr > 0 && JSON.parse(last.data).every(r => r[0] >= last.day && Math.abs(r[2] / last.spot - 1) <= 0.25), 'implied volatility worked out from the prices (' + last.iv + '%)');
  ok(!D1.raw.prepare("SELECT 1 FROM chain WHERE sym='RELIANCE'").get() && AR.raw.prepare('SELECT COUNT(*) n FROM chain').get().n >= ch.length, 'only tracked stocks are kept, with a copy in the archive');
  asked = []; await env.RUNNER.get('options').fetch('https://runner/start?mode=options'); await objs.options.r.alarm();
  ok(!asked.some(d => ch.map(x => x.day).includes(d)) && D1.raw.prepare("SELECT COUNT(*) n FROM chain WHERE sym='BSE'").get().n > ch.length, 'the next night only fetches missing days and goes further back');
  nseMode = 'blocked'; at('2027-01-04T18:17:00Z'); await env.RUNNER.get('options').fetch('https://runner/start?mode=options'); await objs.options.r.alarm();
  ok(/403/.test(JSON.parse(D1.raw.prepare("SELECT v FROM config WHERE k='opt_feed'").get().v).error), 'if NSE refuses, the reason is recorded and nothing breaks'); nseMode = 'ok';
  // 3. filings
  await env.RUNNER.get('feeds').fetch('https://runner/start?mode=feeds'); await objs.feeds.r.alarm(); const fl = D1.raw.prepare('SELECT sym, at, title FROM filings').all();
  ok(fl.length === 2 && fl.some(f => f.sym === 'BSE' && f.at === '2027-01-04 18:05' && /update & volumes/.test(f.title)) && fl.some(f => f.sym === 'SEBI' && f.at === '2027-01-04'), 'only BSE and market-rule filings are kept, with their time');
  ok(objs.feeds.al() > Date.now() + 7e6 && objs.feeds.job().mode === 'feeds', 'the filings job sets itself again for 2 hours later');

  // evening of 4 Jan: news that reacts on 5 Jan
  ask = { 'latest news and updates': { items: [{ published: '2027-01-04', time: '18:05', headline: 'BSE December volumes hit a record', category: 'volumes', summary: 'x', surprise: 'positive', expected: { dir: 'up', low: 12, high: 16, horizon: '1 week', conf: 'high', why: 'x' }, source: 'https://e.com/a' }] },
    'each of these Indian companies': { items: [{ symbol: 'MCX', published: '2027-01-04', time: '18:00', headline: 'MCX turnover jumps', category: 'volumes', surprise: 'positive', expected: { dir: 'up', low: 3, high: 6, horizon: '1 week', conf: 'medium' }, source: 'https://e.com/m' }, { symbol: 'TCS', headline: 'not tracked', published: '2027-01-04' }] },
    'scheduled events': { events: [{ date: '2027-01-12', name: 'Q3 results', category: 'results', why: 'x', confirmed: true }] },
    'Write a playbook with three cases': { expected: 'Profit of Rs 500 crore', watch: 'options premium', cases: [{ k: 'good', trigger: 'above 550', low: 0.3, high: 6, plan: 'hold the spread' }, { k: 'normal', trigger: 'near 500', low: -1, high: 0.2, plan: 'stand aside' }, { k: 'bad', trigger: 'below 450', low: -8, high: -1, plan: 'close' }] } };
  at('2027-01-04T18:30:00Z'); let r = await run('close');
  ok(r.ok && !(r.report.errors || []).filter(e => /practice|real options|playbook|exit/.test(e)).length, 'the run finished with all new steps ' + JSON.stringify(r.report.errors).slice(0, 200));
  ok(prompts.some(p => /latest news and updates/.test(p) && /Official filings already published/.test(p) && /monthly business update/.test(p)), 'official filings are given to the news step as facts');
  ok(['MCX', 'CDSL', 'ANGELONE'].every(k => (doc('stocks/' + k) || {}).peer) && all('stocks/MCX/trades').length === 1 && !doc('stocks/TCS'), 'practice stocks added, with their own paper trade');
  ok(r.report.stocks.length === 1 && r.report.stocks[0].id === 'BSE', 'BSE stays the only main stock in the report');
  let m = doc('stocks/BSE');
  ok(m.playbooks.length === 1 && m.playbooks[0].cases.length === 3 && m.playbooks[0].implied > 0, 'playbook written before the result, with the move options price in (' + (m.playbooks[0] || {}).implied + '%)');
  ok(m.exits && m.exits.n >= 20 && m.exits.rows.length === 12 && m.exits.rows.every(x => x.avg != null), 'exit rules tested on ' + (m.exits && m.exits.n) + ' past trades');
  ok(m.optMkt && m.optMkt.iv && m.optMkt.ex.length, 'the app shows the real option market');
  let t = all('stocks/BSE/trades').find(x => /record/.test(x.headline));
  ok(t.sit === 'up' && t.ivSrc === 'nse' && t.mkt && t.p >= 0.6 && !t.real, 'the new trade uses real implied volatility and notes the market mood (' + (t.mkt && t.mkt.trend + ', ' + t.mkt.vol) + ')');
  ok(/REAL OPTION PRICES/.test(mails[mails.length - 1].text) && /RESULTS-DAY PLAYBOOK/.test(mails[mails.length - 1].text) && /PRACTICE STOCKS/.test(mails[mails.length - 1].text) && /OFFICIAL FILINGS/.test(mails[mails.length - 1].text), 'the daily email shows the new parts');
  // the days after: prices arrive every night, trades are followed at real prices
  ask = {}; for (const d of days.filter(d => d >= '2027-01-05' && d <= '2027-01-20')) {
    at(d + 'T18:17:00Z'); await env.RUNNER.get('options').fetch('https://runner/start?mode=options'); await objs.options.r.alarm();
    at(d + 'T18:40:00Z'); r = await run('close'); if (d === '2027-01-05') { t = all('stocks/BSE/trades').find(x => /record/.test(x.headline)); const first = t.real; ok(first && first.legs && first.day === '2027-01-05' && first.legs[0].in > 0 && first.marks.length === 1, 'the option strategy is bought at the real opening prices of the reaction day'); }
  }
  t = all('stocks/BSE/trades').find(x => /record/.test(x.headline)); m = doc('stocks/BSE');
  ok(t.real.ret != null && t.real.marks.length === 5, 'closed after the same 5 trading days at real prices: ' + t.real.ret + '% on the premium');
  ok(t.status === 'closed' && t.optReal && t.cf[t.strat.k] === t.real.ret, 'the strategy ranking learns from the real result');
  const R = t.reh; ok(R && R.lots >= 1 && R.lots * R.lot * R.net <= 60000 && R.legs.length === 2 && R.ret != null && Math.abs(R.pnl - (R.out - R.net) * R.lot * R.lots) < 1, 'rehearsal: ' + (R && R.lots) + ' lots, at most Rs ' + Math.round(R.lots * R.lot * R.net) + ' at risk (limit 60,000), result Rs ' + R.pnl);
  m.playbooks[0] && put('stocks/BSE/events/res', { date: '2027-01-12', title: 'Q3 results', category: 'results', surprise: 'positive', src: '' });
  at('2027-01-21T10:34:00Z'); await run('close'); m = doc('stocks/BSE');
  ok(m.playbooks[0].result && m.playbooks[0].result.k === 'good', 'playbook checked after the result: next day ' + (m.playbooks[0].result || {}).m1 + '%, the good case');
  ok(tools.some(([p, tl]) => /official monthly numbers/.test(p) && tl && tl[0].allowed_domains.includes('bseindia.com')), 'monthly volumes are searched on official sites only');
  ok(all('stocks/MCX/trades')[0].status === 'closed', 'the practice trade is scored with its own prices');
  { const wr = (await run('close')).report, x = wr.stocks[0].lab.wins, g = n => x.find(z => z.name === n); ok(g('BSE paper trades').n === 1 && g('BSE and practice together').n === 2 && g('BSE options at real prices').win === 0 && g('BSE options at real prices').loss === 1 && /CUMULATIVE WIN RATE/.test(wr.email.text) && /0% \(0 won, 1 lost\)/.test(wr.email.text), 'cumulative win rate counts wins and losses, in the app and the email: ' + JSON.stringify(x.map(z => z.rate))); }
  // owner's request flag starts a data job from the status page, and only a data job
  D1.raw.prepare("INSERT OR REPLACE INTO config (k,v) VALUES ('job_request','close')").run(); const n0 = D1.raw.prepare('SELECT COUNT(*) n FROM runs').get().n;
  let st = await (await W.fetch(new Request('https://x.example/api/status'), env)).json(); ok(st.feeds.options.days > 10 && D1.raw.prepare('SELECT COUNT(*) n FROM runs').get().n === n0, 'status shows the feeds and never starts a trading run');
  // ---------- learning links ----------
  const fresh = async (docs, extra) => { D1.raw.exec("DELETE FROM docs; DELETE FROM config WHERE k = 'lock'"); prompts.length = 0; for (const [p, d] of Object.entries(docs)) put(p, d); ask = extra || {}; at('2027-01-04T18:45:00Z'); const x = await run('close'); return { x, t: all('stocks/BSE/trades').find(z => /record/.test(z.headline)), news: prompts.find(z => /latest news and updates/.test(z)), play: prompts.find(z => /Write a playbook/.test(z)) }; };
  const NEWS = { 'latest news and updates': { items: [{ published: '2027-01-04', time: '18:05', headline: 'BSE December volumes hit a record', category: 'volumes', summary: 'x', surprise: 'positive', expected: { dir: 'up', low: 5, high: 9, horizon: '1 week', conf: 'high', why: 'x' }, source: 'https://e.com/a' }] }, 'risk officer of a fund': { p: 0.3, why: 'already priced in' } };
  const base = { name: 'BSE Ltd', ticker: 'BSE', symbol: 'BSE', index: 'Nifty 50', auto: { on: true, thr: '0.5', hz: '1w' } };
  const hist = (n, hit, p, red) => Object.fromEntries(Array.from({ length: n }, (_, i) => { const d = days[days.indexOf('2026-06-01') + i], w = hit(i); return ['stocks/BSE/trades/h' + i, { auto: true, newsId: 'q' + i, headline: 'h', date: d, closed: d, at: '2026-01-01', made: '2026-01-01T00:00:00Z', status: 'closed', sit: 'up', hz: '1w', thr: 1, v: 2, move: w ? 2 : -2, pnl: w ? 1.9 : -2.1, win: w, p, size: 5, risk: 0.25, late: false, ...(red ? { red: { p: red(i), why: 'x' } } : {}) }]; }));
  const lesson = (i, c, d, act) => ({ headline: 'old ' + i, category: c, date: d, fetched: d, status: 'saved', hs: false, mistake: true, lesson: 'Rule ' + ['alpha apple', 'bravo banana', 'charlie cherry', 'delta damson', 'echo elder', 'foxtrot fig', 'golf grape'][i] + ' matters', expected: { dir: 'up', low: 1, high: 2, horizon: '1 week' }, actual: { m1: act, m5: act, m20: act, a1: act, a5: act, a20: act, src: 'manual' } });
  const a = await fresh({ 'stocks/BSE': { ...base, dossier: { bear: { text: 'Bear case fact: SEBI could cut weekly expiries, which would hurt fee income a lot in one year.' } }, studyNotes: { b4: { text: '- a\n- So what: each extra trade is almost pure profit', at: '2027-01-01' } }, calendar: [{ date: '2027-01-12', name: 'Q3 results', category: 'results' }], calAt: '2027-01-04', playbooks: [{ id: 'p', name: 'Q2 results', date: '2026-10-20', at: '2026-10-12', implied: 5, cases: [{ k: 'good', low: 2, high: 6, plan: 'x' }, { k: 'normal', low: -2, high: 2, plan: 'x' }, { k: 'bad', low: -7, high: -2, plan: 'x' }], result: { m1: 9.5, k: null, surprise: 'positive' } }] },
    ...Object.fromEntries(['results', 'rbi', 'volumes', 'volumes', 'volumes', 'volumes', 'volumes'].map((c, i) => ['stocks/BSE/news/l' + i, lesson(i, c, days[days.indexOf('2026-08-03') + i * 9], i === 0 ? -9 : -3)])),
    'stocks/MCX': { name: 'MCX', ticker: 'MCX', symbol: 'MCX', index: 'Nifty 50', peer: true }, 'stocks/MCX/news/m1': { ...lesson(0, 'sebi', '2026-11-03', -4), lesson: 'Margin circulars hit brokers first' }, 'stocks/MCX/news/m2': { ...lesson(1, 'sebi', '2026-11-04', -4), lesson: '' } }, { ...NEWS, 'was wrong': { why: 'It was priced in.', lesson: 'Check open interest before margin news' } });
  ok(/Bear case fact/.test(a.news) && /almost pure profit/.test(a.news), 'link 1: study notes are used when judging news');
  ok(/alpha apple/.test(a.news) && /golf grape/.test(a.news), 'link 6: an old lesson about another kind of news is not forgotten');
  ok(/learned on MCX\] Margin circulars/.test(a.news) && doc('stocks/MCX/news/m2').lesson === 'Check open interest before margin news', 'link 3: practice mistakes become lessons, and BSE uses them');
  ok(a.play && /next day 9.5% \(outside all three cases/.test(a.play), 'link 4: the next playbook sees how the last one did');
  ok(a.t.p === a.t.p0 && !a.t.red.cut, 'with a short record nothing is corrected yet');
  const b = await fresh({ 'stocks/BSE': base, ...hist(40, i => i % 2 === 0, 0.8) }, NEWS);
  ok(b.t.p < b.t.p0 - 0.05 && b.t.p >= 0.5, 'link 2: too sure in the past, so less sure now (' + b.t.p0 + ' becomes ' + b.t.p + ')');
  const c = await fresh({ 'stocks/BSE': base, ...hist(30, i => i % 2 === 0, 0.7, i => (i % 2 === 0 ? 0.7 : 0.3)) }, NEWS), d = await fresh({ 'stocks/BSE': base, ...hist(30, i => i % 2 === 0, 0.7, i => (i % 2 === 0 ? 0.3 : 0.7)) }, NEWS);
  ok(c.t.red.cut === true && !d.t.red.cut && Math.abs(c.t.risk - d.t.risk / 2) < 0.002 && c.t.sit === 'up', 'link 5: the red team halves a bet only when it has been the better judge (' + d.t.risk + ' to ' + c.t.risk + ')');
  ok(/Learning links working/.test(c.x.report.email.text), 'the email says which learning links are working');
  // ---------- one day's move is shared, repeats count once (the real case of 18 Dec 2026) ----------
  { const E = (title, category, surprise, low, high, d = '2026-12-18') => ({ date: d, title, category, surprise, expLow: low, expHigh: high, m1: 9.2, m5: 9.2, m20: 9.2, src: 'manual' });
    const docs = { 'stocks/BSE': base, 'stocks/BSE/events/fee': E('BSE raises Sensex and Bankex options fees from Jan 1, 2027', 'other', 'positive', -3, 4), 'stocks/BSE/events/tgt': E('Brokerages raise BSE targets to 5,000+', 'other', 'positive', 0, 5), 'stocks/BSE/events/dir1': E('Shareholders ratify new Executive Director for a BSE business vertical', 'mgmt', 'neutral', -0.5, 0.5), 'stocks/BSE/events/dir2': E('Shareholders approve Ashutosh Singh as BSE Executive Director', 'mgmt', 'neutral', -1, 1),
      'stocks/BSE/events/q1': E('Q2 FY27 profit up 45% on year, down 7% on quarter', 'results', 'neutral', -2, 5, '2026-11-05'), 'stocks/BSE/events/q2': E('BSE Q2 FY27 profit up 45% YoY to 809 crore, down 7% QoQ', 'results', 'neutral', -1, 5, '2026-11-05') };
    const top3 = x => Object.fromEntries((x.report.stocks[0].learnToday || {}).top || []);
    const g = await fresh(docs, { 'caused that day': { shares: [{ i: 1, share: 0.1 }, { i: 2, share: 0.8 }], other: 0.1, cause: 'fee rise' } });
    const J = prompts.find(p => /caused that day/.test(p)) || '';
    ok(/fees from Jan 1/.test(J) && (J.match(/Executive Director/g) || []).length === 1, 'the app looks up what really moved a big day, and repeated news is asked once');
    const cs = doc('stocks/BSE').causes['2026-12-18']; ok(cs && cs.ids.fee === 0.8 && Object.values(cs.ids).filter(v => v === 0).length === 1, 'most of the move goes to the real cause, none to the director approval');
    ok(g.x.report.stocks[0].learnToday.events === 3, 'it learns from the 3 items that mattered, not all 6 (' + g.x.report.stocks[0].learnToday.events + ')');
    const f = await fresh({ ...docs, 'stocks/BSE': { ...base, causes: { '2026-12-18': { ids: { fee: 0.8, tgt: 0.1 } }, '2026-11-05': { ids: { q1: 1 } } } } }, { 'latest news and updates': { items: [{ published: '2027-01-04', time: '18:05', headline: 'BSE unveils new trading holiday list', category: 'mgmt', surprise: 'neutral', expected: { dir: 'flat', low: 0, high: 0, horizon: '1 week' } }, { published: '2027-01-04', time: '18:05', headline: 'Quarterly profit beats estimates by 20%', category: 'results', surprise: 'positive', expected: { dir: 'up', low: 4, high: 8, horizon: '1 week' } }, { published: '2027-01-04', time: '18:05', headline: 'BSE profit beats street estimates by 20% in quarter', category: 'results', surprise: 'positive', expected: { dir: 'up', low: 4, high: 8, horizon: '1 week' } }] } });
    const tr = all('stocks/BSE/trades'), z = tr.filter(t => !t.same && t.sit !== 'skip'); ok(tr.length === 2 && z.length === 1 && /profit/.test(z[0].headline) && z[0].sit === 'up', 'repeated news is saved once, and the important item gets the day\'s one counted trade'); }
  console.log('\nERRORS:', errors.length); process.exit(errors.length ? 1 : 0);
})().catch(e => { console.log('CRASH', e); process.exit(1); });
