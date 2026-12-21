// Tests the automatic runs inside the Worker (no screen): pre-market and after-close runs on a copy of real data,
// with a fake Claude API and a fake email service; checks saving, decisions, the email report, and CPU time.
const fs = require('fs'), path = require('path'), os = require('os');
const { DatabaseSync } = require('node:sqlite');
let errors = []; const ok = (c, m) => { if (!c) { errors.push(m); console.log('FAIL', m); } else console.log('ok  ', m); };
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
  const D1 = fakeD1(); const env = { ANTHROPIC_API_KEY: 'k', APP_PASSWORD: 'pw', DB: D1, ASSETS: { fetch: async () => new Response('asset') } };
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

  const calls = [], mails = [];
  global.fetch = async (u, o) => {
    if (String(u).includes('api.resend.com')) { mails.push(JSON.parse(o.body)); return new Response(JSON.stringify({ id: 'm1' }), { status: 200 }); }
    const b = JSON.parse(o.body); const p = JSON.stringify(b.messages); calls.push(p.slice(0, 80));
    let out = {};
    if (/official daily closing prices/.test(p)) out = { stock: [{ date: D, close: 4400 }], index: [{ date: D, close: 26000 }] };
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
  ok(docs.includes('stocks/BSE/quotes/' + D), 'today\'s close saved in cloud storage');
  ok(docs.some(p => p.startsWith('stocks/BSE/snaps/')), 'expectations snapshot saved');
  const main = JSON.parse(D1.raw.prepare("SELECT data FROM docs WHERE path='stocks/BSE'").get().data);
  ok(Array.isArray(main.learnLog) && main.learnLog.length >= 1 && main.learnLog.slice(-1)[0].date === D, 'learning diary has today');
  ok(mails.length === 0 && r.email && r.email.sent === false, 'no email until email is set up');
  ok(r.report.email && /WHAT IT LEARNED TODAY/.test(r.report.email.text) && /HOW IT WILL DO BETTER TOMORROW/.test(r.report.email.text), 'report has the learning sections');
  console.log('\n----- report -----\n' + r.report.email.text + '\n------------------');
  // email set up -> sent
  D1.raw.prepare("INSERT OR REPLACE INTO config (k,v) VALUES ('resend_key','rk'),('mail_to','me@example.com'),('mail_from','Deep Study <ds@example.com>')").run();
  r = await run('close');
  ok(r.ok && mails.length === 1 && mails[0].to[0] === 'me@example.com' && /daily update/.test(mails[0].subject), 'daily email sent through the email service');
  ok(r.report.stocks[0].newNews.length === 0, 'the same story found again is not saved twice');
  // pre-market run: email only if a trade was made
  global.HEADLINE = 'BSE December derivatives turnover hits record high, market share rises';
  r = await run('pre');
  ok(r.ok, 'pre-market run finished');
  ok(mails.length === 2 && /pre-market/.test(mails[1].subject), 'pre-market email sent because a decision was made');
  // run log
  const runs = await (await W.fetch(new Request('https://x.example/api/runs', { headers: { 'x-app-key': 'pw' } }), env)).json();
  ok(runs.runs.length === 3 && runs.runs.every(x => x.ok), 'run history kept (' + runs.runs.length + ')');
  // scheduled: the right job by hour
  let p = null; const ctx = { waitUntil: x => { p = x; } };
  await W.scheduled({ scheduledTime: Date.UTC(2026, 11, 22, 18, 17) }, env, ctx); await p;
  ok(D1.raw.prepare('SELECT COUNT(*) n FROM snaps').get().n >= 1, 'nightly job saves a backup');
  // a failing Claude API: nothing is lost, a problem email is sent
  global.fetch = async (u, o) => { if (String(u).includes('api.resend.com')) { mails.push(JSON.parse(o.body)); return new Response('{}', { status: 200 }); } return new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 529 }); };
  const before = D1.raw.prepare('SELECT COUNT(*) n FROM docs').get().n;
  r = await run('close');
  ok(D1.raw.prepare('SELECT COUNT(*) n FROM docs').get().n >= before, 'data kept when Claude is down');
  ok(mails.length === 3 && /PROBLEMS IN THIS RUN/.test(mails[2].text), 'email still sent, listing the problems, when steps fail');
  console.log('\nERRORS:', errors.length); process.exit(errors.length ? 1 : 0);
})().catch(e => { console.log('CRASH', e); process.exit(1); });
