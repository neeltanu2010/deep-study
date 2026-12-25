// Tests the automatic runs inside the Worker (no screen): pre-market and after-close runs on a copy of real data,
// with a fake Claude API and a fake email service; checks saving, decisions, the email report, and CPU time.
const fs = require('fs'), path = require('path'), os = require('os');
const { DatabaseSync } = require('node:sqlite');
let errors = []; const num = v => (v == null || v === '' ? null : +v); const ok = (c, m) => { if (!c) { errors.push(m); console.log('FAIL', m); } else console.log('ok  ', m); };
function fakeD1() {
  const db = new DatabaseSync(':memory:');
  const stmt = (sql, args = []) => ({ bind: (...a) => stmt(sql, a), run: async () => { db.prepare(sql).run(...args); return { success: true }; }, all: async () => ({ results: db.prepare(sql).all(...args).map(r => ({ ...r })) }), first: async () => { const r = db.prepare(sql).get(...args); return r ? { ...r } : null; }, _x: () => db.prepare(sql).run(...args) });
  return { prepare: sql => stmt(sql), batch: async list => { db.exec('BEGIN'); try { list.forEach(s => s._x()); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; } return list.map(() => ({ success: true })); }, raw: db };
}
// ESM copy of the Worker files (the repo's .js files are loaded as CommonJS by Node otherwise)
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-'));
for (const f of ['worker', 'headless', 'app.gen']) fs.writeFileSync(path.join(dir, f + '.mjs'), fs.readFileSync(path.join(__dirname, '..', 'src', f + '.js'), 'utf8').replace(/from '\.\/(headless|app\.gen)\.js'/g, "from './$1.mjs'"));

// the Worker's copy of the app must match the page
{ const { execFileSync } = require('child_process'); const g = path.join(__dirname, '..', 'src', 'app.gen.js'); const before = fs.readFileSync(g, 'utf8'); execFileSync('node', [path.join(__dirname, '..', 'tools', 'gen-core.js')]); ok(fs.readFileSync(g, 'utf8') === before, 'src/app.gen.js is up to date with public/index.html'); }
const realDir = process.env.REALDATA || '/home/claude/realdata';
const D = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
(async () => {
  const W = (await import(path.join(dir, 'worker.mjs'))).default;
  const D1 = fakeD1(); const env = { RETRY_MS: 1, ANTHROPIC_API_KEY: 'k', APP_PASSWORD: 'pw', DB: D1, ASSETS: { fetch: async () => new Response('asset') } };
  // seed: stock + real collections if present, else a small made-up set
  await W.fetch(new Request('https://x.example/api/db', { method: 'POST', headers: { 'x-app-key': 'pw' }, body: JSON.stringify({ op: 'list', parent: 'stocks' }) }), env);
  const put = (p, d) => D1.raw.prepare('INSERT OR REPLACE INTO docs (path,parent,data,at) VALUES (?,?,?,?)').run(p, p.slice(0, p.lastIndexOf('/')), JSON.stringify(d), 'x');
  let seeded = 0;
  if (fs.existsSync(path.join(realDir, 'stocks.jsonl'))) {
    for (const c of ['stocks', 'news', 'events', 'trades', 'quotes']) {
      const f = path.join(realDir, c + '.jsonl'); if (!fs.existsSync(f)) continue;
      for (const l of fs.readFileSync(f, 'utf8').split('\n')) { if (!l.trim()) continue; const o = JSON.parse(l); const id = o.id || (o.data && o.data.id); if (!id) continue; put(c === 'stocks' ? 'stocks/' + id : 'stocks/BSE/' + c + '/' + id, o.data); seeded++; }
    }
  } else put('stocks/BSE', { name: 'BSE Ltd', ticker: 'BSE', symbol: 'BSE', exchange: 'NSE', index: 'Nifty 50' });
  console.log('seeded docs:', seeded);

  const calls = [], mails = [], yahoo = [];
  global.fetch = async (u, o) => {
    if (String(u).includes('api.resend.com')) { mails.push(JSON.parse(o.body)); return new Response(JSON.stringify({ id: 'm1' }), { status: 200 }); }
    if (String(u).includes('finance.yahoo.com')) {
      const base = Date.UTC(2022, 0, 3) / 1000, ts = [], close = []; let p = 1000, d = 0;
      for (let i = 0; i < 1300; i++) { const t = base + (i + Math.floor(i / 5) * 2) * 86400; ts.push(t - 19800 + 9 * 3600); p *= 1 + Math.sin(i) * 0.01 + 0.001; close.push(+p.toFixed(2)); }
      const k = (String(u).includes('NSEI') ? 25700 : 4317) / close[close.length - 1]; for (let i = 0; i < close.length; i++) close[i] = +(close[i] * k).toFixed(2);
      yahoo.push(String(u));
      return new Response(JSON.stringify({ chart: { result: [{ meta: { gmtoffset: 19800 }, timestamp: ts, indicators: { quote: [{ close }] } }] } }), { status: 200 });
    }
    const b = JSON.parse(o.body); const p = JSON.stringify(b.messages); calls.push(p.slice(0, 80));
    let out = {};
    const note = '- ' + 'Fact with numbers for the task. '.repeat(6) + '\n- So what: it matters.';
    if (/deep research dossier/.test(p)) out = { text: note, sources: ['https://example.com/d'] };
    else if (/Study task:/.test(p)) out = { text: note, sources: ['https://example.com/n'] };
    else if (/write an investment plan/.test(p)) out = { thesis: 'It is the second exchange and is gaining options share with high margins.', variant: 'The market thinks share gains will reverse, but fee parity and volumes say they hold for now.', kill: 'Options share below 20%; SEBI cuts weekly expiries; margins fall below 50%', premortem: 'SEBI cut expiries, NSE won back share, and the high valuation fell to a lower multiple as growth slowed.' };
    else if (/bear, base and bull/.test(p)) out = { bear: 5, base: 15, bull: 25, text: note };
    else if (/official monthly numbers/.test(p)) out = { kpis: [{ name: 'Monthly: equity cash turnover per day (₹ cr)', values: [{ q: 'Oct 2026', v: 8000 }, { q: 'Nov 2026', v: 8500 }] }] };
    else if (/last 6 quarters/.test(p)) out = { kpis: [{ name: 'EBITDA margin (%)', values: [{ q: 'Q1 FY27', v: 60 }, { q: 'Q2 FY27', v: 62 }, { q: 'Q3 FY27', v: 64 }] }, { name: 'Equity cash ADTV (₹ cr)', values: [{ q: 'Q1 FY27', v: 9000 }, { q: 'Q2 FY27', v: 9500 }, { q: 'Q3 FY27', v: 9800 }] }] };
    else if (/important news items between/.test(p)) out = { events: [{ date: '2026-05-08', title: 'BSE Q4 FY26 results beat estimates on options revenue', category: 'results', surprise: 'positive', summary: 'Profit up 40%.' }, { date: '2026-02-06', title: 'BSE Q3 FY26 results miss on costs', category: 'results', surprise: 'negative', summary: 'Costs rose.' }] };
    else if (/multiple-choice questions/.test(p)) out = { questions: [0, 1, 2, 3, 4].map(i => ({ q: 'Question ' + i, options: ['a', 'b', 'c', 'd'], answer: i % 4 })) };
    else if (/Answer these questions using ONLY/.test(p)) out = { answers: [0, 1, 2, 3, 0] };
    else if (/official daily closing prices/.test(p)) out = { stock: [{ date: D, close: 4400 }], index: [{ date: D, close: 26000 }] };
    else if (/each of these Indian companies/.test(p)) out = { items: [{ symbol: 'MCX', published: D, time: '18:00', headline: 'MCX monthly turnover jumps 30%', category: 'volumes', summary: 'x', surprise: 'positive', expected: { dir: 'up', low: 2, high: 5, horizon: '1 week', conf: 'medium', why: 'x' }, source: 'https://example.com/m' }] };
    else if (/risk officer of a fund/.test(p)) out = { p: 0.45, why: 'x' };
    else if (/latest news and updates/.test(p)) out = { items: [{ published: D, time: '18:30', headline: (global.HEADLINE || 'SEBI board clears new expiry rules'), category: 'sebi', summary: 'x', surprise: 'positive', expected: { dir: 'up', low: 2, high: 5, horizon: '1 week', conf: 'medium', why: 'x' }, threat: '', source: 'https://example.com/a' }] };
    else if (/current market expectations/.test(p)) out = { asOf: D, price: 4400, atmIv: 48, mood: 'optimistic', nextEvent: { name: 'Q3 results', date: '2027-01-30' } };
    else if (/scheduled events/.test(p)) out = { events: [{ date: '2027-01-30', name: 'Q3 results', category: 'results', why: 'x', confirmed: true }] };
    else if (/macro factor/.test(p)) out = { factors: [], sector: [], summary: 'Neutral.' };
    else if (/reacted to this news/.test(p)) out = { m1: 1, m5: null, m20: null, confirmed: false };
    else if (/was wrong/.test(p)) out = { why: 'The market focused on volumes.', lesson: 'Volume news matters more than headlines.' };
    return new Response(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(out) }], stop_reason: 'end_turn' }), { status: 200 });
  };
  const run = async mode => { const r = await W.fetch(new Request('https://x.example/api/run?mode=' + mode, { method: 'POST', headers: { 'x-app-key': 'pw' } }), env); return r.json(); };

  // after-close run
  const c0 = process.cpuUsage(); let t0 = Date.now();
  let r = await run('close');
  const cpu = process.cpuUsage(c0); console.log('close run: wall', Date.now() - t0, 'ms, cpu', Math.round((cpu.user + cpu.system) / 1000), 'ms (includes the fake services)');
  ok(r.ok, 'after-close run finished: ' + (r.report && (r.report.error || (r.report.errors || []).join('; ')) || ''));
  ok(!(r.report.errors || []).length, 'no step failed');
  const s = r.report.stocks && r.report.stocks[0];
  ok(s && s.newNews.length === 1 && s.newNews[0].date > D, 'evening news saved with the next trading day as reaction day');
  ok(s && s.opened.length === 1 && s.opened[0].counted, 'paper trade made before the market could react (counted)');
  const docs = D1.raw.prepare("SELECT path FROM docs").all().map(x => x.path);
  ok(s.close && s.close.date <= D && (docs.includes('stocks/BSE/quotes/' + D) || docs.includes('stocks/BSE/series/stock')), 'latest close known (from the price history, or the AI price search as backup): ' + (s.close && s.close.date));
  ok(docs.some(p => p.startsWith('stocks/BSE/snaps/')), 'expectations snapshot saved');
  const main = JSON.parse(D1.raw.prepare("SELECT data FROM docs WHERE path='stocks/BSE'").get().data);
  ok(Array.isArray(main.learnLog) && main.learnLog.length >= 1 && main.learnLog.slice(-1)[0].date === D, 'learning diary has today');
  ok(mails.length === 0 && r.email && r.email.sent === false, 'no email until email is set up');
  ok(yahoo.length === 2 && docs.includes('stocks/BSE/series/stock') && docs.includes('stocks/BSE/series/index'), 'price history imported for the stock and the index');
  ok(s.studied && s.studied.length === 4, 'the weekly study did 4 things by itself: ' + (s.studied || []).join('; '));
  ok(typeof main.learnLog.slice(-1)[0].score === 'number' && main.learnLog.slice(-1)[0].parts.length === 7, 'readiness score and its 7 parts saved in the learning diary (' + main.learnLog.slice(-1)[0].score + '/100)');
  ok(/READINESS SCORE: [\d.]+\/100/.test(r.report.email.text) && /WHAT THE CLOUD DID TODAY/.test(r.report.email.text) && /EVERYTHING SO FAR/.test(r.report.email.text), 'master email has the readiness score, what the cloud did today, and everything so far');
  ok(r.report.email && /WHAT IT LEARNED TODAY/.test(r.report.email.text) && /HOW IT WILL DO BETTER TOMORROW/.test(r.report.email.text), 'report has the learning sections');
  console.log('\n----- report -----\n' + r.report.email.text + '\n------------------');
  // email set up -> sent
  D1.raw.prepare("INSERT OR REPLACE INTO config (k,v) VALUES ('resend_key','rk'),('mail_to','me@example.com'),('mail_from','Deep Study <ds@example.com>')").run();
  r = await run('close');
  ok(r.ok && mails.length === 1 && mails[0].to[0] === 'me@example.com' && /Deep Study daily report/.test(mails[0].subject), 'daily master email sent through the email service');
  ok(r.report.stocks[0].newNews.length === 0, 'the same story found again is not saved twice');
  // pre-market run: email only if a trade was made
  global.HEADLINE = 'BSE December derivatives turnover hits record high, market share rises';
  r = await run('pre');
  ok(r.ok, 'pre-market run finished');
  ok(mails.length === 1, 'no separate pre-market email (its work goes into the daily master email)');
  r = await run('close');
  ok(mails.length === 2 && /8:41 am before the open: done/.test(mails[1].text) && /record high/.test(mails[1].text), 'next master email includes the 8:41 run, its news and trades');
  // keep running: the study queue empties by itself
  // study is weekly: a run in the same week studies nothing more
  r = await run('close');
  ok(!(r.report.stocks[0].studied || []).length, 'no second study in the same week');
  // pretend a week passes before each run (and lift the daily money limit for this loop)
  D1.raw.prepare("INSERT OR REPLACE INTO config (k,v) VALUES ('max_usd_day','1000')").run();
  const newWeek = () => { const x = JSON.parse(D1.raw.prepare("SELECT data FROM docs WHERE path='stocks/BSE'").get().data); delete x.studyWeek; put('stocks/BSE', x); };
  for (let i = 0; i < 20; i++) { newWeek(); await run('close'); }
  const m2 = JSON.parse(D1.raw.prepare("SELECT data FROM docs WHERE path='stocks/BSE'").get().data);
  const notes = Object.keys(m2.studyNotes || {}).length, dos = Object.keys(m2.dossier || {}).length;
  ok(dos === 11 && notes >= 19 && m2.plan.kill && num(m2.rdcf.mine) === 15, `all study work done by itself: ${dos} dossier sections, ${notes} study notes, plan and growth view`);
  ok((m2.quiz || []).some(q => q.by === 'app'), 'self-test quiz taken');
  console.log('learning diary scores:', m2.learnLog.map(x => x.score).join(', '));
  // run log
  const runs = await (await W.fetch(new Request('https://x.example/api/runs', { headers: { 'x-app-key': 'pw' } }), env)).json();
  ok(runs.runs.length === 15 && runs.runs.every(x => x.ok), 'run history kept (last ' + runs.runs.length + ')');
  // answers from the owner's Claude plan: questions are worked out without calls or saves, replies are used first
  { const dump = () => JSON.stringify(D1.raw.prepare('SELECT * FROM docs ORDER BY path').all()), b4 = dump(), n0 = calls.length;
    { const x = JSON.parse(D1.raw.prepare("SELECT data FROM docs WHERE path='stocks/BSE'").get().data); delete x.peerNewsAt; delete x.studyWeek; delete x.calAt; put('stocks/BSE', x); }
    const b5 = dump(); let jobP = null; const W2 = await import(path.join(dir, 'worker.mjs')); const store = new Map();
    const R = new W2.Runner({ storage: { get: async k => store.get(k), put: async (k, v) => { store.set(k, v); }, delete: async k => { store.delete(k); }, setAlarm: async () => {} } }, env);
    await R.fetch(new Request('https://runner/run?mode=feeds'));
    const asks = D1.raw.prepare('SELECT k, slot, prompt FROM asks').all(), ks = asks.map(x => x.k);
    ok(ks.includes('news') && ks.includes('peers') && ks.includes('cal') && asks.find(x => x.k === 'news').slot === 'pre', 'open questions listed for the plan: ' + ks.join(', '));
    ok(calls.length === n0 && dump() === b5, 'listing the questions calls nobody and changes no data');
    const say = (k, o, h = 0) => D1.raw.prepare('INSERT OR REPLACE INTO answers (k, at, data, used) VALUES (?, ?, ?, NULL)').run(k, new Date(Date.now() - h * 3600e3).toISOString(), typeof o === 'string' ? o : JSON.stringify(o));
    say('news', { items: [{ published: D, time: '20:10', headline: 'Plan found: exchange levy on brokers scrapped', category: 'sebi', summary: 'x', surprise: 'positive', expected: { dir: 'up', low: 1, high: 4, horizon: '1 week', conf: 'medium', why: 'x' }, source: 'https://example.com/p' }] });
    say('peers', 'not json'); say('cal', { events: [{ date: '2027-02-02', name: 'Plan event', category: 'other', why: 'x' }] }, 2);
    D1.raw.prepare("INSERT OR REPLACE INTO config (k,v) VALUES ('max_usd_day','0')").run();
    r = await run('close'); const s3 = r.report.stocks[0];
    ok(r.ok && calls.length === n0 && r.report.calls.plan === 2 && /levy on brokers/.test(JSON.stringify(s3.newNews)), 'plan replies used with no API call at all (' + r.report.calls.plan + ')');
    ok(/Your Claude plan answered 2 questions/.test(mails[mails.length - 1].text) && !(r.report.errors || []).length, 'email says so, no errors ' + JSON.stringify(r.report.errors));
    ok(D1.raw.prepare('SELECT COUNT(*) n FROM answers WHERE used IS NOT NULL').get().n === 2, 'used replies are marked, so never used twice');
    D1.raw.prepare("INSERT OR REPLACE INTO config (k,v) VALUES ('max_usd_day','1000')").run();
    say('news', { items: [] }, 9); r = await run('close');
    ok(calls.length > n0 && r.report.calls.plan === 0, 'old news reply ignored: the API is asked instead');
  }
  // money: the daily limit stops new AI calls, and the email shows the spend
  D1.raw.prepare("INSERT OR REPLACE INTO config (k,v) VALUES ('max_usd_day','0')").run();
  const nCalls = calls.length; r = await run('close');
  ok(r.ok && calls.length === nCalls && !(r.report.errors || []).length, 'daily money limit: no AI call, run still finishes');
  ok(/daily limit/.test(mails[mails.length - 1].text) && /limit was reached/.test(mails[mails.length - 1].text), 'email shows the money spent and that the limit was reached');
  D1.raw.prepare("DELETE FROM config WHERE k='max_usd_day'").run();
  // scheduled: the right job by hour
  let p = null; const ctx = { waitUntil: x => { p = x; } };
  await W.scheduled({ scheduledTime: Date.UTC(2026, 11, 22, 18, 17) }, env, ctx); await p;
  ok(D1.raw.prepare('SELECT COUNT(*) n FROM history').get().n >= 1 && D1.raw.prepare('SELECT COUNT(*) n FROM full').get().n >= 1, 'nightly job saves a backup');
  // a failing Claude API: nothing is lost, a problem email is sent
  global.fetch = async (u, o) => { if (String(u).includes('api.resend.com')) { mails.push(JSON.parse(o.body)); return new Response('{}', { status: 200 }); } return new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 529 }); };
  const before = D1.raw.prepare('SELECT COUNT(*) n FROM docs').get().n;
  r = await run('close');
  ok(D1.raw.prepare('SELECT COUNT(*) n FROM docs').get().n >= before, 'data kept when Claude is down');
  ok(mails.length > 3 && /PROBLEMS TODAY/.test(mails[mails.length - 1].text), 'master email still sent, listing the problems, when steps fail');
  console.log('\nERRORS:', errors.length); process.exit(errors.length ? 1 : 0);
})().catch(e => { console.log('CRASH', e); process.exit(1); });
