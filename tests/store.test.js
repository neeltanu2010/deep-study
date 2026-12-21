// Tests the permanent cloud storage: Worker /api/db, /api/backups and the nightly backup,
// with a fake D1 built on node:sqlite; and the page using it (phone data copied up, reloaded from cloud).
const fs=require('fs'),path=require('path');const {DatabaseSync}=require('node:sqlite');const {JSDOM,VirtualConsole}=require('jsdom');
let errors=[];const ok=(c,m)=>{if(!c){errors.push(m);console.log('FAIL',m)}else console.log('ok  ',m)};
function fakeD1(){const db=new DatabaseSync(':memory:');
  const stmt=(sql,args=[])=>({bind:(...a)=>stmt(sql,a),run:async()=>{db.prepare(sql).run(...args);return{success:true}},all:async()=>({results:db.prepare(sql).all(...args).map(r=>({...r}))}),first:async()=>{const r=db.prepare(sql).get(...args);return r?{...r}:null},_x:()=>db.prepare(sql).run(...args)});
  return{prepare:sql=>stmt(sql),batch:async list=>{db.exec('BEGIN');try{list.forEach(s=>s._x());db.exec('COMMIT')}catch(e){db.exec('ROLLBACK');throw e}return list.map(()=>({success:true}))},raw:db}}
(async()=>{
  const W=await require('./load-worker.js')();
  const D1=fakeD1();const env={APP_PASSWORD:'pw',DB:D1,ASSETS:{fetch:async()=>new Response('asset')}};
  const call=(p,body,key='pw',method='POST')=>W.fetch(new Request('https://x.example'+p,{method,headers:{'x-app-key':key},body:body?JSON.stringify(body):undefined}),env);
  let r=await W.fetch(new Request('https://x.example/api/status'),env);let d=await r.json();
  ok(d.store===true&&d.password===true&&d.key===false&&d.ai===false,'status shows each part separately');
  r=await call('/api/db',{op:'list',parent:'stocks'},'bad');ok(r.status===401,'wrong password refused');
  r=await W.fetch(new Request('https://x.example/api/db',{method:'POST',body:'{}'}),{...env,DB:undefined});ok(r.status===503,'no DB binding -> clear error');
  r=await call('/api/db',{op:'set',path:'stocks/BSE',data:{name:'BSE Ltd'}});ok(r.status===200,'set main doc');
  await call('/api/db',{op:'set',path:'stocks/BSE/news/n1',data:{headline:'A',date:'2026-12-01'}});
  await call('/api/db',{op:'set',path:'stocks/BSE/news/n2',data:{headline:'B',date:'2026-12-02'}});
  await call('/api/db',{op:'set',path:'stocks/BSE/series/stock',data:{rows:[['2026-12-01',100]]}});
  await call('/api/db',{op:'set',path:'stocks/BSE/news/n1',data:{headline:'A2',date:'2026-12-01'}});
  d=await (await call('/api/db',{op:'list',parent:'stocks/BSE/news'})).json();
  ok(d.docs.length===2&&d.docs.find(x=>x.id==='n1').data.headline==='A2','list returns docs, set overwrites');
  r=await call('/api/db',{op:'set',path:'stocks/../x',data:{}});ok(r.status===400,'bad path refused');
  r=await call('/api/db',{op:'set',path:'stocks/BSE/news',data:{}});ok(r.status===400,'collection path refused as document');
  r=await call('/api/db',{op:'set',path:'stocks/BSE/news/big',data:{x:'y'.repeat(2e6)}});ok(r.status===413,'too-large doc refused with 413');
  await call('/api/db',{op:'delete',path:'stocks/BSE/news/n2'});
  d=await (await call('/api/db',{op:'list',parent:'stocks/BSE/news'})).json();
  const trash=D1.raw.prepare('SELECT * FROM trash').all();
  ok(d.docs.length===1&&trash.length===1&&JSON.parse(trash[0].data).headline==='B','delete moves the item to trash (kept forever)');
  // an old backup row must survive new snapshots
  D1.raw.prepare("INSERT INTO snaps (day,part,parts,size,at,data) VALUES ('2025-01-01',0,1,5,'x','old')").run();
  d=await (await call('/api/backups/now')).json();ok(d.day&&d.size>0,'backup now works');
  d=await (await call('/api/backups/now')).json();
  const rows=[...D1.raw.prepare('SELECT day,part FROM full').all(),...D1.raw.prepare('SELECT day,part FROM snaps').all()];
  ok(rows.length===2&&rows.some(x=>x.day==='2025-01-01'),'second backup same day replaces only today; old days kept');
  ok(D1.raw.prepare('SELECT COUNT(*) n FROM history').get().n>=4,'every item is also kept in the day-by-day history');
  d=await (await call('/api/backups',null,'pw','GET')).json();ok(d.days.length===2&&d.days[0].day>d.days[1].day,'backup list, newest first');
  r=await call('/api/backups/'+d.days[0].day,null,'pw','GET');const b=JSON.parse(await r.text());
  ok(b.app==='deep-study'&&b.stocks.BSE.main.name==='BSE Ltd'&&b.stocks.BSE.news.length===1&&b.stocks.BSE.series.stock.rows.length===1,'backup restores to the app format');
  // big data is split into parts and joined back
  const rnd=()=>Math.random().toString(36).slice(2);const rowsBig=[];for(let i=0;i<60000;i++)rowsBig.push([rnd(),rnd(),rnd()]);
  for(let i=0;i<3;i++)await call('/api/db',{op:'set',path:'stocks/BSE/series/s'+i,data:{rows:rowsBig.slice(i*20000,(i+1)*20000)}});
  d=await (await call('/api/backups/now')).json();ok(d.parts>1,'large backup split into '+d.parts+' parts');
  r=await call('/api/backups/'+d.day,null,'pw','GET');ok(JSON.parse(await r.text()).stocks.BSE.series.s2.rows.length===20000,'large backup reads back whole');
  for(let i=0;i<3;i++)await call('/api/db',{op:'delete',path:'stocks/BSE/series/s'+i});
  // scheduled
  let waited=null;await W.scheduled({},env,{waitUntil:p=>{waited=p}});await waited;ok(!!waited,'nightly job runs a backup');

  // page: phone data copied up to the cloud, then a fresh phone loads it
  const html=fs.readFileSync(path.join(__dirname,'..','public','index.html'),'utf8');
  const fresh={APP_PASSWORD:'pw',DB:fakeD1(),ASSETS:env.ASSETS};
  const page=async(ls)=>{const vc=new VirtualConsole();vc.on('jsdomError',e=>{if(!/Could not parse CSS|scrollIntoView/.test(e.message))errors.push('page '+e.message)});
    const dom=new JSDOM(html,{runScripts:'dangerously',pretendToBeVisual:true,url:'https://deep-study.example/#setup',virtualConsole:vc,beforeParse(w){
      if(ls)w.localStorage.setItem('deepstudy:v1',ls);
      w.fetch=async(u,o)=>W.fetch(new Request(new URL(u,'https://deep-study.example/').href,o),fresh);
      w.prompt=()=>'pw';w.alert=()=>{};w.confirm=()=>true;w.Element.prototype.scrollIntoView=function(){};w.scrollTo=()=>{}}});
    for(let i=0;i<40&&!(dom.window.__deepstudy.loaded()&&dom.window.__deepstudy.idle());i++)await new Promise(r=>setTimeout(r,150));
    await new Promise(r=>setTimeout(r,1500));return dom.window};
  const local={st:{cur:'BSE',stocks:{BSE:{main:{id:'BSE',name:'BSE Ltd',ticker:'BSE',symbol:'BSE',index:'Nifty 50'},events:[],news:[{id:'p1',headline:'Phone news',date:'2026-12-10',category:'other'}],snaps:[],notes:[],trades:[{id:'t1',auto:true,status:'open',date:'2026-12-10',headline:'Phone news',sit:'up'}],quotes:[{id:'2026-12-18',date:'2026-12-18',close:4317.1}],series:{}}}},dirty:[]};
  let w=await page(JSON.stringify(local));
  ok(/Saved to Cloudflare/.test(w.document.querySelector('#sync').textContent),'page says saved to Cloudflare');
  let n=fresh.DB.raw.prepare("SELECT path FROM docs").all().map(x=>x.path);
  ok(n.includes('stocks/BSE')&&n.includes('stocks/BSE/news/p1')&&n.includes('stocks/BSE/trades/t1')&&n.includes('stocks/BSE/quotes/2026-12-18'),'phone data copied up to the cloud ('+n.length+' docs)');
  ok(Object.keys(w.__deepstudy.state().stocks).length===1,'phone data not wiped on first connect');
  w.close();
  w=await page(null);
  const st=w.__deepstudy.state().stocks;ok(st.BSE&&st.BSE.news.some(x=>x.id==='p1')&&st.BSE.quotes.length===1,'a new phone with empty storage loads everything from the cloud');
  await new Promise(r=>setTimeout(r,300));const box=w.document.querySelector('#cfBk');ok(box&&/No cloud backups yet|daily cloud backup/.test(box.textContent),'Setup shows cloud backups box: '+(box&&box.textContent.slice(0,60)));
  console.log('\nERRORS:',errors.length);process.exit(errors.length?1:0);
})().catch(e=>{console.log('CRASH',e);process.exit(1)});
