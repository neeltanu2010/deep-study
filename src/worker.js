// Deep Study Worker: serves the app (static assets) and a small /api/ai proxy to Claude.
// Secrets (set in Cloudflare, never in code): ANTHROPIC_API_KEY, APP_PASSWORD.
const MODEL = 'claude-sonnet-5-5';
const MAX_BODY = 400000;      // characters of prompt we accept
const MAX_TOKENS = 4096;

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

function toMessages(prompt) {
  if (typeof prompt === 'string') return prompt.trim() ? [{ role: 'user', content: prompt }] : [];
  if (Array.isArray(prompt)) {
    const out = [];
    for (const m of prompt) {
      const role = m && m.role === 'assistant' ? 'assistant' : 'user';
      const text = String((m && (m.content ?? m.text)) ?? '');
      if (!text) continue;
      if (out.length && out[out.length - 1].role === role) out[out.length - 1].content += '\n\n' + text;
      else out.push({ role, content: text });
    }
    if (out.length && out[0].role !== 'user') out.unshift({ role: 'user', content: '(start)' });
    return out;
  }
  return [];
}

async function callClaude(env, messages, web) {
  const body = { model: MODEL, max_tokens: MAX_TOKENS, messages };
  if (web) body.tools = [{ type: 'web_search_20250305', name: 'web_search', max_uses: 6 }];
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  return { r, data };
}

function pack(data, web) {
  const blocks = Array.isArray(data.content) ? data.content : [];
  const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('');
  const sources = [], seen = new Set();
  const add = (u, t) => { if (u && !seen.has(u)) { seen.add(u); sources.push({ url: u, title: t || '' }); } };
  for (const b of blocks) {
    if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) b.content.forEach(x => add(x.url, x.title));
    if (b.type === 'text' && Array.isArray(b.citations)) b.citations.forEach(c => add(c.url, c.title));
  }
  return { text, sources: sources.slice(0, 10), web };
}

async function handleAi(request, env) {
  if (!env.ANTHROPIC_API_KEY) return json({ error: 'The ANTHROPIC_API_KEY secret is not set in Cloudflare.', code: 'no_key' }, 503);
  if (!env.APP_PASSWORD) return json({ error: 'The APP_PASSWORD secret is not set in Cloudflare. Set it so only you can use your key.', code: 'no_password' }, 503);
  if (request.headers.get('x-app-key') !== env.APP_PASSWORD) return json({ error: 'Wrong or missing app password.', code: 'bad_password' }, 401);
  let req;
  try { req = await request.json(); } catch (e) { return json({ error: 'Bad request.' }, 400); }
  const messages = toMessages(req.prompt);
  if (!messages.length) return json({ error: 'Empty prompt.' }, 400);
  if (JSON.stringify(messages).length > MAX_BODY) return json({ error: 'Prompt is too large.' }, 413);
  const wantWeb = !!req.webSearch;

  // Keep the connection alive with spaces while Claude works (JSON ignores leading spaces).
  const { readable, writable } = new TransformStream();
  const w = writable.getWriter();
  const enc = new TextEncoder();
  const beat = setInterval(() => { w.write(enc.encode(' ')).catch(() => {}); }, 8000);
  (async () => {
    let out;
    try {
      let { r, data } = await callClaude(env, messages, wantWeb);
      let web = wantWeb;
      if (!r.ok && wantWeb && r.status === 400) { ({ r, data } = await callClaude(env, messages, false)); web = false; }
      if (!r.ok) {
        const code = r.status === 429 ? 'rate_limited' : r.status === 401 ? 'bad_api_key' : 'upstream';
        out = { error: (data && data.error && data.error.message) || ('Claude API error ' + r.status), code };
      } else out = pack(data, web);
    } catch (e) { out = { error: 'Could not reach the Claude API.', code: 'network' }; }
    clearInterval(beat);
    await w.write(enc.encode(JSON.stringify(out))).catch(() => {});
    await w.close().catch(() => {});
  })();
  return new Response(readable, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/status') return json({ ok: true, ai: !!env.ANTHROPIC_API_KEY && !!env.APP_PASSWORD, web: true });
    if (url.pathname === '/api/ai' && request.method === 'POST') return handleAi(request, env);
    return env.ASSETS.fetch(request);
  },
};
