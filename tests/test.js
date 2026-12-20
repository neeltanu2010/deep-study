const {JSDOM,VirtualConsole}=require('jsdom');
const fs=require('fs');
const html=fs.readFileSync(require('path').join(__dirname,'..','index.html'),'utf8');
const errors=[];
const D2=n=>String(n).padStart(2,'0');const ymd=d=>d.getFullYear()+'-'+D2(d.getMonth()+1)+'-'+D2(d.getDate());
const ago=n=>{const d=new Date();d.setDate(d.getDate()-n);return ymd(d)};
// shared fake cloud store
const STORE=new Map();
function makeDb(){const snap=(id,data)=>({id,exists:data!==undefined,data:()=>data===undefined?undefined:Object.freeze(JSON.parse(JSON.stringify(data))),metadata:{fromCache:false,hasPendingWrites:false}});
  const checkPath=(p,even)=>{const n=p.split('/').length;if((n%2===0)!==even)throw new TypeError('bad parity '+p);if(!/^[A-Za-z0-9_\-.~:@+/]+$/.test(p))throw new TypeError('bad chars '+p)};
  const doc=p=>{checkPath(p,true);return{id:p.split('/').pop(),path:p,get:async()=>snap(p.split('/').pop(),STORE.get(p)),set:async d=>{const s=JSON.stringify(d);if(s.length>256*1024)throw {code:'invalid_argument',message:'too big'};STORE.set(p,JSON.parse(s))},update:async d=>{STORE.set(p,{...STORE.get(p),...d})},delete:async()=>{STORE.delete(p)},collection:c=>coll(p+'/'+c)}};
  const coll=p=>{checkPath(p,false);return{path:p,doc:id=>doc(p+'/'+id),get:async()=>{const pre=p+'/';const docs=[...STORE.entries()].filter(([k])=>k.startsWith(pre)&&!k.slice(pre.length).includes('/')).map(([k,v])=>snap(k.slice(pre.length),v));return{docs,size:docs.length,empty:!docs.length,metadata:{fromCache:false}}}}};
  return{doc,collection:coll}}
let calls=[];
function fakeSample(){const f=async(input,opts={})=>{const prompt=typeof input==='string'?input:input[input.length-1].content;calls.push({prompt:prompt.slice(0,80),web:!!opts.webSearch,tier:opts.modelTier});
    if(opts.onText){opts.onText({text:'Thinking...',delta:''});opts.onText({text:'some words here',delta:''})}
    await new Promise(r=>setTimeout(r,5));const J=o=>({text:'```json\n'+JSON.stringify(o)+'\n```',truncated:false,sources:[{url:'https://example.com/a',title:'A'},{url:'javascript:alert(1)',title:'bad'}]});
    if(prompt.includes('"stock":[{"date"')){const st=[],ix=[];for(let i=1;i<=12;i++){const d=new Date();d.setDate(d.getDate()-i);if(d.getDay()===0||d.getDay()===6)continue;st.push({date:ymd(d),close:1900+i*3});ix.push({date:ymd(d),close:80000+i*50})}st.push({date:'2099-01-01',close:5});return J({stock:st,index:ix})}
    if(prompt.includes('"questions"'))return J({questions:[{q:'Q1?',options:['a','b','c','d'],answer:1,why:'Because'},{q:'Q2?',options:['a','b','c','d'],answer:0,why:'x'},{q:'Q3?',options:['a','b'],answer:5,why:'y'},{q:'',options:[]},{q:'Q5?',options:['a','b','c','d'],answer:'2',why:'z'}]});
    if(prompt.startsWith('You are a careful equity research partner')||prompt.includes('Question: '))return {text:'**Answer** here\n- point one\n- point two <img src=x onerror=alert(1)>',sources:[{url:'https://ans.example/1',title:'t'}]};
    if(prompt.includes('"items":[{'))return J({items:[
      {date:ago(1),headline:'Company wins ₹800 crore order <script>x</script>',category:'order',summary:'Big order from a state utility.',surprise:'positive',expectedBefore:'Analysts expected steady orders',expected:{dir:'up',low:2,high:6,horizon:'1 week',conf:'medium',why:'Adds 15% to order book'},actualSoFar:'Up 3% today',threat:'',source:'https://news.example.com/1'},
      {date:ago(3),headline:'Q2 profit misses estimates',category:'results',summary:'Profit fell 8% vs estimates.',surprise:'negative',expected:{dir:'down',low:-7,high:-2,horizon:'1 day',conf:'high',why:'Margin squeeze'},threat:'Margins falling two quarters',source:'https://news.example.com/2'},
      {date:ago(10),headline:'RBI keeps repo rate unchanged',category:'rbi',summary:'As expected.',surprise:'neutral',expected:{dir:'flat',low:-1,high:1,horizon:'1 day',conf:'low',why:'Priced in'},source:'not a url'},
      {date:'garbage',headline:'',category:'xx'}]});
    if(prompt.includes('"asOf"'))return J({asOf:ago(0),price:1850.5,marketCap:'₹14,000 cr',pe:42.1,pb:9,evEbitda:28,roe:24,roce:31,debtEquity:0.05,divYield:0.4,pe5yMedian:35,high52:2300,low52:1400,epsTtm:44,fcfPerShare:38,nextEvent:{name:'Q3 results',date:ago(-20)},consensus:{period:'Q3 FY27',revenue:'₹520 cr',ebitda:'₹110 cr',pat:'₹80 cr',eps:'11.2'},fy:{period:'FY27',revenue:'₹2,000 cr',pat:'₹310 cr',eps:'44'},targets:{avg:2100,high:2500,low:1600,analysts:6},ratings:{buy:4,hold:2,sell:0},guidance:'20% growth',revisions:'Cut 3% last month',impliedMove:'±7%',pricedIn:'About 18% growth',mood:'Pessimistic',keyDebates:['Margins','Order inflow'],sources:['https://x.example/1','bad']});
    if(prompt.includes('"name":"","category"')&&prompt.includes('scheduled events'))return J({events:[{date:ago(-12),name:'Q3 results',category:'results',why:'Key',confirmed:true},{date:ago(-30),name:'RBI policy',category:'rbi',why:'Rates',confirmed:false},{date:'bad',name:'x'}]});
    if(prompt.includes('"factors"'))return J({factors:[{key:'repo',reading:'5.5% (Oct 2026)',trend:'rising',effect:-1,why:'Higher cost'},{key:'crude',reading:'$95',trend:'falling',effect:-2,why:'Input'},{key:'zzz',reading:'x'}],sector:[{name:'Copper price',reading:'$9,800/t',trend:'rising',why:'Main input'}],summary:'Mild headwind.',sources:['https://m.example/1']});
    if(prompt.includes('most important share-price-moving events')){const ev=[];const cats=['results','results','order','rbi','rating','results','guidance','crude','block','results'];for(let i=0;i<24;i++){const c=cats[i%cats.length];const sp=['positive','negative','neutral'][i%3];ev.push({date:ago(1400-i*55),title:`Past event ${i} ${c}`,category:c,surprise:sp,summary:'Something happened.',m1:sp==='positive'?3+i%4:sp==='negative'?-4-i%3:0.5,m5:sp==='positive'?5:-3,m20:sp==='positive'?7:-6,confirmed:i%4!==0,lesson:i%5===0?'Watch margins':'',source:'https://h.example/'+i})}ev.push({date:'nonsense',title:'bad'});return J({events:ev})}
    if(prompt.includes('"m1":0,"m5":null'))return J({m1:-2.5,m5:-4,m20:null,idx1:0.2,note:'Fell',confirmed:true,source:'https://o.example/1'});
    if(prompt.includes('"why":"2-3 plain sentences"'))return J({why:'The market focused on margins, not the order.',lesson:'Margins matter more than orders for this stock.',sources:['https://pm.example/1']});
    if(prompt.includes('"text":"..."'))return J({text:'- Makes transformers\n- 60% exports',sources:['https://d.example/1']});
    if(prompt.includes('"scores"'))return J({scores:Array.from({length:15},(_,i)=>({i:i+1,score:[1,0.5,0][i%3],why:'Reason '+i}))});
    if(prompt.includes('"questions"'))return J({questions:[{q:'Q1?',options:['a','b','c','d'],answer:1,why:'Because'},{q:'Q2?',options:['a','b','c','d'],answer:0,why:'x'},{q:'Q3?',options:['a','b'],answer:5,why:'y'},{q:'',options:[]},{q:'Q5?',options:['a','b','c','d'],answer:'2',why:'z'}]});
    if(prompt.includes('"lot":0'))return J({spot:1850,lot:275,step:20,expiry:ago(-25),iv:38,ivRank:72,callP:62,putP:58,note:''});
    return {text:'**Answer** here\n- point one\n- point two <img src=x onerror=alert(1)>',sources:[{url:'https://ans.example/1',title:'t'}]}};
  f.limits=async()=>({images:false,webSearch:true});return f}
function csv(days,start,drift,ph=0){let p=start;const rows=['Date,Open,High,Low,Close,Adj Close,Volume'];for(let i=days;i>=0;i--){const d=new Date();d.setDate(d.getDate()-i);if(d.getDay()===0||d.getDay()===6)continue;p*=1+drift+(Math.sin(i*1.7+ph)*0.012)+(ph?0:(i%97===0?0.06:i%89===0?-0.05:0));rows.push(`${ymd(d)},1,1,1,"${p.toFixed(2)}",${p.toFixed(2)},100`)}return rows.join('\n')}
const MONF=['January','February','March','April','May','June','July','August','September','October','November','December'];
function bsecsv(days,start,drift){let p=start;const rows=['Date,Open Price,High Price,Low Price,Close Price,WAP,No.of Shares'];for(let i=days;i>=14;i--){const d=new Date();d.setDate(d.getDate()-i);if(d.getDay()===0||d.getDay()===6)continue;p*=1+drift+(Math.sin(i*1.7)*0.012)+(i%97===0?0.06:i%89===0?-0.05:0);rows.push(`${d.getDate()}-${MONF[d.getMonth()]}-${d.getFullYear()},1,1,1,${p.toFixed(2)},1,100`)}return rows.join('\n')}
function boot(label){const vc=new VirtualConsole();vc.on('jsdomError',e=>{const m=String(e.message||e);if(/Could not parse CSS|Not implemented: navigation/i.test(m))return;errors.push(label+' jsdomError: '+m+(e.detail?' '+e.detail:''))});vc.on('error',(...a)=>errors.push(label+' console.error: '+a.map(String).join(' ')));
  const dom=new JSDOM(html,{runScripts:'dangerously',pretendToBeVisual:true,url:'https://artifact.example/',virtualConsole:vc,beforeParse(w){w.claude={use:async n=>n==='db'?makeDb():n==='sample'?fakeSample():null};w.Element.prototype.scrollIntoView=function(){};w.scrollTo=()=>{};w.addEventListener('error',e=>errors.push(label+' window error: '+e.message));w.addEventListener('unhandledrejection',e=>errors.push(label+' unhandled: '+(e.reason&&e.reason.message||e.reason)))}});
  return dom}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function waitIdle(w,ms=4000){const t=Date.now();await sleep(30);while(Date.now()-t<ms){if(w.document.getElementById('busy').hidden)break;await sleep(20)}await sleep(30)}
function click(w,sel,label){const el=typeof sel==='string'?w.document.querySelector(sel):sel;if(!el){errors.push('MISSING element: '+(label||sel));return false}el.dispatchEvent(new w.MouseEvent('click',{bubbles:true}));return true}
function typeIn(w,sel,val,ev='input'){const el=w.document.querySelector(sel);if(!el){errors.push('MISSING input: '+sel);return}el.value=val;el.dispatchEvent(new w.Event(ev,{bubbles:true}))}
async function go(w,tab){w.location.hash=tab;await sleep(40);if(!w.document.querySelector('#v-'+tab).classList.contains('on'))errors.push('tab did not open: '+tab)}
const txt=(w,sel)=>(w.document.querySelector(sel)||{}).textContent||'';
(async()=>{
  const dom=boot('A');const w=dom.window,d=w.document;await sleep(200);
  console.log('sync:',txt(w,'#sync'));
  // create stock
  typeIn(w,'#nf-name','Shilchar Technologies');typeIn(w,'#nf-tic','531201');typeIn(w,'#nf-sym','SHILCTECH');d.querySelector('#newF').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));await sleep(100);
  console.log('title:',txt(w,'#titleBox h1'),'| tab today on:',d.querySelector('#v-today').classList.contains('on'));
  // full scan
  click(w,'[data-act="scan"]');await waitIdle(w);await sleep(100);
  console.log('news cards:',d.querySelectorAll('#v-today article').length,'| alerts:',d.querySelectorAll('#v-today .alert').length);
  if(d.body.innerHTML.includes('<script>x</script>'))errors.push('XSS: unescaped headline');
  if(d.querySelector('a[href^="javascript"]'))errors.push('XSS: javascript link');
  // memory backfill
  await go(w,'memory');click(w,'[data-act="backfill"]');await waitIdle(w);
  console.log('backfill modal items:',d.querySelectorAll('[data-bf]').length);click(w,'[data-act="bfadd"]');await sleep(80);
  console.log('events now:',d.querySelectorAll('#evList .ev').length,'| patterns rows:',d.querySelectorAll('#v-memory .prow').length);
  typeIn(w,'#evQ','results');console.log('filtered events:',d.querySelectorAll('#evList .ev').length);typeIn(w,'#evQ','');
  // prices
  await go(w,'setup');typeIn(w,'#t-stock',bsecsv(1600,1000,0.0006));click(w,'[data-act="pimp"][data-k="stock"]');await sleep(80);typeIn(w,'#t-index',csv(1600,20000,0.0003,2.1));click(w,'[data-act="pimp"][data-k="index"]');await sleep(80);
  console.log('toast:',txt(w,'#toast'));
  console.log('hero paths:',d.querySelectorAll('#hero path').length,'pins:',d.querySelectorAll('#hero .pin').length,'callouts:',d.querySelectorAll('#hero .call').length);
  // pin click
  const pin=d.querySelector('#hero .pin');if(pin){click(w,pin);await sleep(20);console.log('hero detail:',txt(w,'#heroDetail').slice(0,60))}
  ['1Y','3Y','5Y','ALL'].forEach(r=>click(w,`[data-act="range"][data-v="${r}"]`));
  // add manual event via modal
  await go(w,'memory');click(w,'[data-act="evadd"]');await sleep(20);typeIn(w,'#ef-date',ago(200));typeIn(w,'#ef-title','Manual results beat');typeIn(w,'#ef-m1','5.5');typeIn(w,'#ef-est','100');typeIn(w,'#ef-act','112');w.document.querySelector('#ef-cat').value='results';w.document.querySelector('#ef-sur').value='positive';
  d.querySelector('#evF').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));await sleep(50);console.log('after add events:',d.querySelectorAll('#evList .ev').length,'toast:',txt(w,'#toast'));
  // edit & delete event
  const eb=d.querySelector('#evList [data-act="evedit"]');click(w,eb);await sleep(20);const del=d.querySelector('#modal [data-act="evdel"]');click(w,del);click(w,d.querySelector('#modal [data-act="evdel"]'));await sleep(30);console.log('after delete events:',d.querySelectorAll('#evList .ev').length);
  click(w,'[data-act="recompute"]');await sleep(30);
  // brain: backtest
  await go(w,'brain');click(w,'[data-act="bt"]');await sleep(80);console.log('bt toast:',txt(w,'#toast'));console.log('brain kv:',[...d.querySelectorAll('#v-brain .kv b')].map(x=>x.textContent).join(' | '));
  console.log('win chart paths:',d.querySelectorAll('#winCh path').length,'err chart paths:',d.querySelectorAll('#errCh path').length,'strategy rows:',d.querySelectorAll('#v-brain .prow').length);
  click(w,'[data-act="decF"][data-v="bt"]');await sleep(20);console.log('bt win paths:',d.querySelectorAll('#winCh path').length,'note:',txt(w,'#winNote'));
  typeIn(w,'#a-thr','2');typeIn(w,'#a-hz','1m','change');click(w,'[data-act="bt"]');await sleep(50);
  // today: record outcome manual + mistakes
  await go(w,'today');click(w,'[data-act="newsF"][data-v="all"]');await sleep(20);
  const outBtns=d.querySelectorAll('[data-act="nout"]');console.log('outcome buttons:',outBtns.length);
  click(w,outBtns[0]);await sleep(20);if(d.querySelector('#modal [data-act="ocsv"]')){click(w,'#modal [data-act="ocsv"]');await sleep(30)}else{typeIn(w,'#om1','-6');click(w,'#modal [data-act="oman"]');await sleep(30)}
  console.log('after outcome toast:',txt(w,'#toast'));
  const ob=d.querySelectorAll('[data-act="nout"]');click(w,ob[ob.length-1]);await sleep(20);click(w,'#modal [data-act="oai"]');await waitIdle(w);console.log('ai outcome toast:',txt(w,'#toast'));
  const pm=d.querySelector('[data-act="pm"]');if(pm){click(w,pm);await waitIdle(w);console.log('pm toast:',txt(w,'#toast'))}else console.log('no mistakes marked');
  click(w,'[data-act="nsave"]');if(d.querySelector('[data-act="ntrack"]'))click(w,'[data-act="ntrack"]');click(w,'[data-act="ndis"]');await sleep(20);click(w,'[data-act="newsF"][data-v="dismissed"]');click(w,'[data-act="nundis"]');click(w,'[data-act="newsF"][data-v="open"]');
  click(w,'[data-act="cal"]');await waitIdle(w);
  // daily cycle
  click(w,'[data-act="cycle"]');await waitIdle(w,6000);await sleep(100);console.log('cycle toast:',txt(w,'#toast'));
  await go(w,'brain');console.log('decision rows:',d.querySelectorAll('#v-brain details.dec').length,'mistake rows:',d.querySelectorAll('[data-nlesson]').length);
  const nl=d.querySelector('[data-nlesson]');if(nl){nl.value='My lesson';nl.dispatchEvent(new w.Event('input',{bubbles:true}));await sleep(800)}
  // options
  await go(w,'today');const nt=d.querySelector('[data-act="ntrade"]');click(w,nt);await sleep(60);console.log('options tab on:',d.querySelector('#v-options').classList.contains('on'));
  click(w,'[data-act="optai"]');await waitIdle(w);console.log('spot field:',d.querySelector('#o-spot').value,'iv:',d.querySelector('#o-iv').value,'ivLevel',d.querySelector('#o-ivl').value);
  for(const view of ['up','down','big','quiet']){typeIn(w,'#o-view',view,'change');await sleep(10);console.log(' view',view,'strats:',[...d.querySelectorAll('#optStrat .strat b')].map(x=>x.textContent).join(', '))}
  typeIn(w,'#o-view','up','change');typeIn(w,'#o-myMove','9');const use=d.querySelector('[data-act="strat"]');click(w,use);await sleep(30);
  console.log('legs:',d.querySelectorAll('#legs .leg').length,'kv:',[...d.querySelectorAll('#optOut .kv b')].map(x=>x.textContent).join(' | '),'pay paths:',d.querySelectorAll('#payCh path').length);
  for(const k of Object.keys({lc:1,lco:1,bcs:1,lp:1,bps:1,ls:1,lg:1,ic:1,pec:1,pep:1})){w.document.querySelector('#optStrat').insertAdjacentHTML('beforeend',`<button id="tb-${k}" data-act="strat" data-k="${k}"></button>`);click(w,'#tb-'+k);await sleep(5);const kv=[...d.querySelectorAll('#optOut .kv b')].map(x=>x.textContent);if(kv.some(x=>/NaN|undefined|Infinity/.test(x)))errors.push('bad kv for '+k+': '+kv.join('|'));console.log(' strat',k,kv.join(' | '))}
  click(w,'[data-act="legadd"]');await sleep(10);typeIn(w,'#legs .leg:last-child input[aria-label="Strike"]','1900');click(w,'[data-act="price"]');await sleep(10);
  click(w,'[data-act="tsave"]');await sleep(20);console.log('paper trades:',d.querySelectorAll('[data-act="tclose"]').length);
  click(w,'[data-act="tclose"]');await sleep(10);typeIn(w,'#tc-spot','2000');click(w,'#modal [data-act="tmark"]');console.log('mark:',txt(w,'#tc-val'));click(w,'#modal [data-act="tcloseSave"]');await sleep(20);console.log('after close toast:',txt(w,'#toast'));
  click(w,'[data-act="legclear"]');await sleep(10);
  // expectations
  await go(w,'expect');click(w,'[data-act="snap"]');await waitIdle(w);click(w,'[data-act="usePrice"]');await sleep(10);typeIn(w,'#r-mine','25');console.log('rdcf:',txt(w,'#rdcfOut'));console.log('er circles:',d.querySelectorAll('#erCh circle').length);
  // macro
  await go(w,'macro');click(w,'[data-act="macro"]');await waitIdle(w);console.log('macro meter:',txt(w,'#macroMeter'));
  const sel=d.querySelector('[data-bind="macro.factors.0.effect"]');sel.value='2';sel.dispatchEvent(new w.Event('change',{bubbles:true}));
  click(w,'[data-act="dos"][data-k="business"]');await waitIdle(w);console.log('dossier:',d.querySelector('[data-bind="dossier.business.text"]').value.slice(0,20));click(w,'[data-act="dosundo"][data-k="business"]');await sleep(10);
  click(w,'[data-act="checkai"]');await waitIdle(w);console.log('check total:',txt(w,'#checkTotal'));click(w,'[data-act="cscore"][data-i="0"][data-v="1"]');click(w,'[data-act="cadd"]');await sleep(10);click(w,'[data-act="cdel"][data-i="15"]');
  click(w,'[data-act="kadd"]');await sleep(10);typeIn(w,'[data-bind="kpis.0.data"]','Q1 FY26 = 10\nQ2 FY26 = 12\nQ3 FY26: 15');console.log('kpi:',txt(w,'#ks-0'));click(w,'[data-act="kdel"][data-i="0"]');
  // study
  await go(w,'study');click(w,'[data-act="quiz"]');await waitIdle(w);const qs=d.querySelectorAll('#quizBox .rule').length;console.log('quiz q:',qs);for(let i=0;i<qs;i++){click(w,`[data-act="qa"][data-i="${i}"][data-j="0"]`);await sleep(5)}console.log('quiz score:',txt(w,'#quizBox .big'));
  const tk=d.querySelector('input[data-task="b2"]');tk.checked=true;tk.dispatchEvent(new w.Event('change',{bubbles:true}));
  typeIn(w,'#noteIn','A key insight');click(w,'[data-act="noteadd"]');await sleep(10);const nd=d.querySelector('[data-act="notedel"]');click(w,nd);click(w,d.querySelector('[data-act="notedel"]'));
  // plan
  await go(w,'plan');typeIn(w,'#p-variant','The market thinks growth will slow but exports will double in three years.');typeIn(w,'#p-kill','Two quarters of falling margins');typeIn(w,'#p-size','5');typeIn(w,'#p-stop','1500');console.log('readiness:',txt(w,'#gateBox .big'));
  click(w,'[data-act="askp"]');await sleep(80);console.log('ask tab on:',d.querySelector('#v-ask').classList.contains('on'),'draft:',d.querySelector('#askIn').value.slice(0,30));
  click(w,'[data-act="ask"]');await waitIdle(w);console.log('chat msgs:',d.querySelectorAll('#chat .msg').length);if(d.querySelector('#chat img'))errors.push('XSS in chat');
  // setup: copy/import/new stock/switch/delete
  await go(w,'setup');typeIn(w,'#s-name','Shilchar Tech');click(w,'[data-act="copyjson"]');await sleep(20);const bk=d.querySelector('#impT').value;console.log('backup length:',bk.length);
  click(w,'[data-act="prune"]');await sleep(10);
  click(w,'[data-act="newstock"]');await sleep(20);typeIn(w,'#nf-name','Second Co');d.querySelector('#newF').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));await sleep(30);
  await go(w,'setup');console.log('stocks listed:',d.querySelectorAll('#v-setup [data-act="delstock"]').length);
  for(const t of ['today','brain','memory','options','expect','macro','study','plan','ask','setup']){await go(w,t);if(d.querySelector('#v-'+t+' .alert')&&/went wrong/.test(txt(w,'#v-'+t)))errors.push('render fail in empty stock tab '+t)}
  const ds=d.querySelector('#v-setup [data-act="delstock"]');click(w,ds);click(w,d.querySelector('#v-setup [data-act="delstock"]'));await sleep(30);
  d.querySelector('#impT').value=bk;click(w,'[data-act="importjson"]');await sleep(30);console.log('after import title:',txt(w,'#titleBox h1'));
  // all tabs render for main stock
  for(const t of ['today','brain','memory','options','expect','macro','study','plan','ask','setup']){await go(w,t);if(/went wrong/.test(txt(w,'#v-'+t)))errors.push('render fail tab '+t)}
  w.dispatchEvent(new w.Event('resize'));await sleep(1500);
  console.log('cloud docs:',STORE.size,'dirty:',txt(w,'#sync'));
  console.log('AI calls:',calls.length,'web calls:',calls.filter(c=>c.web).length);
  // reload from cloud in a fresh window (new localStorage)
  const dom2=boot('B');const w2=dom2.window;await sleep(400);console.log('reload title:',w2.document.querySelector('#titleBox h1').textContent,'| events:',(()=>{w2.location.hash='memory';return ''})());await sleep(60);console.log('reload events:',w2.document.querySelectorAll('#evList .ev').length,'news:',[...STORE.keys()].filter(k=>k.includes('/news/')).length);
  // in-app price update
  w2.location.hash='today';await sleep(60);click(w2,'[data-act="prices"]');await waitIdle(w2);console.log('prices toast:',w2.document.querySelector('#toast').textContent,'| price line:',(w2.document.querySelector('#v-today p.sm')||{}).textContent);
  // simulate the scheduled task writing straight into the db
  const sidKey=[...STORE.keys()].find(k=>/^stocks\/[^/]+$/.test(k));const base=sidKey;console.log('stock doc:',base);
  STORE.set(base+'/news/tTASK1',{date:ago(8),fetched:ago(8),headline:'Task found: big export order',category:'order',summary:'From the daily task.',surprise:'positive',expected:{dir:'up',low:2,high:5,horizon:'1 week',conf:'medium',why:'x'},status:'new',by:'task',source:'https://t.example/1'});
  STORE.set(base+'/news/tTASK2',{date:ago(1),fetched:ago(1),headline:'Task found: ASM stage 1',category:'surveillance',surprise:'negative',expected:{dir:'down',low:-4,high:-1,horizon:'1 day'},status:'new',by:'task'});
  STORE.set(base+'/news/tBAD',{headline:12345,category:'zzz',expected:'oops',status:'weird'});
  for(let i=1;i<=13;i++){const d=new Date();d.setDate(d.getDate()-i);if(d.getDay()===0||d.getDay()===6)continue;const id=ymd(d);STORE.set(base+'/quotes/'+id,{id,date:id,close:2000-i*7,idx:81000-i*20,src:'task'})}
  const dom4=boot('D');const w4=dom4.window;await sleep(600);w4.location.hash='brain';await sleep(80);
  const tr=[...w4.document.querySelectorAll('#v-brain details.dec')].map(x=>x.textContent.replace(/\s+/g,' ').slice(0,110));console.log('decisions after task data:',tr.length);tr.slice(0,4).forEach(x=>console.log('  ',x));
  w4.location.hash='today';await sleep(80);console.log('today price line:',(w4.document.querySelector('#v-today p.sm')||{}).textContent);
  console.log('task news outcome:',JSON.stringify(STORE.get(base+'/news/tTASK1').actual||null).slice(0,120));
  // no claude at all
  const vc3=new VirtualConsole();vc3.on('jsdomError',e=>{if(!/Could not parse CSS/.test(e.message))errors.push('C '+e.message)});const dom3=new JSDOM(html,{runScripts:'dangerously',pretendToBeVisual:true,url:'https://x.example/',virtualConsole:vc3});await sleep(150);console.log('no-claude sync:',dom3.window.document.querySelector('#sync').textContent);
  console.log('\nERRORS:',errors.length);errors.forEach(e=>console.log(' -',e));process.exit(errors.length?1:0)})().catch(e=>{console.log('TEST CRASH',e);console.log(errors);process.exit(1)});
