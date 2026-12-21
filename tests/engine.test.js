// Tests tools/engine.js end to end with made-up data, and that its backup file restores in the page.
const fs=require('fs'),path=require('path'),os=require('os'),{execFileSync}=require('child_process');const {JSDOM,VirtualConsole}=require('jsdom');
let errors=[];const ok=(c,m)=>{if(!c){errors.push(m);console.log('FAIL',m)}else console.log('ok  ',m)};
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'eng-'));const ENGINE=path.join(__dirname,'..','tools','engine.js');
const wr=(name,rows,ver)=>{const f=path.join(tmp,name+'.jsonl');fs.writeFileSync(f,rows.map(([id,d])=>JSON.stringify({id,data:d,version:ver||1})).join('\n'));return f};
const days=[];{const d=new Date('2026-11-02T06:00:00Z');while(days.length<45){if(d.getUTCDay()%6)days.push(d.toISOString().slice(0,10));d.setUTCDate(d.getUTCDate()+1)}}
let p=4000,ix=25000;const quotes=days.map((d,i)=>{p*=1+Math.sin(i*1.3)*0.02+0.002;ix*=1+Math.sin(i*0.7)*0.004;return[d,{id:d,date:d,close:+p.toFixed(1),idx:+ix.toFixed(1),src:'task'}]});
const news=[24,27,30,33,36,41].map((k,i)=>['n'+i,{date:days[k],fetched:days[k],headline:'News '+i,category:['volumes','sebi','rating'][i%3],summary:'x',surprise:['positive','negative','neutral'][i%3],expected:{dir:['up','down','flat'][i%3],low:i%3===1?-5:2,high:i%3===1?-2:5,horizon:'1 week',conf:'medium',why:'x'},status:'new',by:'task'}]);
const events=[3,8,12,18,24].map((k,i)=>['e'+i,{date:days[k],title:'Event '+i,category:'volumes',surprise:i%2?'negative':'positive',src:'manual',m1:i%2?-3:3,m5:i%2?-4:4,m20:i%2?-5:5}]);
const main={name:'BSE Ltd',ticker:'BSE',symbol:'BSE',exchange:'NSE',index:'Nifty 50',auto:{on:true,thr:'1.5',hz:'1w',iv:'35',crush:'30'}};
const run=(now,files,out)=>JSON.parse(execFileSync('node',[ENGINE,'--out',out,...Object.entries(files).map(([c,f])=>c+'='+f)],{env:{...process.env,DEEPSTUDY_NOW:now},encoding:'utf8'}));
(async()=>{
  const files={'stocks':wr('stocks',[['BSE',main]]),'stocks/BSE/news':wr('news',news),'stocks/BSE/quotes':wr('quotes',quotes),'stocks/BSE/events':wr('events',events),'stocks/BSE/trades':wr('trades',[])};
  const out1=path.join(tmp,'o1');const s1=run(days[44]+'T11:00:00Z',files,out1);const x=s1.stocks[0];
  ok(!s1.pageErrors.length,'no page errors');ok(x.openedThisRun.length===6,'opened a decision for every recent news item ('+x.openedThisRun.length+')');
  ok(x.scoredThisRun.length>=3,'scored decisions whose week has passed ('+x.scoredThisRun.length+')');
  ok(x.vsSimpleRules&&x.vsSimpleRules.long.n===x.scoredThisRun.filter(t=>!t.late).length,'simple-rule comparison covers the same scored decisions');
  ok(x.vsSimpleRules.verdict.code==='early','verdict waits for 20 trades');
  const man=JSON.parse(fs.readFileSync(path.join(out1,'manifest.json')));const all=man.batches.flat();
  ok(all.length===s1.docsToWrite&&all.every(e=>fs.existsSync(e.file_path)&&e.op==='set'),'manifest lists every changed document');
  ok(all.filter(e=>/\/trades\//.test(e.path)).every(e=>!e.ifVersion),'new trades have no ifVersion');ok(all.some(e=>/\/news\//.test(e.path)&&e.ifVersion===1),'changed news carry their version');
  ok(man.batches.every(b=>b.length<=40),'batches are small enough');ok(all[all.length-1].path==='stocks/BSE','stock document written last');
  // second run on the result: nothing to do
  const b=JSON.parse(fs.readFileSync(path.join(out1,'backup-after.json'))).stocks.BSE;
  const f2={'stocks':wr('s2',[['BSE',b.main]],2)};['news','trades','events','quotes'].forEach(c=>f2['stocks/BSE/'+c]=wr('x2'+c,b[c].map(d=>[d.id,d]),2));
  const s2=run(days[44]+'T12:00:00Z',f2,path.join(tmp,'o2'));ok(s2.docsToWrite===0,'a second run the same day changes nothing');
  // backup restores in the page
  const vc=new VirtualConsole();vc.on('jsdomError',e=>{if(!/Could not parse CSS|Not implemented/.test(e.message))errors.push('page '+e.message)});
  const dom=new JSDOM(fs.readFileSync(path.join(__dirname,'..','public','index.html'),'utf8'),{runScripts:'dangerously',pretendToBeVisual:true,url:'https://r.example/',virtualConsole:vc,beforeParse(w){w.Element.prototype.scrollIntoView=function(){};w.scrollTo=()=>{};w.confirm=()=>true}});
  await new Promise(r=>setTimeout(r,300));const w=dom.window,doc=w.document;
  doc.querySelector('[data-tab="setup"],[href="#setup"]')?.click();w.location.hash='#setup';await new Promise(r=>setTimeout(r,200));
  const t=doc.querySelector('#impT');ok(!!t,'restore box present');t.value=fs.readFileSync(path.join(out1,'backup-after.json'),'utf8');doc.querySelector('[data-act="importjson"]').click();await new Promise(r=>setTimeout(r,200));
  const st=w.__deepstudy.state();ok(st.stocks.BSE&&st.stocks.BSE.trades.length===6,'backup file restores all decisions');
  w.location.hash='#brain';await new Promise(r=>setTimeout(r,200));ok(/better than simple rules/.test(doc.body.textContent),'Brain tab shows the simple-rules comparison');
  console.log('\nERRORS:',errors.length);process.exit(errors.length?1:0)})().catch(e=>{console.log('CRASH',e);process.exit(1)});
