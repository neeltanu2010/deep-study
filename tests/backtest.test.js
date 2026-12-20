const base=require('fs').readFileSync(require('path').join(__dirname,'test.js'),'utf8');
// reuse helpers from test.js up to the main IIFE
const helpers=base.split('(async()=>{')[0];
eval(helpers+`
(async()=>{const dom=boot('S2');const w=dom.window,d=w.document;await sleep(200);
 typeIn(w,'#nf-name','Test Co');d.querySelector('#newF').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));await sleep(60);
 await go(w,'memory');click(w,'[data-act="backfill"]');await waitIdle(w);click(w,'[data-act="bfadd"]');await sleep(60);
 await go(w,'brain');click(w,'[data-act="bt"]');await sleep(80);console.log('bt:',txt(w,'#toast'));
 console.log('win paths:',d.querySelectorAll('#winCh path').length,'(live view)');click(w,'[data-act="decF"][data-v="bt"]');await sleep(20);console.log('bt win paths:',d.querySelectorAll('#winCh path').length,'|',txt(w,'#winNote'));
 console.log('strategy board:',[...d.querySelectorAll('#v-brain .prow b')].slice(0,6).map(x=>x.textContent).join(', '));
 console.log('cue rows:',d.querySelectorAll('#v-brain .bar').length);
 await go(w,'today');click(w,'[data-act="news"]');await waitIdle(w);
 await go(w,'brain');const tr=[...d.querySelectorAll('#v-brain .trace')].map(x=>x.textContent);console.log('traces:',tr.length);tr.forEach(t=>console.log(' >',t.slice(0,260)));
 await go(w,'options');typeIn(w,'#o-spot','500');typeIn(w,'#o-iv','35');typeIn(w,'#o-view','up','change');console.log('learned lines:',[...d.querySelectorAll('#optStrat p b')].map(x=>x.parentNode.textContent).filter(t=>t.includes('Learned')).join(' || ').slice(0,300));
 const big=[...STORE.entries()].map(([k,v])=>[k,JSON.stringify(v).length]).sort((a,b)=>b[1]-a[1]).slice(0,3);console.log("largest docs:",JSON.stringify(big));
 console.log('ERRORS:',errors.length);errors.forEach(e=>console.log(' -',e));process.exit(errors.length?1:0)})();`);
