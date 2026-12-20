// Tests the Worker (/api/ai) with a fake Claude API, and the standalone shim in the page with a fake fetch.
const fs=require('fs'),path=require('path');const {JSDOM,VirtualConsole}=require('jsdom');
let errors=[];const ok=(c,m)=>{if(!c){errors.push(m);console.log('FAIL',m)}else console.log('ok  ',m)};
(async()=>{
  fs.writeFileSync('/tmp/worker.mjs',fs.readFileSync(path.join(__dirname,'..','src','worker.js'),'utf8'));
  const W=(await import('/tmp/worker.mjs')).default;
  let calls=[];
  const realFetch=global.fetch;
  global.fetch=async(u,o)=>{calls.push({u,b:JSON.parse(o.body),h:o.headers});
    const b=JSON.parse(o.body);
    if(b.tools&&process.env.NOTOOL)return new Response(JSON.stringify({error:{message:'tool not allowed'}}),{status:400});
    return new Response(JSON.stringify({content:[{type:'web_search_tool_result',content:[{url:'https://a.example/x',title:'A'}]},{type:'text',text:'{"hello":1}',citations:[{url:'https://b.example/y',title:'B'}]}]}),{status:200})};
  const env={ANTHROPIC_API_KEY:'k',APP_PASSWORD:'pw',ASSETS:{fetch:async()=>new Response('asset')}};
  const post=(body,key)=>new Request('https://x.example/api/ai',{method:'POST',headers:{'x-app-key':key||''},body:JSON.stringify(body)});
  let r=await W.fetch(new Request('https://x.example/api/status'),env);ok((await r.json()).ai===true,'status says AI ready');
  r=await W.fetch(new Request('https://x.example/'),env);ok(await r.text()==='asset','other paths go to static assets');
  r=await W.fetch(post({prompt:'hi'},'bad'),env);ok(r.status===401,'wrong password rejected');ok(calls.length===0,'no Claude call without password');
  r=await W.fetch(post({prompt:'hi'},'pw'),{...env,APP_PASSWORD:''});ok(r.status===503,'no password set -> refused');
  r=await W.fetch(post({prompt:'hi',webSearch:true},'pw'),env);let d=JSON.parse(await r.text());
  ok(d.text==='{"hello":1}'&&d.sources.length===2&&calls[0].b.tools&&calls[0].b.model==='claude-sonnet-5-5','good call returns text + sources, uses web search tool');
  ok(calls[0].h['x-api-key']==='k','key sent upstream only');
  r=await W.fetch(post({prompt:[{role:'assistant',content:'a'},{role:'user',content:'b'},{role:'user',content:'c'}]},'pw'),env);await r.text();
  const ms=calls[1].b.messages;ok(ms[0].role==='user'&&ms.length===3,'chat messages are made valid');
  r=await W.fetch(post({prompt:''},'pw'),env);ok(r.status===400,'empty prompt rejected');
  process.env.NOTOOL='1';calls=[];r=await W.fetch(post({prompt:'hi',webSearch:true},'pw'),env);d=JSON.parse(await r.text());ok(d.text&&d.web===false&&calls.length===2,'falls back without web search');
  global.fetch=realFetch;

  // page shim
  const html=fs.readFileSync(path.join(__dirname,'..','public','index.html'),'utf8');
  const vc=new VirtualConsole();vc.on('jsdomError',e=>{if(!/Could not parse CSS/.test(e.message))errors.push('page '+e.message)});
  const sent=[];
  const dom=new JSDOM(html,{runScripts:'dangerously',pretendToBeVisual:true,url:'https://deep-study.example/',virtualConsole:vc,beforeParse(w){
    w.fetch=async(u,o)=>{if(u==='/api/status')return{json:async()=>({ok:true,ai:true,web:true})};sent.push({u,h:o.headers,b:JSON.parse(o.body)});return{text:async()=>' '+JSON.stringify({text:'{"a":1}',sources:[]})}};
    w.prompt=()=>'pw';w.Element.prototype.scrollIntoView=function(){};w.scrollTo=()=>{}}});
  await new Promise(r=>setTimeout(r,400));
  const w=dom.window;ok(w.claude&&w.claude.standalone,'shim installed outside Claude');
  const sm=await w.claude.use('sample');ok(typeof sm==='function'&&(await sm.limits()).webSearch,'sample available with web search');
  ok((await w.claude.use('db'))===null,'db is off (device storage)');
  const res=await sm('hello',{webSearch:true});ok(res.text==='{"a":1}'&&sent[0].h['x-app-key']==='pw'&&sent[0].b.webSearch===true,'page call goes to /api/ai with password');
  ok(w.deepstudyCalls()===1,'call counter works');
  console.log('page AI state:',[...dom.window.document.querySelectorAll('.alert')].some(a=>/AI features are off/.test(a.textContent))?'off banner':'no off banner');
  console.log('\nERRORS:',errors.length);process.exit(errors.length?1:0);
})().catch(e=>{console.log('CRASH',e);process.exit(1)});
