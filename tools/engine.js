#!/usr/bin/env node
// Deep Study daily engine.
// Runs the app's own code (public/index.html) headless on a copy of the artifact database,
// so paper decisions are opened and scored even when nobody opens the app.
//
// Usage:
//   node tools/engine.js --out <dir> <collection>=<db_list file> [<collection>=<file> ...]
// Each input file is the JSONL file that db_list(as_file:true) saves (one {id,data,version} per line).
// Output in <dir>:
//   summary.json            what happened + comparison with simple rules (for the email)
//   manifest.json           batches of writes for db_write_files: [{op,path,file_path,ifVersion?}]
//   docs/NNNN.json          one changed document per file
//   backup-before.json      full backup of the data as read (restorable in Setup)
//   backup-after.json       full backup after the engine ran
process.env.TZ = process.env.TZ || 'Asia/Kolkata';
const fs = require('fs'), path = require('path');
let JSDOM, VirtualConsole;
try { ({ JSDOM, VirtualConsole } = require('jsdom')); }
catch (e) { try { ({ JSDOM, VirtualConsole } = require(path.join(__dirname, '..', 'tests', 'node_modules', 'jsdom'))); } catch (_) { console.error('jsdom is missing: run "npm install --prefix tests" first.'); process.exit(2); } }

const COLLS = ['events', 'news', 'snaps', 'notes', 'trades', 'quotes'];
const args = process.argv.slice(2);
let out = null; const inputs = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--out') out = args[++i];
  else if (args[i].includes('=')) { const k = args[i].indexOf('='); inputs.push([args[i].slice(0, k).replace(/^\/+|\/+$/g, ''), args[i].slice(k + 1)]); }
}
if (!out || !inputs.length) { console.error('Usage: node tools/engine.js --out <dir> <collection>=<file> ...'); process.exit(2); }
fs.mkdirSync(path.join(out, 'docs'), { recursive: true });

// ---- read input ----
const ORIG = new Map(); // path -> {data, version}
for (const [coll, file] of inputs) {
  const txt = fs.readFileSync(file, 'utf8');
  for (const line of txt.split('\n')) {
    const l = line.trim(); if (!l) continue;
    let o; try { o = JSON.parse(l); } catch (e) { continue; }
    if (!o || typeof o.id !== 'string' || !o.data || typeof o.data !== 'object') continue;
    ORIG.set(coll + '/' + o.id, { data: o.data, version: o.version });
  }
}
const STORE = new Map([...ORIG].map(([k, v]) => [k, JSON.parse(JSON.stringify(v.data))]));

function toBackup(store) {
  const stocks = {};
  for (const [p, d] of store) {
    const s = p.split('/');
    if (s[0] !== 'stocks') continue;
    const id = s[1];
    const st = stocks[id] || (stocks[id] = { main: null, series: {}, ...Object.fromEntries(COLLS.map(c => [c, []])) });
    if (s.length === 2) st.main = { ...d, id };
    else if (s.length === 4 && s[2] === 'series') st.series[s[3]] = { ...d, id: s[3] };
    else if (s.length === 4 && COLLS.includes(s[2])) st[s[2]].push({ ...d, id: s[3] });
  }
  for (const k of Object.keys(stocks)) if (!stocks[k].main) delete stocks[k];
  return { app: 'deep-study', v: 1, at: new Date().toISOString(), stocks };
}
fs.writeFileSync(path.join(out, 'backup-before.json'), JSON.stringify(toBackup(STORE)));

// ---- fake cloud database the page talks to ----
function makeDb() {
  const snap = (id, data) => ({ id, exists: data !== undefined, data: () => data === undefined ? undefined : JSON.parse(JSON.stringify(data)), metadata: { fromCache: false, hasPendingWrites: false } });
  const doc = p => ({ id: p.split('/').pop(), path: p,
    get: async () => snap(p.split('/').pop(), STORE.get(p)),
    set: async d => { const s = JSON.stringify(d); if (s.length > 250 * 1024) throw { code: 'invalid_argument', message: 'too big' }; STORE.set(p, JSON.parse(s)); },
    update: async d => { STORE.set(p, { ...(STORE.get(p) || {}), ...JSON.parse(JSON.stringify(d)) }); },
    delete: async () => { STORE.delete(p); },
    collection: c => coll(p + '/' + c) });
  const coll = p => ({ path: p, doc: id => doc(p + '/' + id),
    get: async () => { const pre = p + '/'; const docs = [...STORE.entries()].filter(([k]) => k.startsWith(pre) && !k.slice(pre.length).includes('/')).map(([k, v]) => snap(k.slice(pre.length), v)); return { docs, size: docs.length, empty: !docs.length, metadata: { fromCache: false } }; } });
  return { doc, collection: coll };
}

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const pageErrors = [];
const vc = new VirtualConsole();
vc.on('jsdomError', e => { const m = String(e && e.message || e); if (!/Could not parse CSS|Not implemented/i.test(m)) pageErrors.push(m); });
vc.on('error', (...a) => pageErrors.push(a.map(String).join(' ').slice(0, 300)));
const dom = new JSDOM(html, { runScripts: 'dangerously', pretendToBeVisual: true, url: 'https://engine.deep-study.local/', virtualConsole: vc,
  beforeParse(w) { if (process.env.DEEPSTUDY_NOW) { const R = w.Date, off = new Date(process.env.DEEPSTUDY_NOW).getTime() - Date.now(); w.Date = class extends R { constructor(...a) { if (a.length) super(...a); else super(R.now() + off); } static now() { return R.now() + off; } }; }
    w.claude = { use: async n => n === 'db' ? makeDb() : null }; w.Element.prototype.scrollIntoView = function () {}; w.scrollTo = () => {}; w.confirm = () => false; w.alert = () => {}; } });
const w = dom.window;
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const t0 = Date.now(); let quietSince = 0;
  while (Date.now() - t0 < 90000) {
    await sleep(250);
    const E = w.__deepstudy; if (!E || !E.loaded()) continue;
    if (E.idle()) { if (!quietSince) quietSince = Date.now(); if (Date.now() - quietSince > 2500) break; } else quietSince = 0;
  }
  const E = w.__deepstudy;
  if (!E || !E.loaded()) { console.error('The app did not finish loading.', pageErrors.slice(0, 5)); process.exit(1); }
  if (!E.idle()) { console.error('The app did not finish saving (' + E.dirty() + ' left).'); process.exit(1); }

  // ---- changed documents ----
  const files = []; let n = 0;
  for (const [p, d] of STORE) {
    const o = ORIG.get(p);
    if (o && JSON.stringify(o.data) === JSON.stringify(d)) continue;
    const f = path.resolve(out, 'docs', String(++n).padStart(4, '0') + '.json');
    fs.writeFileSync(f, JSON.stringify(d));
    const e = { op: 'set', path: p, file_path: f }; if (o && o.version) e.ifVersion = o.version;
    files.push({ e, size: fs.statSync(f).size });
  }
  const deleted = [...ORIG.keys()].filter(p => !STORE.has(p));
  // documents first, then their parent stock doc last, in batches of <= 40 files and <= 800 KB
  files.sort((a, b) => (a.e.path.split('/').length === 2) - (b.e.path.split('/').length === 2));
  const batches = []; let cur = [], sz = 0;
  for (const x of files) { if (cur.length >= 40 || sz + x.size > 800 * 1024) { batches.push(cur); cur = []; sz = 0; } cur.push(x.e); sz += x.size; }
  if (cur.length) batches.push(cur);
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify({ batches, deletedByApp: deleted }, null, 1));
  fs.writeFileSync(path.join(out, 'backup-after.json'), JSON.stringify(toBackup(STORE)));

  // ---- summary ----
  const origTrades = new Map([...ORIG].filter(([p]) => /\/trades\//.test(p)).map(([p, v]) => [p.split('/').pop(), v.data]));
  const stocks = E.summary().map(x => {
    const st = E.state().stocks[x.id];
    const auto = st.trades.filter(t => t.auto);
    const notCounted = t => !!t.late || !!t.same || (!t.made && String(t.at || '') >= String(t.date || 'z'));
    const opened = auto.filter(t => !origTrades.has(t.id)).map(t => ({ date: t.date, headline: t.headline, sit: t.sit, v: t.v, strat: t.strat && t.strat.k || null, late: notCounted(t) }));
    const scored = auto.filter(t => t.status === 'closed' && (!origTrades.has(t.id) || origTrades.get(t.id).status !== 'closed')).map(t => ({ date: t.date, headline: t.headline, sit: t.sit, v: t.v, move: t.move, raw: t.raw, vsIndex: !!t.vsIndex, pnl: t.pnl, win: t.win, late: notCounted(t) }));
    return { id: x.id, name: x.name, openedThisRun: opened, scoredThisRun: scored, live: x.live, vsSimpleRules: x.vs, openDecisions: x.open.length, learningToday: x.learnToday, learningBefore: x.learnBefore, mistakesNeedingLesson: x.needLesson };
  });
  const summary = { ranAt: new Date().toISOString(), today: new Date().toLocaleDateString('en-CA'), docsRead: ORIG.size, docsToWrite: files.length, batches: batches.length, deletedByApp: deleted, pageErrors: pageErrors.slice(0, 10), stocks };
  fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify(summary, null, 1));
  console.log(JSON.stringify(summary, null, 1));
  process.exit(0);
})().catch(e => { console.error('Engine failed:', e && e.stack || e); process.exit(1); });
