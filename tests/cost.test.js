// Cost control: which model is asked, how many searches, fallback, and the spend that is recorded.
const fs = require('fs'), path = require('path'), os = require('os');
let errors = 0; const ok = (c, m) => { if (!c) { errors++; console.log('FAIL', m); } else console.log('ok  ', m); };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cost-'));
fs.writeFileSync(path.join(dir, 'worker.mjs'), fs.readFileSync(path.join(__dirname, '..', 'src', 'worker.js'), 'utf8').replace(/from '\.\/headless\.js'/, "from './headless.mjs'"));
fs.writeFileSync(path.join(dir, 'headless.mjs'), 'export const runApp = null;');
fs.appendFileSync(path.join(dir, 'worker.mjs'), '\nexport { askClaude, costMicro };\n');
(async () => {
  const { askClaude, costMicro } = await import(path.join(dir, 'worker.mjs'));
  const env = { ANTHROPIC_API_KEY: 'k' }; let seen = [], refuse = false;
  global.fetch = async (u, o) => {
    const b = JSON.parse(o.body); seen.push(b);
    if (refuse && /haiku/.test(b.model)) return new Response(JSON.stringify({ error: { type: 'not_found_error', message: 'no such model' } }), { status: 404 });
    return new Response(JSON.stringify({ content: [{ type: 'text', text: 'x' }], stop_reason: 'end_turn', usage: { input_tokens: 30000, output_tokens: 2000, server_tool_use: { web_search_requests: 2 } } }), { status: 200 });
  };
  const msg = [{ role: 'user', content: 'q' }];
  let ctr = { n: 0 }; await askClaude(env, msg, true, ctr, true);
  ok(seen[0].model === 'claude-haiku-5-5' && seen[0].tools[0].max_uses === 2, 'simple job: low-cost model, 2 searches at most');
  ok(ctr.usd === 30000 * 0.1 + 2000 * 0.5 + 20000 && ctr.cheap === 1, 'its cost is counted: ' + ctr.usd);
  seen = []; ctr = { n: 0 }; await askClaude(env, msg, true, ctr, false);
  ok(/sonnet/.test(seen[0].model) && ctr.usd === 30000 * 2 + 2000 * 10 + 20000, 'thinking job: main model, cost ' + ctr.usd);
  seen = []; refuse = true; const out = await askClaude(env, msg, true, { n: 0 }, true);
  ok(!out.error && /sonnet/.test(seen[seen.length - 1].model), 'low-cost model refused: the main model answers');
  ok(costMicro('claude-haiku-5-5', { input_tokens: 200000, output_tokens: 0 }) === 100000, 'long prompts on the low-cost model are priced higher');
  console.log('\nERRORS:', errors); process.exit(errors ? 1 : 0);
})().catch(e => { console.log('CRASH', e); process.exit(1); });
