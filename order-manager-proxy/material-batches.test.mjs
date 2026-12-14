import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { createPrintBatchService, materialBatchLabel, orderedDate, receiptCanAdvance, receiptMatchesLines } from './material-batches.mjs';
function fixture(withProduction = false) {
 const sqlite=new DatabaseSync(':memory:');
 const migrations = withProduction ? readdirSync(new URL('./migrations/', import.meta.url)).filter(file => file.endsWith('.sql')).sort() : ['0019_material_batches.sql'];
 for (const file of migrations) sqlite.exec(readFileSync(new URL('./migrations/' + file, import.meta.url), 'utf8'));
 const wrap=(sql,args=[])=>({bind(...a){return wrap(sql,a);},async first(){return sqlite.prepare(sql).get(...args)||null;},async all(){return {results:sqlite.prepare(sql).all(...args)};},async run(){const r=sqlite.prepare(sql).run(...args);return {meta:{changes:Number(r.changes)}};}});
 const db={prepare:sql=>wrap(sql),async batch(stmts){sqlite.exec('BEGIN');try{const r=[];for(const s of stmts)r.push(await s.run());sqlite.exec('COMMIT');return r;}catch(e){sqlite.exec('ROLLBACK');throw e;}}};
 const orders=new Map([1,2,3].map(n=>[`gid://shopify/Order/${n}`,{name:`#${n}`,version:1,eligible:true,ordered:false,ready:false,savedSheet:true}]));
 const calls=[];let fail=null;
 const service=createPrintBatchService(db,1,{now:()=>new Date('2026-11-14T02:15:00Z'),readOrder:async id=>({...orders.get(id)}),mutateOrder:async(id,version,patch,key)=>{
   calls.push({id,version,patch,key});const o=orders.get(id);if(version!==o.version)throw Object.assign(new Error('conflict'),{code:'VERSION_CONFLICT'});
   if(fail==='before')throw new Error('network');
   if(patch.prints_ordered)o.ordered=true;if('prints_on_saved_sheet' in patch)o.savedSheet=!!patch.prints_on_saved_sheet;if(patch.prints_status)o.ready=true;o.version++;
   if(fail==='after')throw new Error('network');
 }});
 const body={id:'1794610000000-test-batch',mode:'saved-sheet',orderedDate:'2026-11-13',orders:[1,2].map(n=>({provider:'shopify',orderKey:`gid://shopify/Order/${n}`}))};
 return {service,orders,calls,db,sqlite,body,setFail:v=>{fail=v;}};
}
test('Chicago defaults distinguish ordered date from immutable record time',()=>{
 assert.equal(orderedDate(undefined,new Date('2026-11-14T02:15Z')),'2026-11-13');assert.match(materialBatchLabel('prints','',new Date('2026-11-14T02:15Z')),/Prints.*Nov 13, 2026.*8:15 PM/);
 for(const value of ['2026-02-30','2026-13-01','yesterday',123])assert.throws(()=>orderedDate(value));
});
test('saved batch persists exact membership and name/date edits preserve it',async()=>{
 const f=fixture();let b=await f.service.create(f.body,'staff:1');assert.equal(b.members.length,2);assert.equal(f.calls.length,0);
 b=await f.service.metadata({id:b.id,expectedRevision:b.revision,label:'Friday sheets',orderedDate:'2026-11-12'});
 assert.equal(b.label,'Friday sheets');assert.equal(b.createdAt,'2026-11-14T02:15:00.000Z');assert.deepEqual(b.members.map(m=>m.orderKey),f.body.orders.map(o=>o.orderKey));
 await assert.rejects(f.service.metadata({id:b.id,expectedRevision:0,label:'stale',orderedDate:'2026-11-11'}),e=>e.code==='VERSION_CONFLICT');
});
test('batch review reads up to four orders together and keeps the selected membership order', async () => {
  const f = fixture();
  const pending = [];
  const picks = Array.from({ length: 8 }, (_, i) => ({ provider: 'shopify', orderKey: 'gid://shopify/Order/' + (i + 1) }));
  const service = createPrintBatchService(f.db, 1, {
    readOrder: id => new Promise(resolve => pending.push(() => resolve({
      name: id, eligible: true, ready: false, ordered: false, savedSheet: true,
    }))),
    mutateOrder: () => assert.fail('Creating the batch must not update Shopify'),
  });
  const creating = service.create({ ...f.body, orders: picks }, 'staff:1');
  await new Promise(setImmediate);
  assert.equal(pending.length, 4);
  assert.equal((await service.list()).batches.length, 0);
  pending.splice(0).reverse().forEach(release => release());
  await new Promise(setImmediate);
  assert.equal(pending.length, 4);
  pending.splice(0).reverse().forEach(release => release());
  const saved = await creating;
  assert.deepEqual(saved.members.map(m => m.orderKey), picks.map(p => p.orderKey));
});
test('create intent replays and prevents duplicate outstanding membership atomically',async()=>{
 const f=fixture();const b=await f.service.create(f.body,'staff:1');assert.equal((await f.service.create(f.body,'staff:1')).id,b.id);
 await assert.rejects(f.service.create({...f.body,id:'another-batch-id'},'staff:2'),e=>e.code==='PRINT_ALREADY_BATCHED');
 assert.equal((await f.service.list()).batches.length,1);assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM print_material_members').get().n,2);
});
test('new ordering and selected receipt use canonical saves only for saved members',async()=>{
 const f=fixture();let b=await f.service.create(f.body,'staff:1');b=await f.service.run({id:b.id,expectedRevision:b.revision,action:'mark-ordered'},'staff:1');assert.ok(b.members.every(m=>m.ordered));
 b=await f.service.run({id:b.id,expectedRevision:b.revision,action:'receive',confirmComplete:true,orderKeys:[b.members[0].orderKey]},'staff:1');
 assert.deepEqual(b.members.map(m=>m.inHand),[true,false]);assert.equal(f.orders.get('gid://shopify/Order/3').ready,false);
 assert.deepEqual(f.calls[2].patch,{prints_status:1});assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM print_material_members WHERE active=1').get().n,1);
});
test('unknown receipt outcome recovers from canonical readiness without double mutation',async()=>{
 const f=fixture();let b=await f.service.create(f.body,'staff:1');b=await f.service.run({id:b.id,expectedRevision:b.revision,action:'mark-ordered'},'staff:1');f.setFail('after');
 b=await f.service.run({id:b.id,expectedRevision:b.revision,action:'receive',confirmComplete:true},'staff:1');assert.ok(b.members.every(m=>!m.inHand&&m.message));const count=f.calls.length;f.setFail(null);
 b=await f.service.run({id:b.id,expectedRevision:b.revision,action:'receive',confirmComplete:true},'staff:2');assert.ok(b.members.every(m=>m.inHand));assert.equal(f.calls.length,count);
});
test('receipt rejects stale batch revisions, outsiders and missing physical confirmation',async()=>{
 const f=fixture();let b=await f.service.create(f.body,'staff:1');await assert.rejects(f.service.run({id:b.id,expectedRevision:b.revision,action:'receive'},'staff:1'),e=>e.code==='RECEIPT_CONFIRMATION_REQUIRED');
 await assert.rejects(f.service.run({id:b.id,expectedRevision:b.revision,action:'receive',confirmComplete:true,orderKeys:['gid://shopify/Order/3']},'staff:1'),e=>e.code==='INVALID_MEMBERS');
 b=await f.service.run({id:b.id,expectedRevision:b.revision,action:'mark-ordered'},'staff:1');await assert.rejects(f.service.run({id:b.id,expectedRevision:0,action:'receive',confirmComplete:true},'staff:2'),e=>e.code==='VERSION_CONFLICT');
});
test('changed print status remains unresolved and never gets forced In hand',async()=>{
 const f=fixture();let b=await f.service.create(f.body,'staff:1');b=await f.service.run({id:b.id,expectedRevision:b.revision,action:'mark-ordered'},'staff:1');f.orders.get(b.members[0].orderKey).ordered=false;
 b=await f.service.run({id:b.id,expectedRevision:b.revision,action:'receive',confirmComplete:true},'staff:1');assert.equal(b.members[0].inHand,false);assert.match(b.members[0].message,/status changed/);assert.equal(b.members[1].inHand,true);
});
test('already ordered prints can be explicitly grouped without an ordering mutation',async()=>{
 const f=fixture();for(const o of f.orders.values()){o.ordered=true;o.savedSheet=false;}const b=await f.service.create({...f.body,mode:'ordered'},'staff:1');assert.ok(b.members.every(m=>m.ordered));assert.equal(f.calls.length,0);
});
const source=readFileSync(new URL('./worker.js',import.meta.url),'utf8').replace(/from '(\.\/[^']+\.mjs)'/g,(_,file)=>'from '+JSON.stringify(new URL(file,import.meta.url).href));
const worker=await import('data:text/javascript;base64,'+Buffer.from(source+'\nexport { buildBlanksBatch, applyBatchOrderAction, applyBatchReferenceUpdate, handleBlanksBatches, readPrintBatchOrder, blanksBatchKey };').toString('base64'));
test('Shopify batch checks read only current eligibility, revision and print status', async () => {
  const id = 'gid://shopify/Order/15';
  let cancelledAt = null;
  const env = { SHOPIFY_SHOP_DOMAIN: 'example.myshopify.com', ORDER_SYNC_COORDINATOR: {
    idFromName: value => value, get: () => ({ fetch: async request => {
      const payload = await request.json();
      assert.equal(payload.operationName, 'PrintMOPrintBatchOrder');
      assert.deepEqual(payload.variables, { id });
      assert.doesNotMatch(payload.query, /lineItems/);
      return Response.json({ data: { order: { name: '#15', displayFulfillmentStatus: 'UNFULFILLED', cancelledAt,
        metafield: { value: JSON.stringify({ revision: 4, stage: 'received', printsOnSavedSheet: true }) }
      } } });
    } }),
  } };
  assert.deepEqual(await worker.readPrintBatchOrder(env, id),
    { name: '#15', version: 4, stage: 'received', eligible: true, ordered: false, ready: false, savedSheet: true });
  cancelledAt = '2026-12-11T15:00:00Z';
  assert.equal((await worker.readPrintBatchOrder(env, id)).eligible, false);
});
test('apparel names/dates persist independently from membership and full receipt confirms allocation',()=>{
 const b=worker.buildBlanksBatch({label:'Friday apparel',orderedDate:'2026-11-12',supplierOrderNumber:'12345678',orders:[1,2].map(n=>({orderId:`gid://shopify/Order/${n}`,name:`#${n}`,items:[{id:`line${n}`,title:'Shirt',variantTitle:'Black / M',sku:'B1',qty:2}]}))});
 assert.equal(b.orderedDate,'2026-11-12');const members=[...b.orderIds];worker.applyBatchReferenceUpdate(b,{supplierOrderNumber:'12345678',label:'Renamed',orderedDate:'2026-11-11'});assert.equal(b.label,'Renamed');assert.deepEqual(b.orderIds,members);
 assert.equal(worker.applyBatchOrderAction(structuredClone(b),{action:'receive-all',confirmComplete:true,expectedUpdatedAt:'stale'}).ok,false);
 const result=worker.applyBatchOrderAction(b,{action:'receive-all',confirmComplete:true,expectedUpdatedAt:b.updatedAt});assert.ok(result.ok);assert.equal(result.batch.totals.receivedGarments,4);assert.ok(result.batch.orders.every(o=>o.fullyAccounted));
});
test('definite version conflicts permit a reviewed new attempt without replaying the obsolete intent',async()=>{
 const f=fixture();let b=await f.service.create(f.body,'staff:1');
 f.orders.get(b.members[0].orderKey).version=2;
 // Persisted canonical intent from an interrupted attempt predates an unrelated note edit.
 const row=await f.db.prepare('SELECT data_json FROM print_material_batches WHERE id=?').bind(b.id).first();const data=JSON.parse(row.data_json);data.members[0].orderVersion=1;
 await f.db.prepare('UPDATE print_material_batches SET data_json=? WHERE id=?').bind(JSON.stringify(data),b.id).run();
 b=await f.service.run({id:b.id,expectedRevision:b.revision,action:'mark-ordered'},'staff:1');assert.ok(b.members[0].retryConflict);
 b=await f.service.run({id:b.id,expectedRevision:b.revision,action:'mark-ordered',retryReviewed:true},'staff:1');assert.ok(b.members[0].ordered);assert.equal(b.members[0].attempt,1);assert.equal(f.calls.at(-1).version,2);
});
test('membership correction releases only selected reservations and preserves print status/history',async()=>{
 const f=fixture();let b=await f.service.create(f.body,'staff:1');b=await f.service.run({id:b.id,expectedRevision:b.revision,action:'remove',orderKeys:[b.members[0].orderKey]},'staff:1');assert.ok(b.members[0].removedAt);assert.equal(f.calls.length,0);
 const replacement=await f.service.create({...f.body,id:'replacement-batch',orders:[f.body.orders[0]]},'staff:1');assert.equal(replacement.members.length,1);assert.equal((await f.service.get(b.id)).members.length,2);
});
test('old successful mutation replay cannot checkpoint readiness that was subsequently reversed',async()=>{
 const f=fixture();let b=await f.service.create(f.body,'staff:1');b=await f.service.run({id:b.id,expectedRevision:b.revision,action:'mark-ordered'},'staff:1');
 const replayService=createPrintBatchService(f.db,1,{readOrder:async id=>({...f.orders.get(id)}),mutateOrder:async()=>({ok:true})});
 b=await replayService.run({id:b.id,expectedRevision:b.revision,action:'receive',confirmComplete:true},'staff:1');assert.ok(b.members.every(m=>!m.inHand));
});
test('apparel full-receipt endpoint uses conditional storage and leaves unverified readiness in review',async()=>{
 const batch=worker.buildBlanksBatch({id:'test-batch-123',orderedDate:'2026-11-13',orders:[{name:'#1',items:[{title:'Shirt',sku:'B1',qty:2}]}]});
 const objects=new Map(),key='';let seq=0,conflict=false,guarded=0;const bucket={
  async get(key){const record=objects.get(key);return record?{etag:record.etag,customMetadata:{},text:async()=>record.body}:null},async head(key){return this.get(key)},
  async put(key,body,options){if(options?.onlyIf){guarded++;if(conflict||objects.get(key)?.etag!==options.onlyIf.etagMatches)return null;}const etag=String(++seq);objects.set(key,{body,etag});return{etag,customMetadata:options?.customMetadata||{}};}
 };
 // Find the incumbent private key format through a create request first; no Shopify identity supplied.
 const create=new Request('https://worker.test/order-manager/blanks-batches',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:batch.id,orderedDate:batch.orderedDate,orders:[{name:'#1',items:[{title:'Shirt',sku:'B1',qty:2}]}]})});
 // captureGarmentCosts skips name-only legacy members, preserving the existing compatibility fixture.
 const created=await worker.handleBlanksBatches(create,{PREVIEWS:bucket},'*','Content-Type');assert.equal(created.status,201);const current=(await created.json()).batch;
 const request=()=>new Request('https://worker.test/order-manager/blanks-batches',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:current.id,action:'receive-all',confirmComplete:true,expectedUpdatedAt:current.updatedAt})});
 conflict=true;assert.equal((await worker.handleBlanksBatches(request(),{PREVIEWS:bucket},'*','Content-Type')).status,409);
 conflict=false;const response=await worker.handleBlanksBatches(request(),{PREVIEWS:bucket},'*','Content-Type');assert.equal(response.status,200);const result=await response.json();assert.equal(result.batch.totals.receivedGarments,2);assert.equal(result.receiptResults[0].outcome,'review');assert.equal(result.indexEntry.pendingReadinessOrders,1);assert.ok(guarded>=3);
});
test('print batches persist the reviewed move intent and report only confirmed moves', async () => {
  const f = fixture();
  const [selected, other] = f.body.orders.map(order => order.orderKey);
  for (const order of f.orders.values()) Object.assign(order, { stage: 'blanks_ordered', ordered: true, savedSheet: false });
  const service = createPrintBatchService(f.db, 1, {
    readOrder: async id => ({ ...f.orders.get(id) }),
    mutateOrder: async (id, version, patch, key, actor, allowMove) => {
      f.calls.push({ id, version, patch, allowMove });
      if (f.calls.length === 1) throw new Error('interrupted before write');
      const order = f.orders.get(id);
      order.ready = true;
      if (allowMove) order.stage = 'print';
      return { production: { stage: order.stage } };
    },
  });
  let batch = await service.create({ ...f.body, mode: 'ordered' }, 'staff:1');
  const receive = (id, moveReadyToPrint) => service.run({ id: batch.id, expectedRevision: batch.revision, action: 'receive',
    confirmComplete: true, orderKeys: [id], moveReadyToPrint }, 'staff:1');
  batch = await receive(selected, true);
  assert.equal(batch.members[0].inHand, false);
  assert.equal(batch.members[0].movedToPrint, undefined);
  batch = await receive(selected, true);
  assert.equal(batch.members[0].movedToPrint, true);
  assert.equal(batch.members[1].inHand, false);
  assert.deepEqual(f.calls[0], f.calls[1]);
  batch = await receive(other);
  assert.equal(f.calls[2].allowMove, false);
  assert.equal(batch.members[1].inHand, true);
  assert.equal(batch.members[1].movedToPrint, undefined);
});

test('last physical receipt only advances an active, paid order without a hold', () => {
  const gid = 'gid://shopify/Order/72';
  const order = { id: gid, displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED' };
  const state = worker.normalizeProductionState({ stage: 'blanks_ordered', readiness: { printsReady: true } });
  const check = (orderChanges = {}, changes = {}, patch = { blanksStatus: 1 }) =>
    receiptCanAdvance({ gid, order: { ...order, ...orderChanges }, state: { ...state, ...changes } }, 'apparel', patch);
  assert.equal(check(), true);
  for (const changed of [{ displayFinancialStatus: 'PENDING' }, { displayFinancialStatus: null },
    { displayFulfillmentStatus: 'ON_HOLD' }, { displayFulfillmentStatus: 'FULFILLED' },
    { cancelledAt: 'now' }, { closedAt: 'now' }, { id: 'other' }]) assert.equal(check(changed), false);
  for (const changed of [{ stage: 'blanks_cart' }, { stage: 'completed' }, { stage: 'print' },
    { archivedAt: 'now' }, { bundleId: 'bundle' }, { printedCount: 1 }, { attention: { required: true, reasons: [] } },
    { attention: { required: false, reasons: ['review'] } }, { readiness: { printsReady: false } },
    { readiness: { printsReady: true, blanksReady: true } }]) assert.equal(check({}, changed), false);
  assert.equal(check({}, {}, { delivered: true }), false);
});

test('missing lines, changed quantities, unresolved shared allocations and unpulled stock prevent moves', () => {
  const gid = 'gid://shopify/Order/72';
  const line = { id: 'gid://shopify/LineItem/123', title: 'Shirt', sku: 'shirt', qty: 2, currentQuantity: 2, variant: { id: 'v1' } };
  const batch = worker.buildBlanksBatch({ orders: [{ orderId: gid, name: '#72', items: [line] }] });
  const received = worker.applyBatchOrderAction(batch, { action: 'receive-all', expectedUpdatedAt: batch.updatedAt, confirmComplete: true }).batch;
  const check = (lines, claims = []) => receiptMatchesLines(received, gid, lines, claims, () => true);
  assert.equal(check([line]), true);
  for (const changed of [{ id: 'another' }, { sku: 'changed' }, { currentQuantity: 3 }])
    assert.equal(check([{ ...line, ...changed }]), false);
  const claim = { sku: 'shirt', line_item_gid: line.id, variant_gid: 'v1', qty: 1, pulled_qty: 1 };
  assert.equal(check([{ ...line, currentQuantity: 3 }], [claim]), true);
  assert.equal(check([{ ...line, currentQuantity: 3 }], [{ ...claim, pulled_qty: 0 }]), false);
  received.manifest[0].allocationConfirmed = false;
  assert.equal(check([line]), false);
  received.manifest[0].allocationConfirmed = true;
  received.manifest[0].orderLines[0].orderId = '';
  assert.equal(check([line]), false);
});

test('confirmed last receipt saves readiness and To Print together, while older clients and ordinary patches remain manual', async t => {
  const gid = 'gid://shopify/Order/72', name = '#72';
  const line = { id: 'gid://shopify/LineItem/123', title: 'Shirt', sku: 'shirt', qty: 2, currentQuantity: 2 };
  let state, writes, batch, env, sqlite;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/oauth/access_token')) return Response.json({ access_token: 'fake' });
    const request = JSON.parse(options.body);
    const metafield = () => ({ value: JSON.stringify(state), compareDigest: 'digest-' + state.revision });
    if (request.operationName === 'PrintMOProductionState') {
      assert.match(request.query, /displayFinancialStatus/);
      return Response.json({ data: { order: { id: gid, name, displayFinancialStatus: 'PAID',
        displayFulfillmentStatus: 'UNFULFILLED', cancelledAt: null, closedAt: null,
        lineItems: { nodes: [line], pageInfo: { hasNextPage: false } }, metafield: metafield() } } });
    }
    assert.equal(request.operationName, 'PrintMOSetProductionState');
    const saved = request.variables.metafields[0];
    assert.equal(saved.compareDigest, metafield().compareDigest);
    state = JSON.parse(saved.value);
    ++writes;
    return Response.json({ data: { metafieldsSet: { userErrors: [], metafields: [metafield()] } } });
  });
  async function receive(printsReady, moveReadyToPrint) {
    writes = 0;
    state = { stage: 'blanks_ordered', revision: 2, readiness: { printsReady }, targetDate: '2026-12-20' };
    const f = fixture(true);
    sqlite = f.sqlite;
    const objects = new Map();
    let sequence = 0;
    env = { ORDER_DB: f.db, SHOPIFY_SHOP_DOMAIN: 'example.myshopify.com', SHOPIFY_API_KEY: 'test', SHOPIFY_API_SECRET: 'test',
      PREVIEWS: { get: async key => objects.get(key), head: async key => objects.get(key),
        async put(key, body, options) {
          if (options?.onlyIf && options.onlyIf.etagMatches !== objects.get(key)?.etag) return null;
          const value = { text: async () => body, etag: String(++sequence) };
          objects.set(key, value);
          return value;
        } } };
    batch = worker.buildBlanksBatch({ orders: [{ orderId: gid, name, items: [line] }] });
    await env.PREVIEWS.put(worker.blanksBatchKey(batch.id), JSON.stringify(batch));
    const request = new Request('https://worker.test/order-manager/blanks-batches', { method: 'PATCH',
      body: JSON.stringify({ id: batch.id, action: 'receive-all', confirmComplete: true, expectedUpdatedAt: batch.updatedAt, moveReadyToPrint }) });
    const response = await worker.handleBlanksBatches(request, env, '*', 'Content-Type');
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.receiptResults[0].outcome, 'in-hand');
    assert.equal(state.readiness.blanksReady, true);
    assert.equal(writes, 1);
    assert.equal(state.targetDate, '2026-12-20');
    return result.receiptResults[0].movedToPrint;
  }
  assert.equal(await receive(true, true), true);
  assert.equal(state.stage, 'print');
  assert.deepEqual(JSON.parse(sqlite.prepare('SELECT changed_fields_json FROM production_events').get().changed_fields_json), ['blanksStatus', 'stage']);
  assert.equal(await receive(true, undefined), false);
  assert.equal(state.stage, 'blanks_ordered');
  const printPatch = async receipt => {
    const request = new Request('https://worker.test/order-manager/v1/orders/' + encodeURIComponent(gid) + '/production', { method: 'PATCH',
      body: JSON.stringify({ patch: { prints_status: 1 }, expectedVersion: 3, idempotencyKey: 'receipt-test-72', moveReadyToPrint: true }) });
    const result = await worker.handleV1ProductionPatch(request, env, '*', 'Content-Type', null, receipt);
    assert.equal(result.status, 200);
    assert.equal(state.readiness.printsReady, true);
    assert.equal(writes, 2);
  };
  assert.equal(await receive(false, true), false);
  await printPatch(null);
  assert.equal(state.stage, 'blanks_ordered', 'HTTP body alone cannot request an automatic move');
  assert.equal(await receive(false, true), false);
  await printPatch({ kind: 'prints' });
  assert.equal(state.stage, 'print');
  await printPatch({ kind: 'prints' });
  assert.equal(writes, 2, 'idempotent replay does not move twice');
});

test('terminal print checkpoint releases reservation in the same D1 transaction',async()=>{
 const f=fixture();let b=await f.service.create(f.body,'staff:1');b=await f.service.run({id:b.id,expectedRevision:b.revision,action:'mark-ordered'},'staff:1');
 const original=f.db.batch;let terminalTransactions=0;f.db.batch=async statements=>{if(statements.length>1)terminalTransactions++;return original(statements);};
 b=await f.service.run({id:b.id,expectedRevision:b.revision,action:'receive',confirmComplete:true},'staff:1');assert.ok(terminalTransactions>=2);assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM print_material_members WHERE active=1').get().n,0);
 // A later distinct purchase can group these orders after canonical reset without a stranded reservation.
 for(const order of f.orders.values()){order.ready=false;order.savedSheet=true;order.ordered=false;}
 const replacement=await f.service.create({...f.body,id:'later-print-purchase'},'staff:1');assert.equal(replacement.members.length,2);
});
