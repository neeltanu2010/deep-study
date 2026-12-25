// Tests the accuracy rules through the daily engine (fake clock):
// fair-time rule, one trade per reaction day, index-relative scoring with costs,
// guessed outcomes not used, hindsight flag, bad prices left out, gaps not scored.
const fs=require('fs'),path=require('path'),os=require('os'),{execFileSync}=require('child_process');
let errors=[];const ok=(c,m)=>{if(!c){errors.push(m);console.log('FAIL',m)}else console.log('ok  ',m)};
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'acc-'));const ENGINE=path.join(__dirname,'..','tools','engine.js');
const wr=(name,rows)=>{const f=path.join(tmp,name+'.jsonl');fs.writeFileSync(f,rows.map(([id,d])=>JSON.stringify({id,data:d,version:1})).join('\n'));return f};
const run=(now,files,out)=>JSON.parse(execFileSync('node',[ENGINE,'--out',path.join(tmp,out),...Object.entries(files).map(([c,f])=>c+'='+f)],{env:{...process.env,DEEPSTUDY_NOW:now},encoding:'utf8'}));
const days=[];{const d=new Date('2026-11-02T06:00:00Z');while(days.length<40){if(d.getUTCDay()%6)days.push(d.toISOString().slice(0,10));d.setUTCDate(d.getUTCDate()+1)}}
const main={name:'BSE Ltd',ticker:'BSE',symbol:'BSE',exchange:'NSE',index:'Nifty 50',auto:{on:true,thr:'0.5',hz:'1w',iv:'35',crush:'30',cost:'0.1'}};
// stock rises 1%/day, index rises 0.5%/day -> 1-week move vs index about +2.5%
const quotes=days.map((d,i)=>[d,{id:d,date:d,close:+(4000*Math.pow(1.01,i)).toFixed(2),idx:+(25000*Math.pow(1.005,i)).toFixed(2),src:'task'}]);
const N=(id,o)=>[id,{headline:'Headline '+id+' '+Math.random().toString(36).slice(2,8),category:'volumes',summary:'x',surprise:'positive',expected:{dir:'up',low:2,high:4,horizon:'1 week',conf:'medium',why:'x'},status:'new',by:'task',...o}];
const D=days[20],D1=days[21];
const news=[
  N('sameDay',{date:D,fetched:D}),                  // found 4 PM on its own reaction day -> late entry
  N('afterClose',{date:D1,fetched:D}),              // evening news, reacts tomorrow -> fair
  N('afterClose2',{date:D1,fetched:D,category:'sebi'}), // another item for the same reaction day -> not counted twice
];
const files={'stocks':wr('stocks',[['BSE',main]]),'stocks/BSE/news':wr('news',news),'stocks/BSE/quotes':wr('quotes',quotes.slice(0,21)),'stocks/BSE/trades':wr('trades',[])};
const s1=run(D+'T10:34:00Z',files,'o1');const x=s1.stocks[0];
ok(!s1.pageErrors.length,'no page errors '+JSON.stringify(s1.pageErrors).slice(0,200));
const b1=JSON.parse(fs.readFileSync(path.join(tmp,'o1','backup-after.json'))).stocks.BSE;
const tr=id=>b1.trades.find(t=>t.newsId===id);
ok(tr('sameDay')&&tr('sameDay').late===false&&tr('sameDay').le===true&&tr('sameDay').lateN===1&&tr('sameDay').ent===D1,'news found after its reaction day opened can only enter at the next market open');
ok(tr('sameDay')&&(tr('sameDay').sit==='skip'||tr('sameDay').same===true),'on-time news takes the trade of that open first; late news is not counted on top');
ok(tr('afterClose')&&tr('afterClose').late===false&&!tr('afterClose').same,'after-close news decided the evening before is fair');
ok(tr('afterClose2')&&tr('afterClose2').same===true,'second trade for the same reaction day is not counted');
ok(b1.news.find(n=>n.id==='sameDay').hs===true&&b1.news.find(n=>n.id==='afterClose').hs===false,'hindsight flag set from when the news was found');
// a week later, with one bad price in the middle
const q2=quotes.map(([d,q])=>[d,{...q}]);q2[23][1].close=q2[23][1].close*1.6;
const f2={'stocks':wr('s2',[['BSE',b1.main]]),'stocks/BSE/news':wr('n2',b1.news.map(d=>[d.id,d])),'stocks/BSE/trades':wr('t2',b1.trades.map(d=>[d.id,d])),'stocks/BSE/quotes':wr('q2',q2)};
const s2=run(days[30]+'T10:34:00Z',f2,'o2');const b2=JSON.parse(fs.readFileSync(path.join(tmp,'o2','backup-after.json'))).stocks.BSE;
const t=b2.trades.find(t=>t.newsId==='afterClose');
ok(t.status==='closed'&&t.vsIndex===true,'scored versus the index');
ok(Math.abs(t.move-((Math.pow(1.01,6)-Math.pow(1.005,6))*100))<0.05,'bad +60% price left out; stock and index measured over the same days ('+t.move.toFixed(2)+')');
ok(Math.abs(t.pnl-(t.move-0.1))<0.01,'cost of 0.1% taken off the result');
ok(s2.stocks[0].live.closed===1,'live stats count only the one fair trade ('+s2.stocks[0].live.closed+')');
ok(s2.stocks[0].vsSimpleRules.long.n===1,'simple-rule test uses the same fair trades');
// guessed outcome is not scored; gaps are not scored
const n3=[N('guess',{date:days[10],fetched:days[9],actual:{m1:5,m5:6,m20:null,src:'ai',confirmed:false}})];
const gapQ=quotes.filter((q,i)=>i<=10||i>=25);
const f3={'stocks':wr('s3',[['BSE',main]]),'stocks/BSE/news':wr('n3',n3),'stocks/BSE/trades':wr('t3',[[ 'tg',{auto:true,newsId:'guess',date:days[10],at:days[9],made:days[9]+'T12:00:00Z',status:'open',sit:'up',hz:'1w',thr:0.5,late:false}]]),'stocks/BSE/quotes':wr('q3',gapQ)};
const s3=run(days[35]+'T10:34:00Z',f3,'o3');const b3=JSON.parse(fs.readFileSync(path.join(tmp,'o3','backup-after.json'))).stocks.BSE;
ok(b3.trades.find(t=>t.id==='tg').status==='open','a guessed outcome or a price gap is never scored');
// readiness score is cumulative: day 2 moves a quarter of the way from day 1 toward day 2's measured score
{const lg=b2.main.learnLog||[];const d1=lg.find(x=>x.date===D),d2=lg[lg.length-1];
 ok(d1&&d2&&d2.date>D&&typeof d2.raw==='number','learning diary has a line for each day ('+lg.map(x=>x.date+':'+x.score+'/'+x.raw).join(' ')+')');
 ok(d1&&d2&&Math.abs(d2.score-(d1.score+0.25*(d2.raw-d1.score)))<0.11,'cumulative score = yesterday + a quarter of the gap to today\'s measured score');}
console.log('\nERRORS:',errors.length);process.exit(errors.length?1:0);
