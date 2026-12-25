// Runs the Deep Study app inside the Cloudflare Worker, with no screen: the same code as the page
// (src/app.gen.js is generated from public/index.html), a database backed by D1, and Claude through the API.
import { bootApp } from './app.gen.js';

// A do-nothing stand-in for every screen element: any property or call gives back another stand-in.
function stub() {
  const store = Object.create(null);
  const f = function () { return p; };
  const p = new Proxy(f, {
    get(t, k) {
      if (k === Symbol.toPrimitive) return () => '';
      if (k === Symbol.iterator) return function* () {};
      if (k === 'then') return undefined;
      if (k in store) return store[k];
      if (k === 'length') return 0;
      return p;
    },
    set(t, k, v) { store[k] = v; return true; },
    apply() { return p; },
  });
  return p;
}

function makeEnv(claude) {
  const el = stub();
  const mem = new Map();
  const localStorage = { getItem: k => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => { mem.set(k, String(v)); }, removeItem: k => { mem.delete(k); } };
  const target = { claude };
  const self = new Proxy(target, {
    get(t, k) { return k in t ? t[k] : el[k]; },
    set(t, k, v) { t[k] = v; return true; },
  });
  return {
    self, window: self, document: el, localStorage,
    location: { hash: '', href: 'https://deep-study.local/', pathname: '/' },
    history: { replaceState() {}, pushState() {} }, navigator: { userAgent: 'deep-study-worker' },
    alert() {}, confirm: () => true, prompt: () => '', getComputedStyle: () => el,
    requestAnimationFrame: f => setTimeout(f, 0), matchMedia: () => ({ matches: false, addEventListener() {} }),
    FileReader: class {}, scrollTo() {}, innerWidth: 1200,
  };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// db: an object with the page's database shape ({collection, doc}) plus commit().
// sample: async (prompt, opts) => ({text, sources}).
export async function runApp({ db, sample, mode, flags = {} }) {
  const limits = async () => ({ webSearch: true });
  const smp = Object.assign(async (p, o) => sample(p, o), { limits });
  const claude = { headless: true, lowBudget: !!flags.lowBudget, callsLeft: typeof flags.callsLeft === 'function' ? flags.callsLeft : undefined,
    planned: flags.planned, planOn: !!flags.planOn, asking: !!flags.asking,
    runMinutes: flags.minutes || 0, official: flags.official || null, use: async n => (n === 'db' ? db : n === 'sample' ? smp : null) };
  const G = makeEnv(claude);
  bootApp(G);
  const E = G.self.__deepstudy;
  for (let i = 0; i < 600 && !(E && E.loaded() && E.aiReady()); i++) await sleep(20);
  if (!E || !E.loaded()) throw new Error('The app did not finish loading its data.');
  const report = mode ? await E.run(mode) : null;
  const left = await E.flushNow();
  if (left) throw new Error(left + ' items could not be saved.');
  return report;
}
