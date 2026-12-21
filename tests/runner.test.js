// Tests the long-running safety parts of the Worker: runs inside the Durable Object (alarm), the nightly
// self-healing catch-up run, the Saturday weekly email, the monthly AI budget guard, and finding a new model
// by itself when the old model names are retired.
const { DatabaseSync } = require('node:sqlite');
let errors = []; const ok = (c, m) => { if (!c) { errors.push(m); console.log('FAIL', m); } else console.log('ok  ', m); };
function fakeD1() {
  const db = new DatabaseSync(':memory:');
  const stmt = (sql, args = []) => ({ bind: (...a) => stmt(sql, a), run: async () => { db.prepare(sql).run(...args); return { success: true }; }, all: async () => ({ results: db.prepare(sql).all(...args).map(r => ({ ...r })) }), first: async () => { const r = db.prepare(sql).get(...args); return r ? { ...r } : null; }, _x: () => db.prepare(sql).run(...args) });
  return { prepare: sql => stmt(sql), batch: async list => { db.exec('BEGIN'); try { list.forEach(s => s._x()); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; } return list.map(() => ({ success: true })); }, raw: db };
}
// a clock we can move (the Worker reads the global Date)
const RD = Date; let OFF = 0;
global.Date = class extends RD { constructor(...a) { if (a.length) super(...a); else super(RD.now() + OFF); } static now() { return RD.now() + OFF; } };
const at = iso => { OFF = RD.parse(iso) - RD.now(); };

(async () => {
  const mod = await (async () => { const fs = require('fs'), path = require('path'), os = require('os'); const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r-')); for (const f of ['worker', 'headless', 'app.gen']) fs.writeFileSync(path.join(dir, f + '.mjs'), fs.readFileSync(path.join(__dirname, '..', 'src', f + '.js'), 'utf8').replace(/from '\.\/(headless|app\.gen)\.js'/g, "from './$1.mjs'")); return import(path.join(dir, 'worker.mjs')); })();
  const W = mod.default, Runner = mod.Runner;
  const D1 = fakeD1();
  // fake Durable Object namespace: one Runner per name, with alarm storage
  const objs = {};
  const RUNNER = { idFromName: n => n, get: id => { if (!objs[id]) { const store = new Map(); let alarm = null; objs[id] = { alarmAt: () => alarm, r: new Runner({ storage: { put: async (k, v) => store.set(k, v), get: async k => store.get(k), delete: async k => store.delete(k), setAlarm: async t => { alarm = t; } } }, env) }; } return { fetch: u => objs[id].r.fetch(new Request(u)) }; } };
  const env = { ANTHROPIC_API_KEY: 'k', APP_PASSWORD: 'pw', DB: D1, RUNNER, ASSETS: { fetch: async () => new Response('x') } };
  at('2026-12-22T10:00:00Z');
  await W.fetch(new Request('https://x.example/api/db', { method: 'POST', headers: { 'x-app-key': 'pw' }, body: JSON.stringify({ op: 'list', parent: 'stocks' }) }), env);
  D1.raw.prepare('INSERT INTO docs (path,parent,data,at) VALUES (?,?,?,?)').run('stocks/BSE', 'stocks', JSON.stringify({ name: 'BSE Ltd', ticker: 'BSE', symbol: 'BSE', index: 'Nifty 50' }), 'x');
  D1.raw.prepare("INSERT INTO config (k,v) VALUES ('resend_key','rk'),('mail_to','me@example.com'),('mail_from','DS <ds@example.com>')").run();

  const mails = [], models = [];
  let retired = true;
  global.fetch = async (u, o) => {
    u = String(u);
    if (u.includes('api.resend.com')) { mails.push(JSON.parse(o.body)); return new Response('{"id":"1"}', { status: 200 }); }
    if (u.includes('finance.yahoo.com')) return new Response('{}', { status: 500 });
    if (u.includes('/v1/models')) return new Response(JSON.stringify({ data: [{ id: 'claude-sonnet-9-9' }, { id: 'claude-haiku-9-9' }] }), { status: 200 });
    const b = JSON.parse(o.body); models.push(b.model);
    if (retired && b.model !== 'claude-sonnet-9-9') return new Response(JSON.stringify({ error: { type: 'not_found_error', message: 'model: ' + b.model } }), { status: 404 });
    return new Response(JSON.stringify({ content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn' }), { status: 200 });
  };

  // 1. cron at 4:04 pm starts the job inside the Durable Object; the alarm runs it
  let p = null; await W.scheduled({ scheduledTime: Date.UTC(2026, 11, 22, 10, 34) }, env, { waitUntil: x => { p = x; } }); await p;
  ok(objs.close && objs.close.alarmAt(), 'after-close cron started a Durable Object job with an alarm');
  await objs.close.r.alarm();
  let runs = D1.raw.prepare('SELECT mode, ok FROM runs').all();
  ok(runs.length === 1 && runs[0].mode === 'close' && runs[0].ok === 1, 'the alarm ran the after-close job');
  ok(models.includes('claude-sonnet-9-9') && D1.raw.prepare("SELECT v FROM config WHERE k='model'").get().v === 'claude-sonnet-9-9', 'old model names retired: it found and saved the newest Sonnet by itself');
  ok(mails.length === 1 && /Deep Study daily report/.test(mails[0].subject), 'daily master email sent');
  await objs.close.r.alarm();
  ok(D1.raw.prepare('SELECT COUNT(*) n FROM runs').get().n === 1, 'an alarm with no job does nothing (no double runs)');

  // 2. nightly on a weekday where the pre-market run did not finish: emails a warning, no catch-up needed for close
  at('2026-12-22T18:17:00Z'); p = null;
  await W.scheduled({ scheduledTime: Date.UTC(2026, 11, 22, 18, 17) }, env, { waitUntil: x => { p = x; } }); await p; await objs.nightly.r.alarm();
  ok(D1.raw.prepare('SELECT COUNT(*) n FROM history').get().n >= 1 && D1.raw.prepare('SELECT COUNT(*) n FROM full').get().n >= 1, 'nightly backup saved (day history + first full copy)');
  ok(mails.length === 1, 'no extra email at night: the day already had its master email');

  // 3. next weekday the after-close run never happened: the nightly job runs it by itself
  at('2026-12-23T18:17:00Z');
  await objs.nightly.r.fetch(new Request('https://runner/start?mode=nightly')); await objs.nightly.r.alarm();
  runs = D1.raw.prepare("SELECT mode, ok, at FROM runs WHERE at >= '2026-12-23'").all();
  ok(runs.some(r => r.mode === 'close' && r.ok === 1), 'self-healing: the missed after-close run was done at night');

  // 4. Saturday night: weekly summary
  at('2026-12-26T18:17:00Z'); const before = mails.length;
  await objs.nightly.r.fetch(new Request('https://runner/start?mode=nightly')); await objs.nightly.r.alarm();
  ok(mails.length === before, 'no email on Saturday (no weekly email any more)');

  // 4b. any past day can be rebuilt: change an item, then ask for the earlier day
  const getDay = async day => (await W.fetch(new Request('https://x.example/api/backups/' + day, { headers: { 'x-app-key': 'pw' } }), env)).json();
  D1.raw.prepare("UPDATE docs SET data = json_set(data, '$.name', 'BSE Ltd (renamed)'), at = ? WHERE path = 'stocks/BSE'").run(new Date().toISOString());
  at('2026-12-27T18:17:00Z');
  await objs.nightly.r.fetch(new Request('https://runner/start?mode=nightly')); await objs.nightly.r.alarm();
  const old = await getDay('2026-12-23'), now = await getDay('2026-12-27');
  ok(old.stocks.BSE.main.name === 'BSE Ltd' && now.stocks.BSE.main.name === 'BSE Ltd (renamed)', 'any past day can be restored: 23 Dec shows the old value, 27 Dec the new one');
  ok(objs.backups, 'restores run inside the Durable Object');
  const list = await (await W.fetch(new Request('https://x.example/api/backups', { headers: { 'x-app-key': 'pw' } }), env)).json();
  ok(list.days.length >= 3 && list.days[0].day >= list.days[list.days.length - 1].day, 'backup list shows every restorable day, newest first (' + list.days.length + ')');
  ok(mails[0].attachments && /\.json\.gz$/.test(mails[0].attachments[0].filename), 'the first master email carries a full backup file (then every Friday)');
  ok(!mails.slice(1).some(m => m.attachments) || mails.filter(m => m.attachments).length <= 2, 'backup file attached at most once a week');
  // 4c. Claude credit runs out: the master email says so at the top; when it works again, it says so too
  retired = false; let broke = true;
  const prevFetch = global.fetch;
  global.fetch = async (u, o) => { if (broke && String(u).includes('/v1/messages')) return new Response(JSON.stringify({ error: { type: 'billing_error', message: 'Your credit balance is too low to access the Anthropic API.' } }), { status: 400 }); return prevFetch(u, o); };
  at('2026-12-29T10:34:00Z'); let n0 = mails.length;
  let rr = await (await W.fetch(new Request('https://x.example/api/run?mode=close', { method: 'POST', headers: { 'x-app-key': 'pw' } }), env)).json();
  ok(rr.ok && mails.length === n0 + 1 && /credit has run out/.test(mails[n0].subject) && /CREDIT HAS RUN OUT/.test(mails[n0].text), 'credit ran out: one master email, with the warning at the top');
  broke = false; at('2026-12-30T10:34:00Z'); n0 = mails.length;
  rr = await (await W.fetch(new Request('https://x.example/api/run?mode=close', { method: 'POST', headers: { 'x-app-key': 'pw' } }), env)).json();
  ok(mails.length === n0 + 1 && /working again/.test(mails[n0].text) && !/run out/.test(mails[n0].subject), 'credit back: the next master email says it works again');
  // 4d. a day when the after-close run cannot run at all: the night job still sends that day's (short) master email
  at('2026-12-31T18:17:00Z'); n0 = mails.length; const key = env.ANTHROPIC_API_KEY; env.ANTHROPIC_API_KEY = '';
  await objs.nightly.r.fetch(new Request('https://runner/start?mode=nightly')); await objs.nightly.r.alarm();
  env.ANTHROPIC_API_KEY = key;
  ok(mails.length === n0 + 1 && /did not finish/.test(mails[n0].subject), 'run could not finish: exactly one short master email that night');
  global.fetch = prevFetch;
  // 5. monthly AI budget reached: keeps trading, skips extra research
  at('2027-01-04T10:34:00Z');
  D1.raw.prepare("INSERT OR REPLACE INTO config (k,v) VALUES ('max_calls_month','1'),('calls:2027-01','999')").run();
  const r = await (await W.fetch(new Request('https://x.example/api/run?mode=close', { method: 'POST', headers: { 'x-app-key': 'pw' } }), env)).json();
  ok(r.ok && r.report.notes.some(n => /budget/i.test(n)) && r.report.stocks[0].studied.length === 0, 'over the monthly AI budget: still runs, skips extra research');
  ok(objs['manual-close'], '"Run now" also runs inside the Durable Object');

  console.log('\nERRORS:', errors.length); process.exit(errors.length ? 1 : 0);
})().catch(e => { console.log('CRASH', e); process.exit(1); });
