const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { spawn } = require('node:child_process');
const root = path.resolve(__dirname, '..');

async function connect(url) {
  const socket = new WebSocket(url), pending = new Map(); let sequence = 0;
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  socket.addEventListener('message', event => { const value = JSON.parse(event.data), task = pending.get(value.id); if (!task) return; pending.delete(value.id); clearTimeout(task.timer); value.error ? task.reject(Error(JSON.stringify(value.error))) : task.resolve(value.result); });
  return { send(method, params = {}) { return new Promise((resolve, reject) => { const id = ++sequence, timer = setTimeout(() => reject(Error(method + ' timed out')), 10000); pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params })); }); }, close() { socket.close(); for (const task of pending.values()) clearTimeout(task.timer); } };
}

test('saved print batches review, rename and receive selected orders at desktop and phone widths', { timeout: 60000 }, async()=>{
 const fixture=`<!doctype html><html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/saved-sheet-prints.css"><body data-order-source="shopify" data-active-view="orders"><div class="order-workspace-tools"></div><script>
 window.errors=[];addEventListener('error',e=>errors.push(e.message));addEventListener('unhandledrejection',e=>errors.push(String(e.reason)));
 window.orders=[1,2].map(n=>({_candidate:true,_provider:'shopify',_gid:'gid://shopify/Order/'+n,_orderKey:'gid://shopify/Order/'+n,name:'#'+n+' Sample customer',printsOnSavedSheet:true,printsOrdered:0,printsStatus:0,productionStage:'blanks_ordered'}));
 window.getOrderManagerBoardSnapshot = () => orders;
 window.confirm = () => true;
 window.batches = [];
 window.batchRequests = [];
 const phases = new Map();
 const pause = phase => new Promise((resolve, reject) => phases.set(phase, { resolve, reject }));
 window.phaseWaiting = phase => phases.has(phase);
 window.finishPhase = (phase, error) => {
   const pending = phases.get(phase);
   phases.delete(phase);
   if (error) pending.reject(Error(error)); else pending.resolve();
 };
 let initialList = true, createAttempts = 0, orderingAttempts = 0;
 window.blockBoardRefresh = true;
 window.refreshOrderManagerNow = async () => { if (blockBoardRefresh) await pause("board"); };
 window.api = { async printBatches(method, payload) {
   batchRequests.push({ method, ...structuredClone(payload) });
   if (method === 'GET') {
     if (initialList) { initialList = false; await pause("list"); }
     return payload.id ? { batch: structuredClone(batches.find(batch => batch.id === payload.id)) } : { batches: structuredClone(batches) };
   }
   let batch = batches.find(batch => batch.id === payload.id);
   if (method === 'POST') {
     const attempt = ++createAttempts;
     if (!batch) {
       batch = { id: payload.id, label: payload.label || 'Prints auto label', orderedDate: payload.orderedDate,
         createdAt: new Date().toISOString(), mode: payload.mode, revision: 0, members: payload.orders.map(order =>
           ({ ...order, name: orders.find(row => row._gid === order.orderKey).name, ordered: false, inHand: false })) };
       batches.push(batch);
     }
     await pause('create-' + attempt);
     if (attempt === 1) throw Error('Synthetic reply lost after batch save');
     return { batch: structuredClone(batch) };
   }
   if (batch.revision !== payload.expectedRevision) throw Error("Synthetic stale batch revision");
   batch.revision++;
   if (payload.action === 'mark-ordered') {
     const attempt = ++orderingAttempts;
     await pause('order-' + attempt);
     batch.members[0].ordered = true;
     if (attempt === 1) batch.members[1].message = "Synthetic order requires review";
     else {
       batch.members[1].ordered = true;
       batch.members[1].message = '';
       throw Error('Synthetic reply lost after ordering');
     }
   }
   if (payload.action === 'metadata') { batch.label = payload.label; batch.orderedDate = payload.orderedDate; }
   if (payload.action === 'receive') batch.members.filter(member => payload.orderKeys.includes(member.orderKey)).forEach(member => member.inHand = true);
   return { batch: structuredClone(batch) };
 } };
 </script><script src="/material-batch-ui.js"></script><script src="/saved-sheet-prints.js"></script></body></html>`;
 const allowed=['material-batch-ui.js','saved-sheet-prints.js','saved-sheet-prints.css'];const server=http.createServer(async(req,res)=>{if(req.url==='/'){res.setHeader('Content-Type','text/html');return res.end(fixture)}const file=req.url.slice(1);if(!allowed.includes(file)){res.statusCode=404;return res.end()}res.setHeader('Content-Type',file.endsWith('.js')?'text/javascript':'text/css');res.end(await fs.readFile(path.join(root,'order-manager-web',file)))});await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const profile=await fs.mkdtemp(path.join(os.tmpdir(),'printmo-material-batches-'));const browser=spawn(process.env.PRINTMO_BROWSER_PATH||'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',['--headless=new','--disable-gpu','--no-sandbox','--no-first-run','--no-default-browser-check','--remote-debugging-port=0',`--user-data-dir=${profile}`],{windowsHide:true,stdio:['ignore','ignore','pipe']});let cdp;
 try{
 const endpoint=await new Promise((resolve,reject)=>{let log='';const timer=setTimeout(()=>reject(Error('Browser unavailable')),12000);browser.once('error',reject);browser.stderr.on('data',data=>{log+=data;const m=log.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);if(m){clearTimeout(timer);resolve('http://127.0.0.1:'+m[1])}})});
 const pages=await(await fetch(endpoint+'/json/list')).json();cdp=await connect(pages.find(p=>p.type==='page').webSocketDebuggerUrl);
 const evaluate=async expression=>{const r=await cdp.send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result.value;};
 const wait=expression=>evaluate(`new Promise((resolve,reject)=>{let n=0;const check=()=>(${expression})?resolve():++n>200?reject(Error('Wait failed')):setTimeout(check,15);check()})`);
 const clickText=text=>evaluate(`[...document.querySelectorAll('dialog[open] button')].find(b=>b.textContent.startsWith(${JSON.stringify(text)})).click()`);
 await cdp.send('Page.navigate',{url:`http://127.0.0.1:${server.address().port}/`});await wait('Boolean(document.getElementById("saved-sheet-prints-open"))');
 const status = () => evaluate('document.getElementById("saved-sheet-prints-status").textContent');
 const isBusy = 'document.getElementById("saved-sheet-prints-dialog").hasAttribute("aria-busy")';
 const exists = text => evaluate('[...document.querySelectorAll("dialog[open] button")].some(button => button.textContent.startsWith(' + JSON.stringify(text) + '))');
 await evaluate('document.getElementById("saved-sheet-prints-open").click()');
 await wait('phaseWaiting("list")');
 assert.match(await status(), /Loading saved batches/);
 await evaluate('finishPhase("list")');
 await wait('!' + isBusy);
 assert.equal(await status(), '');
 await clickText('Saved-sheet prints');
 await wait('Boolean(document.getElementById("material-batch-pick-title"))');
 assert.equal(await evaluate('[...document.querySelectorAll("dialog[open] input[type=checkbox]")].some(n=>n.checked)'), false);
 assert.deepEqual(await evaluate('batchRequests.map(request => request.method)'), ['GET']);
 await evaluate('document.querySelector("dialog[open] input[type=text]").value="Friday gang sheets";document.querySelector("dialog[open] input[type=date]").value="2026-11-12";document.querySelector("dialog[open] input[type=checkbox]").click()');
 await clickText('Save batch');
 await wait('phaseWaiting("create-1")');
 assert.match(await status(), /Saving batch for 2 orders/);
 assert.equal(await evaluate(isBusy), true);
 assert.deepEqual(await evaluate('batchRequests.map(request => request.method)'), ['GET', 'POST']);
 await evaluate('document.getElementById("saved-sheet-prints-open").click();finishPhase("create-1")');
 await wait('!' + isBusy);
 assert.match(await status(), /Batch save not confirmed/);
 assert.equal(await exists('Saved-sheet prints'), false);
 await clickText('Retry saving reviewed batch');
 await wait('phaseWaiting("create-2")');
 assert.match(await status(), /Saving batch for 2 orders/);
 assert.equal(await evaluate('batches.length'), 1);
 const saveIds = await evaluate('batchRequests.filter(request => request.method === "POST").map(request => request.id)');
 assert.equal(saveIds.length, 2);
 assert.equal(saveIds[0], saveIds[1]);
 await evaluate('finishPhase("create-2")');
 await wait('phaseWaiting("order-1")');
 assert.match(await status(), /Marking prints Ordered for 2 orders/);
 assert.equal(await evaluate(isBusy), true);
 await evaluate('finishPhase("order-1")');
 await wait('phaseWaiting("board") && !' + isBusy);
 assert.match(await status(), /1 of 2 orders marked Ordered/);
 assert.equal(await evaluate('document.getElementById("saved-sheet-prints-title").textContent'), 'Friday gang sheets');
 await clickText('Finish marking Ordered');
 await wait('phaseWaiting("order-2")');
 assert.match(await status(), /Marking prints Ordered for 1 order/);
 assert.equal(await evaluate('batchRequests.filter(request => request.action === "mark-ordered").at(-1).retryReviewed'), true);
 await evaluate('finishPhase("order-2")');
 await wait('!' + isBusy);
 assert.match(await status(), /Batch saved.*Ordering was not confirmed.*Refresh this batch/);
 assert.equal(await exists('Finish marking Ordered'), false);
 await clickText('Refresh batch');
 await wait('!' + isBusy);
 assert.match(await status(), /2 of 2 orders marked Ordered/);
 await evaluate('blockBoardRefresh=false;finishPhase("board", "Synthetic stale board failure");new Promise(resolve => setTimeout(resolve,0))');
 assert.match(await status(), /2 of 2 orders marked Ordered/);
 assert.doesNotMatch(await status(), /Board refresh failed/);
 assert.equal(await evaluate('batches[0].members.length'), 2);
 assert.equal(await evaluate('batches[0].orderedDate'), '2026-11-12');
 for(const width of [1440,393,320]){await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:844,deviceScaleFactor:1,mobile:width<900});assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'),true);assert.equal(await evaluate('document.querySelector("dialog[open]").getBoundingClientRect().width<=innerWidth'),true);}
 await evaluate('blockBoardRefresh=true;document.querySelectorAll("#saved-sheet-prints-dialog input[type=checkbox]")[1].click()');await clickText('Mark selected prints');await wait('batches[0].members[0].inHand');assert.equal(await evaluate('batches[0].members[1].inHand'),false);
 assert.equal(await evaluate('document.querySelectorAll("#saved-sheet-prints-dialog input[type=checkbox]")[1].disabled'),true);
 await clickText('Rename / ordered date');await wait('Boolean(document.getElementById("material-batch-pick-title"))');await evaluate(`document.querySelector('dialog[open] input[type=text]').value='Renamed batch';document.querySelector('dialog[open] input[type=date]').value='2026-11-11'`);await clickText('Save changes');await wait('batches[0].label==="Renamed batch"');assert.equal(await evaluate('batches[0].members.length'),2);
 await wait('phaseWaiting("board") && !' + isBusy);
 await clickText('All batches');
 await wait('!' + isBusy);
 await clickText('Saved-sheet prints');
 assert.match(await status(), /Refreshing current print statuses/);
 assert.equal(await evaluate('Boolean(document.getElementById("material-batch-pick-title"))'), false);
 await evaluate('orders.forEach(order => { order.printsOnSavedSheet = false; order.printsOrdered = 1; });blockBoardRefresh=false;finishPhase("board")');
 await wait('!' + isBusy);
 assert.match(await status(), /No active orders have prints On saved sheet/);
 assert.equal(await evaluate('batchRequests.filter(request => request.method === "POST").length'), 2);
 await evaluate("document.body.dataset.orderSource='legacy'");await wait('!document.getElementById("saved-sheet-prints-dialog").open');assert.deepEqual(await evaluate('errors'),[]);
 }finally{cdp?.close();browser.kill(); browser.stderr?.destroy(); browser.unref();await new Promise(r=>server.close(r));}
});
